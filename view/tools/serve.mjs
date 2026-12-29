#!/usr/bin/env node
/**
 * serve.mjs — tiny static file server mirroring the GitHub Pages layout (zero npm dependencies).
 *
 *   node tools/serve.mjs [--port N]
 *
 * Serves the REPOSITORY ROOT at http://localhost:<port>/ (default port 8137), exactly like
 * GitHub Pages does:
 *   /                 -> root index.html = the app itself (loads view/web/* + view/build/*)
 *   /view/web/        -> the same app from its secondary shell (works when view/ is the site root)
 *   /view/build/...   -> wasm + base64 embed (resolved from the module URL, so both shells work)
 *
 * - Correct MIME types for .html/.js/.mjs/.css/.wasm/.json/.svg/.png/...
 * - No path traversal outside the repo root (resolved path must stay under the root)
 * - No-cache headers on every response
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Repo root (view/tools/serve.mjs -> ../..), the same directory GitHub Pages publishes.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_PORT = 8137;

const MIME = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}));
const DEFAULT_MIME = 'application/octet-stream';

const NO_CACHE = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  Pragma: 'no-cache',
  Expires: '0',
  'X-Content-Type-Options': 'nosniff',
};

function parseArgs(argv) {
  const out = { port: DEFAULT_PORT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') {
      out.port = Number(argv[++i]);
    } else if (a.startsWith('--port=')) {
      out.port = Number(a.slice('--port='.length));
    } else if (a === '--help' || a === '-h') {
      out.help = true;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535) {
    throw new Error(`invalid port: ${out.port}`);
  }
  return out;
}

function sendText(res, status, text, extra = {}) {
  const body = Buffer.from(text + '\n', 'utf8');
  res.writeHead(status, {
    ...NO_CACHE,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    ...extra,
  });
  res.end(res.req.method === 'HEAD' ? undefined : body);
}

/** Resolve a URL pathname to an absolute file path inside ROOT, or null if it escapes. */
function resolveInsideRoot(pathname) {
  if (pathname.includes('\0')) return null;
  // Decode percent-escapes, then resolve relative to ROOT. On Windows both "/"
  // and "\" are separators, so the path.relative check below catches either.
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const target = path.resolve(ROOT, '.' + path.sep + decoded.replace(/^[/\\]+/, ''));
  const rel = path.relative(ROOT, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return target;
}

function statOrNull(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

const server = http.createServer((req, res) => {
  const method = req.method ?? 'GET';
  let pathname;
  try {
    pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    sendText(res, 400, '400 bad request');
    return;
  }

  if (method !== 'GET' && method !== 'HEAD') {
    sendText(res, 405, '405 method not allowed', { Allow: 'GET, HEAD' });
    return;
  }

  let target = resolveInsideRoot(pathname);
  if (target === null) {
    sendText(res, 403, '403 forbidden');
    console.log(`[serve] ${method} ${pathname} 403`);
    return;
  }

  let st = statOrNull(target);
  if (!st) {
    sendText(res, 404, `404 not found: ${pathname}`);
    console.log(`[serve] ${method} ${pathname} 404`);
    return;
  }

  if (st.isDirectory()) {
    // Directories need a trailing slash so relative asset URLs resolve correctly.
    if (!pathname.endsWith('/')) {
      res.writeHead(301, { ...NO_CACHE, Location: pathname + '/' });
      res.end();
      console.log(`[serve] ${method} ${pathname} 301 -> ${pathname}/`);
      return;
    }
    target = path.join(target, 'index.html');
    st = statOrNull(target);
    if (!st || !st.isFile()) {
      sendText(res, 404, `404 not found: ${pathname}index.html`);
      console.log(`[serve] ${method} ${pathname} 404`);
      return;
    }
  }

  if (!st.isFile()) {
    sendText(res, 404, '404 not found');
    console.log(`[serve] ${method} ${pathname} 404`);
    return;
  }

  const type = MIME.get(path.extname(target).toLowerCase()) ?? DEFAULT_MIME;
  const headers = {
    ...NO_CACHE,
    'Content-Type': type,
    'Content-Length': st.size,
  };
  res.writeHead(200, headers);
  console.log(`[serve] ${method} ${pathname} 200 ${type} ${st.size} B`);
  if (method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(target);
  stream.on('error', () => {
    res.destroy();
  });
  stream.pipe(res);
});

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`serve: ${err.message}`);
    process.exit(2);
  }
  if (args.help) {
    console.log('usage: node tools/serve.mjs [--port N]   (default port 8137)');
    process.exit(0);
  }

  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`serve: port ${args.port} is already in use (try --port <other>)`);
    } else {
      console.error(`serve: ${err && err.message ? err.message : err}`);
    }
    process.exit(1);
  });

  server.listen(args.port, () => {
    const port = server.address().port;
    console.log(`HW-IR Atlas view - serving ${ROOT}`);
    console.log(`http://localhost:${port}/          (app, same as GitHub Pages root)`);
    console.log(`http://localhost:${port}/view/web/  (secondary shell)`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
