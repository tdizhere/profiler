// charts.js — dependency-free SVG chart helpers for the Measurements tab
import { el, svgEl } from './util.js';

const clamp01 = (t) => Math.max(0, Math.min(1, t));

/** Nice linear tick values covering [min, max]. */
export function niceTicks(min, max, count = 5) {
  if (!(max > min)) return [min];
  const span = max - min;
  const raw = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const start = Math.ceil(min / step - 1e-9) * step;
  const out = [];
  for (let v = start; v <= max + step * 1e-6; v += step) out.push(Number(v.toFixed(10)));
  return out;
}

function defaultFmt(v) {
  if (v == null || Number.isNaN(v)) return '';
  const a = Math.abs(v);
  if (a === 0) return '0';
  if (a >= 1000) return v.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (a >= 100) return String(Number(v.toFixed(1)));
  if (a >= 10) return String(Number(v.toFixed(2)));
  if (a >= 1) return String(Number(v.toFixed(3)));
  return String(Number(v.toPrecision(3)));
}

function autoRange(series, key) {
  let lo = Infinity, hi = -Infinity;
  for (const s of series) {
    if (s.hidden) continue;
    for (const p of s.points || []) {
      const v = p[key];
      if (v == null || !Number.isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
  return [lo, hi];
}

/**
 * Build a responsive SVG line / scatter chart wrapped with a legend.
 * opts: { w, h, pad, x:{min,max,log,ticks,fmt,label}, y:{min,max,ticks,fmt,label},
 *         series:[{name,color,points:[[x,y]],dash,dots,width,area,fit}],
 *         hlines:[{y,color,label,dash}], vlines:[{x,color,label,dash}],
 *         legend:boolean, y2? }
 */
export function lineChart(opts) {
  const w = opts.w ?? 560;
  const h = opts.h ?? 236;
  const pad = { l: 56, r: 16, t: 22, b: 40, ...(opts.pad || {}) };
  const xs = opts.x || {};
  const ys = opts.y || {};
  const series = (opts.series || []).filter((s) => !s.hidden);
  const plotW = w - pad.l - pad.r;
  const plotH = h - pad.t - pad.b;

  // ---- x geometry
  let xmin = xs.min, xmax = xs.max;
  if (xmin == null || xmax == null) {
    const [lo, hi] = autoRange(series, 0);
    if (xmin == null) xmin = lo;
    if (xmax == null) xmax = hi;
  }
  if (xmin === xmax) { xmin = xs.log ? xmin / 2 : xmin - 1; xmax = xs.log ? xmax * 2 : xmax + 1; }
  const logX = !!xs.log;
  const tx = (v) => (logX ? Math.log10(Math.max(v, 1e-9)) : v);
  const tx0 = tx(xmin), tx1 = tx(xmax);
  const sx = (v) => pad.l + clamp01((tx(v) - tx0) / (tx1 - tx0)) * plotW;

  // ---- y geometry
  let ymin = ys.min, ymax = ys.max;
  if (ymin == null || ymax == null) {
    const [lo, hi] = autoRange(series, 1);
    if (ymin == null) ymin = ys.zero === false ? lo : Math.min(0, lo);
    if (ymax == null) ymax = hi;
  }
  if (ymin === ymax) ymax = ymin + 1;
  const logY = !!ys.log;
  const ty = (v) => (logY ? Math.log10(Math.max(v, 1e-9)) : v);
  const ty0 = ty(ymin), ty1 = ty(ymax);
  const sy = (v) => pad.t + (1 - clamp01((ty(v) - ty0) / (ty1 - ty0))) * plotH;

  const svg = svgEl('svg', { class: 'chart-svg', viewBox: `0 0 ${w} ${h}`, role: 'img', 'aria-label': opts.ariaLabel || opts.yLabel || 'chart' });

  // plot-frame background
  svg.appendChild(svgEl('rect', { x: pad.l, y: pad.t, width: plotW, height: plotH, fill: 'rgba(12, 16, 13, 0.72)', stroke: 'rgba(202, 163, 86, 0.14)', rx: 1 }));

  // x ticks
  let xTicks = xs.ticks;
  if (!xTicks) {
    if (logX) {
      const a = Math.floor(Math.log10(xmin)), b = Math.ceil(Math.log10(xmax));
      xTicks = [];
      for (let e = a; e <= b; e++) {
        const v = 10 ** e;
        if (v >= xmin * 0.999 && v <= xmax * 1.001) xTicks.push(v);
      }
      if (xTicks.length < 3) {
        for (let e = a; e <= b; e++) for (const m of [2, 5]) {
          const v = m * 10 ** e;
          if (v >= xmin && v <= xmax) xTicks.push(v);
        }
        xTicks.sort((p, q) => p - q);
      }
    } else xTicks = niceTicks(xmin, xmax, 5);
  }
  const xf = xs.fmt || defaultFmt;
  for (const t of xTicks) {
    if (t < xmin * (1 - 1e-9) || t > xmax * (1 + 1e-9)) continue;
    const px = sx(t);
    svg.appendChild(svgEl('line', { class: 'chart-grid', x1: px, y1: pad.t, x2: px, y2: pad.t + plotH }));
    const lbl = svgEl('text', { x: px, y: pad.t + plotH + 15, 'text-anchor': 'middle', class: 'chart-tick' }, xf(t));
    svg.appendChild(lbl);
  }

  // y ticks
  const yTicks = ys.ticks || niceTicks(ymin, ymax, 5);
  const yf = ys.fmt || defaultFmt;
  for (const t of yTicks) {
    if (t < ymin - 1e-9 || t > ymax + 1e-9) continue;
    const py = sy(t);
    svg.appendChild(svgEl('line', { class: 'chart-grid', x1: pad.l, y1: py, x2: pad.l + plotW, y2: py }));
    svg.appendChild(svgEl('text', { x: pad.l - 7, y: py + 3.5, 'text-anchor': 'end', class: 'chart-tick' }, yf(t)));
  }

  // axes
  svg.appendChild(svgEl('line', { class: 'chart-axis', x1: pad.l, y1: pad.t, x2: pad.l, y2: pad.t + plotH }));
  svg.appendChild(svgEl('line', { class: 'chart-axis', x1: pad.l, y1: pad.t + plotH, x2: pad.l + plotW, y2: pad.t + plotH }));

  // axis labels
  if (xs.label) svg.appendChild(svgEl('text', { x: pad.l + plotW / 2, y: h - 6, 'text-anchor': 'middle', class: 'chart-axis-label' }, xs.label));
  if (ys.label) svg.appendChild(svgEl('text', { x: pad.l, y: 13, 'text-anchor': 'start', class: 'chart-axis-label' }, ys.label));

  // reference lines
  for (const hl of opts.hlines || []) {
    if (hl.y < Math.min(ymin, ymax) || hl.y > Math.max(ymin, ymax)) continue;
    const py = sy(hl.y);
    svg.appendChild(svgEl('line', { x1: pad.l, y1: py, x2: pad.l + plotW, y2: py, stroke: hl.color || '#ebca73', 'stroke-width': 1.2, 'stroke-dasharray': hl.dash || '4 4', opacity: 0.8 }));
    if (hl.label) {
      const anchorEnd = (hl.align !== 'start');
      svg.appendChild(svgEl('text', {
        x: anchorEnd ? pad.l + plotW - 4 : pad.l + 5, y: py - 4, 'text-anchor': anchorEnd ? 'end' : 'start',
        style: `fill:${hl.color || '#ebca73'};font-size:10px`
      }, hl.label));
    }
  }
  for (const vl of opts.vlines || []) {
    if (vl.x < Math.min(xmin, xmax) || vl.x > Math.max(xmin, xmax)) continue;
    const px = sx(vl.x);
    svg.appendChild(svgEl('line', { x1: px, y1: pad.t, x2: px, y2: pad.t + plotH, stroke: vl.color || '#c85241', 'stroke-width': 1.1, 'stroke-dasharray': vl.dash || '3 4', opacity: 0.78 }));
    if (vl.label) svg.appendChild(svgEl('text', { x: px + 4, y: pad.t + 10 + (vl.dy || 0), style: `fill:${vl.color || '#d67868'};font-size:10px` }, vl.label));
  }

  // series
  for (const s of series) {
    const pts = (s.points || []).filter((p) => p && p[0] != null && p[1] != null && Number.isFinite(p[0]) && Number.isFinite(p[1]));
    if (!pts.length) continue;
    const color = s.color || '#cca356';
    const coords = pts.map((p) => [sx(p[0]), sy(p[1])]);
    if (s.area && coords.length > 1) {
      const baseY = sy(Math.max(ymin, Math.min(ymax, 0)));
      const dArea = `M ${coords[0][0].toFixed(1)} ${baseY} ` + coords.map((c) => `L ${c[0].toFixed(1)} ${c[1].toFixed(1)}`).join(' ') + ` L ${coords[coords.length - 1][0].toFixed(1)} ${baseY} Z`;
      svg.appendChild(svgEl('path', { d: dArea, fill: color, opacity: 0.09 }));
    }
    if (coords.length > 1 && !s.noLine) {
      const d = coords.map((c, i) => `${i ? 'L' : 'M'} ${c[0].toFixed(1)} ${c[1].toFixed(1)}`).join(' ');
      svg.appendChild(svgEl('path', {
        class: 'chart-line', d,
        stroke: color, 'stroke-width': s.width ?? (s.fit ? 1.6 : 2.2),
        'stroke-dasharray': s.fit ? (s.dash || '6 5') : (s.dash || null),
        opacity: s.fit ? 0.95 : 0.92
      }));
    }
    if (s.dots !== false && !s.fit) {
      for (const c of coords) {
        svg.appendChild(svgEl('circle', { class: 'chart-dot', cx: c[0].toFixed(1), cy: c[1].toFixed(1), r: s.dotR ?? 2.9, fill: color }));
      }
    }
    if (s.labels) {
      // annotate each point with its value
      for (let i = 0; i < coords.length; i++) {
        const [px, py] = coords[i];
        const txt = s.labels[i] ?? (s.labelFmt ? s.labelFmt(pts[i][1], pts[i][0]) : null);
        if (txt == null) continue;
        const up = i === 0 || pts[i][1] >= pts[i - 1][1];
        svg.appendChild(svgEl('text', {
          x: px, y: py + (up ? -6 : 12), 'text-anchor': i === 0 ? 'start' : i === coords.length - 1 ? 'end' : 'middle',
          class: 'chart-val', style: `fill:${s.labelColor || '#ece4d2'}`
        }, String(txt)));
      }
    }
  }

  // legend
  const wrap = el('div', { class: 'chart-wrap' });
  wrap.appendChild(svg);
  if (opts.legend !== false && series.length) {
    const lg = el('div', { class: 'chart-legend' });
    for (const s of series) {
      if (!s.name) continue;
      const item = el('span');
      item.appendChild(el('i', { style: `background:${s.fit ? 'transparent' : (s.color || '#cca356')};border:${s.fit ? `1.5px dashed ${s.color || '#ebca73'}` : 'none'}` }));
      item.appendChild(document.createTextNode(s.name));
      lg.appendChild(item);
    }
    wrap.appendChild(lg);
  }
  return wrap;
}

/** Horizontal bar list built from [{label, value, color, note, title}] using CSS .barlist. */
export function barList(items, opts = {}) {
  const max = opts.max ?? Math.max(1e-9, ...items.map((d) => d.value || 0));
  const fmtVal = opts.fmtVal || ((v) => String(Number(v.toFixed(2))));
  const wrap = el('div', { class: 'barlist' });
  for (const d of items) {
    const row = el('div', { class: 'barlist-row', title: d.title || `${d.label}: ${fmtVal(d.value)}` });
    row.appendChild(el('span', { class: 'barlist-label' }, d.label));
    const track = el('span', { class: 'barlist-track' });
    const pct = Math.max(0, Math.min(100, ((d.value || 0) / max) * 100));
    track.appendChild(el('i', { class: 'barlist-fill', style: `width:${pct.toFixed(2)}%;--bc:${d.color || '#cca356'}` }));
    row.appendChild(track);
    row.appendChild(el('span', { class: 'barlist-val' }, d.note ? `${fmtVal(d.value)} ${d.note}` : fmtVal(d.value)));
    wrap.appendChild(row);
  }
  return wrap;
}

/** Stat card block: [{k, v, s, cls}] → CSS .stat-row. */
export function statRow(stats) {
  const row = el('div', { class: 'stat-row' });
  for (const s of stats) {
    const box = el('div', { class: `stat ${s.cls || ''}` });
    box.appendChild(el('div', { class: 'k' }, s.k));
    box.appendChild(el('div', { class: 'v', html: s.v + (s.unit ? ` <small>${s.unit}</small>` : '') }));
    if (s.s) box.appendChild(el('div', { class: 's' }, s.s));
    row.appendChild(box);
  }
  return row;
}

/** Card wrapper with header. */
export function card(title, sub, tag, ...children) {
  const c = el('div', { class: 'card' });
  const head = el('div', { class: 'card-head' });
  const left = el('div');
  left.appendChild(el('div', { class: 'card-title' }, title));
  if (sub) left.appendChild(el('div', { class: 'card-sub' }, sub));
  head.appendChild(left);
  if (tag) head.appendChild(el('div', { class: 'card-tag' }, tag));
  c.appendChild(head);
  for (const ch of children.flat()) {
    if (ch == null) continue;
    c.appendChild(ch);
  }
  return c;
}
