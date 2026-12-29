# profiler — HW-IR v3 Atlas

Mathematical model of an entire laptop profiled from each component to its buses and memory
layout, built for system-specific auto-research and code optimisation.

This repository contains both the **measurement harness** (Python + CPU/CUDA probes) and a
**Blood → WebAssembly interactive visualiser** of the resulting hardware blueprint for the
measured machine (`LENOVO LNVNB161216`: i5-11320H, single-channel DDR4-3200, GTX 1650 4 GiB
over Gen3 ×4, NVMe behind Intel VMD, Iris Xe iGPU unmeasured).

## The core goal — why profile this way?

Generic compilers and AI coding models usually optimize for **abstract datasheet specs** — dual-channel
RAM, PCIe Gen3 ×16, full 4 GiB VRAM, Linux TCC launch overhead, marketing peak FLOP/s. On a real
laptop, those assumptions can be off by **2×–6×**. On the other hand, cycle-accurate simulation is
too slow for everyday iteration, and blindly asking an AI agent to benchmark kernel guesses directly
on the laptop burns time, hits OOM/thermal limits, and adds wear through trial and error.

This project takes a middle path:

1. **Profile the exact machine once** (bounded, unprivileged, ~10 s sweep) across every reachable
   compute/memory tier, bus, cache/TLB cliff, bank-conflict rule, and cross-bus contention edge.
2. **Freeze it as a mathematical cost graph** (a Universe → Galaxy → Star atlas of nodes, directed
   edges, latencies, bandwidths, and alignment/bank/page moduli) stored in `hw_ir.json` and distilled
   into the compact **`hw_ir.md`**.
3. **Separate what to trust online from what must be measured** — immutable silicon constants
   (SM count, L2/reg-file sizes, sector width, ISA) can come from specs/driver APIs, while
   board- and OS-dependent limits must be empirically measured:

| Metric | Online Spec | Measured on This Laptop | Takeaway |
| --- | --- | --- | --- |
| RAM channels & bandwidth | DDR4-3200 dual-ch (51.2 GB/s) | **`1×8 GiB` single-ch** (`17.73 R / 9.36 T` GB/s) | Must measure |
| dGPU PCIe bridge & H2D | Gen3 ×16 (12.6–13.1 GB/s) | **`PCH DEV_A0BC` Gen3 ×4** (`2.815 GB/s` pinned) | Must measure (**4.5× gap**) |
| Usable VRAM (WDDM) | 4,096 MiB GDDR6 | **`3,299.3 MiB`** usable | Must measure |
| CUDA launch tax | ~3–5 µs (Linux TCC) | **`16.28 µs`** gap / **`11.8 µs`** WDDM sync | Must measure |
| TU117 FP16×2 / FP32 | Disputed without Tensor Cores | **`1.883×`** (`4,466.5 GF/s`) | Must measure |
| NVMe direct read (PM991a) | 2.2–2.5 GB/s | **Intel VMD/RAID**: `4K = 0.082` → `1M = 1.514 GB/s` | Must measure (**18.5× cliff**) |
| SM / L2 / regs / sectors | 14 SM, 1 MiB L2, 256 KiB reg, 32 B | Exact match via Driver API | Trust online |

## How this helps AI agents

Instead of guessing or running repeated exploratory benchmarks, any future coding, compiler, or
auto-research agent can use this atlas directly:

- **Ultra-low-token hardware context (`hw_ir.md`):** 62 lines, `4,390 B` (LF), **`~1.5K` est. tokens**
  (`~5.6×` smaller than minified `hw_ir.json`). Paste or load it once so the agent sees the full
  topology, exact measured equations (`32 + 2w` bank-conflict cycles, `25.6 + 2W` `bar.sync` cycles,
  dTLB cliffs, `8×8` coherence latencies), and online-spec traps without bloating its context window.
- **Simulate and rank before executing (`simulator.py`):** Dijkstra routing (`route()`) and the
  `sm_75` occupancy + LSU/loop/MIO cost model let agents score data-movement paths, tiling,
  unrolling, and register pressure mathematically *before* compiling or touching the GPU.
- **Silicon-specific code generation:** Steers agents toward instructions and layouts that actually
  win on *this* board — and away from invisible cliffs:
  - Keep weights `≤ 3.3 GiB` resident in VRAM (`2.81 GB/s` PCH Gen3 ×4 is `61×` slower than
    `170.67 GB/s` GDDR6). Stage streaming data with `1 MiB` direct NVMe + async pinned buffers
    (`0.788×` compute overlap), never `4 KiB` direct or pageable transfers.
  - On `sm_75` GEMV: prefer `dp4a.s32.s32` + `ld.global.nc.v4.u32` + `.shared` activation vector +
    unroll `1–2`; avoid `1 thread/row`, `u4`, or `> 64 regs/thread` (drops occupancy from 4 → 3 blocks/SM).
  - On CPU fallback: use `AVX-512 VNNI` across `4` physical cores (`2,144 GOP/s`, avoiding SMT Triad
    drop), non-temporal stores (`+56%` 4C Triad), `≤ 96` 4 KiB pages for L1 dTLB, and SMT-pair
    pinning (`22.6 ns` vs `~76 ns` cross-core L3).
- **Safety-gated by design (`safety.py`):** Hard **`55 °C`** GPU abort (resume `≤ 48 °C`; actual run
  peaked at `39.0 °C` profile / `40.0 °C` bench), `≥ 512 MiB` free RAM and VRAM floors, `15 s`
  disposable subprocess timeouts, `2`-consecutive-crash abort, static PTX validation, and a
  per-component batch ledger (`component_ledger.json`) — all unprivileged, with no admin/MSR/raw-x86
  assembly and no extra CUDA SDK install (uses `nvcuda.dll` + `MSYS2 gcc`).

### Verified results (from [`report.md`](report.md))

- **Benchmark A (`2048×2048` INT8 DP4A GEMV, 5 trials, `err = 0`, `0 B` spills):** model achieved
  **`13.9%` MAPE** and Spearman **`ρ = 1.0`** (`p = 0.0167`, exact `N = 5`). Winner
  `dp4a_r16_v16_sh_nc_u2` ran in **`39.5 µs`** (`38.41 µs` predicted, `-2.8%`; `106.43 GB/s` =
  `62.4%` of measured VRAM peak) — **`16.4×`** faster than naive FP32 PTX (`649.65 µs`),
  **`30.1×`** faster than PyTorch CPU FP32 (`1,188.2 µs`), and **`329.1×`** faster than NumPy
  `int32` (`13,000.3 µs`).
- **Benchmark B (`4096×4096` INT8 = `16 MiB` end-to-end NVMe → H2D → kernel → D2H):** pinned total
  predicted `17,340.75 µs` vs actual **`16,451.3 µs`** (`+5.4%`); resident warm path **`613.9 µs`**
  (`26.8×` faster than cold streaming).

### Quick start for AI agents

1. Attach [`hw_ir.md`](hw_ir.md) to the agent's context as the hardware contract.
2. Score candidate transfer paths in Python before writing or running kernels:

```python
import json
from simulator import route

ir = json.load(open("hw_ir.json"))
print(route(ir, "nvme", "gpu_reg", nbytes=16 * 1024 * 1024, mode="pinned"))
```

### Honest scope

This atlas maps physical tiers plus alignment/bank/sector/page moduli (`mod 32 B / 64 B / 128 B /
4 KiB / 32 banks`), **not** dynamic OS `VA → PA` byte addresses or DRAM row hashing. The
`Intel Iris Xe` iGPU is unmeasured, and `cpu_temp_c` reports `unavailable_unprivileged` on Windows
without administrator privileges.

## Live demo (GitHub Pages)

Once Pages is enabled for this repository (see below):

- **App (served directly at the site root):** <https://tdizhere.github.io/profiler/>
- **Same app from its secondary shell:** <https://tdizhere.github.io/profiler/view/web/>

### Where is the frontend?

**Everything needed to host the app is static, prebuilt and already committed:**

| What | Path |
|---|---|
| **App entry (direct URL, no redirect)** | **`index.html`** (repo root) — shell referencing `view/web/style.css` + `view/web/app.js` |
| Frontend CSS / JS modules | `view/web/` (`style.css`, `app.js`, `wasm.js`, `util.js`, `bp-data.js`, `blueprint.js`, `route.js`, `measure.js`, `charts.js`, `atlas.js`, `proof.js`) |
| Wasm module fetched at runtime | `view/build/hw_atlas_view.wasm` |
| Base64 wasm fallback | `view/build/wasm_embed.js` |
| Secondary shell (same app at `/view/web/`) | `view/web/index.html` |
| Disable Jekyll processing | `.nojekyll` |

How the paths resolve: the root shell loads `view/web/app.js`; module imports resolve relative
to the module URL, and `wasm.js` resolves its wasm/embed URLs with
`new URL('../build/...', import.meta.url)`, so they always point at `view/build/` no matter
whether the page was opened at `/`, at `/view/web/`, or on another host. Keep `view/web/` and
`view/build/` as siblings. No npm build step, CDN, font or server-side code is involved.

### Enable GitHub Pages (one-time, on GitHub)

1. Open **Settings → Pages → Build and deployment**.
2. **Source:** `Deploy from a branch`.
3. **Branch:** `main`, folder **`/ (root)`** → **Save**.
4. Wait for the Pages deployment (~1 minute), then open
   <https://tdizhere.github.io/profiler/>. That URL is the app, directly.

Any other static host works the same way: serve the repository root and open `/`. If you can only
publish the `view/` directory, serve it as the site root and open `/web/`.

### Run locally

```powershell
node view/tools/serve.mjs    # zero-dependency static server -> http://localhost:8137/
```

To use the secondary shell instead: `node view/tools/serve.mjs` and open
`http://localhost:8137/view/web/`.

Opening any `index.html` directly from `file://` does **not** work in modern browsers
because ES modules are blocked on opaque origins; use any HTTP server. The base64
`wasm_embed.js` fallback only covers a failed `.wasm` fetch over HTTP.

## What the visualiser shows

- **Blueprint** — physical bus topology of the 17 measured nodes and 17 cost edges (NVMe → VMD →
  RAM → CPU caches/cores, RAM ↔ VRAM → GPU L2 → L1/shared → const/smem → regs + 14 SMs), with
  per-edge labels, pageable staging alternates, route overlay and click-on-node/edge inspector.
- **Route Lab** — live `hb_route` shortest-cost search over the measured graph, presets
  (64 B, 4 KiB, 1 MiB, 16 MiB) or custom payload, pinned/pageable flags, contention multipliers
  (1.131×, 1.231×, 0.788×), per-hop arithmetic, bottleneck and atlas Δ.
- **Measurements** — every raw sweep from `hw_ir.json`: GPU memory ladder, bank conflicts,
  barriers, coalescing, cache operators, 8×8 CPU coherence, DDR4 scaling, ISA throughput,
  CPU cache/TLB, GPU ALU, NVMe, PCIe pinned vs pageable, contention matrix, register cliff,
  online-spec traps, safety envelope and the full cost-edge table.
- **Atlas 12×12** — live `hb_atlas` cost/hops matrices per regime, log-scale heatmap, hover
  detail and click-to-route.
- **Math / Proof** — `hb_verify` recomputation of all 192 reference cells (0 mismatches,
  max |Δ| 4.98e-5 µs), occupancy calculator backed by `hb_occupancy`, cycle↔ns converter and
  formula cards.

All displayed numbers come from the complete `hw_ir.json` embedded verbatim in the Blood wasm
(`hb_model`), not from hardcoded frontend tables. Full frontend/core documentation:
[`view/README.md`](view/README.md); performance and correctness report:
[`view/PROFILE.md`](view/PROFILE.md); wasm ABI contract: [`view/ABI.md`](view/ABI.md).

## Repository layout

```text
.
├─ README.md               project overview + GitHub Pages hosting (this file)
├─ index.html              app shell (references view/web/*; no redirect)
├─ .nojekyll               serve files as-is on GitHub Pages
├─ hw_ir.json              measured HW-IR v3 Atlas (minified machine source of truth, 24,769 B, 1 line)
├─ hw_ir.md                compact LLM-ready atlas (62 lines, 4,390 B LF, ~1.5K est. tokens)
├─ report.md               measurement report
├─ profiler.py, benchmarks.py, ptx_kernels.py, simulator.py, safety.py,
│  cuda_driver.py, cpu_probe.c, test_shift_left.py, hw_ir_format.py
│                          measurement / probe / safety harness
├─ results.json, component_ledger.json
└─ view/
   ├─ package.blood, main.blood, atlas.blood, ir_data.blood   Blood core -> wasm
   ├─ build/hw_atlas_view.wasm   release wasm (140,482 B)
   ├─ build/wasm_embed.js        base64 fallback copy of the wasm
   ├─ build/profile.json         ABI verification + timing results
   ├─ tools/                     zero-dependency Node tools (build, embed, serve, profile)
   └─ web/                       static frontend (host this + ../build/)
```

## Build, test, profile

```powershell
cd view
node tools/build.mjs      # blood check + release wasm + build/wasm_embed.js
node tools/serve.mjs      # serve view/ at http://localhost:8137/web/
node tools/profile.mjs    # ABI checks, timing, sizes -> build/profile.json (11/11 checks)
```

Requirements: Node ≥ 20, Blood 0.0.26 (`BLOOD_BIN`), LLVM 23.1.7 (`LLVM_BIN`).
The release wasm build is reproducible (sha256 `0d85d2a5…facfff32`). The wasm has no imports and
exposes `hb_ping`, `hb_model`, `hb_route`, `hb_atlas`, `hb_verify`, `hb_occupancy` plus
`blood_alloc` / `blood_free`.

## Model facts (from `hw_ir.json`)

- 17 measured nodes, 17 measured edges; 12-node routing graph (`nvme`, `ram`, `cpu_l3`,
  `cpu_l2`, `cpu_l1d`, `cpu_cores`, `vram`, `gpu_l2`, `gpu_l1`, `gpu_smem`, `gpu_const`,
  `gpu_reg`).
- Cost law: `overhead = max(fixed_us, lat_ns/1000)`, `cost = overhead + bytes/(bw_gbs·1000)` µs;
  `flags & 1` enables pageable alternates (`h2d_pg`, `d2h_pg`). The pinned-only graph (`flags=0`)
  reproduces all 192 stored `all_pairs_atlas` cells.
- Spotlights: `ram → vram` 16 MiB = **5,988.43 µs** (h2d_pin, 1 hop); 64 B pinned 28.523 µs vs
  pageable 23.227 µs; `nvme → gpu_reg` 16 MiB = 17,363.28 µs (5 hops); contention 1.131× →
  6,772.92 µs.
- Occupancy (sm_75): 32 warps/SM, 16 blocks/SM, 65,536 regs/SM; `Rw = ceil(32·R/256)·256`
  regs/warp, `Wa = ceil(W/4)·4` warps/block, `blkSM = min(16, 32//Wa, 65536//(Wa·Rw),
  smemSM//smemBlk)`. Examples: 24 regs / 4 warps / no shared → 8 blocks/SM, 32 warps, 100 %;
  80 regs / 8 warps → 3 blocks/SM, 24 warps, 75 %; zero regs or warps → 0 blocks
  (`hb_occupancy`).
