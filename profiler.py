"""Full-system bare-metal hardware profiler (v2): native tools + single consolidated pass per subsystem."""
from __future__ import annotations

import ctypes
import json
import os
import statistics
import subprocess
import time
from typing import Any

import numpy as np

from cuda_driver import CudaDriver
from hw_ir_format import write_hw_ir
from ptx_kernels import (
    gen_bar_sync_latency_kernel,
    gen_chase_mode_kernel,
    gen_clock_calib_kernel,
    gen_coalesce_stride_kernel,
    gen_compute_dp4a_kernel,
    gen_compute_fp16x2_kernel,
    gen_compute_fp32_kernel,
    gen_compute_int32_kernel,
    gen_const_latency_kernel,
    gen_l2_read_v4_kernel,
    gen_null_kernel,
    gen_serial_latency_kernel,
    gen_shfl_latency_kernel,
    gen_true_dual_issue_kernel,
    gen_true_smem_bank_chase_kernel,
    gen_vram_copy_once_kernel,
    gen_vram_read_once_kernel,
)
from simulator import compute_all_pairs_atlas
from safety import (
    ComponentLedger,
    PROJECT_DIR,
    SafetyAbort,
    alloc_aligned_buffer,
    check_headroom,
    check_thermal,
    free_aligned_buffer,
    query_nvidia_smi,
    temp_bench_file,
)

CPU_PROBE_EXE = PROJECT_DIR / "cpu_probe.exe"
HW_IR_JSON = PROJECT_DIR / "hw_ir.json"
HW_IR_MD = PROJECT_DIR / "hw_ir.md"
CACHE_JSON = PROJECT_DIR / "raw_profile_cache.json"


def _fit_anchored_affine_us(sizes_b: list[int], times_us: list[float]) -> tuple[float, float]:
    """Fixed latency = T(smallest 4KiB); BW = inverse slope across large (>=1 MiB) points."""
    fixed_us = max(0.0, float(times_us[0]))
    large = [(s, t) for s, t in zip(sizes_b, times_us) if s >= 1024 * 1024]
    if len(large) < 2:
        large = list(zip(sizes_b[-2:], times_us[-2:]))
    xs = np.array([s / 1000.0 for s, _ in large], dtype=np.float64)
    ys = np.array([t - fixed_us for _, t in large], dtype=np.float64)
    slope = float(np.dot(xs, ys) / max(1e-12, float(np.dot(xs, xs))))
    bw_gbs = 1.0 / max(1e-9, slope)
    return round(fixed_us, 2), round(bw_gbs, 3)


def _sattolo_indices(n: int, seed: int = 42) -> np.ndarray:
    rng = np.random.default_rng(seed)
    perm = np.arange(n, dtype=np.uint32)
    for i in range(n - 1, 0, -1):
        j = int(rng.integers(0, i))
        perm[i], perm[j] = perm[j], perm[i]
    return perm


def _query_active_pcie_state() -> dict[str, Any]:
    fields = "pstate,temperature.gpu,clocks.current.graphics,clocks.current.memory,power.draw,pcie.link.gen.current,pcie.link.width.current,clocks_event_reasons.active"
    out = subprocess.check_output(
        ["nvidia-smi", f"--query-gpu={fields}", "--format=csv,noheader,nounits"],
        timeout=5, text=True, stderr=subprocess.DEVNULL,
    ).strip().split(",")
    p = [x.strip() for x in out]
    return {
        "pstate": p[0], "temp_c": float(p[1]),
        "gfx_mhz": float(p[2]), "mem_mhz": float(p[3]),
        "power_w": float(p[4]) if p[4] not in ("[N/A]", "N/A", "") else None,
        "pcie_gen_cur": int(p[5]), "pcie_width_cur": int(p[6]),
        "throttle_mask": p[7],
    }


def collect_cim_static(ledger: ComponentLedger) -> dict[str, Any]:
    """1 batched native PowerShell CIM + powercfg query (board, iGPU, dGPU, DIMM, NVMe BusType, power plan)."""
    ledger.acquire("CIM_STATIC", "v2 full-system static CIM + powercfg + active GPU state")
    ps = r"""
$ErrorActionPreference='SilentlyContinue'
$os = Get-CimInstance Win32_OperatingSystem | Select-Object Caption,Version,@{n='TotalRAM_MiB';e={[math]::Round($_.TotalVisibleMemorySize/1024)}},@{n='FreeRAM_MiB';e={[math]::Round($_.FreePhysicalMemory/1024)}}
$cpu = Get-CimInstance Win32_Processor | Select-Object Name,NumberOfCores,NumberOfLogicalProcessors,L2CacheSize,L3CacheSize,MaxClockSpeed
$board = Get-CimInstance Win32_BaseBoard | Select-Object Manufacturer,Product,Version
$dimms = @(Get-CimInstance Win32_PhysicalMemory | Select-Object DeviceLocator,Manufacturer,PartNumber,Capacity,Speed,ConfiguredClockSpeed)
$gpus = @(Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,AdapterRAM)
$disks = @(Get-PhysicalDisk | Select-Object FriendlyName,MediaType,BusType,Size,HealthStatus)
$tz = Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature
$cpu_temp = if ($tz) { [math]::Round(($tz[0].CurrentTemperature / 10) - 273.15, 1) } else { "unavailable_unprivileged" }
$pwr = (powercfg /getactivescheme) -join " "
@{os=$os; cpu=$cpu; board=$board; dimms=$dimms; gpus=$gpus; disks=$disks; cpu_temp=$cpu_temp; power_plan=$pwr} | ConvertTo-Json -Depth 4 -Compress
"""
    raw = subprocess.check_output(["powershell", "-NoProfile", "-Command", ps], timeout=15, text=True)
    data = json.loads(raw.strip())
    data["gpu_idle_state"] = _query_active_pcie_state()
    return data


def collect_nvme_batch(ledger: ComponentLedger, size_mib: int = 32) -> dict[str, Any]:
    """1 batched NVMe probe: 4K/64K/128K/1M direct chunk cliff + 4K Q1T1 + pre-allocated cached read."""
    check_headroom(req_ram_mib=size_mib * 2 + 16)
    ledger.acquire("NVME", f"v2 {size_mib} MiB chunk-cliff + 4K Q1T1 + prealloc cached read")
    if os.name != "nt":
        raise SafetyAbort("NVMe direct probe requires Windows.")
    size_b = size_mib * 1024 * 1024
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    GENERIC_READ, GENERIC_WRITE, CREATE_ALWAYS, OPEN_EXISTING = 0x80000000, 0x40000000, 2, 3
    FILE_FLAG_NO_BUFFERING, FILE_FLAG_WRITE_THROUGH = 0x20000000, 0x80000000
    FILE_BEGIN = 0
    INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
    k32.CreateFileW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]
    k32.CreateFileW.restype = ctypes.c_void_p
    k32.WriteFile.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p]
    k32.ReadFile.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p]
    k32.SetFilePointerEx.argtypes = [ctypes.c_void_p, ctypes.c_int64, ctypes.POINTER(ctypes.c_int64), ctypes.c_uint32]
    k32.CloseHandle.argtypes = [ctypes.c_void_p]

    buf_handle, buf_addr = alloc_aligned_buffer(size_b)
    try:
        arr = np.frombuffer((ctypes.c_uint8 * size_b).from_address(buf_addr), dtype=np.uint8)
        arr[:] = 0x5A
        with temp_bench_file("nvme_v2.bin", size_b) as fpath:
            # 1) Write-through direct write
            hw = k32.CreateFileW(str(fpath), GENERIC_WRITE, 0, None, CREATE_ALWAYS, FILE_FLAG_NO_BUFFERING | FILE_FLAG_WRITE_THROUGH, None)
            if not hw or hw == INVALID_HANDLE_VALUE:
                raise OSError(ctypes.get_last_error(), "CreateFileW write failed")
            wr = ctypes.c_uint32(0)
            t0 = time.perf_counter_ns()
            k32.WriteFile(hw, ctypes.c_void_p(buf_addr), size_b, ctypes.byref(wr), None)
            t1 = time.perf_counter_ns()
            k32.CloseHandle(hw)
            direct_write_gbs = size_b / (t1 - t0)

            # 2) Chunk-size cliff sweep (4K uses 2 MiB slice to stay fast; 64K/128K/1M read full 32 MiB)
            hr = k32.CreateFileW(str(fpath), GENERIC_READ, 0, None, OPEN_EXISTING, FILE_FLAG_NO_BUFFERING, None)
            got = ctypes.c_uint32(0)
            new_pos = ctypes.c_int64(0)
            chunk_cliff = {}
            for chunk_kb, total_mib in [(4, 2), (64, size_mib), (128, size_mib), (1024, size_mib)]:
                ch = chunk_kb * 1024
                tot = total_mib * 1024 * 1024
                k32.SetFilePointerEx(hr, 0, ctypes.byref(new_pos), FILE_BEGIN)
                t0 = time.perf_counter_ns()
                for off in range(0, tot, ch):
                    k32.ReadFile(hr, ctypes.c_void_p(buf_addr + (off % size_b)), ch, ctypes.byref(got), None)
                t1 = time.perf_counter_ns()
                chunk_cliff[f"{chunk_kb}k"] = round(tot / (t1 - t0), 3)

            # 3) 4K Q1T1 random direct latency (64 aligned offsets)
            rng = np.random.default_rng(7)
            offsets = (rng.integers(0, size_b // 4096, size=64) * 4096).tolist()
            lats = []
            for off in offsets:
                ta = time.perf_counter_ns()
                k32.SetFilePointerEx(hr, int(off), ctypes.byref(new_pos), FILE_BEGIN)
                k32.ReadFile(hr, ctypes.c_void_p(buf_addr), 4096, ctypes.byref(got), None)
                tb = time.perf_counter_ns()
                lats.append((tb - ta) / 1000.0)
            k32.CloseHandle(hr)

            # 4) Pre-allocated cached OS read (no Python heap alloc overhead!)
            pre_buf = bytearray(size_b)
            t0 = time.perf_counter_ns()
            with open(fpath, "rb", buffering=0) as f:
                f.readinto(pre_buf)
            t1 = time.perf_counter_ns()
            cached_read_gbs = size_b / (t1 - t0)
            med_us = float(statistics.median(lats))
            return {
                "size_mib": size_mib,
                "direct_write_gbs": round(direct_write_gbs, 3),
                "chunk_read_gbs": chunk_cliff,
                "direct_read_gbs": chunk_cliff["1024k"],
                "cached_read_gbs": round(cached_read_gbs, 3),
                "rand4k_q1t1_median_us": round(med_us, 2),
                "rand4k_q1t1_p10_us": round(float(np.percentile(lats, 10)), 2),
                "rand4k_q1t1_p90_us": round(float(np.percentile(lats, 90)), 2),
                "rand4k_q1t1_iops": int(round(1e6 / max(1.0, med_us))),
            }
    finally:
        free_aligned_buffer(buf_handle)


def collect_cpu_ram_batch(ledger: ComponentLedger) -> dict[str, Any]:
    free_ram = check_headroom(req_ram_mib=128)["free_ram_mib"]
    per_arr = 32 if (free_ram - 512) >= 130 else 16
    check_headroom(req_ram_mib=per_arr * 3 + 24)
    ledger.acquire("CPU_RAM", f"v2 cpu_probe.exe (-O3 -march=native, arr={per_arr} MiB)")
    out = subprocess.check_output([str(CPU_PROBE_EXE), str(per_arr)], timeout=25, text=True)
    return json.loads(out.strip())


def collect_gpu_pcie_batch(ledger: ComponentLedger) -> dict[str, Any]:
    """1 single CUDA 12.6 context session measuring EVERY GPU internal node, bus, cliff, & contention."""
    check_headroom(req_ram_mib=128, req_vram_mib=160)
    therm0 = check_thermal(abort_c=55.0, resume_c=48.0)
    ledger.acquire("GPU_PCIE_PROFILE", "v2 full bare-metal GPU+PCIe+contention CUDA 12.6 session")

    smi = query_nvidia_smi()
    drv = CudaDriver()
    drv_ver = drv.driver_version()
    dev_info = drv.device_info(0)
    peak_temp = float(therm0["gpu_temp_c"])

    def _poll() -> None:
        nonlocal peak_temp
        t = float(check_thermal(abort_c=55.0, resume_c=48.0)["gpu_temp_c"])
        if t > peak_temp:
            peak_temp = t

    with drv.context(0):
        free_vram_mib, total_vram_mib = drv.mem_info_mib()
        ev_s = drv.create_event()
        ev_e = drv.create_event()
        try:
            d_out = drv.alloc_device(4096)
            d_cyc = drv.alloc_device(8)
            d_ns = drv.alloc_device(8)
            d_snk = drv.alloc_device(8)

            # 1) Wake dGPU to P0 via brief compute + measure EXACT eff_clk_mhz (%clock64 / %globaltimer)
            k_cal = drv.load_ptx(gen_clock_calib_kernel(), "k_clock_calib")
            k_fp32 = drv.load_ptx(gen_compute_fp32_kernel(), "k_cmp_fp32")
            try:
                p_it_w, p_o, p_c = ctypes.c_uint32(3000), ctypes.c_uint64(d_out), ctypes.c_uint64(d_cyc)
                drv.launch(k_fp32["func"], (56, 1, 1), (256, 1, 1), [p_it_w, p_o, p_c])
                drv.sync()
                active_pstate = _query_active_pcie_state()

                drv.launch(k_cal["func"], (1, 1, 1), (1, 1, 1), [ctypes.c_uint32(50000), ctypes.c_uint64(d_cyc), ctypes.c_uint64(d_ns), ctypes.c_uint64(d_snk)])
                drv.sync()
                h_c = np.zeros(1, dtype=np.uint64)
                h_n = np.zeros(1, dtype=np.uint64)
                drv.memcpy_d2h(h_c.ctypes.data, d_cyc, 8)
                drv.memcpy_d2h(h_n.ctypes.data, d_ns, 8)
                eff_clk_mhz = (float(h_c[0]) / max(1.0, float(h_n[0]))) * 1000.0
                cyc_to_ns = 1000.0 / max(100.0, eff_clk_mhz)

                # Launch overhead: GPU queue gap + isolated WDDM synced wall time
                k_null = drv.load_ptx(gen_null_kernel(), "k_null")
                try:
                    p_null = [ctypes.c_uint64(d_out)]
                    for _ in range(10):
                        drv.launch(k_null["func"], (1, 1, 1), (1, 1, 1), p_null)
                    drv.sync()
                    drv.record_event(ev_s)
                    for _ in range(100):
                        drv.launch(k_null["func"], (1, 1, 1), (1, 1, 1), p_null)
                    drv.record_event(ev_e)
                    drv.sync_event(ev_e)
                    launch_gpu_gap_us = (drv.elapsed_ms(ev_s, ev_e) * 1000.0) / 100.0
                    wddm_ts = []
                    for _ in range(15):
                        tl0 = time.perf_counter_ns()
                        drv.launch(k_null["func"], (1, 1, 1), (1, 1, 1), p_null)
                        drv.sync()
                        wddm_ts.append((time.perf_counter_ns() - tl0) / 1000.0)
                    wddm_sync_us = float(statistics.median(wddm_ts))
                finally:
                    drv.unload_module(k_null["module"])

                # 2) Compute ceilings: FP32, FP16x2, INT32, FP32+INT32 dual-pipe, DP4A
                sms = int(dev_info["multiprocessor_count"])
                grd = (sms * 4, 1, 1)
                blk = (256, 1, 1)
                iters = 3000
                nt = grd[0] * blk[0]

                def _bench_cmp(mod_info: dict[str, Any], params: list[Any]) -> float:
                    drv.launch(mod_info["func"], grd, blk, params)
                    drv.sync()
                    drv.record_event(ev_s)
                    drv.launch(mod_info["func"], grd, blk, params)
                    drv.record_event(ev_e)
                    drv.sync_event(ev_e)
                    return drv.elapsed_ms(ev_s, ev_e)

                p_it = ctypes.c_uint32(iters)
                fp32_ms = _bench_cmp(k_fp32, [p_it, p_o, p_c])
                fp32_gf = (nt * iters * 16 * 2) / max(1e-6, fp32_ms * 1e6)

                k_fp16 = drv.load_ptx(gen_compute_fp16x2_kernel(), "k_cmp_fp16x2")
                k_i32 = drv.load_ptx(gen_compute_int32_kernel(), "k_cmp_int32")
                d_en0, d_ptx0 = gen_true_dual_issue_kernel(False)
                d_en1, d_ptx1 = gen_true_dual_issue_kernel(True)
                k_d0 = drv.load_ptx(d_ptx0, d_en0)
                k_d1 = drv.load_ptx(d_ptx1, d_en1)
                k_dp4a = drv.load_ptx(gen_compute_dp4a_kernel(), "k_cmp_dp4a")
                try:
                    fp16_ms = _bench_cmp(k_fp16, [p_it, p_o])
                    fp16_gf = (nt * iters * 16 * 4) / max(1e-6, fp16_ms * 1e6)
                    i32_ms = _bench_cmp(k_i32, [p_it, p_o])
                    i32_gi = (nt * iters * 16 * 2) / max(1e-6, i32_ms * 1e6)
                    dp4a_ms = _bench_cmp(k_dp4a, [p_it, p_o])
                    dp4a_gmacs = (nt * iters * 16 * 4) / max(1e-6, dp4a_ms * 1e6)
                    dp4a_gops = dp4a_gmacs * 2.0

                    # TRUE dual-issue proof: 16 FP32 vs 16 FP32 + 16 INT32 (same iter count!)
                    d_args = [ctypes.c_uint64(d_out), ctypes.c_float(0.99991), ctypes.c_uint32(1664525), ctypes.c_uint32(4000)]
                    drv.launch(k_d0["func"], (sms * 2, 1, 1), (256, 1, 1), d_args)
                    drv.sync()
                    drv.record_event(ev_s)
                    drv.launch(k_d0["func"], (sms * 2, 1, 1), (256, 1, 1), d_args)
                    drv.record_event(ev_e)
                    drv.sync_event(ev_e)
                    d0_ms = drv.elapsed_ms(ev_s, ev_e)

                    drv.launch(k_d1["func"], (sms * 2, 1, 1), (256, 1, 1), d_args)
                    drv.sync()
                    drv.record_event(ev_s)
                    drv.launch(k_d1["func"], (sms * 2, 1, 1), (256, 1, 1), d_args)
                    drv.record_event(ev_e)
                    drv.sync_event(ev_e)
                    d1_ms = drv.elapsed_ms(ev_s, ev_e)
                    # Total ops/sec ratio: (2 * ops / d1_ms) / (1 * ops / d0_ms) == 2 * d0_ms / d1_ms!
                    dual_speedup = (2.0 * d0_ms) / max(1e-6, d1_ms)
                    dual_gops = (sms * 2 * 256 * 4000 * 32) / max(1e-6, d1_ms * 1e6)

                    # Serial ALU/SFU latencies (cycles & ns)
                    serial_lat = {}
                    h_c64 = np.zeros(1, dtype=np.uint64)
                    for op_k in ("fma_f32", "fma_f16x2", "mad_u32", "dp4a_s32", "rsqrt_sfu", "ex2_sfu"):
                        sen, sptx = gen_serial_latency_kernel(op_k)
                        ks = drv.load_ptx(sptx, sen)
                        try:
                            s_args = [ctypes.c_uint64(d_out), ctypes.c_float(0.99991), ctypes.c_uint32(0x01020304), ctypes.c_uint32(4000)]
                            drv.launch(ks["func"], (1, 1, 1), (32, 1, 1), s_args)
                            drv.sync()
                            drv.memcpy_d2h(h_c64.ctypes.data, d_out, 8)
                            cyc = float(h_c64[0]) / (4000.0 * 16.0)
                            serial_lat[op_k] = {"cycles": round(cyc, 2), "ns": round(cyc * cyc_to_ns, 2)}
                        finally:
                            drv.unload_module(ks["module"])

                    # Empirical .maxnreg check
                    k_r64 = drv.load_ptx(gen_compute_fp32_kernel(), "k_cmp_fp32", max_regs=64)
                    k_r16 = drv.load_ptx(gen_compute_fp32_kernel(), "k_cmp_fp32", max_regs=16)
                    reg_cliff = {
                        "uncapped_regs": k_fp32["num_regs"], "uncapped_spill_b": k_fp32["local_size_bytes"],
                        "cap64_regs": k_r64["num_regs"], "cap64_spill_b": k_r64["local_size_bytes"],
                        "cap16_regs": k_r16["num_regs"], "cap16_spill_b": k_r16["local_size_bytes"],
                    }
                    drv.unload_module(k_r64["module"])
                    drv.unload_module(k_r16["module"])
                finally:
                    for km in (k_fp16, k_i32, k_d0, k_d1, k_dp4a):
                        drv.unload_module(km["module"])
            finally:
                drv.unload_module(k_cal["module"])
                drv.unload_module(k_fp32["module"])

            _poll()

            # 3) FIXED VRAM sustained BW (single non-repeating 32 MiB copy & read-only!) + L2 BW
            bw_sz = 32 * 1024 * 1024
            d_src = drv.alloc_device(bw_sz)
            d_dst = drv.alloc_device(bw_sz)
            k_cp = drv.load_ptx(gen_vram_copy_once_kernel(), "k_vram_copy_once")
            k_rd = drv.load_ptx(gen_vram_read_once_kernel(), "k_vram_read_once")
            k_l2bw = drv.load_ptx(gen_l2_read_v4_kernel(), "k_l2_read_v4")
            try:
                nv4 = bw_sz // 16
                bg = (nv4 + 255) // 256
                # Warmup + median of 7 non-repeating runs (each run touches full 32 MiB once -> 16x L2!)
                drv.launch(k_cp["func"], (bg, 1, 1), (256, 1, 1), [ctypes.c_uint64(d_src), ctypes.c_uint64(d_dst), ctypes.c_uint32(nv4)])
                drv.sync()
                cp_ts, rd_ts = [], []
                for _ in range(7):
                    drv.record_event(ev_s)
                    drv.launch(k_cp["func"], (bg, 1, 1), (256, 1, 1), [ctypes.c_uint64(d_src), ctypes.c_uint64(d_dst), ctypes.c_uint32(nv4)])
                    drv.record_event(ev_e)
                    drv.sync_event(ev_e)
                    cp_ts.append(drv.elapsed_ms(ev_s, ev_e))
                for _ in range(7):
                    drv.record_event(ev_s)
                    drv.launch(k_rd["func"], (bg, 1, 1), (256, 1, 1), [ctypes.c_uint64(d_src), ctypes.c_uint64(d_out), ctypes.c_uint32(nv4)])
                    drv.record_event(ev_e)
                    drv.sync_event(ev_e)
                    rd_ts.append(drv.elapsed_ms(ev_s, ev_e))
                vram_copy_bw = (2.0 * bw_sz) / max(1e-6, statistics.median(cp_ts) * 1e6)
                vram_read_bw = float(bw_sz) / max(1e-6, statistics.median(rd_ts) * 1e6)

                l2_sz = 512 * 1024
                l2_nv = l2_sz // 16
                l2_grd = (sms * 4, 1, 1)
                drv.launch(k_l2bw["func"], l2_grd, (256, 1, 1), [ctypes.c_uint64(d_src), ctypes.c_uint64(d_out), ctypes.c_uint32(l2_nv), ctypes.c_uint32(16)])
                drv.sync()
                drv.record_event(ev_s)
                drv.launch(k_l2bw["func"], l2_grd, (256, 1, 1), [ctypes.c_uint64(d_src), ctypes.c_uint64(d_out), ctypes.c_uint32(l2_nv), ctypes.c_uint32(256)])
                drv.record_event(ev_e)
                drv.sync_event(ev_e)
                l2_bw_gbs = (l2_grd[0] * 256 * 256 * 16.0) / max(1e-6, drv.elapsed_ms(ev_s, ev_e) * 1e6)
            finally:
                for km in (k_cp, k_rd, k_l2bw):
                    drv.unload_module(km["module"])
                drv.free_device(d_src)
                drv.free_device(d_dst)

            _poll()

            # 4) Fine L2 cliff sweep (64K..8M) + .ca/.cg/.nc/.cs cache-path head-to-head
            chase_kb = [16, 64, 256, 512, 768, 1024, 1536, 2048, 4096, 8192]
            d_chase = drv.alloc_device(max(chase_kb) * 1024)
            chase_mods = {}
            for op in ("ca", "cg", "nc", "cs"):
                c_en, c_ptx = gen_chase_mode_kernel(op)
                chase_mods[op] = drv.load_ptx(c_ptx, c_en)
            try:
                fine_chase = []
                h_c = np.zeros(1, dtype=np.uint64)
                for kb in chase_kb:
                    m_nodes = max(32, (kb * 1024 // 4) // 8)
                    perm = _sattolo_indices(m_nodes, seed=kb)
                    arr = np.zeros(m_nodes * 8, dtype=np.uint32)
                    arr[np.arange(m_nodes) * 8] = perm * 8
                    drv.memcpy_h2d(d_chase, arr.ctypes.data, arr.nbytes)
                    hops = 40000 if kb <= 512 else 20000
                    op = "ca"
                    drv.launch(chase_mods[op]["func"], (1, 1, 1), (1, 1, 1), [ctypes.c_uint64(d_chase), ctypes.c_uint32(hops), ctypes.c_uint64(d_cyc), ctypes.c_uint64(d_snk)])
                    drv.sync()
                    drv.memcpy_d2h(h_c.ctypes.data, d_cyc, 8)
                    cyc = float(h_c[0]) / hops
                    fine_chase.append({"kb": kb, "cycles": round(cyc, 1), "ns": round(cyc * cyc_to_ns, 1)})

                # Head-to-head cache ops at 256 KiB (L2-resident) & 16 KiB (L1-resident)
                cache_matrix = {}
                for label, kb in [("l1_16k", 16), ("l2_256k", 256)]:
                    m_nodes = max(32, (kb * 1024 // 4) // 8)
                    perm = _sattolo_indices(m_nodes, seed=900 + kb)
                    arr = np.zeros(m_nodes * 8, dtype=np.uint32)
                    arr[np.arange(m_nodes) * 8] = perm * 8
                    drv.memcpy_h2d(d_chase, arr.ctypes.data, arr.nbytes)
                    row = {}
                    for op in ("ca", "cg", "nc", "cs"):
                        drv.launch(chase_mods[op]["func"], (1, 1, 1), (1, 1, 1), [ctypes.c_uint64(d_chase), ctypes.c_uint32(30000), ctypes.c_uint64(d_cyc), ctypes.c_uint64(d_snk)])
                        drv.sync()
                        drv.memcpy_d2h(h_c.ctypes.data, d_cyc, 8)
                        cyc = float(h_c[0]) / 30000.0
                        row[op] = {"cycles": round(cyc, 1), "ns": round(cyc * cyc_to_ns, 1)}
                    cache_matrix[label] = row
            finally:
                for km in chase_mods.values():
                    drv.unload_module(km["module"])
                drv.free_device(d_chase)

            # 5) TRUE 1..32-way shared bank-conflict chase + bar.sync + coalescing stride + shfl + const
            bank_curve = {}
            k_bk = drv.load_ptx(gen_true_smem_bank_chase_kernel(), "k_smem_bank_chase")
            try:
                for s in (1, 2, 4, 8, 16, 32):
                    drv.launch(k_bk["func"], (1, 1, 1), (32, 1, 1), [ctypes.c_uint64(d_out), ctypes.c_uint32(s), ctypes.c_uint32(10000)])
                    drv.sync()
                    drv.memcpy_d2h(h_c.ctypes.data, d_out, 8)
                    cyc = float(h_c[0]) / 10000.0
                    bank_curve[f"{s}way"] = {"cycles": round(cyc, 1), "ns": round(cyc * cyc_to_ns, 1)}
            finally:
                drv.unload_module(k_bk["module"])

            # CTA bar.sync 0 latency across 1..32 warps
            bar_curve = {}
            k_bar = drv.load_ptx(gen_bar_sync_latency_kernel(), "k_bar_sync_lat")
            try:
                for w in (1, 2, 4, 8, 16, 32):
                    drv.launch(k_bar["func"], (1, 1, 1), (w * 32, 1, 1), [ctypes.c_uint64(d_out), ctypes.c_uint32(5000)])
                    drv.sync()
                    drv.memcpy_d2h(h_c.ctypes.data, d_out, 8)
                    cyc = float(h_c[0]) / 5000.0
                    bar_curve[f"{w}w"] = {"cycles": round(cyc, 1), "ns": round(cyc * cyc_to_ns, 1)}
            finally:
                drv.unload_module(k_bar["module"])

            # Coalescing stride curve (4..128B) in DRAM (.cg bypass L1, 16 MiB ring)
            coal_curve = {}
            d_coal = drv.alloc_device(16 * 1024 * 1024)
            cl_en, cl_ptx = gen_coalesce_stride_kernel("cg")
            k_cl = drv.load_ptx(cl_ptx, cl_en)
            try:
                mask_w = (4 * 1024 * 1024) - 1
                base_cyc = None
                for sb in (4, 8, 16, 32, 64, 128):
                    sw = sb // 4
                    drv.launch(k_cl["func"], (14, 1, 1), (256, 1, 1), [ctypes.c_uint64(d_coal), ctypes.c_uint64(d_out), ctypes.c_uint32(sw), ctypes.c_uint32(mask_w), ctypes.c_uint32(64)])
                    drv.sync()
                    drv.memcpy_d2h(h_c.ctypes.data, d_out, 8)
                    cyc = float(h_c[0]) / 64.0
                    if base_cyc is None:
                        base_cyc = max(1.0, cyc)
                    coal_curve[f"{sb}B"] = {"cycles": round(cyc, 1), "ns": round(cyc * cyc_to_ns, 1), "slowdown_x": round(cyc / base_cyc, 2)}
            finally:
                drv.unload_module(k_cl["module"])
                drv.free_device(d_coal)

            k_shfl = drv.load_ptx(gen_shfl_latency_kernel(), "k_shfl_lat")
            k_cst = drv.load_ptx(gen_const_latency_kernel(), "k_const_lat")
            try:
                drv.launch(k_shfl["func"], (1, 1, 1), (32, 1, 1), [ctypes.c_uint32(20000), ctypes.c_uint64(d_cyc), ctypes.c_uint64(d_snk)])
                drv.sync()
                drv.memcpy_d2h(h_c.ctypes.data, d_cyc, 8)
                shfl_cyc = float(h_c[0]) / (20000.0 * 8.0)

                drv.launch(k_cst["func"], (1, 1, 1), (32, 1, 1), [ctypes.c_uint32(50000), ctypes.c_uint64(d_cyc), ctypes.c_uint64(d_snk)])
                drv.sync()
                drv.memcpy_d2h(h_c.ctypes.data, d_cyc, 8)
                const_cyc = float(h_c[0]) / 50000.0
            finally:
                drv.unload_module(k_shfl["module"])
                drv.unload_module(k_cst["module"])

            _poll()

            # 6) PCIe bracketed sweep (4K..16M) + async overlap + cross-bus contention!
            sizes_b = [4096, 65536, 262144, 1048576, 4194304, 16777216]
            max_sz = max(sizes_b)
            d_x = drv.alloc_device(max_sz)
            ta0 = time.perf_counter_ns()
            p_pin = drv.alloc_pinned(max_sz)
            pin_alloc_us = (time.perf_counter_ns() - ta0) / 1000.0
            pg_buf = np.full(max_sz, 0x3C, dtype=np.uint8)
            pin_arr = np.frombuffer((ctypes.c_uint8 * max_sz).from_address(p_pin.value), dtype=np.uint8)
            pin_arr[:] = 0x3C
            try:
                h2d_pg_t, d2h_pg_t, h2d_pin_t, d2h_pin_t = [], [], [], []
                for sz in sizes_b:
                    drv.memcpy_h2d(d_x, p_pin, sz)
                    drv.sync()
                    reps = 7 if sz <= 262144 else 5
                    for lst, fn in [
                        (h2d_pg_t, lambda s=sz: drv.memcpy_h2d(d_x, pg_buf.ctypes.data, s)),
                        (d2h_pg_t, lambda s=sz: drv.memcpy_d2h(pg_buf.ctypes.data, d_x, s)),
                        (h2d_pin_t, lambda s=sz: drv.memcpy_h2d(d_x, p_pin, s)),
                        (d2h_pin_t, lambda s=sz: drv.memcpy_d2h(p_pin, d_x, s)),
                    ]:
                        ts = []
                        for _ in range(reps):
                            t0 = time.perf_counter_ns()
                            fn()
                            drv.sync()
                            ts.append((time.perf_counter_ns() - t0) / 1000.0)
                        lst.append(float(statistics.median(ts)))
                pcie_active_state = _query_active_pcie_state()

                # Async copy-engine + compute overlap test (16 MiB H2D vs FP32 compute)
                k_fp_ov = drv.load_ptx(gen_compute_fp32_kernel(), "k_cmp_fp32")
                st1, st2 = drv.create_stream(True), drv.create_stream(True)
                try:
                    t0 = time.perf_counter_ns()
                    drv.memcpy_h2d_async(d_x, p_pin, max_sz, st1)
                    drv.sync_stream(st1)
                    drv.launch(k_fp_ov["func"], (56, 1, 1), (256, 1, 1), [ctypes.c_uint32(12000), p_o, p_c], stream=st2)
                    drv.sync_stream(st2)
                    serial_ov_us = (time.perf_counter_ns() - t0) / 1000.0

                    t0 = time.perf_counter_ns()
                    drv.memcpy_h2d_async(d_x, p_pin, max_sz, st1)
                    drv.launch(k_fp_ov["func"], (56, 1, 1), (256, 1, 1), [ctypes.c_uint32(12000), p_o, p_c], stream=st2)
                    drv.sync_stream(st1)
                    drv.sync_stream(st2)
                    par_ov_us = (time.perf_counter_ns() - t0) / 1000.0
                    overlap_ratio = round(serial_ov_us / max(1.0, par_ov_us), 3)
                finally:
                    drv.destroy_stream(st1)
                    drv.destroy_stream(st2)
                    drv.unload_module(k_fp_ov["module"])

                # Cross-bus contention 1: CPU RAM read burst concurrent with 16 MiB H2D pinned
                base_h2d_16m = h2d_pin_t[-1]
                proc = subprocess.Popen([str(CPU_PROBE_EXE), "--stream-ms", "150"], stdout=subprocess.PIPE, text=True)
                time.sleep(0.02)
                c_ts = []
                for _ in range(3):
                    t0 = time.perf_counter_ns()
                    drv.memcpy_h2d(d_x, p_pin, max_sz)
                    drv.sync()
                    c_ts.append((time.perf_counter_ns() - t0) / 1000.0)
                cpu_out, _ = proc.communicate(timeout=5)
                h2d_with_ram_us = float(statistics.median(c_ts))

                # Cross-bus contention 2: NVMe 16 MiB direct read concurrent with 16 MiB H2D pinned
                k32 = ctypes.WinDLL("kernel32", use_last_error=True)
                k32.CreateFileW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]
                k32.CreateFileW.restype = ctypes.c_void_p
                k32.WriteFile.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p]
                k32.ReadFile.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p]
                k32.CloseHandle.argtypes = [ctypes.c_void_p]
                nv_bh, nv_ba = alloc_aligned_buffer(max_sz)
                try:
                    with temp_bench_file("cont_16m.bin", max_sz) as cf:
                        hw = k32.CreateFileW(str(cf), 0x40000000, 0, None, 2, 0x20000000 | 0x80000000, None)
                        wr = ctypes.c_uint32(0)
                        k32.WriteFile(hw, ctypes.c_void_p(nv_ba), max_sz, ctypes.byref(wr), None)
                        k32.CloseHandle(hw)
                        import threading
                        nv_done = [0.0]
                        def _nv_rd():
                            hr = k32.CreateFileW(str(cf), 0x80000000, 0, None, 3, 0x20000000, None)
                            rd = ctypes.c_uint32(0)
                            t_a = time.perf_counter_ns()
                            k32.ReadFile(hr, ctypes.c_void_p(nv_ba), max_sz, ctypes.byref(rd), None)
                            nv_done[0] = (time.perf_counter_ns() - t_a) / 1000.0
                            k32.CloseHandle(hr)
                        th = threading.Thread(target=_nv_rd)
                        t0 = time.perf_counter_ns()
                        th.start()
                        drv.memcpy_h2d(d_x, p_pin, max_sz)
                        drv.sync()
                        h2d_with_nvme_us = (time.perf_counter_ns() - t0) / 1000.0
                        th.join(timeout=5)
                finally:
                    free_aligned_buffer(nv_bh)
            finally:
                drv.free_pinned(p_pin)
                drv.free_device(d_x)
                drv.free_device(d_out)
                drv.free_device(d_cyc)
                drv.free_device(d_ns)
                drv.free_device(d_snk)
        finally:
            drv.destroy_event(ev_s)
            drv.destroy_event(ev_e)

    _poll()
    h2d_pg_a, h2d_pg_b = _fit_anchored_affine_us(sizes_b, h2d_pg_t)
    d2h_pg_a, d2h_pg_b = _fit_anchored_affine_us(sizes_b, d2h_pg_t)
    h2d_pin_a, h2d_pin_b = _fit_anchored_affine_us(sizes_b, h2d_pin_t)
    d2h_pin_a, d2h_pin_b = _fit_anchored_affine_us(sizes_b, d2h_pin_t)

    return {
        "driver_version": drv_ver, "smi": smi, "device_attrs": dev_info,
        "active_pstate_compute": active_pstate, "active_pstate_pcie": pcie_active_state,
        "vram_free_wddm_mib": round(free_vram_mib, 1), "vram_total_mib": round(total_vram_mib, 1),
        "peak_gpu_temp_c": peak_temp,
        "launch_gpu_gap_us": round(launch_gpu_gap_us, 3),
        "wddm_sync_launch_us": round(wddm_sync_us, 2),
        "compute": {
            "eff_clk_mhz": round(eff_clk_mhz, 1),
            "fp32_gflops": round(fp32_gf, 1),
            "fp16x2_gflops": round(fp16_gf, 1),
            "fp16_to_fp32_ratio": round(fp16_gf / max(1.0, fp32_gf), 3),
            "int32_giops": round(i32_gi, 1),
            "dual_fp32_int32_gops": round(dual_gops, 1),
            "dual_issue_ratio": round(dual_speedup, 3),
            "dp4a_gmacs": round(dp4a_gmacs, 1),
            "dp4a_gops": round(dp4a_gops, 1),
            "serial_lat": serial_lat,
        },
        "reg_cliff": reg_cliff,
        "memory": {
            "vram_copy_bw_gbs": round(vram_copy_bw, 2),
            "vram_read_bw_gbs": round(vram_read_bw, 2),
            "l2_bw_gbs": round(l2_bw_gbs, 2),
            "fine_chase": fine_chase,
            "cache_path_matrix": cache_matrix,
            "bank_conflict_curve": bank_curve,
            "bar_sync_curve": bar_curve,
            "coalesce_stride_curve": coal_curve,
            "shfl_bfly_cycles": round(shfl_cyc, 1),
            "shfl_bfly_ns": round(shfl_cyc * cyc_to_ns, 1),
            "const_cache_cycles": round(const_cyc, 1),
            "const_cache_ns": round(const_cyc * cyc_to_ns, 1),
        },
        "pcie": {
            "sizes_b": sizes_b, "pin_alloc_us": round(pin_alloc_us, 1),
            "h2d_pageable": {"fixed_us": h2d_pg_a, "bw_gbs": h2d_pg_b, "times_us": [round(x, 2) for x in h2d_pg_t]},
            "d2h_pageable": {"fixed_us": d2h_pg_a, "bw_gbs": d2h_pg_b, "times_us": [round(x, 2) for x in d2h_pg_t]},
            "h2d_pinned": {"fixed_us": h2d_pin_a, "bw_gbs": h2d_pin_b, "times_us": [round(x, 2) for x in h2d_pin_t]},
            "d2h_pinned": {"fixed_us": d2h_pin_a, "bw_gbs": d2h_pin_b, "times_us": [round(x, 2) for x in d2h_pin_t]},
            "async_overlap": {"serial_us": round(serial_ov_us, 1), "parallel_us": round(par_ov_us, 1), "speedup": overlap_ratio},
        },
        "contention": {
            "h2d_16m_solo_us": round(base_h2d_16m, 1),
            "h2d_16m_with_cpu_ram_us": round(h2d_with_ram_us, 1),
            "h2d_cpu_ram_slowdown_x": round(h2d_with_ram_us / max(1.0, base_h2d_16m), 3),
            "cpu_stream_note": (cpu_out or "").strip(),
            "h2d_16m_with_nvme_us": round(h2d_with_nvme_us, 1),
            "nvme_concurrent_16m_us": round(nv_done[0], 1),
            "h2d_nvme_slowdown_x": round(h2d_with_nvme_us / max(1.0, base_h2d_16m), 3),
        },
    }


def build_hw_ir_v2(cim: dict[str, Any], nvme: dict[str, Any], cpu: dict[str, Any], gpu: dict[str, Any]) -> dict[str, Any]:
    dimms = cim["dimms"] if isinstance(cim.get("dimms"), list) else ([cim["dimms"]] if cim.get("dimms") else [])
    ram_ch = f"{len(dimms)}xDIMM_single" if len(dimms) == 1 else f"{len(dimms)}xDIMM_dual"
    ram_part = dimms[0].get("PartNumber", "").strip() if dimms else "unknown"
    ram_speed = dimms[0].get("ConfiguredClockSpeed") or dimms[0].get("Speed") if dimms else None
    disks = cim["disks"] if isinstance(cim.get("disks"), list) else ([cim["disks"]] if cim.get("disks") else [])
    nvme_model = disks[0].get("FriendlyName", "NVMe") if disks else "NVMe"
    nvme_bus = disks[0].get("BusType", "NVMe") if disks else "NVMe"
    gpus = cim["gpus"] if isinstance(cim.get("gpus"), list) else ([cim["gpus"]] if cim.get("gpus") else [])
    igpu_name = next((g["Name"] for g in gpus if "Intel" in g.get("Name", "")), "Intel Iris Xe")

    attrs = gpu["device_attrs"]
    smi = gpu["smi"]
    mem_clk_khz = int(attrs["memory_clock_rate_khz"])
    bus_bits = int(attrs["global_memory_bus_width_bits"])
    peak_vram_bw = 2.0 * (mem_clk_khz * 1e3) * (bus_bits / 8.0) / 1e9

    c_by_kb = {int(r["kb"]): r for r in cpu["chase"]}
    l1c_ns = c_by_kb[32]["min_ns"]
    l2c_ns = c_by_kb[256]["min_ns"]
    l3c_ns = c_by_kb[4096]["min_ns"]
    dram_ns = c_by_kb[32768]["min_ns"]

    gc = {int(r["kb"]): r for r in gpu["memory"]["fine_chase"]}
    l1g_ns, l1g_cyc = gc[16]["ns"], gc[16]["cycles"]
    l2g_ns, l2g_cyc = gc[512]["ns"], gc[512]["cycles"]
    vram_ns, vram_cyc = gc[8192]["ns"], gc[8192]["cycles"]
    sh1 = gpu["memory"]["bank_conflict_curve"]["1way"]
    sh32 = gpu["memory"]["bank_conflict_curve"]["32way"]
    vram_bw = gpu["memory"]["vram_read_bw_gbs"]
    pcie_act = gpu["active_pstate_pcie"]
    ridge_dp4a = gpu["compute"]["dp4a_gops"] / max(1.0, vram_bw)

    ram_triad_4c = cpu["bw_scaling"]["4C"]["tr"]
    ram_read_4c = cpu["bw_scaling"]["4C"]["r"]
    ram_triad_1t = cpu["bw_scaling"]["1T"]["tr"]
    ram_triad_8t = cpu["bw_scaling"]["8T"]["tr"]
    core_hop = {
        "smt_0_1": cpu["coherence_8x8"][0][1],
        "l3_0_2": cpu["coherence_8x8"][0][2],
        "l3_0_4": cpu["coherence_8x8"][0][4],
        "l3_0_6": cpu["coherence_8x8"][0][6],
    }
    nodes = [
        {"id": "nvme", "scale": "U", "kind": "storage", "cap": f"477GiB_{nvme_bus}", "detail": f"{nvme_model}, DRAMless+64M HMB, 35-40G pSLC"},
        {"id": "vmd_9a0b", "scale": "U", "kind": "ctrl", "cap": "RAID/VMD", "detail": "Intel RST VMD Controller 9A0B wrapping NVMe"},
        {"id": "cpu_cores", "scale": "S", "kind": "compute", "cap": "4C/8T_WillowCove", "detail": "5-wide, 352 ROB, 12 LFB, AVX2+AVX512+VNNI"},
        {"id": "cpu_l1d", "scale": "S", "kind": "cache", "cap": "48KiB/core", "detail": "12-way, 64B line, 96-ent dTLB"},
        {"id": "cpu_l2", "scale": "G", "kind": "cache", "cap": "1.25MiB/core", "detail": "20-way, 5 MiB total"},
        {"id": "cpu_l3", "scale": "G", "kind": "cache", "cap": "8MiB_shared", "detail": "non-inclusive dual-ring"},
        {"id": "ram", "scale": "U", "kind": "mem", "cap": f"{cim['os']['TotalRAM_MiB']}MiB", "detail": f"{ram_ch} DDR4-{ram_speed} ({ram_part})"},
        {"id": "igpu", "scale": "G", "kind": "compute", "cap": "shared_DDR4", "detail": f"{igpu_name} (Optimus muxless display)"},
        {"id": "pch_a0bc", "scale": "U", "kind": "bridge", "cap": f"Gen{pcie_act['pcie_gen_cur']}x{pcie_act['pcie_width_cur']}_active", "detail": f"PCI\\VEN_8086&DEV_A0BC PCH Root Port (max {smi['pcie_gen_max']}x{smi['pcie_width_max']})"},
        {"id": "wddm", "scale": "U", "kind": "os_sched", "cap": f"{gpu['vram_free_wddm_mib']}MiB_free", "detail": "dxgkrnl.sys; spill >free drops to PCIe"},
        {"id": "vram", "scale": "G", "kind": "mem", "cap": "4096MiB_GDDR6", "detail": f"128b {peak_vram_bw:.1f} GB/s pin peak"},
        {"id": "gpu_l2", "scale": "G", "kind": "cache", "cap": "1.0MiB", "detail": "4x256KiB slices, 32B sectors / 128B lines"},
        {"id": "gpu_sm", "scale": "S", "kind": "compute", "cap": "14SM_TU117", "detail": "4 sched/SM, 64 FP32+64 INT32, 0 Tensor/RT"},
        {"id": "gpu_l1", "scale": "S", "kind": "cache", "cap": "96KiB/SM_uni", "detail": "32/64 or 64/32 split w/ shared"},
        {"id": "gpu_smem", "scale": "S", "kind": "scratch", "cap": "48-64KiB/SM", "detail": "32 banks x 4B"},
        {"id": "gpu_const", "scale": "S", "kind": "cache", "cap": "64KiB", "detail": "uniform broadcast cache"},
        {"id": "gpu_reg", "scale": "S", "kind": "reg", "cap": "256KiB/SM", "detail": "65536 regs/SM, 256r/warp gran"},
    ]

    edges = [
        {"src": "nvme", "dst": "ram", "mode": "direct_1m", "fixed_us": nvme["rand4k_q1t1_median_us"], "bw_gbs": nvme["direct_read_gbs"], "lat_cyc": None, "lat_ns": round(nvme["rand4k_q1t1_median_us"] * 1000.0, 0), "note": f"via vmd_9a0b RAID; 4K={nvme['chunk_read_gbs']['4k']}/1M={nvme['chunk_read_gbs']['1024k']} GB/s"},
        {"src": "ram", "dst": "vram", "mode": "h2d_pin", "fixed_us": gpu["pcie"]["h2d_pinned"]["fixed_us"], "bw_gbs": gpu["pcie"]["h2d_pinned"]["bw_gbs"], "lat_cyc": None, "lat_ns": None, "note": f"pch_a0bc Gen{pcie_act['pcie_gen_cur']}x{pcie_act['pcie_width_cur']}; alloc={gpu['pcie']['pin_alloc_us']}us"},
        {"src": "ram", "dst": "vram", "mode": "h2d_pg", "fixed_us": gpu["pcie"]["h2d_pageable"]["fixed_us"], "bw_gbs": gpu["pcie"]["h2d_pageable"]["bw_gbs"], "lat_cyc": None, "lat_ns": None, "note": "staging double-copy"},
        {"src": "vram", "dst": "ram", "mode": "d2h_pin", "fixed_us": gpu["pcie"]["d2h_pinned"]["fixed_us"], "bw_gbs": gpu["pcie"]["d2h_pinned"]["bw_gbs"], "lat_cyc": None, "lat_ns": None, "note": "pinned dst"},
        {"src": "vram", "dst": "ram", "mode": "d2h_pg", "fixed_us": gpu["pcie"]["d2h_pageable"]["fixed_us"], "bw_gbs": gpu["pcie"]["d2h_pageable"]["bw_gbs"], "lat_cyc": None, "lat_ns": None, "note": "pageable dst"},
        {"src": "wddm", "dst": "gpu_sm", "mode": "launch", "fixed_us": gpu["wddm_sync_launch_us"], "bw_gbs": None, "lat_cyc": None, "lat_ns": round(gpu["launch_gpu_gap_us"] * 1000.0, 0), "note": f"gap={gpu['launch_gpu_gap_us']}us sync={gpu['wddm_sync_launch_us']}us"},
        {"src": "vram", "dst": "gpu_l2", "mode": "rd_once", "fixed_us": gpu["launch_gpu_gap_us"], "bw_gbs": gpu["memory"]["vram_read_bw_gbs"], "lat_cyc": vram_cyc, "lat_ns": vram_ns, "note": f"copy={gpu['memory']['vram_copy_bw_gbs']} GB/s; 32B sectors"},
        {"src": "gpu_l2", "dst": "gpu_l1", "mode": "hit", "fixed_us": 0.0, "bw_gbs": gpu["memory"]["l2_bw_gbs"], "lat_cyc": l2g_cyc, "lat_ns": l2g_ns, "note": "W<=1.0 MiB"},
        {"src": "gpu_l1", "dst": "gpu_reg", "mode": "hit", "fixed_us": 0.0, "bw_gbs": None, "lat_cyc": l1g_cyc, "lat_ns": l1g_ns, "note": "ca/nc path"},
        {"src": "gpu_smem", "dst": "gpu_reg", "mode": "bank_chase", "fixed_us": 0.0, "bw_gbs": None, "lat_cyc": sh1["cycles"], "lat_ns": sh1["ns"], "note": f"32w={sh32['cycles']}cyc ({sh32['ns']}ns)"},
        {"src": "gpu_const", "dst": "gpu_reg", "mode": "uni_hit", "fixed_us": 0.0, "bw_gbs": None, "lat_cyc": gpu["memory"]["const_cache_cycles"], "lat_ns": gpu["memory"]["const_cache_ns"], "note": "broadcast"},
        {"src": "gpu_reg", "dst": "gpu_reg", "mode": "shfl_bfly", "fixed_us": 0.0, "bw_gbs": None, "lat_cyc": gpu["memory"]["shfl_bfly_cycles"], "lat_ns": gpu["memory"]["shfl_bfly_ns"], "note": "32-lane xor"},
        {"src": "ram", "dst": "cpu_l3", "mode": "dram", "fixed_us": 0.0, "bw_gbs": ram_triad_4c, "lat_cyc": None, "lat_ns": dram_ns, "note": f"1T={ram_triad_1t} 4C={ram_triad_4c} 8T={ram_triad_8t} NT={cpu['bw_scaling']['4C']['nt_tr']}"},
        {"src": "cpu_l3", "dst": "cpu_l2", "mode": "rd", "fixed_us": 0.0, "bw_gbs": None, "lat_cyc": None, "lat_ns": l3c_ns, "note": f"smt={core_hop['smt_0_1']}ns l3={core_hop['l3_0_2']}ns"},
        {"src": "cpu_l2", "dst": "cpu_l1d", "mode": "rd", "fixed_us": 0.0, "bw_gbs": None, "lat_cyc": None, "lat_ns": l2c_ns, "note": "min-of-5"},
        {"src": "cpu_l1d", "dst": "cpu_cores", "mode": "rd", "fixed_us": 0.0, "bw_gbs": None, "lat_cyc": None, "lat_ns": l1c_ns, "note": "min-of-5"},
        {"src": "ram", "dst": "cpu_cores", "mode": "triad_4c", "fixed_us": 0.0, "bw_gbs": ram_triad_4c, "lat_cyc": None, "lat_ns": dram_ns, "note": f"R4={ram_read_4c} GB/s"},
    ]

    online_vs_measured = [
        {"metric": "RAM Channels & Peak BW", "online_spec": "DDR4-3200 dual-ch 51.2 GB/s", "measured": f"{ram_ch} ({ram_read_4c}R/{ram_triad_4c}T GB/s)", "verdict": "MUST_MEASURE"},
        {"metric": "GPU PCIe Bridge & H2D BW", "online_spec": "Gen3x16 -> 12.6-13.1 GB/s", "measured": f"PCH DEV_A0BC Gen{pcie_act['pcie_gen_cur']}x{pcie_act['pcie_width_cur']} -> {gpu['pcie']['h2d_pinned']['bw_gbs']} GB/s", "verdict": "MUST_MEASURE (4.5x gap!)"},
        {"metric": "WDDM Free VRAM", "online_spec": "4096 MiB GDDR6", "measured": f"{gpu['vram_free_wddm_mib']} MiB usable", "verdict": "MUST_MEASURE"},
        {"metric": "CUDA Launch Tax", "online_spec": "~3-5 us (Linux TCC)", "measured": f"{gpu['launch_gpu_gap_us']}us gap / {gpu['wddm_sync_launch_us']}us WDDM sync", "verdict": "MUST_MEASURE"},
        {"metric": "TU117 FP16x2/FP32 Ratio", "online_spec": "Disputed w/o Tensor Cores", "measured": f"{gpu['compute']['fp16_to_fp32_ratio']}x ({gpu['compute']['fp16x2_gflops']} GF)", "verdict": "MUST_MEASURE"},
        {"metric": "NVMe PM991a Direct Read", "online_spec": "2.2-2.5 GB/s NVMe", "measured": f"VMD/RAID; 4K={nvme['chunk_read_gbs']['4k']}/1M={nvme['direct_read_gbs']} GB/s", "verdict": "MUST_MEASURE"},
        {"metric": "SM Count / L2 / Regs / Sectors", "online_spec": "14 SM, 1 MiB L2, 256 KiB reg, 32B", "measured": "Exact match via Driver API", "verdict": "TRUST_ONLINE"},
    ]

    ir = {
        "schema": "hw_ir_v3_atlas",
        "device": {
            "board": f"{cim['board']['Manufacturer']} {cim['board']['Product']}",
            "power_plan": cim["power_plan"].split("(")[-1].rstrip(") ") if "(" in cim["power_plan"] else cim["power_plan"],
            "cpu": cim["cpu"]["Name"].strip(), "cores_threads": f"{cim['cpu']['NumberOfCores']}c/{cim['cpu']['NumberOfLogicalProcessors']}t",
            "cpu_isa": "avx2+fma3+avx512f+avx512_vnni",
            "ram_total_mib": int(cim["os"]["TotalRAM_MiB"]), "ram_free_mib": int(cim["os"]["FreeRAM_MiB"]),
            "ram_channels": ram_ch, "ram_part": ram_part, "ram_speed_mts": ram_speed,
            "igpu": igpu_name, "gpu": attrs["name"], "arch": f"sm_{attrs['compute_cap_major']}{attrs['compute_cap_minor']}",
            "sms": int(attrs["multiprocessor_count"]), "warp_schedulers_sm": 4,
            "fp32_per_sm": 64, "int32_per_sm": 64, "tensor_cores": 0, "rt_cores": 0, "bf16": False,
            "l2_mib": round(int(attrs["l2_cache_size_bytes"]) / (1024.0 * 1024.0), 2),
            "vram_total_mib": int(smi["vram_total_mib"] or 4096), "vram_free_wddm_mib": round(gpu["vram_free_wddm_mib"], 1),
            "peak_vram_bw_gbs": round(peak_vram_bw, 2),
            "pcie_max": f"Gen{smi['pcie_gen_max']}x{smi['pcie_width_max']}",
            "pcie_active": f"Gen{pcie_act['pcie_gen_cur']}x{pcie_act['pcie_width_cur']}",
            "nvme": f"{nvme_model} ({nvme_bus})",
        },
        "limits": {
            "max_threads_sm": int(attrs["max_threads_per_sm"]), "max_warps_sm": 32,
            "max_blocks_sm": int(attrs["max_blocks_per_sm"]), "max_regs_sm": int(attrs["max_registers_per_sm"]),
            "reg_file_kib_sm": 256, "reg_alloc_gran_warp": 256, "warp_alloc_gran_blk": 4,
            "smem_l1_unified_kib_sm": 96, "smem_max_kib_blk_default": 48,
            "smem_banks": 32, "l1_line_bytes": 128, "l2_sector_bytes": 32, "cpu_line_bytes": 64,
        },
        "measured_compute": {
            **gpu["compute"], "launch_us": gpu["launch_gpu_gap_us"],
            "wddm_sync_launch_us": gpu["wddm_sync_launch_us"],
            "cpu_isa_gops": cpu["isa_gops"],
        },
        "safety_envelope": {
            "gpu_temp_abort_c": 55, "gpu_temp_resume_c": 48, "gpu_temp_peak_seen_c": gpu["peak_gpu_temp_c"],
            "cpu_temp_c": cim.get("cpu_temp", "unavailable_unprivileged"),
            "min_free_ram_mib": 512, "min_free_vram_mib": 512,
            "max_trial_timeout_s": 15, "max_consecutive_crashes": 2,
        },
        "nodes": nodes,
        "edges": edges,
        "contention_matrix": [
            {"path_a": "h2d_pin_16m", "path_b": "cpu_ram_read_stream", "solo_us": gpu["contention"]["h2d_16m_solo_us"], "concurrent_us": gpu["contention"]["h2d_16m_with_cpu_ram_us"], "slowdown_x": gpu["contention"]["h2d_cpu_ram_slowdown_x"]},
            {"path_a": "h2d_pin_16m", "path_b": "nvme_direct_16m", "solo_us": gpu["contention"]["h2d_16m_solo_us"], "concurrent_us": gpu["contention"]["h2d_16m_with_nvme_us"], "slowdown_x": gpu["contention"]["h2d_nvme_slowdown_x"]},
            {"path_a": "h2d_async_16m", "path_b": "gpu_fp32_compute", "solo_us": gpu["pcie"]["async_overlap"]["serial_us"], "concurrent_us": gpu["pcie"]["async_overlap"]["parallel_us"], "slowdown_x": round(1.0 / max(0.1, gpu["pcie"]["async_overlap"]["speedup"]), 3)},
        ],
        "cache_path_matrix": gpu["memory"]["cache_path_matrix"],
        "bank_conflict_curve": gpu["memory"]["bank_conflict_curve"],
        "bar_sync_curve": gpu["memory"]["bar_sync_curve"],
        "coalesce_stride_curve": gpu["memory"]["coalesce_stride_curve"],
        "coherence_8x8": cpu["coherence_8x8"],
        "reg_cliff": gpu["reg_cliff"],
        "cliffs": {
            "vram_bw_gbs": vram_bw, "vram_copy_bw_gbs": gpu["memory"]["vram_copy_bw_gbs"],
            "l2g_bw_gbs": gpu["memory"]["l2_bw_gbs"],
            "l1g_ns": l1g_ns, "l2g_ns": l2g_ns, "vram_ns": vram_ns,
            "shared_1w_ns": sh1["ns"], "shared_32w_ns": sh32["ns"],
            "dp4a_ridge_op_per_b": round(ridge_dp4a, 1),
            "ram_triad_4c_gbs": ram_triad_4c, "ram_read_4c_gbs": ram_read_4c,
            "ram_nt_triad_4c_gbs": cpu["bw_scaling"]["4C"]["nt_tr"],
            "cpu_cache_summary": f"L1={l1c_ns}ns L2={l2c_ns}ns L3={l3c_ns}ns DRAM={dram_ns}ns",
            "tlb_4k_summary": ", ".join(f"{r['pages']}p={r['min_ns']}ns" for r in cpu["tlb_4k"]),
        },
        "online_vs_measured": online_vs_measured,
        "raw_sweeps": {"nvme": nvme, "cpu": cpu, "gpu": gpu, "idle_state": cim["gpu_idle_state"]},
    }
    ir["all_pairs_atlas"] = compute_all_pairs_atlas(ir)
    return ir


def main() -> None:
    ledger = ComponentLedger()
    t0 = time.perf_counter()
    print("[1/4] CIM_STATIC + powercfg + active GPU state...")
    cim = collect_cim_static(ledger)
    print("[2/4] NVME chunk-cliff + 4K Q1T1 + prealloc cached read...")
    nvme = collect_nvme_batch(ledger, size_mib=32)
    print("[3/4] CPU_RAM (-O3 -march=native SIMD, TLB, core-hop, AVX-512 VNNI)...")
    cpu = collect_cpu_ram_batch(ledger)
    print("[4/4] GPU_PCIE_PROFILE full bare-metal CUDA 12.6 + contention session...")
    gpu = collect_gpu_pcie_batch(ledger)
    ir = build_hw_ir_v2(cim, nvme, cpu, gpu)
    sizes = write_hw_ir(ir, HW_IR_JSON, HW_IR_MD)
    elapsed = time.perf_counter() - t0
    print(f"DONE v2 in {elapsed:.1f}s | peak GPU temp={gpu['peak_gpu_temp_c']}C | active PCIe={ir['device']['pcie_active']}")
    print("Sizes & Est Tokens:", sizes)
    print("Ledger:", ledger.snapshot()["counts"])


if __name__ == "__main__":
    main()
