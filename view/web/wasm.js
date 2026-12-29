// wasm.js — loads the Blood-compiled hw_atlas_view.wasm and wraps its JSON ABI.
// Loading rule: fetch ../build/hw_atlas_view.wasm (resolved against THIS module's URL,
// so the shell can live at the repo root, at view/web/, or anywhere else); if that
// fetch fails over HTTP, inject ../build/wasm_embed.js and decode window.HW_WASM_B64.
// (The whole app still needs an HTTP origin because browsers block ES modules on file://.)

import { b64ToBytes, injectScript } from './util.js';

// Absolute URLs derived from import.meta.url (module URL, not document URL):
//   view/web/wasm.js -> view/build/hw_atlas_view.wasm  /  view/build/wasm_embed.js
const WASM_PATH = new URL('../build/hw_atlas_view.wasm', import.meta.url).href;
const EMBED_PATH = new URL('../build/wasm_embed.js', import.meta.url).href;
const OUT_CAP = 65536; // ABI: 65 536 is plenty for every JSON reply
const PING_MAGIC = 0x48424952;

const decoder = new TextDecoder('utf-8');

export async function loadAtlas() {
  const tInit0 = performance.now();
  let bytes = null;
  let source = 'fetch';
  let loadError = null;

  try {
    const res = await fetch(WASM_PATH, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${WASM_PATH}`);
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    loadError = err;
    source = 'embed';
    // fetch failed / blocked → fall back to the base64 script embed
    if (!window.HW_WASM_B64) {
      try {
        await injectScript(EMBED_PATH);
      } catch (e2) {
        throw new Error(
          `Could not load wasm (${err.message}) and embed fallback failed (${e2.message}). Serve view/ over HTTP (python -m http.server) or build the embed.`
        );
      }
    }
    if (!window.HW_WASM_B64) throw new Error('wasm_embed.js loaded but window.HW_WASM_B64 is missing');
    bytes = b64ToBytes(window.HW_WASM_B64);
  }

  let instance;
  try {
    ({ instance } = await WebAssembly.instantiate(bytes, {}));
  } catch (err) {
    throw new Error(`wasm instantiation failed: ${err.message}`);
  }
  const ex = instance.exports;
  if (typeof ex.__wasm_call_ctors === 'function') ex.__wasm_call_ctors();

  const required = ['memory', 'blood_alloc', 'blood_free', 'hb_ping', 'hb_model'];
  for (const name of required) {
    if (!(name in ex)) throw new Error(`wasm export "${name}" missing — incompatible build`);
  }
  if (Number(ex.hb_ping()) !== PING_MAGIC) throw new Error('hb_ping magic mismatch — wrong wasm build');

  let callCount = 0;

  /** Run a wasm fn that writes UTF-8 JSON into an out buffer (ptr, cap) → u64 len. */
  function callJson(fnName, args, cap = OUT_CAP) {
    const fn = ex[fnName];
    if (typeof fn !== 'function') return { ok: false, error: 'export_missing', detail: fnName };
    let ptr = 0;
    try {
      ptr = ex.blood_alloc(cap, 16) >>> 0;
      if (!ptr) return { ok: false, error: 'alloc_failed', detail: fnName };
      callCount += 1;
      const raw = fn(...args, ptr, cap);
      const n = Number(raw);
      if (!n || n <= 0) return { ok: false, error: 'empty_or_small_buffer', detail: fnName };
      // refresh the view AFTER the call (memory may have grown)
      const view = new Uint8Array(ex.memory.buffer, ptr, Math.min(n, cap));
      const text = decoder.decode(view);
      try {
        return JSON.parse(text);
      } catch (e) {
        return { ok: false, error: 'bad_json', detail: fnName };
      }
    } catch (err) {
      return { ok: false, error: 'wasm_trap', detail: String(err && err.message ? err.message : err) };
    } finally {
      if (ptr) {
        try {
          ex.blood_free(ptr, cap);
        } catch (_) {
          /* ignore */
        }
      }
    }
  }

  // Browsers clamp performance.now() (Chrome: 100 µs steps), so a single fast wasm
  // call reads 0, one tick (100 µs) or two ticks — never a useful per-call number.
  // Warm up once first (so the very first call is not a JIT/memory-growth outlier),
  // then, whenever the single sample looks clamped (<= 200 µs) or the call is
  // obviously fast, time three short batches and report the median per-call
  // average. If the clock is frozen (headless virtual time), report null rather
  // than a fake 0 µs.
  function timed(fn, rerun = null, batch = 16) {
    if (rerun) {
      try {
        rerun();
        callCount += 1;
      } catch (_) {
        /* warm-up is best effort */
      }
    }
    const t0 = performance.now();
    const res = fn();
    const singleUs = (performance.now() - t0) * 1000;
    let us = singleUs;
    let estimated = false;
    if (rerun && singleUs <= 200) {
      const roundUs = [];
      let nTotal = 0;
      for (let round = 0; round < 3; round++) {
        const t1 = performance.now();
        let n = 0;
        let perfUs = 0;
        do {
          rerun();
          n++;
          perfUs = (performance.now() - t1) * 1000;
        } while (n < batch || (n < 400 && perfUs < 2000));
        nTotal += n;
        if (perfUs > 0) roundUs.push(perfUs / n);
      }
      callCount += nTotal;
      estimated = true;
      if (roundUs.length) {
        roundUs.sort((a, b) => a - b);
        us = roundUs[Math.floor(roundUs.length / 2)];
      } else {
        us = null;
      }
    }
    return { res, us, estimated };
  }

  // --- hb_model: the single source of truth for every hardware number in the UI
  const modelRaw = callJson('hb_model', []);
  if (!modelRaw || typeof modelRaw !== 'object' || !Array.isArray(modelRaw.nodes)) {
    throw new Error(`hb_model failed: ${JSON.stringify(modelRaw).slice(0, 160)}`);
  }
  const modelBytes = Number(ex.hb_model ? 0 : 0); // placeholder, set accurately below
  void modelBytes;
  // measure model payload length precisely (second cheap call)
  let modelLen = 0;
  {
    const p = ex.blood_alloc(OUT_CAP, 16) >>> 0;
    try {
      modelLen = Number(ex.hb_model(p, OUT_CAP));
    } finally {
      ex.blood_free(p, OUT_CAP);
    }
  }
  const initMs = performance.now() - tInit0;

  const api = {
    meta: {
      wasmBytes: bytes.byteLength,
      source,
      loadError: loadError ? String(loadError.message || loadError) : null,
      initMs,
      modelBytes: modelLen,
      modelCalls: callCount,
      ping: PING_MAGIC
    },
    model: modelRaw,
    callCount: () => callCount,

    route(src, dst, bytes, flags, contendMilli) {
      const b = BigInt(Math.max(0, Math.round(Number(bytes) || 0)));
      const run = () => callJson('hb_route', [src >>> 0, dst >>> 0, b, flags >>> 0, contendMilli >>> 0]);
      return timed(run, run, 24);
    },
    atlas(bytes, flags) {
      const b = BigInt(Math.max(0, Math.round(Number(bytes) || 0)));
      return callJson('hb_atlas', [b, flags >>> 0]);
    },
    /** Same call, plus an honest per-call time (batched so the 100 µs clock clamp does not bite). */
    atlasTimed(bytes, flags) {
      const b = BigInt(Math.max(0, Math.round(Number(bytes) || 0)));
      const run = () => callJson('hb_atlas', [b, flags >>> 0]);
      return timed(run, run, 16);
    },
    verify() {
      const run = () => callJson('hb_verify', []);
      return timed(run, run, 4);
    },
    occupancy(regs, warps, smemBlk, smemSm) {
      const run = () => callJson('hb_occupancy', [regs >>> 0, warps >>> 0, smemBlk >>> 0, smemSm >>> 0], 4096);
      return timed(run, run, 24);
    },

    /** Quick loop benchmark: a spread of representative atlas routes. */
    benchmark(iterations = 120) {
      const cases = [
        [1, 6, 16777216n, 0, 1000], // ram → vram 16 MiB
        [0, 11, 4096n, 0, 1000], // nvme → gpu_reg 4 KiB
        [1, 5, 16777216n, 0, 1000], // ram → cpu_cores 16 MiB
        [6, 8, 1048576n, 0, 1000] // vram → gpu_l1 1 MiB
      ];
      // warm-up
      for (const c of cases) callJson('hb_route', c);
      const times = [];
      const ptr = ex.blood_alloc(OUT_CAP, 16) >>> 0;
      try {
        const fn = ex.hb_route;
        const tAll = performance.now();
        let k = 0;
        for (let i = 0; i < iterations; i++) {
          for (const c of cases) {
            const t0 = performance.now();
            const n = fn(...c, ptr, OUT_CAP);
            const dt = (performance.now() - t0) * 1000;
            if (Number(n) > 0) times.push(dt);
            k++;
          }
        }
        callCount += k;
        const perfTotal = (performance.now() - tAll) * 1000;
        // One wall-clock span around the whole loop amortises the browser's clock
        // clamp (Chrome: 100 µs). Per-call samples are clamped to 0/tick, so they are
        // never surfaced as min/p50/p95 — the wall average is the honest number.
        return {
          calls: times.length,
          avgUs: perfTotal > 0 ? perfTotal / Math.max(1, times.length) : null,
          wallUs: perfTotal > 0 ? perfTotal : null
        };
      } finally {
        try {
          ex.blood_free(ptr, OUT_CAP);
        } catch (_) {
          /* ignore */
        }
      }
    }
  };
  return api;
}
