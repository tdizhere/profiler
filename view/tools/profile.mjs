#!/usr/bin/env node
/**
 * profile.mjs — zero-dependency ABI verification + performance harness for the
 * HW-IR Atlas view wasm module (view/build/hw_atlas_view.wasm).
 *
 *   node tools/profile.mjs
 *
 * 1. Correctness (hard assertions; exit code 1 on any failure):
 *    - exports, hb_ping magic, hb_model byte-for-byte == ../hw_ir.json (24 769 B)
 *    - hb_verify: 4 regimes, 192/192 reference cells, 0 mismatches
 *    - hb_route flags=0 vs stored all_pairs_atlas: all 4 regimes x 12 x 12 cells
 *    - hb_atlas: live 12x12 matrices vs stored atlas (flags=0) + flags=1 spot check
 *    - hb_route flags=1 vs an independent JS Dijkstra oracle (pageable alternates),
 *      incl. ram->vram 64 B picking h2d_pg at 23.2267 us
 *    - contention scaling total_us = solo_us * contend_milli / 1000
 *    - hb_occupancy vs the ABI formula (documented spots + grid + guards)
 *    - edge cases: src==dst, bad_node, unreachable, too-small output buffer
 * 2. Performance with process.hrtime.bigint(): instantiate (median of N),
 *    hb_model copy, hb_verify, hb_atlas(16 MiB), hb_route (20k mixed + extras),
 *    hb_occupancy (20k mixed).
 * 3. Sizes: raw / gzip-9 / brotli-11 / base64.
 *
 * Writes view/build/profile.json and prints a Markdown report to stdout.
 * All numbers are measured live; nothing is hardcoded except the ABI contract
 * values from view/ABI.md and ../hw_ir.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VIEW_DIR = path.resolve(HERE, '..');
const BUILD_DIR = path.join(VIEW_DIR, 'build');
const WASM_PATH = path.join(BUILD_DIR, 'hw_atlas_view.wasm');
const EMBED_PATH = path.join(BUILD_DIR, 'wasm_embed.js');
const PROFILE_PATH = path.join(BUILD_DIR, 'profile.json');
const IR_PATH = path.resolve(VIEW_DIR, '..', 'hw_ir.json');

const PING_MAGIC = 0x48424952; // "HBIR"
const ATLAS_N = 12;
const REGIME_ORDER = ['64B', '4KiB', '1MiB', '16MiB'];
const REGIME_BYTES = { '64B': 64, '4KiB': 4096, '1MiB': 1048576, '16MiB': 16777216 };
const VERIFY_TOL_US = 2e-4;
const ROUTE_ATLAS_TOL_US = 1e-3;
const OUT_CAP = 65536; // ABI: "Buffer cap 65 536 is plenty"
const SMALL_CAP = 4096;
const EXPECTED_MODEL_BYTES = 24769;

const hr = () => process.hrtime.bigint();

// ---------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------

const intFmt = new Intl.NumberFormat('en-US');

function fmtInt(n) {
  return intFmt.format(n);
}

function fmtFixed(v, digits) {
  return Number(v).toFixed(digits);
}

/** Adaptive microseconds formatting: keep 3-4 significant-ish decimals. */
function fmtUs(v) {
  if (v === 0) return '0 µs';
  const a = Math.abs(v);
  if (a >= 1000) return `${fmtFixed(v, 1)} µs`;
  if (a >= 100) return `${fmtFixed(v, 2)} µs`;
  if (a >= 1) return `${fmtFixed(v, 3)} µs`;
  return `${fmtFixed(v, 4)} µs`;
}

function fmtMs(v) {
  return `${fmtFixed(v, 3)} ms`;
}

function fmtSci(v, digits = 2) {
  if (v === 0) return '0';
  return Number(v).toExponential(digits);
}

function median(sorted) {
  const n = sorted.length;
  if (n === 0) return NaN;
  const mid = n >> 1;
  return n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Summarize per-call durations given in nanoseconds. */
function summarizeNs(nsList) {
  const n = nsList.length;
  const totalNs = nsList.reduce((a, b) => a + b, 0);
  const sorted = [...nsList].sort((a, b) => a - b);
  const p95 = sorted[Math.min(n - 1, Math.floor(0.95 * (n - 1)))];
  return {
    n,
    total_ms: totalNs / 1e6,
    avg_us: totalNs / n / 1e3,
    median_us: median(sorted) / 1e3,
    p95_us: p95 / 1e3,
    min_us: sorted[0] / 1e3,
    max_us: sorted[n - 1] / 1e3,
    calls_per_s: totalNs > 0 ? (n / totalNs) * 1e9 : 0,
  };
}

/** Summary for a loop timed by total elapsed ns (no per-call clock reads). */
function summarizeLoopNs(totalNs, n) {
  const avg = totalNs / n / 1e3;
  return {
    n,
    total_ms: totalNs / 1e6,
    avg_us: avg,
    median_us: null,
    p95_us: null,
    min_us: null,
    max_us: null,
    calls_per_s: (n / totalNs) * 1e9,
  };
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// independent routing oracle (from the ABI spec + ../hw_ir.json edges)
// ---------------------------------------------------------------------------

function makeOracle(ref) {
  const nodes = ref.all_pairs_atlas.regimes['64B'].nodes;
  const index = new Map(nodes.map((n, i) => [n, i]));
  const edges = [];
  for (const e of ref.edges) {
    if (!index.has(e.src) || !index.has(e.dst)) continue;
    if (e.src === e.dst) continue; // routing graph excludes self edges
    edges.push({
      u: index.get(e.src),
      v: index.get(e.dst),
      mode: e.mode,
      fixed: e.fixed_us ?? 0,
      latNs: e.lat_ns ?? 0,
      bw: e.bw_gbs,
      pageableAlt: e.mode === 'h2d_pg' || e.mode === 'd2h_pg',
    });
  }
  const edgeCost = (e, bytes) =>
    Math.max(e.fixed, e.latNs / 1000) + (e.bw != null ? bytes / (e.bw * 1000) : 0);

  /** O(N^2) Dijkstra from every source; ties broken toward fewer hops. */
  function allPairs(bytes, flags) {
    const allowPg = (flags & 1) !== 0;
    const adj = edges.filter((e) => allowPg || !e.pageableAlt);
    const cost = Array.from({ length: ATLAS_N }, () => new Array(ATLAS_N).fill(null));
    const hops = Array.from({ length: ATLAS_N }, () => new Array(ATLAS_N).fill(-1));
    for (let s = 0; s < ATLAS_N; s++) {
      const dist = new Array(ATLAS_N).fill(Infinity);
      const hp = new Array(ATLAS_N).fill(Infinity);
      const done = new Array(ATLAS_N).fill(false);
      dist[s] = 0;
      hp[s] = 0;
      for (let iter = 0; iter < ATLAS_N; iter++) {
        let u = -1;
        for (let i = 0; i < ATLAS_N; i++) {
          if (done[i] || dist[i] === Infinity) continue;
          if (u === -1 || dist[i] < dist[u] || (dist[i] === dist[u] && hp[i] < hp[u])) u = i;
        }
        if (u === -1) break;
        done[u] = true;
        for (const e of adj) {
          if (e.u !== u) continue;
          const nd = dist[u] + edgeCost(e, bytes);
          const nh = hp[u] + 1;
          if (nd < dist[e.v] - 1e-12 || (Math.abs(nd - dist[e.v]) <= 1e-12 && nh < hp[e.v])) {
            dist[e.v] = nd;
            hp[e.v] = nh;
          }
        }
      }
      for (let t = 0; t < ATLAS_N; t++) {
        if (dist[t] !== Infinity) {
          cost[s][t] = dist[t];
          hops[s][t] = hp[t];
        }
      }
    }
    return { cost, hops };
  }

  return { nodes, edges, allPairs };
}

// ---------------------------------------------------------------------------
// wasm instantiation + ABI wrapper
// ---------------------------------------------------------------------------

function describeImports(module) {
  return WebAssembly.Module.imports(module).map((i) => `${i.module}.${i.name}:${i.kind}`);
}

function makeImports(module) {
  const imports = {};
  const list = [];
  for (const imp of WebAssembly.Module.imports(module)) {
    imports[imp.module] ??= {};
    list.push(`${imp.module}.${imp.name}:${imp.kind}`);
    if (imp.kind === 'function') {
      imports[imp.module][imp.name] = (...args) => {
        throw new Error(`wasm called unimplemented import ${imp.module}.${imp.name}(${args.join(', ')})`);
      };
    } else if (imp.kind === 'memory') {
      imports[imp.module][imp.name] = new WebAssembly.Memory({ initial: 1 });
    } else if (imp.kind === 'global') {
      imports[imp.module][imp.name] = new WebAssembly.Global({ value: 'i32', mutable: false }, 0);
    } else if (imp.kind === 'table') {
      imports[imp.module][imp.name] = new WebAssembly.Table({ initial: 0, element: 'anyfunc' });
    }
  }
  return { imports, list };
}

function callCtors(instance) {
  if (typeof instance.exports.__wasm_call_ctors === 'function') instance.exports.__wasm_call_ctors();
}

/**
 * Thin JS wrapper around the wasm exports. Slice parameters (`[u8]`) lower to
 * `(ptr: u32, len: u32)`; `u64` args cross as BigInt; JS numbers for u32 args.
 */
function createAbi(instance) {
  const ex = instance.exports;
  const required = [
    'memory',
    'hb_ping',
    'hb_model',
    'hb_route',
    'hb_atlas',
    'hb_verify',
    'hb_occupancy',
    'blood_alloc',
    'blood_free',
  ];
  const missing = required.filter((k) => !(k in ex));
  if (missing.length) throw new Error(`wasm missing required exports: ${missing.join(', ')}`);
  if (!(ex.memory instanceof WebAssembly.Memory)) throw new Error('export "memory" is not a WebAssembly.Memory');

  callCtors(instance);

  const alloc = (cap) => {
    const p = Number(ex.blood_alloc(cap, 16)) >>> 0;
    if (p === 0) throw new Error(`blood_alloc(${cap}, 16) returned 0`);
    return p;
  };
  const OUT_PTR = alloc(OUT_CAP);
  const SMALL_PTR = alloc(SMALL_CAP);
  const TINY_PTR = alloc(8);
  const td = new TextDecoder('utf-8');
  // Views are always recreated from the *current* memory.buffer (memory may grow).
  const textAfter = (ptr, n) => td.decode(new Uint8Array(ex.memory.buffer, ptr, n));
  const bytesAfter = (ptr, n) => Buffer.from(new Uint8Array(ex.memory.buffer, ptr, n));
  const parseAfter = (ptr, n) => JSON.parse(td.decode(new Uint8Array(ex.memory.buffer, ptr, n)));

  return {
    exports: ex,
    OUT_PTR,
    SMALL_PTR,
    TINY_PTR,
    OUT_CAP,
    SMALL_CAP,

    ping: () => Number(ex.hb_ping()) >>> 0,

    modelInto: (ptr, cap) => Number(ex.hb_model(ptr, cap)),
    model: () => {
      const n = Number(ex.hb_model(OUT_PTR, OUT_CAP));
      return { n, bytes: n > 0 ? bytesAfter(OUT_PTR, n) : Buffer.alloc(0) };
    },

    verifyInto: (ptr, cap) => Number(ex.hb_verify(ptr, cap)),
    verify: () => {
      const n = Number(ex.hb_verify(OUT_PTR, OUT_CAP));
      if (n === 0) throw new Error('hb_verify returned 0 bytes into 64 KiB buffer');
      return parseAfter(OUT_PTR, n);
    },

    routeInto: (ptr, cap, src, dst, bytes, flags, contend) =>
      Number(ex.hb_route(src, dst, BigInt(bytes), flags, contend, ptr, cap)),
    route: (src, dst, bytes, flags, contend) => {
      const n = Number(ex.hb_route(src, dst, BigInt(bytes), flags, contend, OUT_PTR, OUT_CAP));
      if (n === 0) throw new Error(`hb_route(${src},${dst},${bytes},${flags},${contend}) returned 0 bytes`);
      return parseAfter(OUT_PTR, n);
    },

    atlasInto: (ptr, cap, bytes, flags) => Number(ex.hb_atlas(BigInt(bytes), flags, ptr, cap)),
    atlas: (bytes, flags) => {
      const n = Number(ex.hb_atlas(BigInt(bytes), flags, OUT_PTR, OUT_CAP));
      if (n === 0) throw new Error(`hb_atlas(${bytes},${flags}) returned 0 bytes`);
      return parseAfter(OUT_PTR, n);
    },

    occupancyInto: (ptr, cap, regs, warps, smemBlk, smemSm) =>
      Number(ex.hb_occupancy(regs, warps, smemBlk, smemSm, ptr, cap)),
    occupancy: (regs, warps, smemBlk, smemSm) => {
      const n = Number(ex.hb_occupancy(regs, warps, smemBlk, smemSm, SMALL_PTR, SMALL_CAP));
      if (n === 0) throw new Error(`hb_occupancy(${regs},${warps},${smemBlk},${smemSm}) returned 0 bytes`);
      return parseAfter(SMALL_PTR, n);
    },
  };
}

// ---------------------------------------------------------------------------
// occupancy reference formula (ABI.md / hw_ir.md EQ)
// ---------------------------------------------------------------------------

function occupancyFormula(regs, warps, smemBlk, smemSm) {
  const Rw = Math.ceil((32 * regs) / 256) * 256;
  const Wa = Math.ceil(warps / 4) * 4;
  const by_blocks = 16;
  const by_warps = Wa > 0 ? Math.floor(32 / Wa) : 0;
  const by_regs = Wa > 0 && Rw > 0 ? Math.floor(65536 / (Wa * Rw)) : 0;
  const by_smem = smemBlk > 0 ? Math.floor(smemSm / smemBlk) : 16;
  const guard = regs === 0 || warps === 0 || (smemBlk > 0 && smemSm < smemBlk);
  if (guard) {
    return {
      ok: true,
      regs,
      warps,
      smem_blk: smemBlk,
      smem_sm: smemSm,
      Rw,
      Wa,
      by_blocks,
      by_warps,
      by_regs,
      by_smem,
      blk_sm: 0,
      warps_sm: 0,
      threads_sm: 0,
      occupancy_pct: 0,
    };
  }
  const blk_sm = Math.min(16, by_warps, by_regs, by_smem);
  const warps_sm = blk_sm * Wa;
  const threads_sm = blk_sm * warps * 32;
  const occupancy_pct = (100 * warps_sm) / 32;
  return {
    ok: true,
    regs,
    warps,
    smem_blk: smemBlk,
    smem_sm: smemSm,
    Rw,
    Wa,
    by_blocks,
    by_warps,
    by_regs,
    by_smem,
    blk_sm,
    warps_sm,
    threads_sm,
    occupancy_pct,
  };
}

// ---------------------------------------------------------------------------
// correctness checks
// ---------------------------------------------------------------------------

function runCorrectness(abi, ctx) {
  const { ref, irBytes, wasmBytes, oracle } = ctx;
  const checks = [];
  const add = (id, title, pass, evidence) => {
    checks.push({ id, title, pass: !!pass, evidence: evidence == null ? '' : String(evidence) });
    return !!pass;
  };
  const proof = {};

  // --- exports -------------------------------------------------------------
  const requiredExports = [
    'memory',
    '__wasm_call_ctors',
    'blood_alloc',
    'blood_free',
    'hb_ping',
    'hb_model',
    'hb_route',
    'hb_atlas',
    'hb_verify',
    'hb_occupancy',
  ];
  const exportNames = Object.keys(abi.exports).sort();
  const missingExports = requiredExports.filter((k) => !(k in abi.exports));
  proof.exports = exportNames;
  proof.imports = describeImports(ctx.probeModule);
  add(
    'exports',
    'wasm exports (and instantiation)',
    missingExports.length === 0,
    `${exportNames.length} exports: ${exportNames.join(', ')}` +
      (missingExports.length ? ` · MISSING: ${missingExports.join(', ')}` : ''),
  );

  // --- hb_ping -------------------------------------------------------------
  const ping = abi.ping();
  proof.ping = ping;
  add(
    'ping',
    '`hb_ping() === 0x48424952`',
    ping === PING_MAGIC,
    `0x${ping.toString(16).toUpperCase().padStart(8, '0')} (${ping}) ${ping === PING_MAGIC ? '==' : '!='} 0x48424952`,
  );

  // --- hb_model ------------------------------------------------------------
  const modelOut = abi.model();
  const modelBytesEqual = modelOut.n === irBytes.length && modelOut.bytes.equals(irBytes);
  const modelSha = crypto.createHash('sha256').update(modelOut.bytes).digest('hex');
  let modelJsonOk = false;
  let modelNote = '';
  try {
    const parsed = JSON.parse(modelOut.bytes.toString('utf8'));
    modelJsonOk = deepEqual(parsed, ref);
    modelNote = modelJsonOk
      ? 'parsed JSON deep-equals ../hw_ir.json'
      : 'parsed JSON DIFFERS from ../hw_ir.json';
  } catch (e) {
    modelNote = `JSON.parse failed: ${e.message}`;
  }
  // Also verify the undersized-buffer guard documented for hb_model.
  const modelSmall = abi.modelInto(abi.TINY_PTR, 8);
  proof.model = {
    bytes: modelOut.n,
    expected_bytes: EXPECTED_MODEL_BYTES,
    file_bytes: irBytes.length,
    byte_equal: modelBytesEqual,
    json_equal: modelJsonOk,
    small_buffer_returns_0: modelSmall === 0,
    sha256: modelSha,
  };
  add(
    'model',
    '`hb_model` returns the exact embedded `hw_ir.json`',
    modelBytesEqual && modelJsonOk && modelOut.n === EXPECTED_MODEL_BYTES && modelSmall === 0,
    `n=${modelOut.n} B == ${EXPECTED_MODEL_BYTES} B file size · byte-for-byte ${modelBytesEqual ? 'identical' : 'DIFFERENT'} ` +
      `(sha256 ${modelSha.slice(0, 16)}…) · ${modelNote} · small buffer (8 B) → ${modelSmall}`,
  );

  // --- hb_verify -----------------------------------------------------------
  const verify = abi.verify();
  const expectedRefCells = REGIME_ORDER.reduce((acc, lab) => {
    return acc + ref.all_pairs_atlas.regimes[lab].cost_us.flat().filter((v) => v !== null).length;
  }, 0);
  const vIssues = [];
  if (verify.ok !== true) vIssues.push('ok!=true');
  if (verify.regimes !== 4) vIssues.push(`regimes=${verify.regimes}`);
  if (verify.total_cells !== 576) vIssues.push(`total_cells=${verify.total_cells}`);
  if (verify.reference_cells !== expectedRefCells) vIssues.push(`reference_cells=${verify.reference_cells}!=${expectedRefCells}`);
  if (verify.matched !== expectedRefCells) vIssues.push(`matched=${verify.matched}!=${expectedRefCells}`);
  if (verify.mismatches !== 0) vIssues.push(`mismatches=${verify.mismatches}`);
  if (verify.hop_mismatches !== 0) vIssues.push(`hop_mismatches=${verify.hop_mismatches}`);
  if (!(verify.max_abs_err_us <= VERIFY_TOL_US)) vIssues.push(`max_abs_err_us=${verify.max_abs_err_us}`);
  if (Math.abs(verify.tol_us - VERIFY_TOL_US) > 1e-12) vIssues.push(`tol_us=${verify.tol_us}`);
  const perRegime = Array.isArray(verify.per_regime) ? verify.per_regime : [];
  if (perRegime.length !== 4) vIssues.push(`per_regime.length=${perRegime.length}`);
  if (perRegime.map((p) => p.label).join(',') !== REGIME_ORDER.join(',')) {
    vIssues.push(`per_regime labels=${perRegime.map((p) => p.label).join(',')}`);
  }
  for (const pr of perRegime) {
    if (pr.ok !== true) vIssues.push(`${pr.label}:ok`);
    if (pr.bytes !== REGIME_BYTES[pr.label]) vIssues.push(`${pr.label}:bytes=${pr.bytes}`);
    if (pr.reference_cells !== 48) vIssues.push(`${pr.label}:reference_cells=${pr.reference_cells}`);
    if (pr.matched !== pr.reference_cells) vIssues.push(`${pr.label}:matched=${pr.matched}`);
    if (pr.mismatches !== 0) vIssues.push(`${pr.label}:mismatches=${pr.mismatches}`);
    if (pr.hop_mismatches !== 0) vIssues.push(`${pr.label}:hop_mismatches=${pr.hop_mismatches}`);
    if (!(pr.max_abs_err_us <= VERIFY_TOL_US)) vIssues.push(`${pr.label}:max_abs_err_us=${pr.max_abs_err_us}`);
  }
  proof.verify = verify;
  add(
    'verify',
    '`hb_verify` recomputes all 4 reference regimes',
    vIssues.length === 0,
    `${verify.matched}/${verify.reference_cells} reference cells matched (of ${verify.total_cells} cells, ${verify.regimes} regimes) · ` +
      `mismatches ${verify.mismatches} · hop mismatches ${verify.hop_mismatches} · max |Δ| ${fmtSci(verify.max_abs_err_us)} µs ≤ ${verify.tol_us} µs tol` +
      (vIssues.length ? ` · ISSUES: ${vIssues.join('; ')}` : ''),
  );

  const nodes = ref.all_pairs_atlas.regimes['64B'].nodes;

  // --- hb_route flags=0 vs stored all_pairs_atlas --------------------------
  const routeAtlas = {
    calls: 0,
    reachable_calls: 0,
    diagonal_calls: 0,
    unreachable_calls: 0,
    max_abs_delta_us: 0,
    cost_mismatches: 0,
    hop_mismatches: 0,
    shape_violations: 0,
    atlas_ref_violations: 0,
    delta_violations: 0,
    eff_violations: 0,
    unreachable_violations: 0,
    worst: null,
    sample_issues: [],
    per_regime: [],
  };
  const soloFlags0 = {}; // [label][i][j] = solo_us (or null) as returned by hb_route flags=0
  const noteIssue = (bucket, msg) => {
    if (routeAtlas.sample_issues.length < 8) routeAtlas.sample_issues.push(`[${bucket}] ${msg}`);
  };

  for (const label of REGIME_ORDER) {
    const bytes = REGIME_BYTES[label];
    const reg = ref.all_pairs_atlas.regimes[label];
    const rr = {
      label,
      bytes,
      calls: 0,
      reachable: 0,
      diagonal: 0,
      unreachable: 0,
      max_abs_delta_us: 0,
      cost_mismatches: 0,
      hop_mismatches: 0,
      shape_violations: 0,
      atlas_ref_violations: 0,
      delta_violations: 0,
      eff_violations: 0,
      unreachable_violations: 0,
      worst: null,
    };
    const s0 = Array.from({ length: ATLAS_N }, () => new Array(ATLAS_N).fill(null));
    for (let i = 0; i < ATLAS_N; i++) {
      for (let j = 0; j < ATLAS_N; j++) {
        const refCost = reg.cost_us[i][j];
        const refHops = reg.hops[i][j];
        rr.calls++;
        routeAtlas.calls++;
        let res;
        try {
          res = abi.route(i, j, bytes, 0, 1000);
        } catch (e) {
          rr.shape_violations++;
          routeAtlas.shape_violations++;
          noteIssue(label, `${nodes[i]}->${nodes[j]}: call failed: ${e.message}`);
          continue;
        }
        if (refCost === null) {
          rr.unreachable++;
          routeAtlas.unreachable_calls++;
          if (!(res && res.ok === false && res.error === 'unreachable')) {
            rr.unreachable_violations++;
            routeAtlas.unreachable_violations++;
            noteIssue(label, `${nodes[i]}->${nodes[j]}: expected unreachable, got ${JSON.stringify(res).slice(0, 100)}`);
          }
          continue;
        }
        if (i === j) {
          rr.diagonal++;
          routeAtlas.diagonal_calls++;
        } else {
          rr.reachable++;
          routeAtlas.reachable_calls++;
        }
        if (!res || res.ok !== true) {
          rr.shape_violations++;
          routeAtlas.shape_violations++;
          noteIssue(label, `${nodes[i]}->${nodes[j]}: expected ok:true, got ${JSON.stringify(res).slice(0, 100)}`);
          continue;
        }
        s0[i][j] = res.solo_us;

        const delta = Math.abs(res.solo_us - refCost);
        if (delta > rr.max_abs_delta_us) {
          rr.max_abs_delta_us = delta;
          rr.worst = { label, src: nodes[i], dst: nodes[j], src_index: i, dst_index: j, solo_us: res.solo_us, ref_us: refCost, delta_us: delta };
        }
        if (delta >= ROUTE_ATLAS_TOL_US) {
          rr.cost_mismatches++;
          noteIssue('cost', `${label} ${nodes[i]}->${nodes[j]}: solo ${res.solo_us} vs ref ${refCost}`);
        }
        if (res.hops !== refHops) {
          rr.hop_mismatches++;
          noteIssue('hops', `${label} ${nodes[i]}->${nodes[j]}: hops ${res.hops} vs ref ${refHops}`);
        }

        // Echoed identity fields
        const identityOk =
          res.src === i &&
          res.dst === j &&
          res.src_id === nodes[i] &&
          res.dst_id === nodes[j] &&
          res.bytes === bytes &&
          res.flags === 0 &&
          res.contend_milli === 1000;
        const totalOk = Math.abs(res.total_us - res.solo_us) <= 1e-9 * Math.max(1, Math.abs(res.solo_us));
        const pathOk =
          Array.isArray(res.path) &&
          res.path.length === res.hops + 1 &&
          res.path[0] === nodes[i] &&
          res.path[res.hops] === nodes[j];
        let stepsOk = Array.isArray(res.steps) && res.steps.length === res.hops;
        if (stepsOk) {
          let sum = 0;
          for (const st of res.steps) {
            if (
              typeof st.cost_us !== 'number' ||
              typeof st.mode !== 'string' ||
              typeof st.src !== 'string' ||
              typeof st.dst !== 'string'
            ) {
              stepsOk = false;
              break;
            }
            sum += st.cost_us;
          }
          if (stepsOk && Math.abs(sum - res.solo_us) > 2e-4 * Math.max(1, res.hops) + 1e-9) stepsOk = false;
        }
        let diagonalOk = true;
        if (i === j) {
          diagonalOk =
            res.solo_us === 0 &&
            res.total_us === 0 &&
            res.hops === 0 &&
            res.eff_gbs === 0 &&
            res.path.length === 1 &&
            res.path[0] === nodes[i] &&
            res.steps.length === 0 &&
            res.atlas_ref_us === 0 &&
            res.atlas_delta_us === 0;
        }
        if (!(identityOk && totalOk && pathOk && stepsOk && diagonalOk)) {
          rr.shape_violations++;
          routeAtlas.shape_violations++;
          noteIssue(
            'shape',
            `${label} ${nodes[i]}->${nodes[j]}: identity=${identityOk} total=${totalOk} path=${pathOk} steps=${stepsOk} diagonal=${diagonalOk}`,
          );
        }

        // atlas_ref_us must equal the stored reference value; atlas_delta_us = solo - ref
        const refFieldOk = res.atlas_ref_us !== null && Math.abs(res.atlas_ref_us - refCost) <= 1e-9;
        if (!refFieldOk) {
          rr.atlas_ref_violations++;
          routeAtlas.atlas_ref_violations++;
          noteIssue('atlas_ref', `${label} ${nodes[i]}->${nodes[j]}: atlas_ref_us=${res.atlas_ref_us} vs ${refCost}`);
        }
        const expDelta = res.solo_us - refCost;
        const deltaFieldOk =
          res.atlas_delta_us !== null && Math.abs(res.atlas_delta_us - expDelta) <= 1e-9 * Math.max(1, Math.abs(expDelta));
        if (!deltaFieldOk) {
          rr.delta_violations++;
          routeAtlas.delta_violations++;
          noteIssue('atlas_delta', `${label} ${nodes[i]}->${nodes[j]}: atlas_delta_us=${res.atlas_delta_us} vs ${expDelta}`);
        }
        const expEff = res.solo_us > 0 ? bytes / (res.solo_us * 1000) : 0;
        if (!(Math.abs(res.eff_gbs - expEff) <= 1e-9 * Math.max(1, Math.abs(expEff)))) {
          rr.eff_violations++;
          routeAtlas.eff_violations++;
          noteIssue('eff_gbs', `${label} ${nodes[i]}->${nodes[j]}: eff_gbs=${res.eff_gbs} vs ${expEff}`);
        }
      }
    }
    soloFlags0[label] = s0;
    if (rr.max_abs_delta_us > routeAtlas.max_abs_delta_us) routeAtlas.max_abs_delta_us = rr.max_abs_delta_us;
    if (rr.worst && (!routeAtlas.worst || rr.worst.delta_us > routeAtlas.worst.delta_us)) routeAtlas.worst = rr.worst;
    for (const k of [
      'cost_mismatches',
      'hop_mismatches',
      'shape_violations',
      'atlas_ref_violations',
      'delta_violations',
      'eff_violations',
      'unreachable_violations',
    ]) {
      routeAtlas[k] += rr[k];
    }
    routeAtlas.per_regime.push(rr);
  }

  const routeAtlasBad =
    routeAtlas.cost_mismatches +
    routeAtlas.hop_mismatches +
    routeAtlas.shape_violations +
    routeAtlas.atlas_ref_violations +
    routeAtlas.delta_violations +
    routeAtlas.eff_violations +
    routeAtlas.unreachable_violations;
  proof.route_atlas = routeAtlas;
  const w = routeAtlas.worst;
  add(
    'route_atlas',
    '`hb_route` (flags=0) reproduces the stored 4×12×12 atlas',
    routeAtlasBad === 0 &&
      routeAtlas.max_abs_delta_us < ROUTE_ATLAS_TOL_US &&
      routeAtlas.reachable_calls === 144 &&
      routeAtlas.diagonal_calls === 48 &&
      routeAtlas.unreachable_calls === 384,
    `${routeAtlas.calls} calls = 144 reachable + 48 diagonal + 384 unreachable · max |Δ| ${fmtFixed(routeAtlas.max_abs_delta_us, 6)} µs < 1e-3 ` +
      `(worst: ${w ? `${w.label} ${w.src}→${w.dst}, solo ${fmtFixed(w.solo_us, 4)} vs ref ${fmtFixed(w.ref_us, 4)}` : 'n/a'}) · ` +
      `cost mismatch ${routeAtlas.cost_mismatches} · hop mismatch ${routeAtlas.hop_mismatches} · shape ${routeAtlas.shape_violations} · ` +
      `atlas_ref ${routeAtlas.atlas_ref_violations} · atlas_delta ${routeAtlas.delta_violations} · eff_gbs ${routeAtlas.eff_violations} · ` +
      `unreachable ${routeAtlas.unreachable_violations}`,
  );

  // --- hb_atlas (live all-pairs matrices) ----------------------------------
  const atlasProof = {
    regimes: 0,
    cells_compared: 0,
    max_abs_delta_us: 0,
    cost_mismatches: 0,
    hop_mismatches: 0,
    shape_violations: 0,
    flags1_64B_ram_vram_solo_us: null,
    flags1_64B_ram_vram_expected_us: 23.2 + 64 / 2394,
    flags1_64B_ram_vram_ok: false,
    sample_issues: [],
  };
  for (const label of REGIME_ORDER) {
    const bytes = REGIME_BYTES[label];
    const reg = ref.all_pairs_atlas.regimes[label];
    const mat = abi.atlas(bytes, 0);
    atlasProof.regimes++;
    const shapeOk =
      mat &&
      Array.isArray(mat.nodes) &&
      mat.nodes.length === ATLAS_N &&
      mat.nodes.every((n, k) => n === nodes[k]) &&
      mat.bytes === bytes &&
      mat.flags === 0 &&
      Array.isArray(mat.cost_us) &&
      mat.cost_us.length === ATLAS_N &&
      mat.cost_us.every((r) => Array.isArray(r) && r.length === ATLAS_N) &&
      Array.isArray(mat.hops) &&
      mat.hops.length === ATLAS_N &&
      mat.hops.every((r) => Array.isArray(r) && r.length === ATLAS_N);
    if (!shapeOk) {
      atlasProof.shape_violations++;
      if (atlasProof.sample_issues.length < 6) atlasProof.sample_issues.push(`${label}: bad matrix shape`);
      continue;
    }
    for (let i = 0; i < ATLAS_N; i++) {
      for (let j = 0; j < ATLAS_N; j++) {
        atlasProof.cells_compared++;
        const refCost = reg.cost_us[i][j];
        const gotCost = mat.cost_us[i][j];
        const refHops = reg.hops[i][j];
        const gotHops = mat.hops[i][j];
        let ok = true;
        if (refCost === null) {
          ok = gotCost === null && gotHops === -1;
        } else {
          ok = typeof gotCost === 'number' && Math.abs(gotCost - refCost) < ROUTE_ATLAS_TOL_US && gotHops === refHops;
          if (typeof gotCost === 'number') {
            const d = Math.abs(gotCost - refCost);
            if (d > atlasProof.max_abs_delta_us) atlasProof.max_abs_delta_us = d;
          }
        }
        if (i === j) ok = ok && gotCost === 0 && gotHops === 0;
        if (!ok) {
          if (refCost === null) atlasProof.shape_violations++;
          else if (gotHops !== refHops) atlasProof.hop_mismatches++;
          else atlasProof.cost_mismatches++;
          if (atlasProof.sample_issues.length < 6) {
            atlasProof.sample_issues.push(`${label} [${i}][${j}]: got ${gotCost}/${gotHops}, ref ${refCost}/${refHops}`);
          }
        }
      }
    }
  }
  // flags=1 matrix spot check: 64B ram->vram must use h2d_pg (23.2267 µs)
  try {
    const m1 = abi.atlas(64, 1);
    const c = m1 && m1.cost_us && m1.cost_us[1] && m1.cost_us[1][6];
    const h = m1 && m1.hops && m1.hops[1] && m1.hops[1][6];
    atlasProof.flags1_64B_ram_vram_solo_us = typeof c === 'number' ? c : null;
    atlasProof.flags1_64B_ram_vram_ok =
      m1.flags === 1 &&
      typeof c === 'number' &&
      Math.abs(c - atlasProof.flags1_64B_ram_vram_expected_us) < ROUTE_ATLAS_TOL_US &&
      h === 1;
  } catch (e) {
    atlasProof.sample_issues.push(`hb_atlas(64,1) failed: ${e.message}`);
  }
  proof.atlas_matrix = atlasProof;
  add(
    'atlas_matrix',
    '`hb_atlas` live 12×12 matrices match the stored atlas',
    atlasProof.regimes === 4 &&
      atlasProof.cells_compared === 576 &&
      atlasProof.cost_mismatches === 0 &&
      atlasProof.hop_mismatches === 0 &&
      atlasProof.shape_violations === 0 &&
      atlasProof.max_abs_delta_us < ROUTE_ATLAS_TOL_US &&
      atlasProof.flags1_64B_ram_vram_ok,
    `4 regimes × 144 cells = ${atlasProof.cells_compared} cells · max |Δ| ${fmtFixed(atlasProof.max_abs_delta_us, 6)} µs < 1e-3 · ` +
      `cost mismatch ${atlasProof.cost_mismatches} · hop mismatch ${atlasProof.hop_mismatches} · shape ${atlasProof.shape_violations} · ` +
      `flags=1 64B ram→vram = ${atlasProof.flags1_64B_ram_vram_solo_us == null ? 'n/a' : fmtFixed(atlasProof.flags1_64B_ram_vram_solo_us, 4)} µs ` +
      `(expected ${fmtFixed(atlasProof.flags1_64B_ram_vram_expected_us, 4)} µs, h2d_pg)`,
  );

  // --- flags=1 pageable alternates vs independent Dijkstra oracle ----------
  const oracle0 = {};
  const oracle1 = {};
  for (const label of REGIME_ORDER) {
    oracle0[label] = oracle.allPairs(REGIME_BYTES[label], 0);
    oracle1[label] = oracle.allPairs(REGIME_BYTES[label], 1);
  }
  const pageable = {
    calls: 0,
    reachable: 0,
    unreachable: 0,
    cost_mismatches: 0,
    hop_mismatches: 0,
    field_violations: 0,
    atlas_ref_nonnull: 0,
    diff_cells_mismatch: 0,
    max_abs_delta_us: 0,
    per_regime: [],
    specific: {},
  };
  for (const label of REGIME_ORDER) {
    const bytes = REGIME_BYTES[label];
    const o1 = oracle1[label];
    const o0 = oracle0[label];
    const pr = {
      label,
      bytes,
      calls: 0,
      reachable: 0,
      unreachable: 0,
      cost_mismatches: 0,
      hop_mismatches: 0,
      field_violations: 0,
      atlas_ref_nonnull: 0,
      diff_cells: 0,
      expected_diff_cells: 0,
      diff_cells_mismatch: 0,
      max_abs_delta_us: 0,
    };
    for (let i = 0; i < ATLAS_N; i++) {
      for (let j = 0; j < ATLAS_N; j++) {
        const expected = o1.cost[i][j];
        pr.calls++;
        pageable.calls++;
        const expDiff = o0.cost[i][j] !== null && expected !== null && Math.abs(expected - o0.cost[i][j]) > 1e-6;
        if (expDiff) pr.expected_diff_cells++;
        let res;
        try {
          res = abi.route(i, j, bytes, 1, 1000);
        } catch (e) {
          pr.cost_mismatches++;
          continue;
        }
        if (expected === null) {
          pr.unreachable++;
          pageable.unreachable++;
          if (!(res && res.ok === false && res.error === 'unreachable')) pr.field_violations++;
          continue;
        }
        pr.reachable++;
        pageable.reachable++;
        if (!res || res.ok !== true) {
          pr.cost_mismatches++;
          continue;
        }
        const d = Math.abs(res.solo_us - expected);
        if (d > pr.max_abs_delta_us) pr.max_abs_delta_us = d;
        if (d > pageable.max_abs_delta_us) pageable.max_abs_delta_us = d;
        if (!(d < ROUTE_ATLAS_TOL_US)) pr.cost_mismatches++;
        if (res.hops !== o1.hops[i][j]) pr.hop_mismatches++;
        if (res.flags !== 1 || res.contend_milli !== 1000 || res.bytes !== bytes) pr.field_violations++;
        if (res.atlas_ref_us !== null || res.atlas_delta_us !== null) pr.atlas_ref_nonnull++;
        const s0 = soloFlags0[label][i][j];
        const actualDiff = s0 !== null && Math.abs(res.solo_us - s0) > 1e-6;
        if (actualDiff) pr.diff_cells++;
        if (actualDiff !== expDiff) pr.diff_cells_mismatch++;
      }
    }
    pageable.cost_mismatches += pr.cost_mismatches;
    pageable.hop_mismatches += pr.hop_mismatches;
    pageable.field_violations += pr.field_violations;
    pageable.atlas_ref_nonnull += pr.atlas_ref_nonnull;
    pageable.diff_cells_mismatch += pr.diff_cells_mismatch;
    pageable.per_regime.push(pr);
  }

  // Specific spot checks for flags=1 / flags=0
  const r0 = abi.route(1, 6, 64, 0, 1000); // ram -> vram, 64 B, flags=0 (h2d_pin)
  const r1 = abi.route(1, 6, 64, 1, 1000); // ram -> vram, 64 B, flags=1 (h2d_pg)
  const r1_4k = abi.route(1, 6, 4096, 1, 1000);
  const r16_0 = abi.route(1, 6, 16777216, 0, 1000);
  const r16_1 = abi.route(1, 6, 16777216, 1, 1000);
  const rd_0 = abi.route(6, 1, 64, 0, 1000);
  const rd_1 = abi.route(6, 1, 64, 1, 1000);
  const expPin64 = 28.5 + 64 / 2815;
  const expPg64 = 23.2 + 64 / 2394;
  const expPg4k = 23.2 + 4096 / 2394;
  const refRamVram64 = ref.all_pairs_atlas.regimes['64B'].cost_us[1][6];
  const specific = {
    ram_vram_64B_flags0: {
      solo_us: r0.solo_us,
      expected_us: expPin64,
      mode: r0.steps && r0.steps[0] && r0.steps[0].mode,
      atlas_ref_us: r0.atlas_ref_us,
      ok:
        r0.ok === true &&
        r0.steps &&
        r0.steps[0] &&
        r0.steps[0].mode === 'h2d_pin' &&
        Math.abs(r0.solo_us - expPin64) < ROUTE_ATLAS_TOL_US &&
        Math.abs(r0.atlas_ref_us - refRamVram64) <= 1e-9,
    },
    ram_vram_64B_flags1: {
      solo_us: r1.solo_us,
      expected_us: expPg64,
      rounded_4dp_us: 23.2267,
      mode: r1.steps && r1.steps[0] && r1.steps[0].mode,
      bottleneck: r1.bottleneck,
      atlas_ref_us: r1.atlas_ref_us,
      atlas_delta_us: r1.atlas_delta_us,
      ok:
        r1.ok === true &&
        r1.steps &&
        r1.steps[0] &&
        r1.steps[0].mode === 'h2d_pg' &&
        Math.abs(r1.solo_us - expPg64) < ROUTE_ATLAS_TOL_US &&
        Math.abs(r1.solo_us - 23.2267) < 1e-3 &&
        r1.atlas_ref_us === null &&
        r1.atlas_delta_us === null &&
        r1.hops === 1 &&
        Array.isArray(r1.path) &&
        r1.path.join('>') === 'ram>vram',
    },
    ram_vram_4KiB_flags1: {
      solo_us: r1_4k.solo_us,
      expected_us: expPg4k,
      mode: r1_4k.steps && r1_4k.steps[0] && r1_4k.steps[0].mode,
      ok: r1_4k.ok === true && r1_4k.steps && r1_4k.steps[0] && r1_4k.steps[0].mode === 'h2d_pg' && Math.abs(r1_4k.solo_us - expPg4k) < ROUTE_ATLAS_TOL_US,
    },
    ram_vram_16MiB_flags1_same_as_flags0: {
      solo_flags1_us: r16_1.solo_us,
      solo_flags0_us: r16_0.solo_us,
      mode: r16_1.steps && r16_1.steps[0] && r16_1.steps[0].mode,
      atlas_ref_us: r16_1.atlas_ref_us,
      ok:
        r16_1.ok === true &&
        r16_1.steps &&
        r16_1.steps[0] &&
        r16_1.steps[0].mode === 'h2d_pin' &&
        Math.abs(r16_1.solo_us - r16_0.solo_us) <= 1e-9 &&
        r16_1.atlas_ref_us === null,
    },
    vram_ram_64B_flags1_same_as_flags0: {
      solo_flags1_us: rd_1.solo_us,
      solo_flags0_us: rd_0.solo_us,
      mode: rd_1.steps && rd_1.steps[0] && rd_1.steps[0].mode,
      ok:
        rd_1.ok === true &&
        rd_1.steps &&
        rd_1.steps[0] &&
        rd_1.steps[0].mode === 'd2h_pin' &&
        Math.abs(rd_1.solo_us - rd_0.solo_us) <= 1e-9,
    },
  };
  pageable.specific = specific;
  const specificOk = Object.values(specific).every((s) => s.ok);
  // Expected count of cells affected by pageable alternates (from the oracle): 8/8/0/0.
  const expectedDiffByRegime = { '64B': 8, '4KiB': 8, '1MiB': 0, '16MiB': 0 };
  const diffCountsOk = pageable.per_regime.every(
    (pr) => pr.diff_cells === expectedDiffByRegime[pr.label] && pr.expected_diff_cells === expectedDiffByRegime[pr.label] && pr.diff_cells_mismatch === 0,
  );
  proof.pageable = pageable;
  add(
    'route_flags1_pageable',
    '`hb_route` flags=1 allows pageable alternates (vs independent oracle)',
    pageable.cost_mismatches === 0 &&
      pageable.hop_mismatches === 0 &&
      pageable.field_violations === 0 &&
      pageable.atlas_ref_nonnull === 0 &&
      pageable.diff_cells_mismatch === 0 &&
      pageable.reachable === 192 &&
      pageable.unreachable === 384 &&
      pageable.max_abs_delta_us < ROUTE_ATLAS_TOL_US &&
      specificOk &&
      diffCountsOk,
    `${pageable.calls} calls vs JS Dijkstra oracle (192 reachable incl. 48 diagonal, 384 unreachable) · max |Δ| ${fmtFixed(pageable.max_abs_delta_us, 6)} µs · ` +
      `mismatches ${pageable.cost_mismatches} · hop ${pageable.hop_mismatches} · field ${pageable.field_violations} · ` +
      `atlas_ref non-null ${pageable.atlas_ref_nonnull} · ` +
      `cells differing from flags=0: ${pageable.per_regime.map((p) => `${p.label}=${p.diff_cells}`).join(', ')} (expected 8, 8, 0, 0) · ` +
      `ram→vram 64 B flags=1: ${fmtFixed(r1.solo_us, 4)} µs via ${specific.ram_vram_64B_flags1.mode} (expected 23.2267 µs) · ` +
      `spot checks ${Object.values(specific).filter((s) => s.ok).length}/${Object.keys(specific).length} ok`,
  );

  // --- contention scaling --------------------------------------------------
  const ref16RamVram = ref.all_pairs_atlas.regimes['16MiB'].cost_us[1][6];
  const ref16NvmeGpuReg = ref.all_pairs_atlas.regimes['16MiB'].cost_us[0][11];
  const contention = { cases: [], violations: 0 };
  const contChecks = [
    { src: 1, dst: 6, srcId: 'ram', dstId: 'vram', bytes: 16777216, refUs: ref16RamVram, contends: [1000, 1131, 1231, 788] },
    { src: 0, dst: 11, srcId: 'nvme', dstId: 'gpu_reg', bytes: 16777216, refUs: ref16NvmeGpuReg, contends: [1000, 1131, 1231] },
  ];
  for (const spec of contChecks) {
    const base = abi.route(spec.src, spec.dst, spec.bytes, 0, 1000);
    for (const contend of spec.contends) {
      const res = abi.route(spec.src, spec.dst, spec.bytes, 0, contend);
      const expTotal = res.solo_us * (contend / 1000);
      const expEff = spec.bytes / (res.solo_us * 1000);
      const expDelta = res.solo_us - spec.refUs;
      const soloOk = Math.abs(res.solo_us - base.solo_us) <= 1e-9 && Math.abs(res.solo_us - spec.refUs) < ROUTE_ATLAS_TOL_US;
      const totalOk = Math.abs(res.total_us - expTotal) <= 1e-9 * Math.max(1, expTotal);
      const effOk = Math.abs(res.eff_gbs - expEff) <= 1e-9 * Math.max(1, expEff);
      const fieldsOk =
        res.contend_milli === contend &&
        res.flags === 0 &&
        res.atlas_ref_us === spec.refUs &&
        Math.abs(res.atlas_delta_us - expDelta) <= 1e-9 * Math.max(1, Math.abs(expDelta));
      const pass = res.ok === true && soloOk && totalOk && effOk && fieldsOk;
      if (!pass) contention.violations++;
      contention.cases.push({
        route: `${spec.srcId}->${spec.dstId}`,
        bytes: spec.bytes,
        contend_milli: contend,
        solo_us: res.solo_us,
        total_us: res.total_us,
        ratio: res.total_us / res.solo_us,
        eff_gbs: res.eff_gbs,
        atlas_ref_us: res.atlas_ref_us,
        atlas_delta_us: res.atlas_delta_us,
        pass,
      });
    }
  }
  proof.contention = contention;
  const ramCases = contention.cases.filter((c) => c.route === 'ram->vram');
  add(
    'contention',
    'contention scaling `total_us = solo_us × contend_milli / 1000`',
    contention.violations === 0 && contention.cases.length === 7,
    `ram→vram 16 MiB: ` +
      ramCases.map((c) => `${c.contend_milli / 1000}×→${fmtFixed(c.total_us, 2)} µs`).join(', ') +
      ` (solo ${fmtFixed(ramCases[0].solo_us, 4)} µs, eff_gbs constant ${fmtFixed(ramCases[0].eff_gbs, 4)}) · ` +
      `nvme→gpu_reg 16 MiB: ` +
      contention.cases
        .filter((c) => c.route === 'nvme->gpu_reg')
        .map((c) => `${c.contend_milli / 1000}×→${fmtFixed(c.total_us, 2)} µs`)
        .join(', ') +
      ` · violations ${contention.violations}`,
  );

  // --- edge cases ----------------------------------------------------------
  const edges = { violations: 0, cases: [] };
  const expectEdge = (name, res, pred, desc) => {
    const pass = !!pred(res);
    if (!pass) edges.violations++;
    edges.cases.push({ name, pass, desc, result: res && res.ok === false ? res : undefined });
  };
  const diag = abi.route(5, 5, 4096, 0, 1000);
  expectEdge(
    'src==dst (cpu_cores)',
    diag,
    (r) =>
      r.ok === true &&
      r.solo_us === 0 &&
      r.total_us === 0 &&
      r.hops === 0 &&
      r.eff_gbs === 0 &&
      r.path.length === 1 &&
      r.path[0] === 'cpu_cores' &&
      r.steps.length === 0 &&
      r.atlas_ref_us === 0 &&
      r.atlas_delta_us === 0 &&
      r.src_id === 'cpu_cores' &&
      r.dst_id === 'cpu_cores',
    'solo 0, hops 0, path [cpu_cores], steps []',
  );
  const diagFlag = abi.route(5, 5, 100, 1, 1000);
  expectEdge(
    'src==dst non-regime bytes, flags=1',
    diagFlag,
    (r) => r.ok === true && r.solo_us === 0 && r.hops === 0 && r.path.join('>') === 'cpu_cores' && r.atlas_ref_us === null && r.atlas_delta_us === null,
    'solo 0, atlas_ref_us null',
  );
  for (const [s, d] of [
    [12, 0],
    [0, 12],
    [4294967295, 0],
  ]) {
    const res = abi.route(s, d, 64, 0, 1000);
    expectEdge(`bad_node (${s}, ${d})`, res, (r) => r.ok === false && r.error === 'bad_node', 'ok:false error:bad_node');
  }
  for (const [s, d, bytes, flags, label] of [
    [1, 9, 64, 0, 'ram→gpu_smem (no inbound edge)'],
    [1, 9, 64, 1, 'ram→gpu_smem flags=1'],
    [1, 10, 16777216, 0, 'ram→gpu_const (no inbound edge)'],
    [9, 1, 64, 0, 'gpu_smem→ram'],
    [10, 1, 64, 0, 'gpu_const→ram'],
  ]) {
    const res = abi.route(s, d, bytes, flags, 1000);
    expectEdge(
      `unreachable ${label}`,
      res,
      (r) => r.ok === false && r.error === 'unreachable' && r.src === s && r.dst === d && r.bytes === bytes && r.flags === flags,
      'ok:false error:unreachable',
    );
  }
  expectEdge(
    'too-small buffer (hb_route cap 8)',
    abi.routeInto(abi.TINY_PTR, 8, 1, 6, 16777216, 0, 1000),
    (n) => n === 0,
    'returns 0',
  );
  expectEdge(
    'too-small buffer (hb_atlas cap 8)',
    abi.atlasInto(abi.TINY_PTR, 8, 16777216, 0),
    (n) => n === 0,
    'returns 0',
  );
  expectEdge(
    'too-small buffer (hb_verify cap 8)',
    abi.verifyInto(abi.TINY_PTR, 8),
    (n) => n === 0,
    'returns 0',
  );
  expectEdge(
    'too-small buffer (hb_occupancy cap 8)',
    abi.occupancyInto(abi.TINY_PTR, 8, 24, 4, 0, 49152),
    (n) => n === 0,
    'returns 0',
  );
  proof.edge_cases = edges;
  add(
    'edge_cases',
    'route edge cases: src==dst, bad_node, unreachable, small buffers',
    edges.violations === 0,
    `${edges.cases.length - edges.violations}/${edges.cases.length} edge assertions passed ` +
      `(diagonal, 2× non-regime diagonal, 3× bad_node, 5× unreachable, 4× undersized buffer → 0) · violations ${edges.violations}`,
  );

  // --- hb_occupancy --------------------------------------------------------
  const OCC_FIELDS = [
    'regs',
    'warps',
    'smem_blk',
    'smem_sm',
    'Rw',
    'Wa',
    'by_blocks',
    'by_warps',
    'by_regs',
    'by_smem',
    'blk_sm',
    'warps_sm',
    'threads_sm',
    'occupancy_pct',
  ];
  const GUARD_FIELDS = ['blk_sm', 'warps_sm', 'threads_sm', 'occupancy_pct'];
  const occupancy = {
    spot: [],
    grid_cases: 0,
    guard_cases: 0,
    mismatches: 0,
    guard_mismatches: 0,
    max_abs_diff: 0,
    max_abs_occ_diff: 0,
    sample_issues: [],
  };
  const occFieldEq = (a, b, fields, tol = 1e-9) =>
    fields.every((f) => {
      if (typeof a[f] !== 'number' || typeof b[f] !== 'number') return a[f] === b[f];
      return Math.abs(a[f] - b[f]) <= tol * Math.max(1, Math.abs(b[f]));
    });
  const occCase = (regs, warps, smemBlk, smemSm, isGuard) => {
    const got = abi.occupancy(regs, warps, smemBlk, smemSm);
    const exp = occupancyFormula(regs, warps, smemBlk, smemSm);
    const fields = isGuard ? GUARD_FIELDS : OCC_FIELDS;
    const ok = got && got.ok === exp.ok && occFieldEq(got, exp, fields, 1e-9);
    if (!ok) {
      if (isGuard) occupancy.guard_mismatches++;
      else occupancy.mismatches++;
      if (occupancy.sample_issues.length < 6) {
        occupancy.sample_issues.push(
          `(${regs},${warps},${smemBlk},${smemSm}): got ${JSON.stringify(got)} expected ${JSON.stringify(exp)}`,
        );
      }
    }
    if (ok && !isGuard) {
      for (const f of OCC_FIELDS) {
        const d = Math.abs(got[f] - exp[f]);
        if (d > occupancy.max_abs_diff) occupancy.max_abs_diff = d;
      }
      const od = Math.abs(got.occupancy_pct - exp.occupancy_pct);
      if (od > occupancy.max_abs_occ_diff) occupancy.max_abs_occ_diff = od;
    }
    return { got, exp, ok };
  };

  // documented spot checks (ABI.md exact examples)
  const spotSpecs = [
    {
      input: [24, 4, 0, 49152],
      expected: {
        ok: true, regs: 24, warps: 4, smem_blk: 0, smem_sm: 49152, Rw: 768, Wa: 4, by_blocks: 16, by_warps: 8,
        by_regs: 21, by_smem: 16, blk_sm: 8, warps_sm: 32, threads_sm: 1024, occupancy_pct: 100.0,
      },
      note: 'ABI.md documented example (R=24, W=4, smem 0/49152)',
    },
    {
      input: [80, 8, 0, 49152],
      expected: {
        ok: true, regs: 80, warps: 8, smem_blk: 0, smem_sm: 49152, Rw: 2560, Wa: 8, by_blocks: 16, by_warps: 4,
        by_regs: 3, by_smem: 16, blk_sm: 3, warps_sm: 24, threads_sm: 768, occupancy_pct: 75.0,
      },
      note: 'Rw=ceil(2560/256)*256=2560, Wa=8, by_regs=65536//20480=3 → 3 blk/SM, 24 warps, 768 thr, 75%',
    },
  ];
  for (const spec of spotSpecs) {
    const got = abi.occupancy(...spec.input);
    const matchesExpected = got && got.ok === spec.expected.ok && occFieldEq(got, spec.expected, OCC_FIELDS, 1e-9);
    if (!matchesExpected) occupancy.mismatches++;
    occupancy.spot.push({ input: spec.input, got, expected: spec.expected, pass: !!matchesExpected, note: spec.note });
  }

  // deterministic grid against the formula
  const regsGrid = [8, 16, 24, 32, 40, 48, 64, 80, 96, 128, 255, 1024];
  const warpsGrid = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32];
  const smemGrid = [
    [0, 49152],
    [0, 0],
    [16384, 49152],
    [8192, 98304],
    [49152, 49152],
    [1024, 49152],
  ];
  for (const regs of regsGrid) {
    for (const warps of warpsGrid) {
      for (const [smemBlk, smemSm] of smemGrid) {
        occCase(regs, warps, smemBlk, smemSm, false);
        occupancy.grid_cases++;
      }
    }
  }
  // guard cases
  for (const input of [
    [0, 4, 0, 49152],
    [24, 0, 0, 49152],
    [0, 0, 0, 49152],
    [24, 4, 65536, 49152],
    [24, 4, 49153, 49152],
  ]) {
    occCase(...input, true);
    occupancy.guard_cases++;
  }
  // sanity: the two spot checks are also part of grid results (24,4,0) etc.
  proof.occupancy = occupancy;
  const occSpotOk = occupancy.spot.every((s) => s.pass);
  add(
    'occupancy',
    '`hb_occupancy` matches the ABI formula (spots + grid + guards)',
    occSpotOk && occupancy.mismatches === 0 && occupancy.guard_mismatches === 0,
    `(24,4,0,49152) → blk_sm ${occupancy.spot[0].got.blk_sm}, ${occupancy.spot[0].got.warps_sm} warps, ` +
      `${occupancy.spot[0].got.threads_sm} thr, ${fmtFixed(occupancy.spot[0].got.occupancy_pct, 1)}% · ` +
      `(80,8,0,49152) → Rw ${occupancy.spot[1].got.Rw}, Wa ${occupancy.spot[1].got.Wa}, by_regs ${occupancy.spot[1].got.by_regs}, ` +
      `blk_sm ${occupancy.spot[1].got.blk_sm}, ${occupancy.spot[1].got.warps_sm} warps, ${occupancy.spot[1].got.threads_sm} thr, ` +
      `${fmtFixed(occupancy.spot[1].got.occupancy_pct, 1)}% · grid ${occupancy.grid_cases}/${occupancy.grid_cases} in tolerance ` +
      `(max |Δ| ${occupancy.max_abs_diff}, max occ |Δ| ${occupancy.max_abs_occ_diff}) · guard ${occupancy.guard_cases} cases → ` +
      `blk_sm 0, mismatches ${occupancy.mismatches + occupancy.guard_mismatches}`,
  );

  // --- embed in sync -------------------------------------------------------
  let embedOk = false;
  let embedNote = 'build/wasm_embed.js missing (run node tools/build.mjs or node tools/embed.mjs)';
  if (fs.existsSync(EMBED_PATH)) {
    try {
      const txt = fs.readFileSync(EMBED_PATH, 'utf8');
      const m = txt.match(/window\.HW_WASM_B64="([A-Za-z0-9+/=]+)"/);
      if (!m) {
        embedNote = 'wasm_embed.js has no window.HW_WASM_B64="..." assignment';
      } else {
        const decoded = Buffer.from(m[1], 'base64');
        embedOk = decoded.equals(wasmBytes);
        embedNote = `window.HW_WASM_B64 decodes to ${fmtInt(decoded.length)} B (${embedOk ? 'identical to' : 'DIFFERENT from'} ${fmtInt(wasmBytes.length)} B wasm), base64 ${fmtInt(m[1].length)} chars`;
      }
    } catch (e) {
      embedNote = `wasm_embed.js read failed: ${e.message}`;
    }
  }
  proof.embed = { path: 'build/wasm_embed.js', in_sync: embedOk, note: embedNote };
  add('embed_sync', '`build/wasm_embed.js` mirrors the current wasm', embedOk, embedNote);

  return { checks, proof };
}

// ---------------------------------------------------------------------------
// performance measurements
// ---------------------------------------------------------------------------

async function measureInstantiate(wasmBytes, probeImports) {
  const N_FULL = 15;
  const N_COMPILE = 15;
  const N_INSTANCE = 50;
  const result = {
    cold_first_ms: null,
    cold_used_imports: false,
    imports: probeImports.list,
    full: null,
    compile_only: null,
    instance_only: null,
  };

  // Genuinely first instantiate in this process (compile + instantiate + ctors).
  {
    const t0 = hr();
    let inst;
    try {
      const r = await WebAssembly.instantiate(wasmBytes, {});
      inst = r.instance;
    } catch {
      const r = await WebAssembly.instantiate(wasmBytes, probeImports.imports);
      inst = r.instance;
      result.cold_used_imports = true;
    }
    callCtors(inst);
    result.cold_first_ms = Number(hr() - t0) / 1e6;
  }

  // Full instantiate (compile + instantiate + ctors), median of N.
  {
    const durs = [];
    for (let i = 0; i < N_FULL; i++) {
      const t0 = hr();
      const r = await WebAssembly.instantiate(wasmBytes, probeImports.imports);
      callCtors(r.instance);
      durs.push(Number(hr() - t0) / 1e6);
    }
    const sorted = [...durs].sort((a, b) => a - b);
    const sum = durs.reduce((a, b) => a + b, 0);
    result.full = {
      n: N_FULL,
      median_ms: median(sorted),
      avg_ms: sum / N_FULL,
      min_ms: sorted[0],
      max_ms: sorted[N_FULL - 1],
      samples_ms: durs,
    };
  }

  // Compile-only, median of N.
  {
    const durs = [];
    for (let i = 0; i < N_COMPILE; i++) {
      const t0 = hr();
      await WebAssembly.compile(wasmBytes);
      durs.push(Number(hr() - t0) / 1e6);
    }
    const sorted = [...durs].sort((a, b) => a - b);
    result.compile_only = {
      n: N_COMPILE,
      median_ms: median(sorted),
      avg_ms: durs.reduce((a, b) => a + b, 0) / N_COMPILE,
      min_ms: sorted[0],
      max_ms: sorted[N_COMPILE - 1],
    };
  }

  // Instance-only from a precompiled module, median of N (µs).
  {
    const mod = await WebAssembly.compile(wasmBytes);
    // Warm-up: let lazy wasm compilation / runtime init settle before timing.
    for (let i = 0; i < 5; i++) callCtors(new WebAssembly.Instance(mod, probeImports.imports));
    const durs = [];
    for (let i = 0; i < N_INSTANCE; i++) {
      const t0 = hr();
      const inst = new WebAssembly.Instance(mod, probeImports.imports);
      callCtors(inst);
      durs.push(Number(hr() - t0) / 1e3);
    }
    const sorted = [...durs].sort((a, b) => a - b);
    result.instance_only = {
      n: N_INSTANCE,
      median_us: median(sorted),
      avg_us: durs.reduce((a, b) => a + b, 0) / N_INSTANCE,
      min_us: sorted[0],
      max_us: sorted[N_INSTANCE - 1],
    };
  }

  return result;
}

function measureCalls(abi, ref) {
  const ex = abi.exports;
  const outPtr = abi.OUT_PTR;
  const outCap = abi.OUT_CAP;
  const timings = {};

  // Warm-up: touch every export a few times and let JIT tiers settle.
  for (let i = 0; i < 200; i++) abi.modelInto(outPtr, outCap);
  for (let i = 0; i < 10; i++) ex.hb_verify(outPtr, outCap);
  for (let i = 0; i < 40; i++) ex.hb_atlas(16777216n, 0, outPtr, outCap);
  for (let i = 0; i < 500; i++) ex.hb_route(1, 6, 16777216n, 0, 1000, outPtr, outCap);
  for (let i = 0; i < 500; i++) ex.hb_occupancy(24, 4, 0, 49152, abi.SMALL_PTR, abi.SMALL_CAP);
  const sink = { byte: 0 };
  const touch = () => {
    // Refresh view after the call (memory may have grown) and read one byte.
    sink.byte ^= new Uint8Array(ex.memory.buffer)[outPtr];
  };

  // --- hb_model (copy 24 769 B into caller buffer) -------------------------
  {
    const N = 2000;
    let acc = 0;
    const t0 = hr();
    for (let i = 0; i < N; i++) acc += Number(ex.hb_model(outPtr, outCap));
    const totalNs = Number(hr() - t0);
    touch();
    const s = summarizeLoopNs(totalNs, N);
    s.returned_bytes = acc / N;
    // bytes / µs == MB/s (decimal); /1000 => GB/s
    s.mb_per_s = s.avg_us > 0 ? EXPECTED_MODEL_BYTES / s.avg_us : 0;
    s.gb_per_s = s.mb_per_s / 1000;
    timings.hb_model = s;
  }

  // --- hb_verify -----------------------------------------------------------
  {
    const N = 100;
    const durs = new Array(N);
    for (let i = 0; i < N; i++) {
      const t0 = hr();
      const n = Number(ex.hb_verify(outPtr, outCap));
      durs[i] = Number(hr() - t0);
      if (n === 0) throw new Error('hb_verify returned 0 in benchmark');
      touch();
    }
    timings.hb_verify = summarizeNs(durs);
  }

  // --- hb_atlas(16777216, 0) ----------------------------------------------
  {
    const N = 500;
    const durs = new Array(N);
    for (let i = 0; i < N; i++) {
      const t0 = hr();
      const n = Number(ex.hb_atlas(16777216n, 0, outPtr, outCap));
      durs[i] = Number(hr() - t0);
      if (n === 0) throw new Error('hb_atlas returned 0 in benchmark');
      touch();
    }
    timings.hb_atlas_16m = summarizeNs(durs);
  }

  // --- hb_route: 20k mixed calls across regimes/nodes ----------------------
  const nodes = ref.all_pairs_atlas.regimes['64B'].nodes;
  const reachableCells = [];
  for (let i = 0; i < ATLAS_N; i++) {
    for (let j = 0; j < ATLAS_N; j++) {
      if (i === j) continue;
      if (ref.all_pairs_atlas.regimes['16MiB'].cost_us[i][j] !== null) reachableCells.push([i, j]);
    }
  }
  const regimeBytes = REGIME_ORDER.map((l) => REGIME_BYTES[l]);
  const contendPool = [
    1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, // 60% none
    1131, 1131, 1231, 1231, 788, 788, // remaining weighted
  ];
  {
    const rng = mulberry32(0x48424952);
    const N = 20000;
    const calls = new Array(N);
    for (let k = 0; k < N; k++) {
      calls[k] = {
        src: Math.floor(rng() * ATLAS_N),
        dst: Math.floor(rng() * ATLAS_N),
        bytes: BigInt(regimeBytes[Math.floor(rng() * regimeBytes.length)]),
        flags: rng() < 0.15 ? 1 : 0,
        contend: contendPool[Math.floor(rng() * contendPool.length)],
      };
    }
    const durs = new Array(N);
    let total = 0;
    for (let k = 0; k < N; k++) {
      const c = calls[k];
      const t0 = hr();
      const n = Number(ex.hb_route(c.src, c.dst, c.bytes, c.flags, c.contend, outPtr, outCap));
      const dt = Number(hr() - t0);
      durs[k] = dt;
      total += dt;
      if (n === 0) throw new Error('hb_route returned 0 in mixed benchmark');
      touch();
    }
    const s = summarizeNs(durs);
    s.wall_ms = total / 1e6;
    s.mix = { calls: N, regimes: 4, flags1_share: 0.15, reachable_share_expected: 144 / 576 };
    timings.hb_route_mixed = s;
  }

  // --- hb_route: 10k mixed calls restricted to reachable pairs --------------
  {
    const rng = mulberry32(0x4d495845);
    const N = 10000;
    const calls = new Array(N);
    for (let k = 0; k < N; k++) {
      const [i, j] = reachableCells[Math.floor(rng() * reachableCells.length)];
      calls[k] = {
        src: i,
        dst: j,
        bytes: BigInt(regimeBytes[Math.floor(rng() * regimeBytes.length)]),
        flags: rng() < 0.15 ? 1 : 0,
        contend: contendPool[Math.floor(rng() * contendPool.length)],
      };
    }
    const durs = new Array(N);
    for (let k = 0; k < N; k++) {
      const c = calls[k];
      const t0 = hr();
      const n = Number(ex.hb_route(c.src, c.dst, c.bytes, c.flags, c.contend, outPtr, outCap));
      durs[k] = Number(hr() - t0);
      if (n === 0) throw new Error('hb_route returned 0 in reachable benchmark');
      touch();
    }
    const s = summarizeNs(durs);
    s.mix = { calls: N, pool: reachableCells.length };
    timings.hb_route_reachable = s;
  }

  // --- hb_route hotspots ---------------------------------------------------
  {
    const N = 5000;
    const durs = new Array(N);
    for (let k = 0; k < N; k++) {
      const t0 = hr();
      const n = Number(ex.hb_route(1, 6, 16777216n, 0, 1000, outPtr, outCap));
      durs[k] = Number(hr() - t0);
      if (n === 0) throw new Error('hb_route hotspot returned 0');
      touch();
    }
    timings.hb_route_ram_vram_16m = summarizeNs(durs);
  }
  {
    const N = 2000;
    const durs = new Array(N);
    for (let k = 0; k < N; k++) {
      const t0 = hr();
      const n = Number(ex.hb_route(0, 11, 16777216n, 0, 1000, outPtr, outCap));
      durs[k] = Number(hr() - t0);
      if (n === 0) throw new Error('hb_route hotspot returned 0');
      touch();
    }
    timings.hb_route_nvme_gpu_reg_16m = summarizeNs(durs);
  }

  // --- hb_occupancy: 20k mixed calls ---------------------------------------
  {
    const rng = mulberry32(0x4f434350);
    const regsPool = [8, 16, 24, 32, 40, 48, 64, 80, 96, 128];
    const warpsPool = [1, 2, 4, 6, 8, 12, 16, 32];
    const smemPool = [
      [0, 49152],
      [16384, 49152],
      [8192, 98304],
      [49152, 49152],
    ];
    const N = 20000;
    const inputs = new Array(N);
    for (let k = 0; k < N; k++) {
      const sm = smemPool[Math.floor(rng() * smemPool.length)];
      inputs[k] = [
        regsPool[Math.floor(rng() * regsPool.length)],
        warpsPool[Math.floor(rng() * warpsPool.length)],
        sm[0],
        sm[1],
      ];
    }
    const durs = new Array(N);
    for (let k = 0; k < N; k++) {
      const [r, w, sb, ss] = inputs[k];
      const t0 = hr();
      const n = Number(ex.hb_occupancy(r, w, sb, ss, abi.SMALL_PTR, abi.SMALL_CAP));
      durs[k] = Number(hr() - t0);
      if (n === 0) throw new Error('hb_occupancy returned 0 in benchmark');
      sink.byte ^= new Uint8Array(ex.memory.buffer)[abi.SMALL_PTR];
    }
    timings.hb_occupancy = summarizeNs(durs);
  }

  sink.byte;
  return timings;
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

function renderMarkdown(report) {
  const L = [];
  const A = (s = '') => L.push(s);
  const w = report.wasm;
  const t = report.timings;
  const c = report.correctness;
  const checksPassed = c.checks.filter((k) => k.pass).length;
  const total = c.checks.length;

  A('# HW-ATLAS VIEW — measured wasm profile');
  A();
  A(`- **module**: \`build/hw_atlas_view.wasm\` · ${fmtInt(w.bytes)} B · sha256 \`${w.sha256.slice(0, 16)}…\``);
  A(`- **host**: Node ${report.host.node} · ${report.host.platform} ${report.host.arch} · ${report.host.cpu}`);
  A(`- **generated**: ${report.generated_at}`);
  A();
  A('## 1. Code size');
  A();
  A('| Artifact | Bytes | Ratio vs raw |');
  A('|---|---:|---:|');
  A(`| wasm raw | ${fmtInt(w.bytes)} | 100.0% |`);
  A(`| wasm gzip -9 | ${fmtInt(w.gzip9_bytes)} | ${fmtFixed((100 * w.gzip9_bytes) / w.bytes, 1)}% |`);
  A(`| wasm brotli -11 | ${fmtInt(w.brotli11_bytes)} | ${fmtFixed((100 * w.brotli11_bytes) / w.bytes, 1)}% |`);
  A(`| wasm base64 chars (in \`build/wasm_embed.js\`) | ${fmtInt(w.base64_chars)} | ${fmtFixed((100 * w.base64_chars) / w.bytes, 1)}% |`);
  if (w.embed_js_bytes != null) A(`| \`build/wasm_embed.js\` on disk | ${fmtInt(w.embed_js_bytes)} | ${fmtFixed((100 * w.embed_js_bytes) / w.bytes, 1)}% |`);
  A();

  A('## 2. Correctness proof');
  A();
  A('| # | Check | Result | Evidence |');
  A('|---:|---|:---:|---|');
  c.checks.forEach((k, i) => {
    A(`| ${i + 1} | ${k.title} | ${k.pass ? 'PASS' : '**FAIL**'} | ${k.evidence.replace(/\|/g, '\\|')} |`);
  });
  A();
  A(`**Result: ${checksPassed}/${total} checks passed${checksPassed === total ? '' : ' — FAILURES PRESENT'}.**`);
  A();
  // per-regime route table
  if (c.route_atlas && c.route_atlas.per_regime) {
    A('### `hb_route` (flags=0) vs stored atlas, per regime');
    A();
    A('| Regime | Bytes | Calls | Reachable | Diagonal | Unreachable | Max \\|Δ\\| (µs) | Cost mismatch | Hop mismatch | Worst cell (solo vs ref, µs) |');
    A('|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
    for (const r of c.route_atlas.per_regime) {
      const worst = r.worst
        ? `${r.worst.src}→${r.worst.dst} (${fmtFixed(r.worst.solo_us, 4)} vs ${fmtFixed(r.worst.ref_us, 4)})`
        : '—';
      A(
        `| ${r.label} | ${fmtInt(r.bytes)} | ${r.calls} | ${r.reachable} | ${r.diagonal} | ${r.unreachable} | ${fmtFixed(r.max_abs_delta_us, 6)} | ${r.cost_mismatches} | ${r.hop_mismatches} | ${worst} |`,
      );
    }
    A();
  }
  if (c.verify && c.verify.per_regime) {
    A('### `hb_verify` per regime');
    A();
    A('| Regime | Bytes | Reference cells | Matched | Mismatches | Hop mismatches | Max abs err (µs) | ok |');
    A('|---|---:|---:|---:|---:|---:|---:|:---:|');
    for (const r of c.verify.per_regime) {
      A(`| ${r.label} | ${fmtInt(r.bytes)} | ${r.reference_cells} | ${r.matched} | ${r.mismatches} | ${r.hop_mismatches} | ${fmtSci(r.max_abs_err_us)} | ${r.ok ? 'yes' : 'NO'} |`);
    }
    A();
  }

  A('## 3. Performance (`process.hrtime.bigint`)');
  A();
  A('| Benchmark | Calls | Avg | Median | p95 | Min | Max | Total | Notes |');
  A('|---|---:|---:|---:|---:|---:|---:|---:|---|');
  const row = (label, calls, avg, med, p95, min, max, total, notes = '') => {
    A(`| ${label} | ${calls} | ${avg} | ${med} | ${p95} | ${min} | ${max} | ${total} | ${notes} |`);
  };
  if (t.instantiate) {
    const f = t.instantiate.full;
    const dash = '—';
    row(
      'instantiate (full: compile+inst+ctors, median of N)',
      `${f.n} runs`,
      fmtMs(f.avg_ms),
      `**${fmtMs(f.median_ms)}**`,
      dash,
      fmtMs(f.min_ms),
      fmtMs(f.max_ms),
      fmtMs(f.n * f.avg_ms),
      `cold first call: ${fmtMs(t.instantiate.cold_first_ms)}${t.instantiate.cold_used_imports ? ' (with stubbed imports)' : ''}`,
    );
    if (t.instantiate.compile_only) {
      const k = t.instantiate.compile_only;
      row('WebAssembly.compile only', `${k.n} runs`, fmtMs(k.avg_ms), `**${fmtMs(k.median_ms)}**`, dash, fmtMs(k.min_ms), fmtMs(k.max_ms), fmtMs(k.n * k.avg_ms), 'compile phase alone');
    }
    if (t.instantiate.instance_only) {
      const k = t.instantiate.instance_only;
      row(
        'new WebAssembly.Instance (from precompiled module) + ctors',
        `${k.n} runs`,
        fmtUs(k.avg_us),
        `**${fmtUs(k.median_us)}**`,
        dash,
        fmtUs(k.min_us),
        fmtUs(k.max_us),
        fmtUs(k.n * k.avg_us),
        'instantiate phase alone',
      );
    }
  }
  const addCallRow = (label, s, notes = '') => {
    if (!s) return;
    const med = s.median_us == null ? '—' : fmtUs(s.median_us);
    const p95 = s.p95_us == null ? '—' : fmtUs(s.p95_us);
    const min = s.min_us == null ? '—' : fmtUs(s.min_us);
    const max = s.max_us == null ? '—' : fmtUs(s.max_us);
    row(label, fmtInt(s.n), fmtUs(s.avg_us), med, p95, min, max, fmtMs(s.total_ms), notes);
  };
  addCallRow(
    '`hb_model` copy (24 769 B)',
    t.hb_model,
    `total loop timing · ${fmtFixed(t.hb_model.gb_per_s, 1)} GB/s copy · returns ${t.hb_model.returned_bytes} B`,
  );
  addCallRow('`hb_verify` (4 regimes × 144 cells)', t.hb_verify, '');
  addCallRow('`hb_atlas(16777216, 0)`', t.hb_atlas_16m, '12×12 matrix JSON');
  addCallRow(
    '`hb_route` mixed (20k deterministic calls)',
    t.hb_route_mixed,
    `20k calls across 4 regimes × 12×12 nodes, 15% flags=1, contention 1.000/1.131/1.231/0.788 · ${fmtFixed(t.hb_route_mixed.calls_per_s, 0)} calls/s`,
  );
  addCallRow(
    '`hb_route` reachable-only mixed (10k calls)',
    t.hb_route_reachable,
    `${fmtFixed(t.hb_route_reachable.calls_per_s, 0)} calls/s · pairs drawn from the ${t.hb_route_reachable.mix.pool} reachable non-diagonal (regime, src, dst) combos`,
  );
  addCallRow('`hb_route` hotspot ram→vram 16 MiB flags=0', t.hb_route_ram_vram_16m, '1-hop path, 5988.43 µs');
  addCallRow('`hb_route` hotspot nvme→gpu_reg 16 MiB flags=0', t.hb_route_nvme_gpu_reg_16m, '5-hop path, 17363.28 µs');
  addCallRow('`hb_occupancy` mixed (20k calls)', t.hb_occupancy, '');
  A();
  A(`- linear memory after profiling: **${fmtInt(report.memory.linear_memory_bytes)} B** (${fmtFixed(report.memory.linear_memory_bytes / 1048576, 2)} MiB); caller output buffer: ${fmtInt(report.memory.out_buf_cap)} B at ptr ${fmtInt(report.memory.out_buf_ptr)}`);
  A(`- \`hb_route\` average JSON result size observed: ${fmtInt(report.memory.route_json_avg_bytes)} B (mixed 20k calls)`);
  A();

  return L.join('\n');
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  if (!fs.existsSync(WASM_PATH)) {
    console.error(`profile: wasm not found at ${WASM_PATH}\n  build it first: node tools/build.mjs`);
    process.exit(2);
  }
  if (!fs.existsSync(IR_PATH)) {
    console.error(`profile: reference JSON not found at ${IR_PATH}`);
    process.exit(2);
  }

  const wasmBytes = fs.readFileSync(WASM_PATH);
  if (wasmBytes.length < 8 || wasmBytes.readUInt32LE(0) !== 0x6d736100) {
    console.error(`profile: ${WASM_PATH} is not a wasm binary (run node tools/build.mjs)`);
    process.exit(2);
  }
  const irBytes = fs.readFileSync(IR_PATH);
  const ref = JSON.parse(irBytes.toString('utf8'));
  if (ref.schema !== 'hw_ir_v3_atlas') {
    console.error(`profile: unexpected hw_ir.json schema: ${ref.schema}`);
    process.exit(2);
  }
  const oracle = makeOracle(ref);

  // --- sizes ---------------------------------------------------------------
  const gzip9 = zlib.gzipSync(wasmBytes, { level: 9 });
  const brotli11 = zlib.brotliCompressSync(wasmBytes, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_GENERIC,
    },
  });
  const b64Chars = Math.ceil(wasmBytes.length / 3) * 4;
  const embedJsBytes = fs.existsSync(EMBED_PATH) ? fs.statSync(EMBED_PATH).size : null;
  const sha256 = crypto.createHash('sha256').update(wasmBytes).digest('hex');

  // --- imports probe (needed before timing instantiate) ---------------------
  const probeModule = await WebAssembly.compile(wasmBytes);
  const probeImports = { imports: {}, list: [] };
  {
    const built = makeImports(probeModule);
    probeImports.imports = built.imports;
    probeImports.list = built.list;
  }

  // --- instantiate timing ---------------------------------------------------
  const instantiate = await measureInstantiate(wasmBytes, probeImports);

  // --- working instance for correctness + call benchmarks -------------------
  const { instance } = await WebAssembly.instantiate(wasmBytes, probeImports.imports);
  const abi = createAbi(instance);
  const ctx = { ref, irBytes, wasmBytes, oracle, probeModule };
  const { checks, proof } = runCorrectness(abi, ctx);
  const correctnessOk = checks.every((k) => k.pass);

  // --- call timings ---------------------------------------------------------
  const timings = { instantiate, ...measureCalls(abi, ref) };

  // Result size of mixed route calls (for reporting only).
  let routeJsonTotal = 0;
  {
    const rng = mulberry32(0x7a7a7a7a);
    const regimeBytes = REGIME_ORDER.map((l) => REGIME_BYTES[l]);
    const contendPool = [1000, 1000, 1000, 1131, 1231, 788];
    const N = 200;
    for (let k = 0; k < N; k++) {
      const n = Number(
        abi.exports.hb_route(
          Math.floor(rng() * ATLAS_N),
          Math.floor(rng() * ATLAS_N),
          BigInt(regimeBytes[Math.floor(rng() * regimeBytes.length)]),
          rng() < 0.15 ? 1 : 0,
          contendPool[Math.floor(rng() * contendPool.length)],
          abi.OUT_PTR,
          abi.OUT_CAP,
        ),
      );
      routeJsonTotal += n;
    }
  }

  const memory = {
    linear_memory_bytes: abi.exports.memory.buffer.byteLength,
    out_buf_ptr: abi.OUT_PTR,
    out_buf_cap: abi.OUT_CAP,
    small_buf_ptr: abi.SMALL_PTR,
    small_buf_cap: abi.SMALL_CAP,
    route_json_avg_bytes: Math.round(routeJsonTotal / 200),
  };

  const report = {
    schema: 'hw_atlas_view_profile_v1',
    generated_at: new Date().toISOString(),
    host: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu: (os.cpus()[0] && os.cpus()[0].model) || 'unknown',
      cpu_count: os.cpus().length,
      total_mem_bytes: os.totalmem(),
    },
    wasm: {
      path: 'build/hw_atlas_view.wasm',
      bytes: wasmBytes.length,
      gzip9_bytes: gzip9.length,
      brotli11_bytes: brotli11.length,
      base64_chars: b64Chars,
      embed_js_bytes: embedJsBytes,
      sha256,
      imports: probeImports.list,
    },
    correctness: {
      ok: correctnessOk,
      checks,
      ...proof,
    },
    timings,
    memory,
  };

  fs.mkdirSync(BUILD_DIR, { recursive: true });
  fs.writeFileSync(PROFILE_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');

  const md = renderMarkdown(report);
  process.stdout.write(md + '\n');
  console.error(`\nprofile: wrote ${path.relative(VIEW_DIR, PROFILE_PATH)} · correctness ${correctnessOk ? 'OK' : 'FAILED'} (${checks.filter((k) => k.pass).length}/${checks.length} checks)`);
  if (!correctnessOk) {
    for (const k of checks.filter((x) => !x.pass)) console.error(`  FAIL ${k.id}: ${k.evidence}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`profile failed: ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
