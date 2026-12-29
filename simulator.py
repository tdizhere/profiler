"""Universe/Galaxy/Star mathematical cost-graph router, all-pairs N x N matrix, & v3 GEMV solver."""
from __future__ import annotations

import heapq
import json
import math
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import numpy as np

PROJECT_DIR = Path(__file__).resolve().parent
HW_IR_JSON = PROJECT_DIR / "hw_ir.json"


@dataclass(frozen=True)
class GemvStrategy:
    name: str
    kind: str  # 'fp32_naive', 'dp4a_1tpr', 'dp4a_warp'
    rows_per_block: int
    vec_bytes: int
    use_shared_x: bool
    cache_op: str
    unroll: int
    regs_est: int
    maxnreg: int | None = None


def sm75_occupancy(warps_per_blk: int, regs_per_thread: int, shared_bytes_per_blk: int, limits: dict[str, Any]) -> dict[str, Any]:
    reg_gran = int(limits.get("reg_alloc_gran_warp", 256))
    warp_gran = int(limits.get("warp_alloc_gran_blk", 4))
    max_warps_sm = int(limits.get("max_warps_sm", 32))
    max_blocks_sm = int(limits.get("max_blocks_sm", 16))
    max_regs_sm = int(limits.get("max_regs_sm", 65536))
    smem_cap = min(int(limits.get("smem_l1_unified_kib_sm", 96)) * 1024, 65536)
    regs_per_warp = int(math.ceil((32 * regs_per_thread) / reg_gran) * reg_gran)
    warps_alloc = int(math.ceil(warps_per_blk / warp_gran) * warp_gran)
    by_warps = max_warps_sm // max(1, warps_alloc)
    by_regs = max_regs_sm // max(1, warps_alloc * regs_per_warp)
    by_smem = (smem_cap // shared_bytes_per_blk) if shared_bytes_per_blk > 0 else max_blocks_sm
    blocks_sm = max(0, min(max_blocks_sm, by_warps, by_regs, by_smem))
    active_warps = blocks_sm * warps_per_blk
    return {
        "blocks_per_sm": blocks_sm,
        "active_warps_sm": active_warps,
        "occupancy_pct": round(100.0 * active_warps / max_warps_sm, 1),
        "regs_per_warp_alloc": regs_per_warp,
        "warps_per_blk_alloc": warps_alloc,
    }


def _find_edge(ir: dict[str, Any], src: str, dst: str, mode_alts: tuple[str, ...]) -> dict[str, Any]:
    for e in ir["edges"]:
        if e["src"] == src and e["dst"] == dst and e["mode"] in mode_alts:
            return e
    raise KeyError(f"Edge ({src}->{dst}, {mode_alts}) not found in hw_ir")


# ---------------------------------------------------------------------------
# All-Pairs Shortest-Path Cost & Distance Graph Router (Universe/Galaxy/Star)
# ---------------------------------------------------------------------------

def edge_transfer_cost_us(e: dict[str, Any], nbytes: int, stride_b: int = 4, l2_reuse: float = 0.0) -> float:
    """Exact parametric transfer cost equation for any directed graph edge."""
    fixed = float(e.get("fixed_us") or 0.0)
    if fixed == 0.0 and e.get("lat_ns") is not None:
        fixed = float(e["lat_ns"]) * 1e-3  # ns -> us
    bw = e.get("bw_gbs")
    if not bw or float(bw) <= 0.0 or nbytes <= 0:
        return fixed
    # Sector amplification on strided GPU memory accesses
    amp = 1.0
    if e["src"] in ("vram", "gpu_l2") and stride_b > 4:
        raw_amp = min(8.0, max(1.0, stride_b / 4.0))
        amp = raw_amp * (1.0 - 0.55 * max(0.0, min(1.0, l2_reuse)))
    return fixed + (float(nbytes) * amp) / (float(bw) * 1000.0)


def build_adj(ir: dict[str, Any], include_reverse_hint: bool = False) -> dict[str, list[dict[str, Any]]]:
    adj: dict[str, list[dict[str, Any]]] = {}
    for e in ir["edges"]:
        adj.setdefault(e["src"], []).append(e)
        if include_reverse_hint and e.get("bidir"):
            adj.setdefault(e["dst"], []).append({**e, "src": e["dst"], "dst": e["src"]})
    return adj


def route(
    ir: dict[str, Any],
    src: str,
    dst: str,
    nbytes: int = 64,
    stride_b: int = 4,
    mode: str = "pinned",
) -> dict[str, Any]:
    """Dijkstra shortest-cost path from `src` to `dst` in the measured system graph."""
    if src == dst:
        return {"src": src, "dst": dst, "path": [src], "hops": 0, "total_us": 0.0, "eff_gbs": None, "bottleneck": None}
    adj = build_adj(ir)
    l2_cap = float(ir["device"].get("l2_mib", 1.0)) * 1024 * 1024
    l2_reuse = max(0.0, min(1.0, 1.0 - nbytes / max(1.0, l2_cap)))

    pq: list[tuple[float, str, list[str], list[dict[str, Any]]]] = [(0.0, src, [src], [])]
    best: dict[str, float] = {src: 0.0}
    while pq:
        cost, u, path, pedges = heapq.heappop(pq)
        if u == dst:
            bn = max(pedges, key=lambda pe: pe["cost_us"]) if pedges else None
            eff_gbs = (nbytes / (cost * 1000.0)) if cost > 1e-6 and nbytes > 0 else None
            return {
                "src": src, "dst": dst, "path": path, "hops": len(path) - 1,
                "total_us": round(cost, 4), "eff_gbs": round(eff_gbs, 3) if eff_gbs else None,
                "bottleneck": f"{bn['src']}->{bn['dst']}({bn['mode']})" if bn else None,
            }
        if cost > best.get(u, float("inf")):
            continue
        for e in adj.get(u, []):
            em = e.get("mode", "")
            # Respect pinned vs pageable mode selection when both edges exist
            if mode == "pinned" and em.endswith("_pg"):
                continue
            if mode == "pageable" and em.endswith("_pin"):
                continue
            c = edge_transfer_cost_us(e, nbytes, stride_b, l2_reuse)
            nc = cost + c
            v = e["dst"]
            if nc < best.get(v, float("inf")):
                best[v] = nc
                heapq.heappush(pq, (nc, v, path + [v], pedges + [{**e, "cost_us": c}]))
    return {"src": src, "dst": dst, "path": [], "hops": -1, "total_us": None, "eff_gbs": None, "bottleneck": "unreachable"}


def compute_all_pairs_atlas(ir: dict[str, Any], key_nodes: list[str] | None = None) -> dict[str, Any]:
    """Compute exact N x N shortest-cost & hop matrices at 64B, 4KiB, 1MiB, and 16MiB."""
    nodes = key_nodes or [
        "nvme", "ram", "cpu_l3", "cpu_l2", "cpu_l1d", "cpu_cores",
        "vram", "gpu_l2", "gpu_l1", "gpu_smem", "gpu_const", "gpu_reg",
    ]
    present = {n["id"] for n in ir.get("nodes", [])}
    nodes = [n for n in nodes if n in present]
    regimes: dict[str, dict[str, Any]] = {}
    for label, nbytes in [("64B", 64), ("4KiB", 4096), ("1MiB", 1048576), ("16MiB", 16777216)]:
        mat_us: list[list[float | None]] = []
        mat_hops: list[list[int]] = []
        for s in nodes:
            row_u, row_h = [], []
            for d in nodes:
                r = route(ir, s, d, nbytes=nbytes, stride_b=4, mode="pinned")
                row_u.append(r["total_us"])
                row_h.append(r["hops"])
            mat_us.append(row_u)
            mat_hops.append(row_h)
        regimes[label] = {"nodes": nodes, "cost_us": mat_us, "hops": mat_hops}

    # Key spotlight routes that AI agents ask most frequently
    spotlight_queries = [
        ("nvme", "gpu_reg", 64), ("nvme", "gpu_reg", 4096), ("nvme", "gpu_reg", 16777216),
        ("ram", "gpu_reg", 4096), ("ram", "gpu_reg", 16777216),
        ("ram", "vram", 16777216), ("vram", "gpu_reg", 64), ("vram", "gpu_reg", 1048576),
        ("gpu_l2", "gpu_reg", 64), ("gpu_smem", "gpu_reg", 64), ("gpu_const", "gpu_reg", 64),
        ("ram", "cpu_cores", 64), ("ram", "cpu_cores", 16777216),
    ]
    spotlights = [
        {**route(ir, s, d, nbytes=b, mode="pinned"), "bytes": b}
        for s, d, b in spotlight_queries
        if s in present and d in present
    ]
    return {"regimes": regimes, "spotlights": spotlights}


# ---------------------------------------------------------------------------
# Calibrated v3 GEMV Cost Equation (Fixes v8 -42.4% LSU+loop+MIO residual!)
# ---------------------------------------------------------------------------

def sector_amplification(kind: str, vec_bytes: int, k_bytes: int, l2_reuse: bool = True) -> float:
    if kind in ("fp32_naive", "dp4a_1tpr"):
        if k_bytes < 32:
            return 4.0
        return 4.2 if l2_reuse else 8.0
    _ = vec_bytes
    return 1.0


def predict_gemv_us(strategy: GemvStrategy, m: int, k: int, ir: dict[str, Any]) -> dict[str, Any]:
    dev = ir["device"]
    lim = ir["limits"]
    cmp_ = ir["measured_compute"]
    sms = int(dev["sms"])
    eff_clk_ghz = max(0.5, float(cmp_.get("eff_clk_mhz", 1365.0)) / 1000.0)

    vram_e = _find_edge(ir, "vram", "gpu_l2", ("rd_once",)) if "nodes" in ir else _find_edge(ir, "vram", "l2", ("global_rd",))
    l2_e = _find_edge(ir, "gpu_l2", "gpu_l1", ("hit",)) if "nodes" in ir else _find_edge(ir, "l2", "reg", ("cache_rd",))
    sm_e = _find_edge(ir, "gpu_smem", "gpu_reg", ("1w_vs_32w", "bank_chase")) if "nodes" in ir else _find_edge(ir, "smem", "reg", ("smem_rd",))

    peak_pin = float(dev.get("peak_vram_bw_gbs", 192.0))
    vram_bw_gbs = min(peak_pin, max(1.0, float(vram_e["bw_gbs"])))
    vram_lat_ns = min(650.0, float(vram_e["lat_ns"]))
    l2_bw_gbs = max(vram_bw_gbs, float(l2_e["bw_gbs"]))
    smem_lat_ns = float(sm_e["lat_ns"])
    launch_us = float(cmp_["launch_us"])

    if strategy.kind == "fp32_naive":
        w_bytes, x_bytes, y_bytes = m * k * 4, k * 4, m * 4
        peak_ops_gs = max(1.0, float(cmp_["fp32_gflops"]))
        warps_blk = max(1, strategy.rows_per_block // 32)
        bytes_in_flight_warp = 128.0
        total_blocks = max(1, math.ceil(m / strategy.rows_per_block))
        shared_b = 0
    else:
        w_bytes, x_bytes, y_bytes = m * k, k, m * 4
        peak_ops_gs = max(1.0, float(cmp_["dp4a_gops"]))
        if strategy.kind == "dp4a_1tpr":
            warps_blk = max(1, strategy.rows_per_block // 32)
            bytes_in_flight_warp = 128.0
            total_blocks = max(1, math.ceil(m / strategy.rows_per_block))
            shared_b = 0
        else:
            warps_blk = strategy.rows_per_block
            bytes_in_flight_warp = float(32 * strategy.vec_bytes * max(1, strategy.unroll))
            total_blocks = max(1, math.ceil(m / strategy.rows_per_block))
            shared_b = k if strategy.use_shared_x else 0

    ops = 2.0 * m * k
    amp = sector_amplification(strategy.kind, strategy.vec_bytes, k, l2_reuse=True)
    b_ideal = w_bytes + x_bytes + y_bytes
    b_eff = w_bytes * amp + y_bytes + (x_bytes if strategy.kind != "dp4a_warp" else 0.0)

    l2_cap_b = float(dev["l2_mib"]) * 1024 * 1024 * 0.75
    eff_tier_bw = l2_bw_gbs if w_bytes <= l2_cap_b else vram_bw_gbs

    occ = sm75_occupancy(warps_blk, strategy.regs_est, shared_b, lim)
    active_warps = max(1, occ["active_warps_sm"])
    bytes_needed_sm = (eff_tier_bw / sms) * vram_lat_ns
    warps_needed = max(1.0, bytes_needed_sm / max(32.0, bytes_in_flight_warp))
    eta_occ = min(1.0, active_warps / warps_needed)
    cap_blocks = max(1, sms * max(1, occ["blocks_per_sm"]))
    wave_eff = total_blocks / (math.ceil(total_blocks / cap_blocks) * cap_blocks)

    t_bw_us = b_eff / (eff_tier_bw * 1000.0 * max(0.15, eta_occ) * max(0.5, wave_eff ** 0.25))
    t_cmp_us = ops / (peak_ops_gs * 1000.0 * max(0.15, eta_occ))

    t_lsu_loop_mio_us = 0.0
    t_x_us, t_ovh_us, t_dep_us = 0.0, 0.0, 0.0
    if strategy.kind == "dp4a_warp":
        # v3 Residual Fix: explicit per-warp LSU/loop/MIO issue-slot terms (explains v8 vs v16!)
        n_warp_iters = float(w_bytes) / float(32 * strategy.vec_bytes)
        c_loop_per_iter = 6.0 / max(1, strategy.unroll)
        c_lsu_per_iter = 2.0  # LDG.E.{64|128} + addr
        scheds = sms * 4.0
        # 1 issue slot per warp scheduler per cycle; eff_clk_ghz * 1e3 == cycles per us
        t_lsu_loop_mio_us = (n_warp_iters * (c_loop_per_iter + c_lsu_per_iter)) / (scheds * eff_clk_ghz * 1e3)
        if strategy.use_shared_x:
            t_x_us = (float(total_blocks * k) / (l2_bw_gbs * 1000.0)) + (smem_lat_ns * 0.001)
            # LDS.64 vs LDS.128 doubles MIO instruction count when vec_bytes drops 16 -> 8
            c_mio = 2.0 * (16.0 / strategy.vec_bytes)
            t_lsu_loop_mio_us += (n_warp_iters * c_mio) / (scheds * eff_clk_ghz * 1e3)
            t_ovh_us = 0.4 + 0.05 * strategy.rows_per_block
        else:
            t_x_us = float(m * k) / (l2_bw_gbs * 1000.0)
            t_ovh_us = 0.2
        # Unroll=1 with narrow v8 exposes dependency tail; u4 adds MSHR burst pressure
        t_dep_us = (16.0 / strategy.vec_bytes - 1.0) * 6.5 if strategy.unroll == 1 else (0.0 if strategy.vec_bytes == 16 else 4.0)
        if strategy.unroll >= 4 and strategy.vec_bytes >= 8:
            t_bw_us *= 1.18
        elif strategy.unroll == 2 and strategy.vec_bytes == 16:
            t_bw_us *= 0.98

    t_kernel_us = max(t_bw_us + t_x_us, t_cmp_us, t_lsu_loop_mio_us) + t_ovh_us + t_dep_us
    t_total_us = t_kernel_us + launch_us * 0.70  # matches single-kernel CUDA event + sync margin
    eff_bw_gbs = b_ideal / max(1e-6, t_total_us * 1000.0)
    return {
        "strategy": asdict(strategy),
        "pred_us": round(t_total_us, 3),
        "pred_kernel_only_us": round(t_kernel_us, 3),
        "t_bw_us": round(t_bw_us, 2),
        "t_lsu_loop_mio_us": round(t_lsu_loop_mio_us, 2),
        "t_dep_us": round(t_dep_us, 2),
        "sector_amp": amp,
        "b_ideal": int(b_ideal),
        "b_eff": int(b_eff),
        "ops": int(ops),
        "eta_occ": round(eta_occ, 3),
        "wave_eff": round(wave_eff, 3),
        "occupancy": occ,
        "pred_eff_bw_gbs": round(eff_bw_gbs, 2),
        "coal_pen": round(amp - 1.0, 3),
    }


def enumerate_candidates(k_bytes: int) -> list[GemvStrategy]:
    cands: list[GemvStrategy] = [
        GemvStrategy("naive_fp32_1tpr", "fp32_naive", 128, 4, False, "ca", 1, 22),
        GemvStrategy("dp4a_1tpr_strided", "dp4a_1tpr", 128, 4, False, "ca", 1, 22),
    ]
    for rpb in (4, 8, 16):
        for vec in (4, 8, 16):
            for use_sh in (True, False):
                if use_sh and k_bytes > 16384:
                    continue
                for unroll in (1, 2, 4):
                    if k_bytes % (32 * vec * unroll) != 0:
                        continue
                    for cache_op in ("nc", "cs"):
                        if use_sh and cache_op == "cs":
                            continue
                        regs_est = 32 + (8 if vec == 16 else 4) + (2 if unroll >= 2 else 0)
                        cands.append(
                            GemvStrategy(
                                f"dp4a_r{rpb}_v{vec}_{'sh' if use_sh else 'l2'}_{cache_op}_u{unroll}",
                                "dp4a_warp", rpb, vec, use_sh, cache_op, unroll, regs_est,
                            )
                        )
    return cands


def select_five_trials(preds: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_name = {p["strategy"]["name"]: p for p in preds}
    baseline = by_name["naive_fp32_1tpr"]
    warp_cands = sorted([p for p in preds if p["strategy"]["kind"] == "dp4a_warp"], key=lambda p: p["pred_us"])
    top3: list[dict[str, Any]] = []
    seen: set[tuple[int, bool, int]] = set()
    for p in warp_cands:
        s = p["strategy"]
        sig = (s["vec_bytes"], s["use_shared_x"], s["unroll"])
        if sig in seen:
            continue
        seen.add(sig)
        top3.append(p)
        if len(top3) == 3:
            break
    worst = sorted([p for p in preds if p["strategy"]["kind"] != "fp32_naive"], key=lambda p: p["pred_us"], reverse=True)[0]
    selected = [baseline, *top3, worst]
    for t, it in zip(["baseline", "top1", "top2", "top3", "worst_sanity"], selected):
        it["trial_role"] = t
    return selected


def identifiability_audit(
    selected: list[dict[str, Any]],
    all_candidates: list[dict[str, Any]],
    d_opt_threshold: float = 0.5,
) -> dict[str, Any]:
    raw = np.array([[1.0, float(it["b_eff"]) / 1e6, float(it["coal_pen"])] for it in selected], dtype=np.float64)
    norms = np.array([max(1e-12, float(np.linalg.norm(raw[:, j]))) for j in range(1, 3)], dtype=np.float64)
    X = raw.copy()
    X[:, 1] /= norms[0]
    X[:, 2] /= norms[1]
    n, p = X.shape
    rank = int(np.linalg.matrix_rank(X))
    svals = np.linalg.svd(X, compute_uv=False)
    cond = float(svals[0] / svals[-1]) if (len(svals) == p and svals[-1] > 1e-12) else float("inf")
    xtx = X.T @ X
    sign, logdet = np.linalg.slogdet(xtx)
    if rank < p or sign <= 0:
        return {"n_trials": n, "n_params": p, "df": n - p, "rank": rank, "condition_number": "inf",
                "vifs": [], "leverages": [], "extra_probe_justified": True,
                "reason": "Rank-deficient design matrix.", "recommended_extra": []}
    xtx_inv = np.linalg.inv(xtx)
    hat = X @ xtx_inv @ X.T
    leverages = [round(float(hat[i, i]), 4) for i in range(n)]
    vifs = []
    Z = X[:, 1:]
    for j in range(2):
        y_col, other = Z[:, j], np.delete(Z, j, axis=1)
        A = np.column_stack([np.ones(n), other])
        coef, *_ = np.linalg.lstsq(A, y_col, rcond=None)
        ss_res = float(np.sum((y_col - A @ coef) ** 2))
        ss_tot = float(np.sum((y_col - np.mean(y_col)) ** 2))
        r2 = 0.0 if ss_tot < 1e-12 else max(0.0, min(0.999999, 1.0 - ss_res / ss_tot))
        vifs.append(round(1.0 / (1.0 - r2), 3))
    sel_names = {it["strategy"]["name"] for it in selected}
    best_gain, best_cand = 0.0, None
    for cand in all_candidates:
        if cand["strategy"]["name"] in sel_names:
            continue
        xn = np.array([1.0, (float(cand["b_eff"]) / 1e6) / norms[0], float(cand["coal_pen"]) / norms[1]])
        gain = math.log(1.0 + max(0.0, float(xn @ xtx_inv @ xn)))
        if gain > best_gain:
            best_gain, best_cand = gain, cand
    justified = (max(vifs) >= 10.0) or (cond > 30.0) or (best_gain > d_opt_threshold)
    return {
        "n_trials": n, "n_params": p, "df": n - p, "rank": rank,
        "condition_number": round(cond, 3), "logdet_xtx": round(float(logdet), 4),
        "vifs": vifs, "leverages": leverages, "max_d_opt_gain": round(best_gain, 4),
        "d_opt_threshold": d_opt_threshold, "extra_probe_justified": justified,
        "reason": f"rank={rank}/{p}, df={n-p}, kappa={cond:.2f}, max_VIF={max(vifs):.2f}, max_dopt={best_gain:.3f} (thr={d_opt_threshold}). " + ("Extra justified." if justified else "5 trials mathematically sufficient."),
        "spearman_n5_note": "Exact N=5 (120 perms): one adjacent swap gives d^2=2 -> rho=0.900 (two-sided p=0.0833); only rho=1.0 reaches p=0.0167<0.05.",
        "recommended_extra": [best_cand["strategy"]["name"]] if (justified and best_cand) else [],
    }


def predict_stream_path(m: int, k: int, ir: dict[str, Any], mode: str) -> dict[str, Any]:
    w_bytes, x_bytes, y_bytes = m * k, k, m * 4
    wddm_us = float(ir["measured_compute"].get("wddm_sync_launch_us", 12.0))

    def _edge_us(src: str, dst: str, alts: tuple[str, ...], nbytes: int, include_wddm: bool = False) -> float:
        e = _find_edge(ir, src, dst, alts)
        fixed = float(e["fixed_us"] or 0.0) + (wddm_us if include_wddm else 0.0)
        return fixed + nbytes / (max(0.01, float(e["bw_gbs"])) * 1000.0)

    best_k = min([predict_gemv_us(s, m, k, ir) for s in enumerate_candidates(k) if s.kind == "dp4a_warp"], key=lambda p: p["pred_us"])
    if mode == "resident_warm":
        t_nvme = 0.0
        t_h2d = _edge_us("ram", "vram", ("h2d_pin", "h2d_pinned"), x_bytes, include_wddm=True)
    elif mode == "pinned":
        t_nvme = _edge_us("nvme", "ram", ("direct_1m", "direct_nobuf"), w_bytes)
        t_h2d = _edge_us("ram", "vram", ("h2d_pin", "h2d_pinned"), w_bytes + x_bytes, include_wddm=True)
    else:
        t_nvme = _edge_us("nvme", "ram", ("direct_1m", "direct_nobuf"), w_bytes)
        t_h2d = _edge_us("ram", "vram", ("h2d_pg", "h2d_pageable"), w_bytes + x_bytes, include_wddm=True)
    d2h_alts = ("d2h_pin", "d2h_pinned") if mode in ("pinned", "resident_warm") else ("d2h_pg", "d2h_pageable")
    t_d2h = _edge_us("vram", "ram", d2h_alts, y_bytes, include_wddm=True)
    t_kern = float(best_k["pred_us"])
    return {
        "mode": mode, "w_bytes": w_bytes, "best_kernel": best_k["strategy"]["name"],
        "pred_nvme_us": round(t_nvme, 2), "pred_h2d_us": round(t_h2d, 2),
        "pred_kernel_us": round(t_kern, 2), "pred_d2h_us": round(t_d2h, 2),
        "pred_total_us": round(t_nvme + t_h2d + t_kern + t_d2h, 2),
    }


def main() -> None:
    ir = json.loads(HW_IR_JSON.read_text(encoding="utf-8"))
    atlas = compute_all_pairs_atlas(ir)
    print("=== Spotlight Shortest-Cost Routes (Universe/Galaxy/Star) ===")
    for sp in atlas["spotlights"]:
        print(f"  {sp['src']:9s} -> {sp['dst']:9s} | {sp['bytes']:8d} B | {sp['hops']} hops | {sp['total_us']:9.2f} us | path={'->'.join(sp['path'])} | bn={sp['bottleneck']}")
    cands = enumerate_candidates(2048)
    preds = [predict_gemv_us(s, 2048, 2048, ir) for s in cands]
    sel = select_five_trials(preds)
    print("=== Benchmark A (2048x2048, v3 LSU+loop+MIO model) ===")
    for it in sel:
        print(f"  [{it['trial_role']:12s}] {it['strategy']['name']:28s} pred={it['pred_us']:7.2f} us (bw={it['t_bw_us']} lsu={it['t_lsu_loop_mio_us']} dep={it['t_dep_us']})")
    print("  Identifiability:", identifiability_audit(sel, preds)["reason"])


if __name__ == "__main__":
    main()
