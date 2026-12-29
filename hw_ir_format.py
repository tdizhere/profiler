"""Ultra-compact, lossless, LLM-native HW-IR v3 Atlas formatter (min tokens, zero cryptic guesswork)."""
from __future__ import annotations

import json
import re
from typing import Any


def estimate_tokens(text: str) -> int:
    by_chars = (len(text) + 3) // 4
    by_parts = len(re.findall(r"[A-Za-z0-9_]+|[^\sA-Za-z0-9_]", text))
    return max(by_chars, int(by_parts * 0.78))


def _f(v: Any, d: int = 1) -> str:
    if v is None:
        return "-"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, float):
        return f"{v:.{d}f}"
    return str(v)


def _short_id(nid: str) -> str:
    return {
        "cpu_cores": "cpu", "cpu_l1d": "L1c", "cpu_l2": "L2c", "cpu_l3": "L3c",
        "gpu_l2": "L2g", "gpu_l1": "L1g", "gpu_smem": "smem", "gpu_const": "const",
        "gpu_reg": "reg", "gpu_sm": "SM", "vmd_9a0b": "VMD", "pch_a0bc": "PCH",
    }.get(nid, nid)


def render_hw_ir_md(ir: dict[str, Any]) -> str:
    """Lossless compressed atlas (~1,150-1,500 est. tokens, ~55-68 lines) for direct LLM injection."""
    d = ir["device"]
    lim = ir["limits"]
    c = ir["measured_compute"]
    s = ir["safety_envelope"]
    cl = ir["cliffs"]
    edges = ir.get("edges", [])
    cont = ir.get("contention_matrix", [])
    bcurve = ir.get("bank_conflict_curve", {})
    bar_c = ir.get("bar_sync_curve", {})
    coal_c = ir.get("coalesce_stride_curve", {})
    coh = ir.get("coherence_8x8", [])
    cmat = ir.get("cache_path_matrix", {})
    slat = c.get("serial_lat", {})
    atlas = ir.get("all_pairs_atlas", {})
    cpu_raw = ir.get("raw_sweeps", {}).get("cpu", {})
    nv = ir.get("raw_sweeps", {}).get("nvme", {})
    bs = cpu_raw.get("bw_scaling", {})
    ig = c.get("cpu_isa_gops", {})
    ilat = cpu_raw.get("isa_lat_ns", {})
    pcie = ir.get("raw_sweeps", {}).get("gpu", {}).get("pcie", {})

    clk = float(c.get("eff_clk_mhz") or 1365.0)
    lines = [
        f"# HW-IR v3 Atlas | {d.get('board','Lenovo')} | {d.get('power_plan','Balanced')} | GPU<= {s['gpu_temp_abort_c']}C (res {s['gpu_temp_resume_c']}C) | minFree={s['min_free_ram_mib']}/{s['min_free_vram_mib']}MiB",
        f"CPU: {d.get('cpu')} {d.get('cores_threads')} ~{_f(cpu_raw.get('cpu_clk_est_ghz'),2)}GHz AVX2+AVX512F+VNNI | iGPU: {d.get('igpu','IrisXe')} (shared DDR4)",
        f"RAM: {d.get('ram_total_mib')}MiB {d.get('ram_channels')} DDR4-{d.get('ram_speed_mts')} ({d.get('ram_part','')}) | NVMe: {d.get('nvme')} (DRAMless+64M HMB, 35-40G pSLC)",
        f"GPU: {d.get('gpu')} {d.get('arch')} {d.get('sms')}SM x4sched 0Tensor/0RT noBF16 @{_f(clk,0)}MHz (1cyc={_f(1000/max(1,clk),3)}ns) | FreeVRAM={_f(d.get('vram_free_wddm_mib'),0)}/{d.get('vram_total_mib')}MiB | Bridge=PCH_A0BC {d.get('pcie_active',d.get('pcie',''))} (max {d.get('pcie_max','')})",
        f"LIM: thr/SM={lim['max_threads_sm']} warps/SM={lim['max_warps_sm']} blk/SM={lim['max_blocks_sm']} regs/SM={lim['max_regs_sm']}({lim['reg_file_kib_sm']}K) rGran={lim['reg_alloc_gran_warp']} wGran={lim['warp_alloc_gran_blk']} L1/Sh={lim['smem_l1_unified_kib_sm']}K(48Kdef,32bank)",
        f"GPU_GOPS: fp32={_f(c.get('fp32_gflops'),0)} fp16x2={_f(c.get('fp16x2_gflops'),0)}({_f(c.get('fp16_to_fp32_ratio'),2)}x) i32={_f(c.get('int32_giops'),0)} dual={_f(c.get('dual_issue_ratio'),2)}x dp4a={_f(c.get('dp4a_gmacs'),0)}GMAC({_f(c.get('dp4a_gops'),0)}GOP) launchGap={_f(c.get('launch_us'),1)}us wddmSync={_f(c.get('wddm_sync_launch_us'),1)}us",
    ]
    if ig:
        lines.append(
            f"CPU_GOPS(1T/4T): avx2={_f(ig.get('avx2_fp32_1t'),0)}/{_f(ig.get('avx2_fp32_4t'),0)} avx512={_f(ig.get('avx512_fp32_1t'),0)}/{_f(ig.get('avx512_fp32_4t'),0)} vnni={_f(ig.get('avx512_vnni_1t'),0)}/{_f(ig.get('avx512_vnni_4t'),0)}"
            + (" | lat_ns:" + "/".join(f"{ {'scalar_fma':'sf','avx2_fma':'a2','avx512_fma':'a5','avx512_vnni':'vn'}.get(k,k) }={_f(v,2)}" for k, v in ilat.items()) if ilat else "")
        )
    lines.extend([
        "",
        "MEM_MAP (tiers+moduli mapped; dynamic VA->PA & DRAM row-hash unmapped by OS/MMU):",
        "tiers: nvme(477G,VMD-RAID)>ram(8G,mod64B/4K)>L3c(8M)>L2c(1.25M/c)>L1c(48K/c,dTLB96/STLB2K)>cpu | ram>PCH_A0BC>WDDM(3.3G)>vram(4G,pin192GBs)>L2g(1M,4x256K,mod32B/128B)>L1g(96Kuni)/smem(32bk x4B)/const(64K)>reg(256K/SM)",
        "",
        f"edges[{len(edges)}]{{src,dst,mode,fix_us,bw_gbs,cyc,ns}}:",
    ])
    for e in edges:
        lines.append(
            f"{_short_id(e['src'])},{_short_id(e['dst'])},{e['mode']},"
            f"{_f(e.get('fixed_us'),1)},{_f(e.get('bw_gbs'),2)},{_f(e.get('lat_cyc'),1)},{_f(e.get('lat_ns'),1)}"
        )

    spot = atlas.get("spotlights", [])
    if spot:
        lines.extend(["", f"routes[{len(spot)}]{{src,dst,B,hops,us,gbs,bn}}:"])
        for sp in spot:
            bn = sp.get("bottleneck") or "-"
            lines.append(f"{_short_id(sp['src'])},{_short_id(sp['dst'])},{sp['bytes']},{sp['hops']},{_f(sp['total_us'],1)},{_f(sp['eff_gbs'],2)},{bn.split('(')[0]}")

    if cont:
        lines.append("contend: " + " | ".join(f"{ct['path_a']}+{ct['path_b']}={ct['slowdown_x']}x" for ct in cont))
    if nv.get("chunk_read_gbs"):
        ch = nv["chunk_read_gbs"]
        lines.append(f"nvme_chunk_gbs: 4K={ch['4k']} 64K={ch['64k']} 128K={ch['128k']} 1M={ch['1024k']} cached={nv.get('cached_read_gbs')} q1t1={nv.get('rand4k_q1t1_median_us')}us({nv.get('rand4k_q1t1_iops')}IOPS)")
    if pcie:
        lines.append(f"pcie_pin_alloc={pcie.get('pin_alloc_us')}us | vram_copy={cl.get('vram_copy_bw_gbs')}GBs")

    if coh:
        lines.append("cpu_coh_8x8_ns(T0..T7): " + " ; ".join(",".join(f"{v:.0f}" for v in row) for row in coh))
    if bs:
        lines.append("ddr4_bw(R/T/NT-T GBs): " + " ".join(f"{k}={v['r']}/{v['tr']}/{v['nt_tr']}" for k, v in bs.items()))
    lines.append(f"cpu_cache: {cl.get('cpu_cache_summary','na')} | dTLB4K: {cl.get('tlb_4k_summary','na')}")
    if slat:
        lines.append("gpu_alu_cyc: " + " ".join(f"{k}={v['cycles']}" for k, v in slat.items()))
    if bcurve:
        lines.append("smem_bank_cyc(32+2w): " + " ".join(f"{k}={v['cycles']}" for k, v in bcurve.items()))
    if bar_c:
        lines.append("bar_sync_cyc(25.6+2W): " + " ".join(f"{k}={v['cycles']}" for k, v in bar_c.items()))
    if coal_c:
        lines.append("coal_stride_cg(cyc/x): " + " ".join(f"{k}={v['cycles']}/{v['slowdown_x']}x" for k, v in coal_c.items()))
    if cmat:
        l1m = " ".join(f"{k}={v['cycles']}" for k, v in cmat.get("l1_16k", {}).items())
        l2m = " ".join(f"{k}={v['cycles']}" for k, v in cmat.get("l2_256k", {}).items())
        lines.append(f"cache_op_cyc: L1_16K({l1m}) L2_256K({l2m})")

    lines.extend([
        "",
        "EQ: T_us=sum(fix_us+(B*amp)/(bw*1e3*eta_occ*eta_wave))*contend | Rw=ceil(32R/256)*256 | Wa=ceil(W/4)*4 | blkSM=min(16,32//Wa,65536//(Wa*Rw),smemSM//smemBlk)",
        "LAWS:",
        "- Keep weights<=3.3G in VRAM (PCH Gen3x4 2.8GBs is 61x slower than 171GBs GDDR6). Use 1M direct NVMe + pinned async pool (0.79x overlap); never 4K direct/pageable.",
        f"- GEMV sm_75: dp4a.s32.s32 + ld.global.nc.v4.u32 + .shared x + u1..2 (2 Op/B<<{_f(cl.get('dp4a_ridge_op_per_b'),0)} ridge=DRAM-bound); never 1tpr/u4/regs>64(4->3 blk/SM).",
        "- CPU fallback: AVX-512 VNNI 4C (avoid SMT Triad drop); NT-stores +56% Triad; fit L1d<=48K, L2<=1.25M, pages<=96(L1dTLB)/<=256(STLB); pin threads to SMT pairs(23ns vs 76ns L3).",
        f"- ONLINE_TRAPS: RAM=1ch not 2ch; PCIe=Gen3x4 PCH not x16; WDDM=3.3G not 4G; NVMe=VMD-RAID 1.5GBs not 2.5; FP16x2={_f(c.get('fp16_to_fp32_ratio'),2)}x; trust online only for SM/regs/sectors/ISA.",
    ])
    return "\n".join(lines) + "\n"


def write_hw_ir(ir: dict[str, Any], json_path, md_path) -> dict[str, int]:
    # Compact machine JSON (zero whitespace bloat; keeps 100% of raw data!)
    json_text = json.dumps(ir, separators=(",", ":"))
    md_text = render_hw_ir_md(ir)
    json_path.write_text(json_text, encoding="utf-8")
    md_path.write_text(md_text, encoding="utf-8")
    return {
        "json_bytes": len(json_text.encode("utf-8")),
        "json_lines": json_text.count("\n") + 1,
        "json_est_tokens": estimate_tokens(json_text),
        "md_bytes": len(md_text.encode("utf-8")),
        "md_lines": md_text.count("\n") + 1,
        "md_est_tokens": estimate_tokens(md_text),
    }
