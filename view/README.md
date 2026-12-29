# HW-IR v3 Atlas — Hardware Blueprint Visualiser

A **Blood → WebAssembly** app that turns the measured HW-IR v3 Atlas for this laptop
(`LENOVO LNVNB161216`, `hw_ir.json` in the repo root) into an interactive physical hardware
blueprint: every measured cost edge, a live route-cost calculator, occupancy maths, and an
in-browser proof of the routing model against the stored all-pairs atlas.

- **Core (Blood → wasm)**: embeds the complete `hw_ir.json` text and the typed edge/atlas tables,
  runs an O(N²) Dijkstra over the 12-node cost graph, formats all JSON answers into a
  caller-provided buffer.
- **Frontend (`web/`)**: pure static HTML/CSS/ES modules — zero build step, zero network/CDN,
  zero external fonts. Blueprint, Route Lab, Measurements, Atlas, Math/Proof tabs + a perf HUD.
- **Tooling (`tools/`)**: four zero-dependency Node 20 ESM scripts (build, embed, serve, profile).

The visualiser lives inside `view/` (frontend modules in `view/web/`, wasm in `view/build/`);
the repo-root `README.md`, `index.html` (the primary app shell) and `.nojekyll` exist so the
repository can be published directly on GitHub Pages.

## Quick start

Paths in the scripts resolve relative to the scripts themselves, so they work from `view/` or
from the repo root (`node view/tools/...`).

```powershell
# 1. Build the release wasm + base64 embed (Blood 0.0.26 + LLVM 23.1.7)
cd view
node tools/build.mjs

# 2. Serve the repo root and open the app
node tools/serve.mjs                 # default port 8137
# -> http://localhost:8137/          (the app itself, same layout as GitHub Pages)
# -> http://localhost:8137/view/web/ (identical secondary shell)

# 3. Verify the ABI and measure performance (writes build/profile.json)
node tools/profile.mjs
```

### Hosting on GitHub Pages

The site is **pure static files — no build step is needed on the host** because the release wasm
and its base64 fallback are committed. The repo-root `index.html` **is the app itself** (no
redirect, no intermediate page), so the Pages URL opens straight into the blueprint:

| What | Path |
|---|---|
| **App entry — served directly at the site root** | `index.html` (repo root) — shell referencing `view/web/style.css` + `view/web/app.js` |
| Secondary shell (when `view/` is the site root, or for `/view/web/`) | `view/web/index.html` |
| Frontend JS / CSS modules | `view/web/*.js`, `view/web/style.css` |
| Wasm loaded at runtime | `view/build/hw_atlas_view.wasm` |
| Base64 wasm fallback | `view/build/wasm_embed.js` |
| Disable Jekyll processing | `.nojekyll` (repo root) |

How the paths work: the root shell loads `view/web/app.js` as an ES module; all module imports
resolve relative to the module URL, and `wasm.js` resolves its wasm/embed URLs with
`new URL('../build/hw_atlas_view.wasm', import.meta.url)` — i.e. always `view/build/…`, no
matter whether the page was opened at `/`, at `/view/web/`, or on another host. The two shells
are identical except for the two asset URLs (`style.css` / `app.js` vs `view/web/style.css` /
`view/web/app.js`).

To publish from the GitHub repo `https://github.com/tdizhere/profiler`:

1. Push the `main` branch (the prebuilt wasm, embed, root `index.html` and all `view/web/` files
   are tracked).
2. On GitHub open **Settings → Pages → Build and deployment**.
3. Source: **Deploy from a branch**; Branch: **`main`**; folder: **`/ (root)`** → **Save**.
4. After the Pages build finishes (~1 minute) open
   **`https://tdizhere.github.io/profiler/`** — that is the app, directly.
   (`https://tdizhere.github.io/profiler/view/web/` also still works.)

No custom headers, redirects or environment variables are required: the server must simply serve
`.wasm` as `application/wasm` (GitHub Pages and `tools/serve.mjs` both do). The base64
`wasm_embed.js` fallback still covers a blocked or failed `.wasm` fetch. Opening the files from
`file://` does not work because browsers block ES modules on opaque origins.

Any other static host works the same way: publish the repo root and open `/`. If you can only
publish the `view/` directory, serve it as the site root and open `/web/`.

Requirements:

- **Node ≥ 20** (tested with v20.11.0). No npm packages are used or needed.
- **Blood 0.0.26** at `C:\Users\tanma\AppData\Local\Programs\Blood\bin\blood.exe`
  (override with `BLOOD_BIN`).
- **LLVM 23.1.7** (`clang`, `wasm-ld`) at `C:\Users\tanma\AppData\Local\Programs\llvm-23.1.7\bin`
  (override with `LLVM_BIN`).

`tools/build.mjs` prepends both bin dirs to `PATH` for its child processes only, runs
`blood check`, then

```text
blood build hw_atlas_view.main --target wasm32-unknown-unknown --emit cdylib --release -o build/hw_atlas_view.wasm
```

and finally writes `build/wasm_embed.js`. It **never** falls back to a debug build: if the release
flags fail it stops and points at `blood build -h`. The build is reproducible (rebuilding gives
the same wasm sha256).

### `tools/serve.mjs`

Tiny static server that mirrors the GitHub Pages layout for the **repository root**.

- `node tools/serve.mjs [--port N]` — default port **8137**.
- `http://localhost:<port>/` serves the repo-root `index.html` — the app itself, no redirect.
- `http://localhost:<port>/view/web/` serves the secondary shell; both load
  `view/web/*`, `view/build/hw_atlas_view.wasm` and (on failure) `view/build/wasm_embed.js`.
- MIME types for `.html`, `.js`/`.mjs`, `.css`, `.wasm` (`application/wasm`), `.json`, `.svg`,
  `.png`, fonts, …
- Resolved paths must stay inside the repo root (encoded/backslash traversal → 403), responses
  carry `Cache-Control: no-store, no-cache, must-revalidate` + `Pragma: no-cache` + `Expires: 0`.

### `tools/profile.mjs`

Zero-dependency Node harness that instantiates `build/hw_atlas_view.wasm` and runs the full
contract verification plus performance measurements (see [`PROFILE.md`](PROFILE.md) for the
latest measured numbers):

- ABI sanity: `hb_ping()`, `hb_model` byte-for-byte equality with `../hw_ir.json` (24 769 B),
  `hb_verify` (192/192 reference cells, 0 mismatches), `hb_route` against all 4 × 12 × 12 atlas
  cells, `hb_atlas` matrices, flags=1 pageable alternates against an independent JS Dijkstra
  oracle, contention scaling, `hb_occupancy` against the ABI formula, edge cases.
- Timing with `process.hrtime.bigint()`: instantiate (median of N), `hb_model`, `hb_verify`,
  `hb_atlas(16777216, 0)`, 20 000 mixed `hb_route` calls, 20 000 `hb_occupancy` calls.
- Sizes (raw / gzip-9 / brotli-11 / base64), linear memory footprint.
- Writes `build/profile.json`, prints a Markdown report to stdout, exits non-zero on any failed
  check.

### `tools/embed.mjs`

Regenerates only `build/wasm_embed.js` from an existing wasm
(`node tools/embed.mjs [--in …] [--out …]`). Its exported `embedWasm()` is called by
`build.mjs`; `profile.mjs` does not depend on it.

### Opening without a server

ES modules only load over HTTP(S), so `file://` cannot work: run `node tools/serve.mjs` (or any
static HTTP server — root it at the repo root and open `/`, or at `view/` and open `/web/`).
When the `.wasm` fetch fails over HTTP, the loader injects `view/build/wasm_embed.js`, which
sets `window.HW_WASM_B64` (base64 of the exact same wasm) so the module instantiates from memory;
`tools/profile.mjs` verifies that embed is byte-identical to the release wasm.

## File map

```text
view/
├─ ABI.md                  wasm ABI contract (exports, JSON shapes, data facts) — shared reference
├─ README.md               this file
├─ PROFILE.md              measured sizes, timings and correctness proof for the current wasm
├─ package.blood           Blood package manifest (entry hw_atlas_view.main)
├─ main.blood              @export ABI entry points (copy JSON reply into caller buffer)
├─ atlas.blood             routing graph, O(N²) Dijkstra, JSON writers, verify + occupancy maths
├─ ir_data.blood           GENERATED typed tables + embedded hw_ir.json text (by tools/gen_ir.py)
├─ tools/
│  ├─ gen_ir.py            generates ir_data.blood from ../hw_ir.json
│  ├─ build.mjs            blood check + release wasm build + embed + size report
│  ├─ embed.mjs            wasm -> build/wasm_embed.js (window.HW_WASM_B64)
│  ├─ serve.mjs            static server for view/ (default port 8137)
│  └─ profile.mjs          ABI verification + performance harness -> build/profile.json
├─ web/                    ← FRONTEND modules: everything a static host needs is here + ../build/
│  ├─ index.html           secondary shell (the repo-root index.html is the primary app entry)
│  ├─ style.css            dark engineering-blueprint styling (+ route/pageable states)
│  ├─ app.js               boot, tabs, HUD, blueprint↔route↔atlas↔proof wiring, window.__HW
│  ├─ wasm.js              wasm loader + JSON ABI wrapper (fetch, or wasm_embed.js fallback)
│  ├─ util.js              small helpers (base64, script injection, formatting, …)
│  ├─ bp-data.js           blueprint geometry (zones, node/edge lanes, plates, notes)
│  ├─ blueprint.js         SVG topology: 17 cost edges, route overlay, inspector, legend
│  ├─ route.js             Route Lab: hb_route form, presets, contention, per-hop arithmetic
│  ├─ measure.js           Measurements: every raw sweep as cards, tables and notes
│  ├─ charts.js            dependency-free inline SVG line/bar chart primitives
│  ├─ atlas.js             12×12 live hb_atlas matrix (regimes/custom/pageable), click→route
│  └─ proof.js             hb_verify hero, formula cards, occupancy calculator, cycle↔ns
└─ build/                  generated artifacts (committed so static hosts need no build)
   ├─ hw_atlas_view.wasm   release wasm module (Blood -> wasm32-unknown-unknown)
   ├─ wasm_embed.js        window.HW_WASM_B64="…" (base64 of the wasm, fetch-failure fallback)
   └─ profile.json         machine-readable output of tools/profile.mjs
```

## wasm ABI (summary)

Full contract: [`ABI.md`](ABI.md). The module has **no imports** and exports `memory`,
`__wasm_call_ctors()` (call once after instantiation), `blood_alloc(len, align) -> ptr`,
`blood_free(ptr, len)`, and five JSON entry points. Slice parameters (`out: [u8]`) lower to
`(ptr: u32, cap: u32)`; `u64` args cross as JS `BigInt`, `u32` as JS number; every `hb_*` JSON
function returns the number of UTF-8 bytes written (`u64`, 0 if the buffer is too small). Always
re-create the `Uint8Array(memory.buffer)` view after a call, since memory may grow.

| Export | Signature (wasm) | Returns |
|---|---|---|
| `hb_ping` | `() -> u32` | `0x48424952` ("HBIR") |
| `hb_model` | `(out_ptr, out_cap) -> u64` | copies the exact embedded `hw_ir.json` text (24 769 B); n bytes |
| `hb_route` | `(src, dst, bytes: u64, flags, contend_milli, out_ptr, out_cap) -> u64` | shortest-cost route JSON: `solo_us`, `total_us = solo_us·contend_milli/1000`, `eff_gbs`, `hops`, `path`, `bottleneck*`, `atlas_ref_us`/`atlas_delta_us` (when `bytes ∈ {64, 4096, 1048576, 16777216}` and `flags == 0`), `steps[]` with per-hop `overhead_us`, `bw_term_us`, `cost_us` |
| `hb_atlas` | `(bytes: u64, flags, out_ptr, out_cap) -> u64` | 12×12 `cost_us` / `hops` matrix for a payload size |
| `hb_verify` | `(out_ptr, out_cap) -> u64` | recomputes 4 regimes (`64B, 4KiB, 1MiB, 16MiB`) vs the embedded reference (tol 0.0002 µs): `ok`, `matched`, `mismatches`, `max_abs_err_us`, `per_regime[]` |
| `hb_occupancy` | `(regs, warps, smem_blk, smem_sm, out_ptr, out_cap) -> u64` | `Rw`, `Wa`, `by_blocks/by_warps/by_regs/by_smem`, `blk_sm`, `warps_sm`, `threads_sm`, `occupancy_pct` |

`flags & 1` enables the pageable alternates (`h2d_pg` / `d2h_pg`); `flags = 0` is the graph that
reproduces `all_pairs_atlas` exactly. Output buffer of 65 536 bytes is always sufficient.

## Data provenance

- **Every number displayed by the app comes from `hw_ir.json`** (the measured HW-IR v3 Atlas,
  embedded verbatim in the wasm and served at runtime by `hb_model`). The frontend never fetches
  `hw_ir.json` over the network and hardcodes no measurements; `ir_data.blood` is generated from
  `../hw_ir.json` by `tools/gen_ir.py`.
- **Every route cost is computed live by the Blood module**: `hb_route` runs Dijkstra over the
  embedded edge table with the ABI cost formula `max(fixed_us, lat_ns/1000) + bytes/(bw_gbs·1000)`
  and applies the contention multiplier; `hb_atlas` builds the full 12×12 matrix on request;
  `hb_verify` re-derives all four stored regimes and reports the residual (`≤ 4.98e-5 µs`, pure
  4-decimal rounding of the reference); `hb_occupancy` evaluates the `Rw`/`Wa`/`blkSM` occupancy
  equations from `hw_ir.md`.
- Physical-layout facts (zones, bridges, unmeasured iGPU link, notes) and all measurement curves
  are likewise read from the embedded `model` JSON, not typed into the UI.

## Credits & toolchain

- **Blood 0.0.26** — compiled `hw_atlas_view` to `wasm32-unknown-unknown` (`--emit cdylib
  --release`), with Blood's wasm runtime/allocator (`blood_alloc`/`blood_free`).
- **LLVM 23.1.7** — `clang` and `wasm-ld` used by Blood for linking.
- **Node.js v20.11.0** — zero-dependency tooling (`tools/*.mjs`, ESM, built-in `http`/`zlib`/`crypto`).
- Hardware data: HW-IR v3 Atlas measurement harness in the repository root (`hw_ir.json`,
  `hw_ir.md`, `report.md`) on the `LENOVO LNVNB161216` test machine.
