// util.js — tiny DOM/SVG + formatting helpers (no dependencies)

export const SVG_NS = 'http://www.w3.org/2000/svg';

/** HTML element helper: el('div', {class:'x', onclick: fn}, child, 'text') */
export function el(tag, props = null, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'html') node.innerHTML = v;
      else if (v === true) node.setAttribute(k, '');
      else node.setAttribute(k, v);
    }
  }
  appendChildren(node, children);
  return node;
}

function appendChildren(node, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

/** SVG element helper */
export function svgEl(tag, attrs = null, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- number formatting ----------

const nfCache = new Map();
export function fmt(x, digits = 2) {
  if (x == null || Number.isNaN(Number(x))) return '—';
  if (!Number.isFinite(Number(x))) return String(x);
  let nf = nfCache.get(digits);
  if (!nf) {
    nf = new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    nfCache.set(digits, nf);
  }
  return nf.format(Number(x));
}

/** significant-ish formatting: keeps tiny values meaningful without noise */
export function sig(x, sigDigits = 4) {
  if (x == null || Number.isNaN(Number(x))) return '—';
  const v = Number(x);
  if (v === 0) return '0';
  const a = Math.abs(v);
  if (a >= 100000) return fmt(v, 0);
  if (a >= 1000) return fmt(v, 1);
  if (a >= 100) return fmt(v, 2);
  if (a >= 10) return fmt(v, Math.min(3, sigDigits));
  if (a >= 1) return fmt(v, Math.min(4, sigDigits));
  if (a >= 0.001) return fmt(v, Math.min(6, sigDigits));
  return v.toExponential(2);
}

export function fmtUs(us) {
  if (us == null || Number.isNaN(Number(us))) return '—';
  const v = Number(us);
  if (v === 0) return '0 µs';
  if (Math.abs(v) < 0.001) return `${v.toExponential(2)} µs`;
  if (Math.abs(v) < 1) return `${fmt(v, 4)} µs`;
  if (Math.abs(v) < 100) return `${fmt(v, 3)} µs`;
  return `${fmt(v, 2)} µs`;
}

export function fmtUsNum(us) {
  if (us == null || Number.isNaN(Number(us))) return '—';
  const v = Number(us);
  if (v === 0) return '0';
  if (Math.abs(v) < 0.001) return v.toExponential(2);
  if (Math.abs(v) < 1) return fmt(v, 4);
  if (Math.abs(v) < 100) return fmt(v, 3);
  if (Math.abs(v) < 1000) return fmt(v, 2);
  return fmt(v, 2);
}

export function fmtMs(us) {
  if (us == null) return '—';
  const v = Number(us);
  if (v >= 1000) return `${fmt(v / 1000, 2)} ms`;
  return fmtUs(v);
}

export function fmtGbs(v) {
  if (v == null) return '—';
  const a = Math.abs(Number(v));
  if (a === 0) return '0';
  if (a < 0.01) return fmt(v, 4);
  if (a < 1) return fmt(v, 3);
  if (a < 10) return fmt(v, 2);
  return fmt(v, 2);
}

export function fmtBytes(n) {
  if (n == null) return '—';
  const v = Number(n);
  if (v < 1024) return `${v} B`;
  if (v < 1024 ** 2) return `${sig(v / 1024, 3)} KiB`;
  if (v < 1024 ** 3) return `${sig(v / 1024 ** 2, 3)} MiB`;
  return `${sig(v / 1024 ** 3, 3)} GiB`;
}

export function bytesLabel(n) {
  const v = Number(n);
  if (v === 64) return '64 B';
  if (v === 4096) return '4 KiB';
  if (v === 1048576) return '1 MiB';
  if (v === 16777216) return '16 MiB';
  return fmtBytes(v);
}

export function fmtCyc(v) {
  if (v == null) return '—';
  return `${fmt(v, 2)} cyc`;
}

export function fmtNs(v) {
  if (v == null) return '—';
  const a = Math.abs(Number(v));
  if (a >= 1000) return `${fmt(v / 1000, 2)} µs`;
  return `${fmt(v, a < 10 ? 3 : 2)} ns`;
}

export function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export function niceCeil(v) {
  if (v <= 0) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = 10 ** exp;
  const m = v / base;
  const step = m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10;
  return step * base;
}

/** simple base64 -> Uint8Array */
export function b64ToBytes(b64) {
  const bin = atob(b64.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function injectScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve(src);
    s.onerror = () => reject(new Error(`failed to load script ${src}`));
    document.head.appendChild(s);
  });
}

export function debounce(fn, ms = 80) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

/** multiply u64-safe? contention uses integers, plain number math is fine here */
export function shortNode(id) {
  return String(id || '').replace(/^cpu_/, 'CPU ').replace(/^gpu_/, 'GPU ').replace(/_/g, ' ');
}
