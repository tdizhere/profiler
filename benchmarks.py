"""Single-batch GPU_BENCH validation suite + CPU reference + Benchmark B full-path + report.md."""
from __future__ import annotations

import ctypes
import json
import statistics
import time
from pathlib import Path
from typing import Any

import numpy as np
import torch

from cuda_driver import CudaDriver
from ptx_kernels import gen_gemv_dp4a_1tpr, gen_gemv_dp4a_warp, gen_gemv_fp32_naive
from safety import (
    ComponentLedger,
    PROJECT_DIR,
    check_headroom,
    check_thermal,
    run_isolated,
    temp_bench_file,
)
from simulator import (
    HW_IR_JSON,
    enumerate_candidates,
    identifiability_audit,
    predict_gemv_us,
    predict_stream_path,
    select_five_trials,
    sm75_occupancy,
)

RESULTS_JSON = PROJECT_DIR / "results.json"
REPORT_MD = PROJECT_DIR / "report.md"


def _spearman_rho(pred: list[float], actual: list[float]) -> float:
    """Exact Spearman rank correlation (no ties handling needed if unique, average-rank safe)."""
    def _ranks(vals: list[float]) -> np.ndarray:
        order = np.argsort(vals)
        ranks = np.empty(len(vals), dtype=np.float64)
        i = 0
        while i < len(vals):
            j = i
            while j + 1 < len(vals) and vals[order[j + 1]] == vals[order[i]]:
                j += 1
            avg = 0.5 * (i + j) + 1.0
            for t in range(i, j + 1):
                ranks[order[t]] = avg
            i = j + 1
        return ranks

    rp = _ranks(pred)
    ra = _ranks(actual)
    rp -= np.mean(rp)
    ra -= np.mean(ra)
    denom = float(np.sqrt(np.sum(rp ** 2) * np.sum(ra ** 2)))
    return float(np.sum(rp * ra) / denom) if denom > 1e-12 else 0.0


def _build_ptx_for_item(item: dict[str, Any], k_bytes: int) -> tuple[str, str, tuple[int, int, int], tuple[int, int, int]]:
    s = item["strategy"]
    m = item["m"]
    if s["kind"] == "fp32_naive":
        entry = "k_gemv_fp32_naive"
        ptx = gen_gemv_fp32_naive()
        blk = (s["rows_per_block"], 1, 1)
        grd = ((m + s["rows_per_block"] - 1) // s["rows_per_block"], 1, 1)
        return entry, ptx, grd, blk
    if s["kind"] == "dp4a_1tpr":
        entry = "k_gemv_dp4a_1tpr"
        ptx = gen_gemv_dp4a_1tpr()
        blk = (s["rows_per_block"], 1, 1)
        grd = ((m + s["rows_per_block"] - 1) // s["rows_per_block"], 1, 1)
        return entry, ptx, grd, blk
    entry, ptx = gen_gemv_dp4a_warp(
        k_bytes=k_bytes,
        rows_per_block=s["rows_per_block"],
        vec_bytes=s["vec_bytes"],
        use_shared_x=s["use_shared_x"],
        cache_op=s["cache_op"],
        unroll=s["unroll"],
        maxnreg=s.get("maxnreg"),
    )
    blk = (s["rows_per_block"] * 32, 1, 1)
    grd = ((m + s["rows_per_block"] - 1) // s["rows_per_block"], 1, 1)
    return entry, ptx, grd, blk


def _time_cpu_ref(m: int, k: int) -> dict[str, float]:
    rng = np.random.default_rng(123)
    w_i8 = rng.integers(-8, 8, size=(m, k), dtype=np.int8)
    x_i8 = rng.integers(-8, 8, size=(k,), dtype=np.int8)
    w_f32 = w_i8.astype(np.float32)
    x_f32 = x_i8.astype(np.float32)

    # NumPy int32 matvec (exact reference)
    _ = w_i8.astype(np.int32) @ x_i8.astype(np.int32)
    ts = []
    for _ in range(5):
        t0 = time.perf_counter_ns()
        _ = w_i8.astype(np.int32) @ x_i8.astype(np.int32)
        ts.append((time.perf_counter_ns() - t0) / 1000.0)
    np_i32_us = float(statistics.median(ts))

    # NumPy fp32
    _ = w_f32 @ x_f32
    ts = []
    for _ in range(5):
        t0 = time.perf_counter_ns()
        _ = w_f32 @ x_f32
        ts.append((time.perf_counter_ns() - t0) / 1000.0)
    np_f32_us = float(statistics.median(ts))

    # PyTorch CPU fp32
    tw = torch.from_numpy(w_f32)
    tx = torch.from_numpy(x_f32)
    _ = torch.mv(tw, tx)
    ts = []
    for _ in range(5):
        t0 = time.perf_counter_ns()
        _ = torch.mv(tw, tx)
        ts.append((time.perf_counter_ns() - t0) / 1000.0)
    torch_f32_us = float(statistics.median(ts))

    return {
        "numpy_i32_cast_us": round(np_i32_us, 1),
        "numpy_fp32_us": round(np_f32_us, 1),
        "torch_cpu_fp32_us": round(torch_f32_us, 1),
    }


def _run_gpu_bench_worker(payload: dict[str, Any]) -> dict[str, Any]:
    """Executed ONCE inside an isolated child process (single CUDA context for Benchmark A + B)."""
    ir = payload["ir"]
    m_a, k_a = payload["shape_a"]
    selected_a = payload["selected_a"]
    m_b, k_b = payload["shape_b"]
    best_b_item = payload["best_b_item"]

    check_headroom(req_ram_mib=96, req_vram_mib=128)
    therm0 = check_thermal(abort_c=55.0, resume_c=48.0)
    peak_temp = float(therm0["gpu_temp_c"])

    def _poll() -> None:
        nonlocal peak_temp
        t = float(check_thermal(abort_c=55.0, resume_c=48.0)["gpu_temp_c"])
        if t > peak_temp:
            peak_temp = t

    rng = np.random.default_rng(123)
    w_i8 = rng.integers(-8, 8, size=(m_a, k_a), dtype=np.int8)
    x_i8 = rng.integers(-8, 8, size=(k_a,), dtype=np.int8)
    ref_i32 = (w_i8.astype(np.int32) @ x_i8.astype(np.int32)).astype(np.int32)
    w_f32 = w_i8.astype(np.float32)
    x_f32 = x_i8.astype(np.float32)
    ref_f32 = (w_f32 @ x_f32).astype(np.float32)

    drv = CudaDriver()
    bench_a_results = []
    bench_b_results = []

    with drv.context(0):
        ev_s = drv.create_event()
        ev_e = drv.create_event()
        try:
            # Allocate Benchmark A buffers once
            d_wi8 = drv.alloc_device(w_i8.nbytes)
            d_xi8 = drv.alloc_device(x_i8.nbytes)
            d_yi32 = drv.alloc_device(m_a * 4)
            d_wf32 = drv.alloc_device(w_f32.nbytes)
            d_xf32 = drv.alloc_device(x_f32.nbytes)
            d_yf32 = drv.alloc_device(m_a * 4)
            drv.memcpy_h2d(d_wi8, w_i8.ctypes.data, w_i8.nbytes)
            drv.memcpy_h2d(d_xi8, x_i8.ctypes.data, x_i8.nbytes)
            drv.memcpy_h2d(d_wf32, w_f32.ctypes.data, w_f32.nbytes)
            drv.memcpy_h2d(d_xf32, x_f32.ctypes.data, x_f32.nbytes)
            drv.sync()

            try:
                for item in selected_a:
                    _poll()
                    it_copy = {**item, "m": m_a}
                    entry, ptx, grd, blk = _build_ptx_for_item(it_copy, k_a)
                    mod_info = drv.load_ptx(ptx, entry)
                    try:
                        is_fp32 = item["strategy"]["kind"] == "fp32_naive"
                        params = (
                            [
                                ctypes.c_uint64(d_wf32), ctypes.c_uint64(d_xf32), ctypes.c_uint64(d_yf32),
                                ctypes.c_uint32(m_a), ctypes.c_uint32(k_a),
                            ]
                            if is_fp32
                            else [
                                ctypes.c_uint64(d_wi8), ctypes.c_uint64(d_xi8), ctypes.c_uint64(d_yi32),
                                ctypes.c_uint32(m_a), ctypes.c_uint32(k_a // 4),
                            ]
                        )
                        # Correctness check
                        drv.launch(mod_info["func"], grd, blk, params)
                        drv.sync()
                        if is_fp32:
                            out = np.empty(m_a, dtype=np.float32)
                            drv.memcpy_d2h(out.ctypes.data, d_yf32, out.nbytes)
                            max_err = float(np.max(np.abs(out - ref_f32)))
                            ok = max_err < 1e-3
                        else:
                            out = np.empty(m_a, dtype=np.int32)
                            drv.memcpy_d2h(out.ctypes.data, d_yi32, out.nbytes)
                            max_err = int(np.max(np.abs(out - ref_i32)))
                            ok = max_err == 0

                        # Warmup + 40 timed runs (per-launch median via CUDA events)
                        for _ in range(5):
                            drv.launch(mod_info["func"], grd, blk, params)
                        drv.sync()
                        runs_us = []
                        for _ in range(40):
                            drv.record_event(ev_s)
                            drv.launch(mod_info["func"], grd, blk, params)
                            drv.record_event(ev_e)
                            drv.sync_event(ev_e)
                            runs_us.append(drv.elapsed_ms(ev_s, ev_e) * 1000.0)
                        med_us = float(statistics.median(runs_us))
                        p10_us = float(np.percentile(runs_us, 10))
                        p90_us = float(np.percentile(runs_us, 90))
                        pred_us = float(item["pred_us"])
                        err_pct = 100.0 * (pred_us - med_us) / max(1e-6, med_us)
                        actual_bw = float(item["b_ideal"]) / max(1e-6, med_us * 1000.0)
                        actual_occ = sm75_occupancy(
                            blk[0] // 32,
                            mod_info["num_regs"],
                            mod_info["shared_size_bytes"],
                            ir["limits"],
                        )
                        bench_a_results.append({
                            "trial_role": item["trial_role"],
                            "name": item["strategy"]["name"],
                            "kind": item["strategy"]["kind"],
                            "correct": ok,
                            "max_err": max_err,
                            "num_regs_actual": mod_info["num_regs"],
                            "local_spill_bytes": mod_info["local_size_bytes"],
                            "regs_est": item["strategy"]["regs_est"],
                            "shared_bytes_actual": mod_info["shared_size_bytes"],
                            "actual_occupancy_pct": actual_occ["occupancy_pct"],
                            "pred_us": round(pred_us, 2),
                            "actual_median_us": round(med_us, 2),
                            "actual_p10_us": round(p10_us, 2),
                            "actual_p90_us": round(p90_us, 2),
                            "err_pct": round(err_pct, 1),
                            "actual_eff_bw_gbs": round(actual_bw, 2),
                        })
                    finally:
                        drv.unload_module(mod_info["module"])
            finally:
                for ptr in (d_wi8, d_xi8, d_yi32, d_wf32, d_xf32, d_yf32):
                    drv.free_device(ptr)

            # --- Benchmark B: Full-path 4096x4096 INT8 (16 MiB) ---
            _poll()
            w_b = rng.integers(-4, 4, size=(m_b, k_b), dtype=np.int8)
            x_b = rng.integers(-4, 4, size=(k_b,), dtype=np.int8)
            ref_b = (w_b.astype(np.int32) @ x_b.astype(np.int32)).astype(np.int32)
            y_pg = np.empty(m_b, dtype=np.int32)

            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            GENERIC_READ, GENERIC_WRITE, CREATE_ALWAYS, OPEN_EXISTING = 0x80000000, 0x40000000, 2, 3
            FILE_FLAG_NO_BUFFERING, FILE_FLAG_WRITE_THROUGH = 0x20000000, 0x80000000
            k32.CreateFileW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]
            k32.CreateFileW.restype = ctypes.c_void_p
            k32.WriteFile.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p]
            k32.ReadFile.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p]
            k32.CloseHandle.argtypes = [ctypes.c_void_p]

            d_wb = drv.alloc_device(w_b.nbytes)
            d_xb = drv.alloc_device(x_b.nbytes)
            d_yb = drv.alloc_device(y_pg.nbytes)
            p_w_pin = drv.alloc_pinned(w_b.nbytes)
            p_x_pin = drv.alloc_pinned(x_b.nbytes)
            p_y_pin = drv.alloc_pinned(y_pg.nbytes)
            w_pin_arr = np.frombuffer((ctypes.c_uint8 * w_b.nbytes).from_address(p_w_pin.value), dtype=np.uint8)
            x_pin_arr = np.frombuffer((ctypes.c_uint8 * x_b.nbytes).from_address(p_x_pin.value), dtype=np.uint8)
            y_pin_arr = np.frombuffer((ctypes.c_int32 * m_b).from_address(p_y_pin.value), dtype=np.int32)
            x_pin_arr[:] = np.frombuffer(x_b.tobytes(), dtype=np.uint8)

            entry_b, ptx_b, grd_b, blk_b = _build_ptx_for_item({**best_b_item, "m": m_b}, k_b)
            mod_b = drv.load_ptx(ptx_b, entry_b)
            params_b = [
                ctypes.c_uint64(d_wb), ctypes.c_uint64(d_xb), ctypes.c_uint64(d_yb),
                ctypes.c_uint32(m_b), ctypes.c_uint32(k_b // 4),
            ]
            try:
                with temp_bench_file("weights_16m.bin", w_b.nbytes) as wf:
                    hw = k32.CreateFileW(str(wf), GENERIC_WRITE, 0, None, CREATE_ALWAYS, FILE_FLAG_NO_BUFFERING | FILE_FLAG_WRITE_THROUGH, None)
                    w_pin_arr[:] = np.frombuffer(w_b.tobytes(), dtype=np.uint8)
                    wr = ctypes.c_uint32(0)
                    k32.WriteFile(hw, p_w_pin, w_b.nbytes, ctypes.byref(wr), None)
                    k32.CloseHandle(hw)

                    # Warm GPU kernel once so JIT isn't billed
                    drv.memcpy_h2d(d_wb, p_w_pin, w_b.nbytes)
                    drv.memcpy_h2d(d_xb, p_x_pin, x_b.nbytes)
                    drv.launch(mod_b["func"], grd_b, blk_b, params_b)
                    drv.sync()

                    for mode in ("pageable", "pinned", "resident_warm"):
                        _poll()
                        if mode == "resident_warm":
                            t_nvme_us = 0.0
                            t0 = time.perf_counter_ns()
                            drv.memcpy_h2d(d_xb, p_x_pin, x_b.nbytes)
                            drv.sync()
                            t_h2d_us = (time.perf_counter_ns() - t0) / 1000.0
                        else:
                            # Direct NVMe read into target buffer (page-aligned pinned/copied)
                            hr = k32.CreateFileW(str(wf), GENERIC_READ, 0, None, OPEN_EXISTING, FILE_FLAG_NO_BUFFERING, None)
                            rd = ctypes.c_uint32(0)
                            t0 = time.perf_counter_ns()
                            k32.ReadFile(hr, p_w_pin, w_b.nbytes, ctypes.byref(rd), None)
                            k32.CloseHandle(hr)
                            t_nvme_us = (time.perf_counter_ns() - t0) / 1000.0
                            if mode == "pageable":
                                w_pg_arr = np.frombuffer(w_pin_arr, dtype=np.uint8).copy()
                                t0 = time.perf_counter_ns()
                                drv.memcpy_h2d(d_wb, w_pg_arr.ctypes.data, w_b.nbytes)
                                drv.memcpy_h2d(d_xb, x_b.ctypes.data, x_b.nbytes)
                                drv.sync()
                                t_h2d_us = (time.perf_counter_ns() - t0) / 1000.0
                            else:
                                t0 = time.perf_counter_ns()
                                drv.memcpy_h2d(d_wb, p_w_pin, w_b.nbytes)
                                drv.memcpy_h2d(d_xb, p_x_pin, x_b.nbytes)
                                drv.sync()
                                t_h2d_us = (time.perf_counter_ns() - t0) / 1000.0

                        drv.record_event(ev_s)
                        drv.launch(mod_b["func"], grd_b, blk_b, params_b)
                        drv.record_event(ev_e)
                        drv.sync_event(ev_e)
                        t_kern_us = drv.elapsed_ms(ev_s, ev_e) * 1000.0

                        t0 = time.perf_counter_ns()
                        if mode == "pageable":
                            drv.memcpy_d2h(y_pg.ctypes.data, d_yb, y_pg.nbytes)
                            ok_b = bool(np.array_equal(y_pg, ref_b))
                        else:
                            drv.memcpy_d2h(p_y_pin, d_yb, y_pg.nbytes)
                            ok_b = bool(np.array_equal(y_pin_arr, ref_b))
                        drv.sync()
                        t_d2h_us = (time.perf_counter_ns() - t0) / 1000.0

                        pred_b = predict_stream_path(m_b, k_b, ir, mode)
                        total_act = t_nvme_us + t_h2d_us + t_kern_us + t_d2h_us
                        bench_b_results.append({
                            "mode": mode,
                            "correct": ok_b,
                            "pred": pred_b,
                            "actual_nvme_us": round(t_nvme_us, 1),
                            "actual_h2d_us": round(t_h2d_us, 1),
                            "actual_kernel_us": round(t_kern_us, 1),
                            "actual_d2h_us": round(t_d2h_us, 1),
                            "actual_total_us": round(total_act, 1),
                            "total_err_pct": round(100.0 * (pred_b["pred_total_us"] - total_act) / max(1e-6, total_act), 1),
                        })
            finally:
                drv.unload_module(mod_b["module"])
                drv.free_pinned(p_w_pin)
                drv.free_pinned(p_x_pin)
                drv.free_pinned(p_y_pin)
                for ptr in (d_wb, d_xb, d_yb):
                    drv.free_device(ptr)
        finally:
            drv.destroy_event(ev_s)
            drv.destroy_event(ev_e)

    _poll()
    return {
        "peak_gpu_temp_c": peak_temp,
        "bench_a": bench_a_results,
        "bench_b": bench_b_results,
    }


def _write_report(ir: dict[str, Any], res: dict[str, Any]) -> None:
    a_rows = res["bench_a"]
    baseline = next(r for r in a_rows if r["trial_role"] == "baseline")
    best_a = min(a_rows, key=lambda r: r["actual_median_us"])
    cpu_ref = res["cpu_ref"]
    vram_bw = float(ir["cliffs"]["vram_bw_gbs"])
    audit = res["identifiability_audit"]
    cmp_ = ir["measured_compute"]
    dev = ir["device"]
    nv = ir["raw_sweeps"]["nvme"]
    cpu_raw = ir["raw_sweeps"]["cpu"]
    gpu_raw = ir["raw_sweeps"]["gpu"]

    bw_s = cpu_raw["bw_scaling"]
    slat = cmp_.get("serial_lat", {})
    lines = [
        "# HW-IR v3 Astronomical Full-System Atlas — Verification Report",
        "",
        "## 1. Online Spec vs. This Exact Machine",
        "| Metric | Online Spec | Real Measured | Verdict |",
        "| :--- | :--- | :--- | :---: |",
    ]
    for row in ir.get("online_vs_measured", []):
        lines.append(f"| **{row['metric']}** | `{row['online_spec']}` | **`{row['measured']}`** | `{row['verdict']}` |")

    lines.extend([
        "",
        "## 2. Universe / Galaxy / Star Measured Findings & Safety",
        f"- **Board / Power / Bridges:** `{dev['board']}` · `{dev['power_plan']}` · dGPU bridge **`pch_a0bc` (`{dev['pcie_active']}`, max `{dev['pcie_max']}`)** · NVMe **`{dev['nvme']}`** · iGPU `{dev['igpu']}`",
        f"- **CPU (`{dev['cpu']}`, `{dev['cores_threads']}`):** `{ir['cliffs']['cpu_cache_summary']}` · dTLB(4K): `{ir['cliffs']['tlb_4k_summary']}`",
        f"- **RAM (`{dev['ram_channels']}` `{dev['ram_part']}` DDR4-`{dev['ram_speed_mts']}`):** Read/Triad/NT-Triad `1T={bw_s['1T']['r']}/{bw_s['1T']['tr']}/{bw_s['1T']['nt_tr']}` · `4C={bw_s['4C']['r']}/{bw_s['4C']['tr']}/{bw_s['4C']['nt_tr']}` · `8T={bw_s['8T']['r']}/{bw_s['8T']['tr']}/{bw_s['8T']['nt_tr']}` GB/s",
        f"- **8×8 Coherence Range:** SMT `0↔1` = **`{cpu_raw['coherence_8x8'][0][1]} ns`**, cross-core L3 `0↔2/4/6` = `{cpu_raw['coherence_8x8'][0][2]}/{cpu_raw['coherence_8x8'][0][4]}/{cpu_raw['coherence_8x8'][0][6]} ns`",
        f"- **CPU ISA (`GOPS`):** AVX2 FP32 `1T/4T` = `{cmp_['cpu_isa_gops']['avx2_fp32_1t']}/{cmp_['cpu_isa_gops']['avx2_fp32_4t']}`, AVX-512 FP32 `1T/4T` = `{cmp_['cpu_isa_gops']['avx512_fp32_1t']}/{cmp_['cpu_isa_gops']['avx512_fp32_4t']}`, **AVX-512 VNNI `1T/4T` = `{cmp_['cpu_isa_gops']['avx512_vnni_1t']}/{cmp_['cpu_isa_gops']['avx512_vnni_4t']}`**",
        f"- **GPU (`{dev['gpu']}`, `{dev['arch']}`, `{dev['sms']}` SMs, `{dev['vram_free_wddm_mib']} MiB` free):** clk **`{cmp_['eff_clk_mhz']} MHz`**, FP32 `{cmp_['fp32_gflops']} GF`, FP16x2 `{cmp_['fp16x2_gflops']} GF` (**`{cmp_['fp16_to_fp32_ratio']}x`**), INT32 `{cmp_['int32_giops']} GI`, **TRUE Dual FP32+INT32 = `{cmp_['dual_issue_ratio']}x` (`{cmp_['dual_fp32_int32_gops']} GOP/s`)**, DP4A `{cmp_['dp4a_gmacs']} GMAC/s` (`{cmp_['dp4a_gops']} GOP/s`)",
        f"- **GPU Serial ALU/SFU Latencies:** " + " · ".join(f"`{k}`={v['cycles']}cyc ({v['ns']}ns)" for k, v in slat.items()),
        f"- **GPU Memory Ladder:** VRAM Read **`{vram_bw} GB/s`** (`{100.0 * vram_bw / dev['peak_vram_bw_gbs']:.1f}%` peak), Copy `{ir['cliffs']['vram_copy_bw_gbs']} GB/s`, L2 `{ir['cliffs']['l2g_bw_gbs']} GB/s`; `L1g={ir['cliffs']['l1g_ns']}ns`, `L2g={ir['cliffs']['l2g_ns']}ns`, `VRAM={ir['cliffs']['vram_ns']}ns`, `Const={gpu_raw['memory']['const_cache_cycles']}cyc`, `SHFL={gpu_raw['memory']['shfl_bfly_cycles']}cyc`",
        f"- **TRUE Shared Bank Conflicts:** " + " · ".join(f"`{k}`={v['cycles']}cyc ({v['ns']}ns)" for k, v in ir.get("bank_conflict_curve", {}).items()),
        f"- **CTA `bar.sync 0`:** " + " · ".join(f"`{k}`={v['cycles']}cyc" for k, v in ir.get("bar_sync_curve", {}).items()),
        f"- **Coalescing Stride (`.cg`):** " + " · ".join(f"`{k}`={v['cycles']}cyc ({v['slowdown_x']}x)" for k, v in ir.get("coalesce_stride_curve", {}).items()),
        f"- **NVMe (`{dev['nvme']}`):** `4K={nv['chunk_read_gbs']['4k']}/64K={nv['chunk_read_gbs']['64k']}/128K={nv['chunk_read_gbs']['128k']}/1M={nv['chunk_read_gbs']['1024k']} GB/s`, cached `{nv['cached_read_gbs']} GB/s`, 4K Q1T1 `{nv['rand4k_q1t1_median_us']} us` (`{nv['rand4k_q1t1_iops']} IOPS`)",
        f"- **Cross-Bus Contention:** " + " · ".join(f"`{c['path_a']}+{c['path_b']}` = **`{c['slowdown_x']}x`** ({c['solo_us']}→{c['concurrent_us']}us)" for c in ir.get("contention_matrix", [])),
        f"- **Safety:** Hard cap `55°C` GPU (resume `48°C`); peak **profile `{ir['safety_envelope']['gpu_temp_peak_seen_c']}°C` / bench `{res['peak_gpu_temp_c']}°C`**; CPU temp: `{ir['safety_envelope']['cpu_temp_c']}`; Ledger: `{json.dumps(res['ledger_counts'])}`",
        "",
        "## 3. Benchmark A — Single-Token LLM Decode (`2048×2048` INT8 DP4A GEMV, 5 Trials)",
        f"- **CPU Reference:** NumPy int32-cast `{cpu_ref['numpy_i32_cast_us']} us`, NumPy FP32 `{cpu_ref['numpy_fp32_us']} us`, PyTorch CPU FP32 `{cpu_ref['torch_cpu_fp32_us']} us`",
        f"- **Best GPU Winner:** `{best_a['name']}` @ **`{best_a['actual_median_us']} us`** (**`{baseline['actual_median_us'] / best_a['actual_median_us']:.1f}x`** vs naive PTX, **`{cpu_ref['numpy_i32_cast_us'] / best_a['actual_median_us']:.1f}x`** vs NumPy int32, **`{cpu_ref['torch_cpu_fp32_us'] / best_a['actual_median_us']:.1f}x`** vs PyTorch CPU FP32)",
        f"- **Prediction Accuracy (v3 LSU+loop+MIO):** MAPE **`{res['bench_a_mape_pct']}%`**, Spearman $\\rho$ = **`{res['bench_a_spearman_rho']}`**",
        "",
        "| Role | Strategy | OK | Err | Regs (est/act/spillB) | Occ % | Pred (us) | Actual Med (us) | p10–p90 | Pred Err % | Eff GB/s (% measured VRAM) |",
        "| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    ])
    for r in a_rows:
        lines.append(
            f"| `{r['trial_role']}` | `{r['name']}` | {'PASS' if r['correct'] else 'FAIL'} | {r['max_err']} | "
            f"{r['regs_est']}/{r['num_regs_actual']}/{r.get('local_spill_bytes', 0)} | {r['actual_occupancy_pct']} | {r['pred_us']} | "
            f"**{r['actual_median_us']}** | {r['actual_p10_us']}–{r['actual_p90_us']} | {r['err_pct']:+}% | "
            f"{r['actual_eff_bw_gbs']} ({100.0 * r['actual_eff_bw_gbs'] / max(1.0, vram_bw):.1f}%) |"
        )

    lines.extend([
        "",
        "## 4. Mathematical Validation Proof (D-Optimality & $N=5$ Identifiability)",
        f"- **Design Matrix:** `n={audit['n_trials']}`, `p={audit['n_params']}`, `df={audit['df']}`, `rank={audit['rank']}`, $\\kappa(X)$=`{audit['condition_number']}`, `VIF={audit['vifs']}`, `leverages={audit['leverages']}`",
        f"- **Max D-Opt Gain $\\Delta\\log\\det(X^T X)$:** `{audit.get('max_d_opt_gain')}` (threshold `{audit.get('d_opt_threshold')}`)",
        f"- **Conclusion:** {audit['reason']}",
        f"- **Exact $N=5$ Spearman Caveat:** {audit['spearman_n5_note']}",
        "",
        "## 5. Benchmark B — Full-Path Cost-Graph Validation (`4096×4096` INT8 = `16 MiB`)",
        "| Mode | OK | NVMe Pred/Act (us) | H2D Pred/Act (us) | Kernel Pred/Act (us) | D2H Pred/Act (us) | Total Pred/Act (us) | Err % |",
        "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    ])
    for b in res["bench_b"]:
        p = b["pred"]
        lines.append(
            f"| `{b['mode']}` | {'PASS' if b['correct'] else 'FAIL'} | "
            f"{p['pred_nvme_us']}/{b['actual_nvme_us']} | {p['pred_h2d_us']}/{b['actual_h2d_us']} | "
            f"{p['pred_kernel_us']}/{b['actual_kernel_us']} | {p['pred_d2h_us']}/{b['actual_d2h_us']} | "
            f"{p['pred_total_us']}/**{b['actual_total_us']}** | {b['total_err_pct']:+}% |"
        )
    REPORT_MD.write_text("\n".join(lines) + "\n", encoding="utf-8")


def main() -> None:
    ir = json.loads(HW_IR_JSON.read_text(encoding="utf-8"))
    ledger = ComponentLedger()

    m_a, k_a = 2048, 2048
    cands_a = enumerate_candidates(k_a)
    preds_a = [predict_gemv_us(s, m_a, k_a, ir) for s in cands_a]
    selected_a = select_five_trials(preds_a)
    audit = identifiability_audit(selected_a, preds_a)

    m_b, k_b = 4096, 4096
    cands_b = [predict_gemv_us(s, m_b, k_b, ir) for s in enumerate_candidates(k_b) if s.kind == "dp4a_warp"]
    best_b_item = min(cands_b, key=lambda p: p["pred_us"])

    print("[1/2] CPU reference baseline (numpy/torch)...")
    cpu_ref = _time_cpu_ref(m_a, k_a)

    print("[2/2] GPU_BENCH single isolated batched session (5 trials + Benchmark B)...")
    ledger.acquire("GPU_BENCH", "Single batched Benchmark A (5 trials) + Benchmark B (3 full-path modes)")
    gpu_res = run_isolated(
        "benchmarks",
        "_run_gpu_bench_worker",
        {
            "ir": ir,
            "shape_a": [m_a, k_a],
            "selected_a": selected_a,
            "shape_b": [m_b, k_b],
            "best_b_item": best_b_item,
        },
        batch_key="GPU_BENCH",
        timeout_s=15.0,
    )

    preds_vec = [r["pred_us"] for r in gpu_res["bench_a"]]
    acts_vec = [r["actual_median_us"] for r in gpu_res["bench_a"]]
    mape = float(np.mean([abs(r["err_pct"]) for r in gpu_res["bench_a"]]))
    rho = _spearman_rho(preds_vec, acts_vec)

    full = {
        "cpu_ref": cpu_ref,
        "identifiability_audit": audit,
        "peak_gpu_temp_c": gpu_res["peak_gpu_temp_c"],
        "bench_a": gpu_res["bench_a"],
        "bench_a_mape_pct": round(mape, 1),
        "bench_a_spearman_rho": round(rho, 3),
        "bench_b": gpu_res["bench_b"],
        "ledger_counts": ledger.snapshot()["counts"],
    }
    RESULTS_JSON.write_text(json.dumps(full, indent=2), encoding="utf-8")
    _write_report(ir, full)
    print(f"DONE | peak GPU temp={gpu_res['peak_gpu_temp_c']}C | MAPE={mape:.1f}% | rho={rho:.3f}")
    print("Report written to", REPORT_MD)


if __name__ == "__main__":
    main()
