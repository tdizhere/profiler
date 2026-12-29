# profiler — HW-IR v3 Atlas

Mathematical model of an entire laptop profiled from each component to its buses and memory
layout, built for system-specific auto-research and code optimisation.

This repository contains both the **measurement harness** (Python + CPU/CUDA probes) and a
**Blood → WebAssembly interactive visualiser** of the resulting hardware blueprint for the
measured machine (`LENOVO LNVNB161216`: i5-11320H, single-channel DDR4-3200, GTX 1650 4 GiB
over Gen3 ×4, NVMe behind Intel VMD, Iris Xe iGPU unmeasured).

## Live demo (GitHub Pages)

Once Pages is enabled for this repository (see below):

- **Landing → app:** <https://tdizhere.github.io/profiler/>
- **Direct frontend URL:** <https://tdizhere.github.io/profiler/view/web/>

### Where is the frontend?

**Everything needed to host the app is static, prebuilt and already committed:**

| What | Path |
|---|---|
| **Frontend entry file** | **`view/web/index.html`** |
| Frontend CSS / JS modules | `view/web/` (`style.css`, `app.js`, `wasm.js`, `util.js`, `bp-data.js`, `blueprint.js`, `route.js`, `measure.js`, `charts.js`, `atlas.js`, `proof.js`) |
| Wasm module fetched at runtime | `view/build/hw_atlas_view.wasm` |
| Base64 wasm fallback | `view/build/wasm_embed.js` |
| Root redirect for clean Pages URL | `index.html` (repo root) |
| Disable Jekyll processing | `.nojekyll` |

`view/web/` fetches `../build/hw_atlas_view.wasm` with a relative URL, so keep `view/web/` and
`view/build/` as siblings. No npm build step, CDN, font or server-side code is involved.

### Enable GitHub Pages (one-time, on GitHub)

1. Open **Settings → Pages → Build and deployment**.
2. **Source:** `Deploy from a branch`.
3. **Branch:** `main`, folder **`/ (root)`** → **Save**.
4. Wait for the Pages deployment (~1 minute), then open
   <https://tdizhere.github.io/profiler/>. The root `index.html` forwards to `view/web/`
   (keeping `#route`, `#measure`, `#atlas`, `#proof` hash links).

Any other static host works the same way: serve the repository root and open `/view/web/`, or
serve `view/` as the site root and open `/web/`.

### Run locally

```powershell
cd view
node tools/serve.mjs          # zero-dependency static server -> http://localhost:8137/web/
```

Opening `view/web/index.html` directly from `file://` does **not** work in modern browsers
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
├─ index.html              redirect to view/web/ for GitHub Pages root
├─ .nojekyll               serve files as-is on GitHub Pages
├─ hw_ir.json              measured HW-IR v3 Atlas (source of truth, 24,769 B)
├─ hw_ir.md                human-readable hardware measurements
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
