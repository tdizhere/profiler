# HW-ATLAS VIEW — measured wasm profile

All numbers below are copied from a real run of `node tools/profile.mjs` against the release
wasm `build/hw_atlas_view.wasm` (machine-readable copy: `build/profile.json`).

- **module**: `build/hw_atlas_view.wasm` · 140,482 B · sha256 `0d85d2a5ba395544d84dfe90890e1f10fb68159f5fda9c4312e8e852facfff32`
- **host**: Node v20.11.0 · win32 x64 · 11th Gen Intel(R) Core(TM) i5-11320H @ 3.20GHz (8 logical CPUs)
- **run timestamp**: `2026-12-29T18:23:24.231Z`
- **reproduce**: `cd view && node tools/build.mjs && node tools/profile.mjs`

Timings are wall-clock measurements from `process.hrtime.bigint()` on this machine and move by a
few percent between runs (occasional multi-hundred-µs outliers are OS/GC pauses; the median is
the stable figure). Correctness results are deterministic and bit-exact on every run.

## 1. Code size

| Artifact | Bytes | Ratio vs raw |
|---|---:|---:|
| wasm raw | 140,482 | 100.0% |
| wasm gzip -9 | 51,093 | 36.4% |
| wasm brotli -11 | 41,188 | 29.3% |
| wasm base64 chars (in `build/wasm_embed.js`) | 187,312 | 133.3% |
| `build/wasm_embed.js` on disk | 187,421 | 133.4% |

The `build/` wasm has **zero imports** (`WebAssembly.Module.imports` is `[]`) and 11 exports:
`memory`, `__wasm_call_ctors`, `blood_alloc`, `blood_free`, `__blood_last_trap_ptr`, `hb_ping`,
`hb_model`, `hb_route`, `hb_atlas`, `hb_verify`, `hb_occupancy`.

## 2. Correctness proof — 11/11 checks PASS

| # | Check | Result | Evidence |
|---:|---|:---:|---|
| 1 | wasm exports (and instantiation) | PASS | 11 exports: `__blood_last_trap_ptr, __wasm_call_ctors, blood_alloc, blood_free, hb_atlas, hb_model, hb_occupancy, hb_ping, hb_route, hb_verify, memory` |
| 2 | `hb_ping() === 0x48424952` | PASS | `0x48424952` (1212303698) == 0x48424952 |
| 3 | `hb_model` returns the exact embedded `hw_ir.json` | PASS | n=24769 B == 24769 B file size · byte-for-byte identical (sha256 `c6386dc1859dee97…`) · parsed JSON deep-equals `../hw_ir.json` · small buffer (8 B) → 0 |
| 4 | `hb_verify` recomputes all 4 reference regimes | PASS | 192/192 reference cells matched (of 576 cells, 4 regimes) · mismatches 0 · hop mismatches 0 · max \|Δ\| 4.98e-5 µs ≤ 0.0002 µs tol |
| 5 | `hb_route` (flags=0) reproduces the stored 4×12×12 atlas | PASS | 576 calls = 144 reachable + 48 diagonal + 384 unreachable · max \|Δ\| 0.000050 µs < 1e-3 (worst: 16MiB ram→cpu_l1d, solo 1792.6108 vs ref 1792.6108) · cost mismatch 0 · hop mismatch 0 · shape 0 · atlas_ref 0 · atlas_delta 0 · eff_gbs 0 · unreachable 0 |
| 6 | `hb_atlas` live 12×12 matrices match the stored atlas | PASS | 4 regimes × 144 cells = 576 cells · max \|Δ\| 0.000050 µs < 1e-3 · cost mismatch 0 · hop mismatch 0 · shape 0 · flags=1 64B ram→vram = 23.2267 µs (expected 23.2267 µs, `h2d_pg`) |
| 7 | `hb_route` flags=1 allows pageable alternates (vs independent Dijkstra oracle) | PASS | 576 calls vs JS oracle (192 reachable incl. 48 diagonal, 384 unreachable) · max \|Δ\| 0.000000 µs · mismatches 0 · hop 0 · field 0 · atlas_ref non-null 0 · cells differing from flags=0: 64B=8, 4KiB=8, 1MiB=0, 16MiB=0 (expected 8, 8, 0, 0) · ram→vram 64 B flags=1: 23.2267 µs via `h2d_pg` (expected 23.2267 µs) · spot checks 5/5 ok |
| 8 | contention scaling `total_us = solo_us × contend_milli / 1000` | PASS | ram→vram 16 MiB: 1×→5988.43 µs, 1.131×→6772.92 µs, 1.231×→7371.76 µs, 0.788×→4718.89 µs (solo 5988.4346 µs, eff_gbs constant 2.8016) · nvme→gpu_reg 16 MiB: 1×→17363.28 µs, 1.131×→19637.88 µs, 1.231×→21374.20 µs · violations 0 |
| 9 | route edge cases: src==dst, bad_node, unreachable, small buffers | PASS | 14/14 edge assertions passed (diagonal, 2× non-regime diagonal, 3× bad_node, 5× unreachable, 4× undersized buffer → 0) · violations 0 |
| 10 | `hb_occupancy` matches the ABI formula (spots + grid + guards) | PASS | (24,4,0,49152) → blk_sm 8, 32 warps, 1024 thr, 100.0% · (80,8,0,49152) → Rw 2560, Wa 8, by_regs 3, blk_sm 3, 24 warps, 768 thr, 75.0% · grid 720/720 in tolerance (max \|Δ\| 0, max occ \|Δ\| 0) · guard 5 cases → blk_sm 0, mismatches 0 |
| 11 | `build/wasm_embed.js` mirrors the current wasm | PASS | `window.HW_WASM_B64` decodes to 140,482 B (identical to 140,482 B wasm), base64 187,312 chars |

**Result: 11/11 checks passed.**

### `hb_route` (flags=0) vs stored atlas, per regime

| Regime | Bytes | Calls | Reachable | Diagonal | Unreachable | Max \|Δ\| (µs) | Cost mismatch | Hop mismatch | Worst cell (solo vs ref, µs) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 64B | 64 | 144 | 36 | 12 | 96 | 0.000048 | 0 | 0 | cpu_l2→cpu_cores (0.0045 vs 0.0045) |
| 4KiB | 4,096 | 144 | 36 | 12 | 96 | 0.000050 | 0 | 0 | ram→cpu_l1d (0.6108 vs 0.6108) |
| 1MiB | 1,048,576 | 144 | 36 | 12 | 96 | 0.000048 | 0 | 0 | cpu_l2→cpu_cores (0.0045 vs 0.0045) |
| 16MiB | 16,777,216 | 144 | 36 | 12 | 96 | 0.000050 | 0 | 0 | ram→cpu_l1d (1792.6108 vs 1792.6108) |

The ≤ 0.000050 µs residual is exactly the 4-decimal rounding of the stored reference values
(half-ULP = 0.00005 µs); `hb_verify`'s 0.0002 µs tolerance covers it, and `hb_route` stays three
orders of magnitude inside the 1e-3 µs contract.

### `hb_verify` per regime

| Regime | Bytes | Reference cells | Matched | Mismatches | Hop mismatches | Max abs err (µs) | ok |
|---|---:|---:|---:|---:|---:|---:|:---:|
| 64B | 64 | 48 | 48 | 0 | 0 | 4.80e-5 | yes |
| 4KiB | 4,096 | 48 | 48 | 0 | 0 | 4.98e-5 | yes |
| 1MiB | 1,048,576 | 48 | 48 | 0 | 0 | 4.80e-5 | yes |
| 16MiB | 16,777,216 | 48 | 48 | 0 | 0 | 4.98e-5 | yes |

### Spot values called out in the contract

- `hb_route(ram=1 → vram=6, 64 B, flags=1, contend=1000)`: **23.2267 µs** via `h2d_pg`
  (`overhead 23.2 µs + 64 B / (2.394 GB/s × 1000)` = 23.226734 µs), `atlas_ref_us = null`,
  `atlas_delta_us = null`. With `flags=0` the same call gives **28.5227 µs** via `h2d_pin`
  (matches `all_pairs_atlas["64B"].cost_us[1][6] = 28.5227`).
- Pageable alternates only change a shortest path where `h2d_pg` wins on fixed overhead:
  8 cells in the 64 B matrix and 8 cells in the 4 KiB matrix, 0 cells at 1 MiB and 16 MiB
  (verified against the independent JS Dijkstra oracle over `model.edges`).
- `hb_route(ram → vram, 16 MiB, flags=0, contend=1000)`: solo = total = **5988.4346 µs**,
  eff 2.8016 GB/s, `atlas_ref_us = 5988.4346`, `atlas_delta_us ≈ 3.6e-5 µs`;
  contend 1131 → 6772.92 µs, 1231 → 7371.76 µs, 788 → 4718.89 µs.
- `hb_occupancy(24, 4, smem 0/49152)`: Rw 768, Wa 4, by_blocks 16, by_warps 8, by_regs 21,
  by_smem 16 → blk_sm 8, warps_sm 32, threads_sm 1024, occupancy 100.0 %.
- `hb_occupancy(80, 8, smem 0/49152)`: Rw 2560, Wa 8, by_blocks 16, by_warps 4, by_regs 3,
  by_smem 16 → blk_sm 3, warps_sm 24, threads_sm 768, occupancy 75.0 %.

## 3. Performance (`process.hrtime.bigint`)

| Benchmark | Calls | Avg | Median | p95 | Min | Max | Total | Notes |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| instantiate (full: compile + inst + ctors) | 15 runs | 0.320 ms | **0.248 ms** | — | 0.226 ms | 0.663 ms | 4.800 ms | cold first call (fresh process): 0.630 ms |
| `WebAssembly.compile` only | 15 runs | 0.174 ms | **0.173 ms** | — | 0.167 ms | 0.189 ms | 2.617 ms | compile phase alone |
| `new WebAssembly.Instance` (precompiled module) + ctors | 50 runs | 98.670 µs | **34.150 µs** | — | 28.800 µs | 778.80 µs | 4933.5 µs | instantiate phase alone (avg skewed by one GC/page-zeroing outlier) |
| `hb_model` copy (24 769 B) | 2,000 | 0.5950 µs | — | — | — | — | 1.190 ms | total-loop timing · **41.6 GB/s** copy · returns 24 769 B |
| `hb_verify` (4 regimes × 144 cells) | 100 | 74.754 µs | 72.000 µs | 86.800 µs | 68.200 µs | 162.10 µs | 7.475 ms | recompute + compare 192 reference cells |
| `hb_atlas(16777216, 0)` | 500 | 39.379 µs | 38.500 µs | 42.900 µs | 37.000 µs | 68.700 µs | 19.689 ms | full 12×12 matrix JSON |
| `hb_route` mixed (20k deterministic calls) | 20,000 | 2.578 µs | 1.500 µs | 7.000 µs | 0.600 µs | 155.00 µs | 51.565 ms | 4 regimes × 12×12 nodes, 15 % flags=1, contention 1.000/1.131/1.231/0.788 · **387,860 calls/s** |
| `hb_route` reachable-only mixed | 10,000 | 5.900 µs | 5.800 µs | 8.300 µs | 2.600 µs | 1466.1 µs | 58.995 ms | reachable non-diagonal pairs only · **169,505 calls/s** |
| `hb_route` hotspot ram→vram 16 MiB flags=0 | 5,000 | 5.098 µs | 5.000 µs | 5.300 µs | 4.800 µs | 19.900 µs | 25.490 ms | 1-hop path (5988.43 µs result) |
| `hb_route` hotspot nvme→gpu_reg 16 MiB flags=0 | 2,000 | 8.122 µs | 7.800 µs | 9.300 µs | 7.600 µs | 35.500 µs | 16.244 ms | 5-hop path (17363.28 µs result) |
| `hb_occupancy` mixed | 20,000 | 0.6290 µs | 0.6000 µs | 0.8000 µs | 0.4000 µs | 82.600 µs | 12.579 ms | mixed R/W/smem inputs |

- Linear memory after profiling: **1,179,648 B** (1.13 MiB); caller output buffer: 65,536 B at
  ptr 1,102,032 (allocated once with `blood_alloc(65536, 16)`).
- Average `hb_route` JSON result size (mixed 20k calls): **268 B** (range roughly 30–600 B:
  `bad_node`/`unreachable` answers are tiny, full multi-hop routes carry the `steps` array).
- Instantiation is ~0.25 ms median, so the browser HUD's "init ms" (instantiate + `hb_model` +
  `hb_verify` if the UI calls it) stays well under 1 ms of wasm work.

## 4. What was optimised

- **Release build only**: `blood build … --release --target wasm32-unknown-unknown --emit cdylib`
  (LLVM 23.1.7 `wasm-ld`), reproducible bit-for-bit (rebuilding produces the same sha256
  `0d85d2a5…`). There is no debug fallback in `tools/build.mjs`.
- **Embedded compact data**: the whole 24,769-byte `hw_ir.json` text lives inside the wasm as a
  static string (`hb_model` is a plain `memcpy`-class loop at ~0.6 µs / ~42 GB/s), plus typed
  flat tables for nodes, edges and the 4×576 atlas cost/hop matrices compiled directly into
  code/data — no JSON parsing on the Blood side for routing or verification.
- **O(N²) Dijkstra over 12 nodes**: shortest paths run over the 12-node atlas graph with a
  dense-scan Dijkstra (no heap, no allocations); all-pairs for one regime is 12 runs, and a
  single `hb_route` call costs ~5 µs including JSON formatting into the caller's buffer.
- **No allocations in JS beyond output buffers**: the caller allocates its output buffer once
  with `blood_alloc(65536, 16)` and only re-creates the `Uint8Array(memory.buffer)` view after a
  call (memory may grow). Blood builds each JSON reply in a temporary `Bytes`, then copies it
  into the caller's `[u8]` slice (returning 0 if the slice is too small), so the JS side does no
  per-call heap allocation and no string concatenation.
- **Single-pass verification**: `hb_verify` recomputes all 4 regimes (4 × 12 Dijkstra runs) and
  compares against the embedded reference matrices in ~75 µs total.
- **Embedded wasm fallback**: `build/wasm_embed.js` carries the base64 of the exact same wasm
  (187,312 chars) so the module still boots if the HTTP `fetch` of `hw_atlas_view.wasm` fails
  (the app itself is served over HTTP because browsers block ES modules on `file://`); it is
  regenerated by `tools/build.mjs` / `tools/embed.mjs`.

## 5. How to re-measure

```powershell
cd view
node tools/build.mjs      # blood check + release wasm + build/wasm_embed.js
node tools/profile.mjs    # 11 checks, timings, sizes -> build/profile.json + Markdown on stdout
```

`profile.mjs` exits non-zero if any correctness check fails; `build/profile.json` holds the full
structured evidence (per-regime deltas, every contention case, occupancy grid, instantiation
samples, raw timing summaries, sizes, sha256, host info).
