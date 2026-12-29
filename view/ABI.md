# HW-ATLAS VIEW — build contract (shared between core / frontend / profiling)

Single deliverable: a **Blood → WebAssembly** app inside `view/` that visualises
`../hw_ir.json` (the measured HW-IR v3 Atlas for LENOVO LNVNB161216) as a physical
hardware blueprint with every measured cost edge, live route-cost maths, and proof
against the stored atlas. **Nothing outside `view/` may be modified or created.**

## Toolchain (already installed, not on default PATH)

- `blood` 0.0.26: `C:\Users\tanma\AppData\Local\Programs\Blood\bin\blood.exe`
- LLVM 23.1.7 (clang, wasm-ld): `C:\Users\tanma\AppData\Local\Programs\llvm-23.1.7\bin`
- Node v20.11.20, Python 3.12.1, Chrome at `C:\Program Files\Google\Chrome\Application\chrome.exe`

Build wasm (from `view/`):

```
$env:Path = "C:\Users\tanma\AppData\Local\Programs\Blood\bin;C:\Users\tanma\AppData\Local\Programs\llvm-23.1.7\bin;" + $env:Path
blood build hw_atlas_view.main --target wasm32-unknown-unknown --emit cdylib --release -o build\hw_atlas_view.wasm
```

`blood check` = type/ownership check; `blood test --engine vm` runs `test "..."` blocks in the
VM (native linking is unavailable on this box, so always pass `--engine vm`).

## File ownership (do not edit files owned by another agent)

| Owner | Files |
|---|---|
| core (main agent) | `view/package.blood`, `view/main.blood`, `view/atlas.blood`, `view/ir_data.blood`, `view/tools/gen_ir.py`, `view/build/hw_atlas_view.wasm` |
| frontend | `view/web/index.html`, `view/web/style.css`, `view/web/app.js`, `view/web/*.js` (extra modules ok) |
| profiling/docs | `view/tools/build.mjs`, `view/tools/serve.mjs`, `view/tools/profile.mjs`, `view/README.md`, `view/PROFILE.md`, `view/build/wasm_embed.js` (generated) |

`view/ABI.md` (this file) is read-only reference.

## wasm ABI (exports of `build/hw_atlas_view.wasm`)

Runtime also exports `memory`, `__wasm_call_ctors`, `blood_alloc(len, align) -> ptr`,
`blood_free(ptr, len)`. JS side: allocate an output buffer with
`blood_alloc(cap, 16) >>> 0`, refresh the `Uint8Array(memory.buffer)` **after** every call
(memory may grow), read `n` UTF-8 bytes, optional `blood_free`. `u64` args/returns cross as
JS `BigInt`; `u32` as JS number. All strings are UTF-8 JSON.

### `hb_ping() -> u32`
Returns `0x48424952` ("HBIR").

### `hb_model(out: [u8]) -> u64`
Copies the exact embedded `../hw_ir.json` text (compact, 24 769 bytes) into `out`; returns its
length (does not copy if `out.len` is too small). The frontend gets **all** hardware data from
here at runtime — never fetch `hw_ir.json` directly in the browser.

### `hb_route(src: u32, dst: u32, bytes: u64, flags: u32, contend_milli: u32, out: [u8]) -> u64`
Shortest-cost route on the 12-node atlas graph for a payload of `bytes` bytes.

- Node indices = order of `all_pairs_atlas.regimes["64B"].nodes`:
  `0 nvme, 1 ram, 2 cpu_l3, 3 cpu_l2, 4 cpu_l1d, 5 cpu_cores, 6 vram, 7 gpu_l2, 8 gpu_l1, 9 gpu_smem, 10 gpu_const, 11 gpu_reg`.
- Routing graph = `edges` where both endpoints are atlas nodes, `src != dst`; `flags & 1`
  (pageable alternates allowed) includes `h2d_pg` / `d2h_pg`; default (`flags=0`) excludes them
  (this is what reproduces `all_pairs_atlas` exactly).
- Edge cost (µs): `overhead = max(fixed_us, lat_ns/1000)` (treat missing as 0) +
  `bytes/(bw_gbs*1000)` when `bw_gbs` is present (non-null), else no bandwidth term.
- `solo_us` = sum of edge costs along the min-cost path (ties → fewer hops).
  `total_us = solo_us * contend_milli / 1000`. `eff_gbs = bytes / (solo_us*1000)` (0 if solo 0).
- `atlas_ref_us` = `all_pairs_atlas.regimes[label].cost_us[src][dst]` when `bytes` is one of
  `[64, 4096, 1048576, 16777216]` **and** `flags == 0`, else `null`; `atlas_delta_us = solo_us - ref`.
- `src == dst` → solo 0, hops 0, path `[src_id]`, steps `[]`.
- Unreachable → `{"ok":false,"error":"unreachable",...}`; bad index → `{"ok":false,"error":"bad_node"}`.
- Returns bytes written to `out` (0 if the buffer is too small). Buffer cap 65 536 is plenty.

JSON shape:

```json
{"ok":true,"src":1,"dst":6,"src_id":"ram","dst_id":"vram","bytes":16777216,"flags":0,
 "contend_milli":1000,"solo_us":5988.4346,"total_us":5988.4346,"eff_gbs":2.8016,
 "hops":1,"path":["ram","vram"],"bottleneck":"h2d_pin","bottleneck_src":"ram",
 "bottleneck_dst":"vram","bottleneck_frac":1.0,"atlas_ref_us":5988.4346,
 "atlas_delta_us":0.0,
 "steps":[{"src":"ram","dst":"vram","mode":"h2d_pin","fixed_us":28.5,"lat_ns":null,
   "bw_gbs":2.815,"overhead_us":28.5,"bw_term_us":5959.9346,"cost_us":5988.4346,
   "note":"pch_a0bc Gen3x4; alloc=3324.3us"}]}
```

### `hb_atlas(bytes: u64, flags: u32, out: [u8]) -> u64`
All-pairs matrix at payload `bytes`: `{"nodes":[...12 ids...],"bytes":64,"flags":0,
"cost_us":[[...12 numbers or null...] x12],"hops":[[...12 ints or -1...] x12]}`.
Diagonal cost 0.0 / hops 0; unreachable `null` / `-1`.

### `hb_verify(out: [u8]) -> u64`
Recomputes all 4 reference regimes (`64B, 4KiB, 1MiB, 16MiB`, flags=0) and compares to the
embedded `all_pairs_atlas` matrices. Tolerance 0.0002 µs (reference is stored rounded to 4
decimals). `matched` counts non-null reference cells within tolerance and equal hops.
`mismatches` = (cost bad + hop bad) cells. Shape:

```json
{"ok":true,"tol_us":0.0002,"regimes":4,"total_cells":576,"reference_cells":0,
 "matched":0,"mismatches":0,"max_abs_err_us":0.0,"hop_mismatches":0,
 "per_regime":[{"label":"64B","bytes":64,"reference_cells":0,"matched":0,
   "mismatches":0,"max_abs_err_us":0.0,"hop_mismatches":0,"ok":true}]}
```

### `hb_occupancy(regs: u32, warps: u32, smem_blk: u32, smem_sm: u32, out: [u8]) -> u64`
Plaquette maths from `hw_ir.md` EQ:

```
Rw    = ceil(32*R/256)*256          (regs per warp, 256 granule)
Wa    = ceil(W/4)*4                 (warps alloc per block, 4 granule)
blkSM = min(16, 32//Wa, 65536//(Wa*Rw), (smemSM//smemBlk if smemBlk>0 else 16))
```

JSON: `{"ok":true,"regs":24,"warps":4,"smem_blk":0,"smem_sm":49152,"Rw":768,"Wa":4,
"by_blocks":16,"by_warps":8,"by_regs":21,"by_smem":16,"blk_sm":8,"warps_sm":32,
"threads_sm":1024,"occupancy_pct":100.0}`. Guard: `regs==0 || warps==0 || (smem_blk>0 && smem_sm<smem_blk)` → `blk_sm=0`, `ok` stays true but zeros. `warps_sm = blk_sm*Wa`,
`threads_sm = blk_sm*W*32`, `occupancy_pct = 100*warps_sm/32`.

## Data facts the frontend should know

- `model.nodes` (17): `nvme, vmd_9a0b, cpu_cores, cpu_l1d, cpu_l2, cpu_l3, ram, igpu,
  pch_a0bc, wddm, vram, gpu_l2, gpu_sm, gpu_l1, gpu_smem, gpu_const, gpu_reg` — fields
  `id, scale, kind, cap, detail`.
- `model.edges` (17): fields `src, dst, mode, fixed_us, bw_gbs, lat_cyc, lat_ns, note`; null
  where absent. Edge label in the UI = `mode` + key numbers.
- `model.all_pairs_atlas.regimes` has `nodes` (12), `cost_us`, `hops`; `spotlights` has 13
  ready-made routes with `path, hops, total_us, eff_gbs, bottleneck, bytes`.
- Structural (uncosted) physical links for the blueprint: NVMe → VMD 9A0B → PCH/root complex,
  CPU/IMC ↔ RAM, CPU ↔ PCH A0BC (Gen3 x4 active, max x16) ↔ dGPU, PCH → WDDM → GPU SM (launch),
  CPU/IMC ↔ Iris Xe iGPU (shared DDR4, Optimus muxless, **no measured edge**).

## Frontend requirements (`view/web/`)

- Pure static HTML/CSS/ES modules, zero network/CDN/external fonts. Serve from `view/` root
  (e.g. `http://localhost:8080/web/`). Loader: `fetch('../build/hw_atlas_view.wasm')`;
  if that fails (e.g. missing MIME or blocked fetch), inject `../build/wasm_embed.js` (`window.HW_WASM_B64`, base64 wasm)
  and decode. `window.HW_WASM_B64` is generated by the profiling agent.
- Blueprint tab: SVG physical topology (zones: NVMe→VMD, CPU SoC with L3→L2→L1d→cores and
  direct RAM→cores triad, RAM 1×DIMM, iGPU dimmed/unmeasured, PCH A0BC, WDDM, dGPU GTX 1650
  with VRAM→L2→L1/shared→const/smem→regs + 14 SM compute + shfl self-loop). All 17 measured
  edges drawn with labels (fixed µs, GB/s, cyc/ns where present); pageable alternates
  (`h2d_pg`, `d2h_pg`) hidden by default behind a toggle. Click/hover nodes and edges →
  inspector (specs from `model.nodes`, incident measured edges, formula). Blueprint styling:
  dark engineering grid, colour-coded zones, legend, SVG title block, readable at 1440-1920 px.
- Route Lab (sidebar or tab): src/dst selects (12 atlas nodes), payload presets 64 B / 4 KiB /
  1 MiB / 16 MiB + custom bytes, allow-pageable toggle, contention select
  (none 1.000×, `h2d_pin_16m+cpu_ram_read_stream` 1.131×, `h2d_pin_16m+nvme_direct_16m` 1.231×,
  `h2d_async_16m+gpu_fp32_compute` 0.788×). Calls `hb_route`; shows total, eff GB/s,
  bottleneck share, and the **per-hop arithmetic** (`overhead + B/(bw·1000)`), atlas ref &
  delta; draws the route onto the blueprint.
- Measurements tab: charts/tables from model: GPU memory ladder, bank conflict curve
  (fit `32+2w`), barrier curve (`25.6+2W`), coalescing stride, cache-op matrix (.ca/.cg/.nc/.cs),
  8×8 coherence heatmap, DDR4 BW scaling, CPU cache/TLB, GPU ALU latencies + throughput
  (fp32/fp16x2/int32/dual/dp4a), NVMe/PCIe tables, contention matrix, online-vs-measured traps,
  safety envelope. All numbers from `model` (no hardcoded measurements).
- Atlas tab: 12×12 matrix computed live via `hb_atlas` for selected regime; log colour scale;
  click cell → Route Lab; shows hops and verify status.
- Math/Proof tab: formula derivation, `hb_verify` live result (cells matched / max |Δ|),
  occupancy calculator driven by `hb_occupancy` (R, W, smem/block, smem/SM inputs with
  Rw/Wa/blkSM breakdown), contention multipliers, cycle↔ns conversion (`eff_clk_mhz`).
- Perf HUD (always visible in header): wasm raw size, init ms (instantiate + hb_model),
  last route µs, avg route µs over a quick benchmark, model bytes.
- Aesthetic: polished, blueprint/technical, responsive ≥1280 px, no build step for the web files.
