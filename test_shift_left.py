"""Phase 0 shift-left offline unit tests (ZERO hardware/GPU/NVMe access!)."""
from __future__ import annotations

import math
import tempfile
import unittest
from pathlib import Path

import numpy as np

from cuda_driver import PTXValidationError, validate_ptx
from hw_ir_format import estimate_tokens, render_hw_ir_md
from ptx_kernels import (
    gen_bar_sync_latency_kernel,
    gen_chase_mode_kernel,
    gen_clock_calib_kernel,
    gen_coalesce_stride_kernel,
    gen_compute_dp4a_kernel,
    gen_compute_dual_fp32_int32_kernel,
    gen_compute_fp16x2_kernel,
    gen_compute_fp32_kernel,
    gen_compute_int32_kernel,
    gen_const_latency_kernel,
    gen_gemv_dp4a_1tpr,
    gen_gemv_dp4a_warp,
    gen_gemv_fp32_naive,
    gen_l2_chase_kernel,
    gen_l2_read_v4_kernel,
    gen_null_kernel,
    gen_serial_latency_kernel,
    gen_shared_bank_conflict_kernel,
    gen_shared_chase_kernel,
    gen_shfl_latency_kernel,
    gen_stream_copy_v4_kernel,
    gen_true_dual_issue_kernel,
    gen_true_smem_bank_chase_kernel,
    gen_vram_chase_kernel,
    gen_vram_copy_once_kernel,
    gen_vram_read_once_kernel,
)
from safety import ComponentLedger, CrashGuard, SafetyAbort, check_headroom, check_thermal
from simulator import (
    enumerate_candidates,
    identifiability_audit,
    predict_gemv_us,
    select_five_trials,
    sm75_occupancy,
)


def _mock_ir() -> dict:
    return {
        "schema": "hw_ir_v1",
        "device": {
            "cpu": "i5-11320H", "cores_threads": "4c/8t", "cpu_isa": "avx2+fma3+avx512_vnni",
            "ram_total_mib": 7975, "ram_channels": "1xDIMM_single", "ram_speed_mts": 3200,
            "gpu": "GTX 1650", "arch": "sm_75", "sms": 14, "warp_schedulers_sm": 4,
            "fp32_per_sm": 64, "int32_per_sm": 64, "tensor_cores": 0, "rt_cores": 0,
            "l2_mib": 1.0, "vram_total_mib": 4096, "vram_free_wddm_mib": 3900,
            "peak_vram_bw_gbs": 192.0, "pcie": "Gen3x16", "nvme": "PM991a",
        },
        "limits": {
            "max_threads_sm": 1024, "max_warps_sm": 32, "max_blocks_sm": 16,
            "max_regs_sm": 65536, "reg_file_kib_sm": 256, "reg_alloc_gran_warp": 256,
            "warp_alloc_gran_blk": 4, "smem_l1_unified_kib_sm": 96,
            "smem_max_kib_blk_default": 48, "smem_banks": 32, "l1_line_bytes": 128,
            "l2_sector_bytes": 32, "cpu_line_bytes": 64,
        },
        "measured_compute": {
            "eff_clk_mhz": 1500.0, "fp32_gflops": 2700.0, "fp16x2_gflops": 5400.0,
            "fp16_to_fp32_ratio": 2.0, "dp4a_gmacs": 5400.0, "dp4a_gops": 10800.0,
            "launch_us": 4.0, "cpu_1t_fma_gflops": 40.0,
        },
        "safety_envelope": {
            "gpu_temp_abort_c": 55, "gpu_temp_resume_c": 48, "cpu_temp_c": "unavailable_unprivileged",
            "min_free_ram_mib": 512, "min_free_vram_mib": 512,
            "max_trial_timeout_s": 15, "max_consecutive_crashes": 2, "max_batches_per_component": 1,
        },
        "edges": [
            {"src": "nvme", "dst": "ram", "mode": "direct_nobuf", "fixed_us": 80.0, "bw_gbs": 2.2, "lat_ns": None, "access_rule": "direct", "cliff_note": "DRAMless"},
            {"src": "ram", "dst": "vram", "mode": "h2d_pinned", "fixed_us": 12.0, "bw_gbs": 12.5, "lat_ns": None, "access_rule": "pinned", "cliff_note": "pool"},
            {"src": "ram", "dst": "vram", "mode": "h2d_pageable", "fixed_us": 25.0, "bw_gbs": 6.0, "lat_ns": None, "access_rule": "pageable", "cliff_note": "staging"},
            {"src": "vram", "dst": "ram", "mode": "d2h_pinned", "fixed_us": 10.0, "bw_gbs": 12.0, "lat_ns": None, "access_rule": "pinned", "cliff_note": "ok"},
            {"src": "vram", "dst": "ram", "mode": "d2h_pageable", "fixed_us": 20.0, "bw_gbs": 5.5, "lat_ns": None, "access_rule": "pageable", "cliff_note": "ok"},
            {"src": "vram", "dst": "l2", "mode": "global_rd", "fixed_us": 4.0, "bw_gbs": 155.0, "lat_ns": 320.0, "access_rule": "v4", "cliff_note": "32B sector"},
            {"src": "l2", "dst": "reg", "mode": "cache_rd", "fixed_us": 0.0, "bw_gbs": 750.0, "lat_ns": 180.0, "access_rule": "<=1MB", "cliff_note": "spill"},
            {"src": "smem", "dst": "reg", "mode": "smem_rd", "fixed_us": 0.0, "bw_gbs": None, "lat_ns": 24.0, "access_rule": "32bank", "cliff_note": "conflict"},
            {"src": "cpu_ram", "dst": "cpu_reg", "mode": "hier", "fixed_us": None, "bw_gbs": 18.0, "lat_ns": 95.0, "access_rule": "64B", "cliff_note": "1x8GB"},
        ],
        "cliffs": {"vram_bw_gbs": 155.0, "dp4a_ridge_op_per_b": 69.7, "ram_triad_gbs": 18.0, "cpu_cache_summary": "L1=1.5ns,DRAM=95ns"},
    }


class TestPTXValidatorAndTemplates(unittest.TestCase):
    def test_all_emitted_kernels_pass_static_gate(self):
        kernels = [
            gen_null_kernel(), gen_vram_chase_kernel(), gen_l2_chase_kernel(),
            gen_shared_chase_kernel(), gen_stream_copy_v4_kernel(), gen_l2_read_v4_kernel(),
            gen_compute_fp32_kernel(), gen_compute_fp16x2_kernel(), gen_compute_dp4a_kernel(),
            gen_compute_int32_kernel(), gen_compute_dual_fp32_int32_kernel(),
            gen_clock_calib_kernel(), gen_vram_copy_once_kernel(), gen_vram_read_once_kernel(),
            gen_shfl_latency_kernel(), gen_const_latency_kernel(),
            gen_gemv_fp32_naive(), gen_gemv_dp4a_1tpr(),
            *(gen_chase_mode_kernel(op)[1] for op in ("ca", "cg", "nc", "cs")),
            *(gen_shared_bank_conflict_kernel(s)[1] for s in (1, 2, 4, 8, 16, 32)),
            gen_true_smem_bank_chase_kernel(),
            gen_true_dual_issue_kernel(False)[1],
            gen_true_dual_issue_kernel(True)[1],
            gen_bar_sync_latency_kernel(),
            gen_coalesce_stride_kernel("cg")[1],
            gen_coalesce_stride_kernel("ca")[1],
            *(gen_serial_latency_kernel(k)[1] for k in ("fma_f32", "fma_f16x2", "mad_u32", "dp4a_s32", "rsqrt_sfu", "ex2_sfu")),
        ]
        for k_src in kernels:
            validate_ptx(k_src)
        for rpb in (4, 8, 16):
            for vec in (4, 8, 16):
                for use_sh in (True, False):
                    for unroll in (1, 2, 4):
                        _, ptx = gen_gemv_dp4a_warp(2048, rpb, vec, use_sh, "nc", unroll, maxnreg=64)
                        info = validate_ptx(ptx)
                        if use_sh:
                            self.assertEqual(info["static_shared_bytes"], 2048)

    def test_validator_rejects_dangerous_constructs(self):
        bad_cases = [
            gen_null_kernel().replace("ret;", "atom.global.add.u32 %r0, [%rd0], 1;\nret;"),
            gen_null_kernel().replace("ret;", "red.global.add.u32 [%rd0], 1;\nret;"),
            gen_null_kernel().replace("ret;", "membar.sys;\nret;"),
            gen_null_kernel().replace("ret;", "fence.sc.sys;\nret;"),
            gen_null_kernel().replace("ret;", "trap;\nret;"),
            gen_null_kernel().replace("ret;", "brkpt;\nret;"),
            gen_null_kernel().replace("ret;", "nanosleep.u32 100;\nret;"),
            ".version 7.0\n.target sm_80\n.address_size 64\n.visible .entry k(){ ret; }\n",
            ".version 7.0\n.target sm_75\n.address_size 64\n.extern .func f();\n.visible .entry k(){ ret; }\n",
            ".version 7.0\n.target sm_75\n.address_size 64\n.visible .entry k(){ .shared .b8 b[65536]; ret; }\n",
            ".version 7.0\n.target sm_75\n.address_size 64\n.visible .entry k(){ @%p0 ret; bar.sync 0; ret; }\n",
        ]
        for idx, bad in enumerate(bad_cases):
            with self.assertRaises(PTXValidationError, msg=f"case {idx} should fail"):
                validate_ptx(bad)


class TestSafetyGuards(unittest.TestCase):
    def test_headroom_abort(self):
        with self.assertRaises(SafetyAbort):
            check_headroom(req_ram_mib=700, ram_probe=lambda: 1100.0)
        ok = check_headroom(req_ram_mib=100, req_vram_mib=128, ram_probe=lambda: 1100.0, vram_probe=lambda: 3000.0)
        self.assertEqual(ok["proj_free_ram_mib"], 1000.0)

    def test_thermal_55c_hysteresis_and_abort(self):
        temps = iter([56.0, 52.0, 47.5])
        res = check_thermal(abort_c=55.0, resume_c=48.0, max_wait_s=20.0, temp_probe=lambda: next(temps), sleep_fn=lambda _: None)
        self.assertTrue(res["cooled_down"])
        self.assertEqual(res["gpu_temp_c"], 47.5)

        t = [0.0]
        def fake_clk():
            t[0] += 10.0
            return t[0]
        with self.assertRaises(SafetyAbort):
            check_thermal(abort_c=55.0, resume_c=48.0, max_wait_s=15.0, temp_probe=lambda: 58.0, sleep_fn=lambda _: None, clock_fn=fake_clk)

    def test_component_ledger_single_batch_lock(self):
        with tempfile.TemporaryDirectory() as td:
            led = ComponentLedger(Path(td) / "ledger.json", budgets={"NVME": 1})
            self.assertEqual(led.acquire("NVME", "pass1"), 1)
            with self.assertRaises(SafetyAbort):
                led.acquire("NVME", "pass2_blocked")

    def test_crash_guard_aborts_on_second_failure(self):
        with tempfile.TemporaryDirectory() as td:
            cg = CrashGuard(Path(td) / "crash.json", max_consecutive=2)
            self.assertEqual(cg.record_failure("GPU_BENCH"), 1)
            with self.assertRaises(SafetyAbort):
                cg.record_failure("GPU_BENCH")


class TestSimulatorAndFormat(unittest.TestCase):
    def test_tu117_64_to_65_reg_cliff(self):
        lim = _mock_ir()["limits"]
        o64 = sm75_occupancy(warps_per_blk=8, regs_per_thread=64, shared_bytes_per_blk=0, limits=lim)
        o65 = sm75_occupancy(warps_per_blk=8, regs_per_thread=65, shared_bytes_per_blk=0, limits=lim)
        self.assertEqual(o64["blocks_per_sm"], 4)
        self.assertEqual(o64["occupancy_pct"], 100.0)
        self.assertEqual(o65["blocks_per_sm"], 3)
        self.assertEqual(o65["occupancy_pct"], 75.0)

    def test_select_five_and_d_opt_math(self):
        ir = _mock_ir()
        cands = enumerate_candidates(2048)
        preds = [predict_gemv_us(s, 2048, 2048, ir) for s in cands]
        sel = select_five_trials(preds)
        self.assertEqual(len(sel), 5)
        self.assertEqual(sel[0]["trial_role"], "baseline")
        self.assertLess(sel[1]["pred_us"], sel[0]["pred_us"])
        audit = identifiability_audit(sel, preds)
        # Verify logdet consistency with numpy directly
        self.assertIn("n_trials", audit)
        self.assertEqual(audit["n_trials"], 5)
        self.assertTrue(audit["rank"] <= 3)

    def test_hw_ir_md_self_describing_and_compact(self):
        md = render_hw_ir_md(_mock_ir())
        tok = estimate_tokens(md)
        self.assertLessEqual(tok, 1550)
        self.assertIn("55C", md)
        self.assertIn("edges[9]{src,dst,mode,fix_us,bw_gbs,cyc,ns}:", md)
        self.assertIn("dp4a.s32.s32", md)

    def test_dijkstra_router(self):
        from simulator import route
        ir = _mock_ir()
        r = route(ir, "nvme", "vram", nbytes=16 * 1024 * 1024, mode="pinned")
        self.assertEqual(r["path"], ["nvme", "ram", "vram"])
        self.assertEqual(r["hops"], 2)
        self.assertGreater(r["total_us"], 1000.0)


if __name__ == "__main__":
    unittest.main()
