#!/usr/bin/env node
/**
 * build.mjs — reproducible release build of the HW-IR Atlas view wasm module.
 *
 *   node tools/build.mjs            (run from anywhere; paths resolve from this file)
 *
 * Steps:
 *   1. prepend Blood + LLVM bin dirs to PATH for child processes only
 *   2. `blood check`                               (cwd = view/)
 *   3. `blood build hw_atlas_view.main --target wasm32-unknown-unknown --emit cdylib --release -o build/hw_atlas_view.wasm`
 *      (release only — there is deliberately no debug fallback)
 *   4. regenerate build/wasm_embed.js (window.HW_WASM_B64="...") from the wasm
 *   5. print raw / gzip-9 / brotli-11 / base64 sizes and the wasm sha256
 *
 * Zero npm dependencies. Tool locations can be overridden with BLOOD_BIN and
 * LLVM_BIN environment variables.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { embedWasm, assertWasmHeader, VIEW_ROOT } from './embed.mjs';

const VIEW_DIR = VIEW_ROOT;
const BUILD_DIR = path.join(VIEW_DIR, 'build');
const WASM_REL = 'build/hw_atlas_view.wasm';
const WASM_PATH = path.join(VIEW_DIR, 'build', 'hw_atlas_view.wasm');
const EMBED_PATH = path.join(BUILD_DIR, 'wasm_embed.js');

const BLOOD_DEFAULT = 'C:\\Users\\tanma\\AppData\\Local\\Programs\\Blood\\bin\\blood.exe';
const LLVM_DEFAULT = 'C:\\Users\\tanma\\AppData\\Local\\Programs\\llvm-23.1.7\\bin';

const BLOOD_BIN = process.env.BLOOD_BIN || BLOOD_DEFAULT;
const LLVM_BIN = process.env.LLVM_BIN || LLVM_DEFAULT;

const ENTRY = 'hw_atlas_view.main';
const BUILD_ARGS = [
  'build',
  ENTRY,
  '--target',
  'wasm32-unknown-unknown',
  '--emit',
  'cdylib',
  '--release',
  '-o',
  WASM_REL,
];

function fail(msg, code = 1) {
  console.error(`\nBUILD FAILED: ${msg}`);
  process.exit(code);
}

function fmtInt(n) {
  return n.toLocaleString('en-US');
}

function firstExisting(dir, names) {
  for (const n of names) {
    const p = path.join(dir, n);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

/** Build a child env with Blood + LLVM bins prepended to PATH (dedupes Windows `Path`/`PATH`). */
function toolEnv() {
  const bloodBinDir = path.dirname(BLOOD_BIN);
  const env = {};
  let pathKey = 'PATH';
  for (const k of Object.keys(process.env)) {
    if (k.toLowerCase() === 'path') {
      pathKey = k;
      break;
    }
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === 'path') continue;
    env[k] = v;
  }
  const currentPath = process.env[pathKey] ?? process.env.PATH ?? '';
  env[pathKey] = [bloodBinDir, LLVM_BIN, currentPath].filter(Boolean).join(path.delimiter);
  return env;
}

function run(env, label, cmd, args) {
  console.log(`\n$ ${label}`);
  const res = spawnSync(cmd, args, {
    cwd: VIEW_DIR,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (res.error) fail(`${label}: ${res.error.message}`);
  if (res.status !== 0) return res.status ?? 1;
  return 0;
}

async function main() {
  console.log('HW-IR Atlas view - release build');
  console.log(`  view dir : ${VIEW_DIR}`);
  console.log(`  blood    : ${BLOOD_BIN}`);
  console.log(`  llvm bin : ${LLVM_BIN}`);

  if (!fs.existsSync(BLOOD_BIN)) {
    fail(`blood compiler not found at ${BLOOD_BIN} (set BLOOD_BIN to override)`);
  }
  const clang = firstExisting(LLVM_BIN, ['clang.exe', 'clang']);
  if (!clang) fail(`clang not found in ${LLVM_BIN} (set LLVM_BIN to override)`);
  if (!firstExisting(LLVM_BIN, ['wasm-ld.exe', 'wasm-ld'])) {
    fail(`wasm-ld not found in ${LLVM_BIN} (set LLVM_BIN to override)`);
  }

  fs.mkdirSync(BUILD_DIR, { recursive: true });
  const env = toolEnv();

  // 1) type / ownership check
  const checkCode = run(env, 'blood check', BLOOD_BIN, ['check']);
  if (checkCode !== 0) fail(`blood check exited with code ${checkCode}`, checkCode);

  // 2) release wasm build (never fall back to a debug build)
  const buildCode = run(env, `blood ${BUILD_ARGS.join(' ')}`, BLOOD_BIN, BUILD_ARGS);
  if (buildCode !== 0) {
    fail(
      `blood build exited with code ${buildCode}.\n` +
        '  Inspect `blood build -h` for the closest working release flags ' +
        '(e.g. --opt 3); a debug build is not an acceptable fallback.',
      buildCode,
    );
  }

  if (!fs.existsSync(WASM_PATH)) fail(`expected output wasm was not produced: ${WASM_PATH}`);
  const wasm = fs.readFileSync(WASM_PATH);
  assertWasmHeader(wasm, WASM_PATH);

  // 3) regenerate the base64 embed for the file:// fallback
  const embed = embedWasm({ wasmPath: WASM_PATH, outPath: EMBED_PATH, quiet: true });

  // 4) sizes
  const gzip9 = zlib.gzipSync(wasm, { level: 9 });
  const brotli = zlib.brotliCompressSync(wasm, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_GENERIC,
    },
  });
  const sha256 = crypto.createHash('sha256').update(wasm).digest('hex');

  console.log('\nBuild artifacts');
  console.log(
    `  ${WASM_REL.padEnd(28)} raw ${fmtInt(wasm.length).padStart(7)} B` +
      ` | gzip-9 ${fmtInt(gzip9.length).padStart(7)} B` +
      ` | brotli-11 ${fmtInt(brotli.length).padStart(7)} B` +
      ` | sha256 ${sha256}`,
  );
  console.log(
    `  ${'build/wasm_embed.js'.padEnd(28)} base64 ${fmtInt(embed.b64Chars).padStart(7)} chars` +
      ` | file ${fmtInt(embed.jsBytes).padStart(7)} B`,
  );
  console.log('\nOK - release wasm built and embedded.');
}

main().catch((err) => fail(err && err.stack ? err.stack : String(err)));
