// blueprint.js — interactive SVG physical bus topology + inspector
import { svgEl, clear, esc, fmt, fmtGbs, fmtUsNum, fmtUs } from './util.js';
import {
  VB, PALETTE, ZONES, SUBZONES, NODES, EDGE_ROUTES, TRUNK_LANES, STRUCT_LINKS,
  NOTES, LEGEND, TITLEBLOCK
} from './bp-data.js';

const MONO = 0.60; // conservative mono char-width factor for M PLUS 1 Code

export function edgeKey(e) {
  return `${e.src}>${e.dst}:${e.mode}`;
}

function fmtNsFine(ns) {
  if (ns == null) return '';
  const a = Math.abs(ns);
  if (a >= 1e6) return `${fmt(ns / 1e6, 2)}ms`;
  if (a >= 10000) return `${fmt(ns / 1000, 2)}µs`;
  if (a >= 100) return `${fmt(ns, 1)}ns`;
  if (a >= 10) return `${fmt(ns, 2)}ns`;
  return `${fmt(ns, 3)}ns`;
}

/** Edge label lines (mode + numbers), derived purely from model.edges fields. */
export function edgeLabelLines(e) {
  const lines = [{ t: e.mode, cls: 'edge-mode', size: 11.5, lh: 13.5, bold: true }];
  const latStr = e.lat_cyc != null
    ? `${fmt(e.lat_cyc, 1)}cyc · ${fmt(e.lat_ns, 1)}ns`
    : (e.lat_ns != null ? fmtNsFine(e.lat_ns) : null);
  if (e.fixed_us != null && e.fixed_us > 0) {
    let s = `${fmtUsNum(e.fixed_us)}µs`;
    if (e.bw_gbs != null) s += ` + ${fmtGbs(e.bw_gbs)}GB/s`;
    lines.push({ t: s, cls: 'edge-val', size: 10, lh: 12.5, bold: false });
    if (e.lat_cyc != null && latStr) {
      lines.push({ t: latStr, cls: 'edge-sub', size: 9.5, lh: 11.5, bold: false });
    } else if (e.lat_ns != null && e.lat_ns > e.fixed_us * 1000 * 1.05) {
      lines.push({ t: `gap ${fmtNsFine(e.lat_ns)}`, cls: 'edge-sub', size: 9.5, lh: 11.5, bold: false });
    }
  } else if (e.bw_gbs != null) {
    lines.push({ t: `${fmtGbs(e.bw_gbs)}GB/s`, cls: 'edge-val', size: 10, lh: 12.5, bold: false });
    if (latStr) lines.push({ t: latStr, cls: 'edge-sub', size: 9.5, lh: 11.5, bold: false });
  } else if (latStr) {
    lines.push({ t: latStr, cls: 'edge-val', size: 10, lh: 12.5, bold: false });
  }
  return lines;
}

function plateSize(lines) {
  const padX = 7, padY = 4.5;
  let w = 0, h = padY * 2;
  for (const ln of lines) {
    const cw = ln.size * (ln.bold ? MONO + 0.015 : MONO);
    w = Math.max(w, ln.t.length * cw);
    h += ln.lh;
  }
  return { w: Math.ceil(w + padX * 2), h: Math.ceil(h) };
}

// ---------------------------------------------------------------- path helpers
export function roundedPath(pts, r = 9) {
  if (!pts || pts.length < 2) return '';
  let d = `M ${pts[0][0]} ${pts[0][1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = pts[i - 1], [cx, cy] = pts[i], [nx, ny] = pts[i + 1];
    const l1 = Math.hypot(cx - px, cy - py) || 1;
    const l2 = Math.hypot(nx - cx, ny - cy) || 1;
    const rr = Math.min(r, l1 / 2, l2 / 2);
    const ax = cx + ((px - cx) / l1) * rr, ay = cy + ((py - cy) / l1) * rr;
    const bx = cx + ((nx - cx) / l2) * rr, by = cy + ((ny - cy) / l2) * rr;
    d += ` L ${ax.toFixed(2)} ${ay.toFixed(2)} Q ${cx} ${cy} ${bx.toFixed(2)} ${by.toFixed(2)}`;
  }
  const last = pts[pts.length - 1];
  return `${d} L ${last[0]} ${last[1]}`;
}

function arrowPoly(tip, dir, len = 10, half = 4.6) {
  const bx = tip[0] - dir[0] * len, by = tip[1] - dir[1] * len;
  const px = -dir[1], py = dir[0];
  const p = (x, y) => `${x.toFixed(2)},${y.toFixed(2)}`;
  return `${p(tip[0], tip[1])} ${p(bx + px * half, by + py * half)} ${p(bx - px * half, by - py * half)}`;
}

function lastDir(pts) {
  const a = pts[pts.length - 2], b = pts[pts.length - 1];
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l = Math.hypot(dx, dy) || 1;
  return [dx / l, dy / l];
}

export function createBlueprint({ host, inspector, onOpenRoute, onInspect }) {
  const state = {
    model: null,
    idx: null,
    hover: null,
    pinned: null,
    route: null,
    routeKeys: new Set(),
    routeNodes: new Set(),
    pageable: false,
    svg: null,
    edgeEls: new Map(),
    plateEls: new Map(),
    nodeEls: new Map(),
    junctionEls: [],
    routeLayer: null,
    dmiDyn: null,
    platesLayer: null
  };

  // ------------------------------------------------------------- model index
  function buildIndex(model) {
    const nodes = new Map(model.nodes.map((n) => [n.id, n]));
    const edges = model.edges.map((e) => ({ ...e, key: edgeKey(e) }));
    const edgesByKey = new Map(edges.map((e) => [e.key, e]));
    const regime0 = model.all_pairs_atlas.regimes['64B'];
    const atlas = regime0.nodes;
    const atlasIdx = new Map(atlas.map((id, i) => [id, i]));
    return { nodes, edges, edgesByKey, atlas, atlasIdx, regimes: model.all_pairs_atlas.regimes };
  }

  const layoutById = new Map(NODES.map((n) => [n.id, n]));

  // ------------------------------------------------------------------ helpers
  function svgText(cls, x, y, text, extra = {}) {
    return svgEl('text', { class: cls, x, y, ...extra }, text);
  }

  function addCornerBrackets(g, x, y, w, h, color, len = 16) {
    const p = [
      `M ${x} ${y + len} V ${y} H ${x + len}`,
      `M ${x + w - len} ${y} H ${x + w} V ${y + len}`,
      `M ${x + w} ${y + h - len} V ${y + h} H ${x + w - len}`,
      `M ${x + len} ${y + h} H ${x} V ${y + h - len}`
    ].join(' ');
    g.appendChild(svgEl('path', { class: 'zone-corner', d: p, style: `--zc:${color}` }));
  }

  // ------------------------------------------------------------- SVG assembly
  function buildSvg(model) {
    const svg = svgEl('svg', {
      class: 'bp-svg', viewBox: `0 0 ${VB.w} ${VB.h}`, role: 'img',
      'aria-label': 'Measured hardware blueprint for LENOVO LNVNB161216'
    });
    svg.appendChild(buildDefs());

    // background, PCB via dot matrix, faint celestial astrolabe rings, brass frame
    const bg = svgEl('g', { class: 'layer-bg' });
    bg.appendChild(svgEl('rect', { x: 0, y: 0, width: VB.w, height: VB.h, class: 'bp-bg' }));
    // Subtle motherboard ground-plane via matrix
    bg.appendChild(svgEl('rect', { x: 18, y: 18, width: VB.w - 36, height: VB.h - 36, fill: 'url(#bp-via-pat)', 'pointer-events': 'none' }));
    // Subtle diagonal solder-mask hatch etched in the canvas margins
    bg.appendChild(svgEl('rect', { x: 18, y: 18, width: VB.w - 36, height: VB.h - 36, fill: 'url(#bp-hatch-pat)', 'pointer-events': 'none', opacity: 0.45 }));
    // Delicate celestial astrolabe / orbital survey arcs centered on the board
    const astro = svgEl('g', { class: 'bp-astrolabe', 'pointer-events': 'none' });
    const acx = 920, acy = 480;
    [290, 440, 610, 790].forEach((r, idx) => {
      astro.appendChild(svgEl('circle', {
        cx: acx, cy: acy, r, fill: 'none', stroke: '#cca356',
        'stroke-width': idx === 1 ? 1.1 : 0.7,
        'stroke-dasharray': idx % 2 === 0 ? '2 7' : '12 8 2 8',
        opacity: idx === 1 ? 0.14 : 0.08
      }));
    });
    // Crosshair meridian & cardinal degree ticks on the astrolabe ring
    astro.appendChild(svgEl('line', { x1: 18, y1: acy, x2: VB.w - 18, y2: acy, stroke: '#cca356', 'stroke-width': 0.6, 'stroke-dasharray': '3 9', opacity: 0.08 }));
    astro.appendChild(svgEl('line', { x1: acx, y1: 18, x2: acx, y2: VB.h - 18, stroke: '#cca356', 'stroke-width': 0.6, 'stroke-dasharray': '3 9', opacity: 0.08 }));
    for (let deg = 0; deg < 360; deg += 15) {
      const rad = (deg * Math.PI) / 180;
      const r0 = deg % 45 === 0 ? 430 : 436;
      const r1 = 446;
      astro.appendChild(svgEl('line', {
        x1: (acx + Math.cos(rad) * r0).toFixed(1),
        y1: (acy + Math.sin(rad) * r0).toFixed(1),
        x2: (acx + Math.cos(rad) * r1).toFixed(1),
        y2: (acy + Math.sin(rad) * r1).toFixed(1),
        stroke: '#cca356', 'stroke-width': deg % 45 === 0 ? 1.1 : 0.7, opacity: deg % 45 === 0 ? 0.18 : 0.1
      }));
    }
    bg.appendChild(astro);
    // Faint major survey grid
    let major = '';
    for (let x = 100; x < VB.w; x += 100) major += `M ${x} 18 V ${VB.h - 18} `;
    for (let y = 100; y < VB.h; y += 100) major += `M 18 ${y} H ${VB.w - 18} `;
    bg.appendChild(svgEl('path', { d: major, class: 'bp-grid-major', fill: 'none' }));
    // Double brass drafting border
    bg.appendChild(svgEl('rect', { x: 10, y: 10, width: VB.w - 20, height: VB.h - 20, class: 'bp-frame' }));
    bg.appendChild(svgEl('rect', { x: 17, y: 17, width: VB.w - 34, height: VB.h - 34, class: 'bp-frame-inner' }));
    // Registration ticks along frame
    let ticks = '';
    for (let x = 120; x < VB.w - 60; x += 100) ticks += `M ${x} 6 V 15 M ${x} ${VB.h - 6} V ${VB.h - 15} `;
    for (let y = 100; y < VB.h - 60; y += 100) ticks += `M 6 ${y} H 15 M ${VB.w - 6} ${y} H ${VB.w - 15} `;
    bg.appendChild(svgEl('path', { d: ticks, stroke: 'rgba(202, 163, 86, 0.45)', 'stroke-width': 1.2, fill: 'none' }));
    // 4 ENIG brass PCB mounting holes / corner fiducials in outer gutter
    [[25, 25], [VB.w - 25, 25], [25, VB.h - 25], [VB.w - 25, VB.h - 25]].forEach(([hx, hy]) => {
      const mh = svgEl('g', { class: 'pcb-mount', 'pointer-events': 'none' });
      mh.appendChild(svgEl('circle', { cx: hx, cy: hy, r: 6.2, fill: 'none', stroke: '#cca356', 'stroke-width': 1.8, opacity: 0.72 }));
      mh.appendChild(svgEl('circle', { cx: hx, cy: hy, r: 2.6, fill: '#0b0f0c', stroke: '#cca356', 'stroke-width': 0.8, opacity: 0.65 }));
      mh.appendChild(svgEl('path', { d: `M ${hx - 8.5} ${hy} H ${hx + 8.5} M ${hx} ${hy - 8.5} V ${hy + 8.5}`, stroke: '#cca356', 'stroke-width': 0.6, opacity: 0.4 }));
      bg.appendChild(mh);
    });
    svg.appendChild(bg);

    svg.appendChild(buildZones());
    const structLayer = svgEl('g', { class: 'layer-struct' });
    const edgesLayer = svgEl('g', { class: 'layer-edges' });
    const nodesLayer = svgEl('g', { class: 'layer-nodes' });
    const platesLayer = svgEl('g', { class: 'layer-plates' });
    const routeLayer = svgEl('g', { class: 'layer-route' });
    const hopLayer = svgEl('g', { class: 'layer-hops' });
    const chromeLayer = svgEl('g', { class: 'layer-chrome' });
    state.routeLayer = routeLayer;
    state.hopLayer = hopLayer;
    state.platesLayer = platesLayer;

    buildStructural(structLayer, model);
    buildEdges(edgesLayer, platesLayer, model);
    buildNodes(nodesLayer, model);
    buildNotes(chromeLayer, model);
    buildChrome(chromeLayer, model);

    // route glow sits under nodes + label plates so it never washes out text;
    // numbered hop badges sit in their own layer above the plates
    svg.appendChild(structLayer);
    svg.appendChild(edgesLayer);
    svg.appendChild(routeLayer);
    svg.appendChild(nodesLayer);
    svg.appendChild(platesLayer);
    svg.appendChild(hopLayer);
    svg.appendChild(chromeLayer);

    // click empty canvas → unpin
    svg.addEventListener('click', (ev) => {
      if (ev.target === svg || ev.target.classList?.contains('bp-bg') || ev.target.classList?.contains('bp-grid-minor') || ev.target.classList?.contains('bp-grid-major')) {
        setPinned(null);
      }
    });
    return svg;
  }

  function buildDefs() {
    const defs = svgEl('defs');
    const lg = svgEl('linearGradient', { id: 'bp-bg-grad', x1: 0, y1: 0, x2: 1, y2: 1 });
    lg.appendChild(svgEl('stop', { offset: '0%', 'stop-color': '#141c17' }));
    lg.appendChild(svgEl('stop', { offset: '55%', 'stop-color': '#0f1511' }));
    lg.appendChild(svgEl('stop', { offset: '100%', 'stop-color': '#0c100d' }));
    defs.appendChild(lg);
    const ng = svgEl('linearGradient', { id: 'bp-node-grad', x1: 0, y1: 0, x2: 0, y2: 1 });
    ng.appendChild(svgEl('stop', { offset: '0%', 'stop-color': '#1f2822' }));
    ng.appendChild(svgEl('stop', { offset: '100%', 'stop-color': '#151b17' }));
    defs.appendChild(ng);
    // Fine solder-mask via dot matrix
    const vp = svgEl('pattern', { id: 'bp-via-pat', width: 28, height: 28, patternUnits: 'userSpaceOnUse' });
    vp.appendChild(svgEl('circle', { cx: 14, cy: 14, r: 0.9, fill: '#cca356', opacity: 0.14 }));
    vp.appendChild(svgEl('circle', { cx: 0, cy: 0, r: 0.55, fill: '#7d8a78', opacity: 0.12 }));
    defs.appendChild(vp);
    // Subtle 45-deg FR-4 woven hatch
    const hp = svgEl('pattern', { id: 'bp-hatch-pat', width: 14, height: 14, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
    hp.appendChild(svgEl('line', { x1: 0, y1: 0, x2: 0, y2: 14, stroke: '#5c6b5a', 'stroke-width': 0.5, opacity: 0.14 }));
    defs.appendChild(hp);
    const f = svgEl('filter', { id: 'bp-glow', x: '-40%', y: '-40%', width: '180%', height: '180%' });
    f.appendChild(svgEl('feGaussianBlur', { stdDeviation: 3.2, result: 'b' }));
    const merge = svgEl('feMerge');
    merge.appendChild(svgEl('feMergeNode', { in: 'b' }));
    merge.appendChild(svgEl('feMergeNode', { in: 'SourceGraphic' }));
    f.appendChild(merge);
    defs.appendChild(f);
    return defs;
  }

  // ------------------------------------------------------------------- zones
  function buildZones() {
    const g = svgEl('g', { class: 'layer-zones' });
    for (const z of ZONES) {
      const [x, y, w, h] = z.rect;
      const zg = svgEl('g', { class: `zone${z.dimmed ? ' dimmed' : ''}`, style: `--zc:${z.color}` });
      zg.appendChild(svgEl('rect', { class: 'zone-rect', x, y, width: w, height: h, rx: 1 }));
      addCornerBrackets(zg, x - 4, y - 4, w + 8, h + 8, z.color, 14);
      // Pin-1 triangle orientation mark (real IC silkscreen)
      zg.appendChild(svgEl('polygon', { points: `${x + 2},${y + 2} ${x + 11},${y + 2} ${x + 2},${y + 11}`, fill: z.color, opacity: 0.72 }));
      if (z.narrow) {
        zg.appendChild(svgText('zone-head', x + 14, y + 22, z.title));
        if (z.sub) zg.appendChild(svgText('zone-sub', x + 14, y + 37, z.sub));
      } else {
        zg.appendChild(svgText('zone-head', x + 18, y + 25, z.title));
        if (z.sub) zg.appendChild(svgText('zone-sub', x + w - 18, y + 25, z.sub, { 'text-anchor': 'end' }));
      }
      g.appendChild(zg);
    }
    for (const z of SUBZONES) {
      const [x, y, w, h] = z.rect;
      const zg = svgEl('g', { class: 'zone zone-sub', style: `--zc:${z.color}` });
      zg.appendChild(svgEl('rect', { class: 'zone-rect', x, y, width: w, height: h, rx: 1, 'stroke-dasharray': '4 3', 'stroke-opacity': 0.36, 'fill-opacity': 0.035 }));
      zg.appendChild(svgText('zone-head', x + 14, y + 22, z.title, { style: 'font-size:11.5px' }));
      zg.appendChild(svgText('zone-sub', x + w - 14, y + 22, z.sub, { 'text-anchor': 'end' }));
      g.appendChild(zg);
    }
    return g;
  }

  // -------------------------------------------------------------- structural
  function structLabel(g, x, y, lines, anchor = 'middle') {
    if (!Array.isArray(lines)) lines = [lines];
    const lh = 12.5;
    const w = Math.max(...lines.map((t) => t.length)) * 5.3 + 12;
    const h = lines.length * lh + 5;
    let bx = x - w / 2;
    if (anchor === 'start') bx = x - 6;
    if (anchor === 'end') bx = x - w + 6;
    g.appendChild(svgEl('rect', { class: 'struct-label-bg', x: bx, y: y - 11, width: w, height: h }));
    lines.forEach((t, i) => {
      g.appendChild(svgText('struct-label', x, y + i * lh, t, { 'text-anchor': anchor }));
    });
  }

  function buildStructural(g, model) {
    for (const s of STRUCT_LINKS) {
      const sg = svgEl('g', { class: 'struct', style: s.dim ? 'opacity:.62' : null });
      if (s.kind === 'dmi') {
        // CPU → DMI → PCH with schematic hops over the four RAM↔VRAM lanes (r=4.5)
        const base = 'M 700 654 H 768 V 434.5 M 768 425.5 V 422.5 A 4.5 4.5 0 0 0 768 413.5 V 398.5 ' +
          'M 768 398.5 A 4.5 4.5 0 0 0 768 389.5 V 386.5 M 768 377.5 V 286 H 860 V 268';
        sg.appendChild(svgEl('path', { class: 'struct-line', d: base }));
        sg.appendChild(svgEl('path', { class: 'struct-line hop-pg', d: 'M 768 434.5 A 4.5 4.5 0 0 0 768 425.5' }));
        sg.appendChild(svgEl('path', { class: 'struct-line hop-pg', d: 'M 768 386.5 A 4.5 4.5 0 0 0 768 377.5' }));
        sg.appendChild(svgEl('polygon', { class: 'struct-arrow', points: arrowPoly([860, 268], [0, -1], 9, 4.2) }));
        structLabel(sg, s.label.x, s.label.y, s.label.text, 'start');
      } else if (s.kind === 'drop') {
        sg.appendChild(svgEl('path', { class: 'struct-line', d: roundedPath(s.pts, 4) }));
        for (const lane of TRUNK_LANES) {
          const dot = svgEl('circle', {
            class: `struct-junction${lane.pageable ? ' hop-pg' : ''}`, cx: s.pts[0][0], cy: lane.y, r: 3.4
          });
          sg.appendChild(dot);
        }
        sg.appendChild(svgText('struct-label', 932, 326, 'PCIe Gen3 ×4 active', { 'text-anchor': 'start' }));
        sg.appendChild(svgText('struct-label', 932, 340, '(root port max ×16)', { 'text-anchor': 'start' }));
      } else {
        sg.appendChild(svgEl('path', { class: 'struct-line', d: roundedPath(s.pts, 10) }));
        if (!s.dim) {
          const tip = s.pts[s.pts.length - 1];
          sg.appendChild(svgEl('polygon', { class: 'struct-arrow', points: arrowPoly(tip, lastDir(s.pts), 9, 4.2) }));
        }
        if (s.label) {
          if (s.label.lines) structLabel(sg, s.label.x, s.label.y, s.label.lines, 'middle');
          else structLabel(sg, s.label.x, s.label.y, s.label.text, 'middle');
        }
      }
      g.appendChild(sg);
    }
  }
  // __PART_STRUCT__
  // ------------------------------------------------------------ cost edges
  function buildEdges(edgesLayer, platesLayer, model) {
    state.plateGeom = new Map();
    for (const e of state.idx.edges) {
      const layout = EDGE_ROUTES[e.key];
      if (!layout) continue; // mesh mismatch guard
      const pageable = !!layout.pageable;
      let d, arrow;
      if (layout.loop) {
        const l = layout.loop;
        d = `M ${l.from[0]} ${l.from[1]} C ${l.c1[0]} ${l.c1[1]}, ${l.c2[0]} ${l.c2[1]}, ${l.to[0]} ${l.to[1]}`;
        arrow = arrowPoly([l.to[0], l.to[1] + 1], [0, -1], 9.5, 4.6);
      } else {
        d = roundedPath(layout.pts, 9);
        arrow = arrowPoly(layout.pts[layout.pts.length - 1], lastDir(layout.pts), 10, 4.6);
      }

      const eg = svgEl('g', {
        class: `edge${pageable ? ' is-pageable' : ''}`, 'data-key': e.key,
        style: `--ec:${layout.ec}`, tabindex: 0, role: 'button',
        'aria-label': `${e.mode}: ${e.src} to ${e.dst}`
      });
      eg.appendChild(svgEl('path', { class: 'edge-glow', d }));
      eg.appendChild(svgEl('path', { class: 'edge-hit', d }));
      eg.appendChild(svgEl('path', { class: 'edge-line', d }));
      eg.appendChild(svgEl('polygon', { class: 'edge-arrow', points: arrow }));
      edgesLayer.appendChild(eg);
      state.edgeEls.set(e.key, eg);

      // label plate
      const lines = edgeLabelLines(e);
      const { w, h } = plateSize(lines);
      const [cx, cy] = layout.plate;
      const pg = svgEl('g', {
        class: `edge-label${pageable ? ' is-pageable' : ''}`, 'data-key': e.key, role: 'button',
        'aria-label': `${e.mode} label`
      });
      pg.appendChild(svgEl('rect', { class: 'edge-plate', x: cx - w / 2, y: cy - h / 2, width: w, height: h, rx: 1 }));
      let cursor = cy - h / 2 + 4.5;
      for (const ln of lines) {
        pg.appendChild(svgEl('text', {
          class: ln.cls, x: cx, y: (cursor + ln.lh * 0.78).toFixed(2), 'text-anchor': 'middle'
        }, ln.t));
        cursor += ln.lh;
      }
      platesLayer.appendChild(pg);
      state.plateEls.set(e.key, pg);
      state.plateGeom.set(e.key, { cx, cy, w, h, lines });

      const enter = () => setHover({ type: 'edge', key: e.key });
      const leave = () => setHover(null);
      const click = (ev) => { ev.stopPropagation(); togglePin({ type: 'edge', key: e.key }); };
      for (const node of [eg, pg]) {
        node.addEventListener('mouseenter', enter);
        node.addEventListener('mouseleave', leave);
        node.addEventListener('click', click);
        node.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); click(ev); } });
      }
    }
  }
  // ------------------------------------------------------------------- nodes
  function attachNodeEvents(g, id) {
    const enter = () => setHover({ type: 'node', id });
    const leave = () => setHover(null);
    const click = (ev) => { ev.stopPropagation(); togglePin({ type: 'node', id }); };
    g.addEventListener('mouseenter', enter);
    g.addEventListener('mouseleave', leave);
    g.addEventListener('click', click);
    g.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); click(ev); } });
  }

  function buildNodes(nodesLayer, model) {
    for (const L of NODES) {
      const mn = state.idx.nodes.get(L.id);
      if (!mn) continue;
      const g = svgEl('g', {
        class: `node${L.dimNode ? ' dim-node' : ''}`, 'data-node': L.id, style: `--nc:${L.color}`,
        tabindex: 0, role: 'button', 'aria-label': `Node ${L.id}`
      });
      const { x, y, w, h } = L;
      g.appendChild(svgEl('rect', { class: 'node-glow', x: x - 2.5, y: y - 2.5, width: w + 5, height: h + 5, rx: 2 }));
      g.appendChild(svgEl('rect', { class: 'node-box', x, y, width: w, height: h, rx: 1 }));
      g.appendChild(svgEl('rect', { class: 'node-accent', x, y: y + 6, width: 3.5, height: h - 12, rx: 0 }));
      // Subtle top/bottom brass PCB pad notches
      const pinStep = w >= 180 ? 22 : 18;
      for (let px = x + 16; px < x + w - 12; px += pinStep) {
        g.appendChild(svgEl('rect', { x: px, y: y - 2, width: 6, height: 2, fill: L.color, opacity: 0.35, 'pointer-events': 'none' }));
        g.appendChild(svgEl('rect', { x: px, y: y + h, width: 6, height: 2, fill: L.color, opacity: 0.35, 'pointer-events': 'none' }));
      }

      if (L.custom === 'sm') {
        // 14 SM tiles (7 × 2) + spec text
        g.appendChild(svgText('node-id', x + 22, y + 17, 'gpu_sm'));
        g.appendChild(svgText('node-scale', x + w - 12, y + 17, `${mn.scale}-SCALE · 14 SM`, { 'text-anchor': 'end' }));
        const tw = 24, th = 24, gap = 6, cols = 7;
        for (let i = 0; i < 14; i++) {
          const cx = x + 22 + (i % cols) * (tw + gap);
          const cy = y + 26 + Math.floor(i / cols) * (th + gap);
          g.appendChild(svgEl('rect', {
            class: 'sm-tile', x: cx, y: cy, width: tw, height: th, rx: 0
          }));
          g.appendChild(svgEl('rect', {
            x: cx + 4, y: cy + 4, width: tw - 8, height: th - 8, fill: '#c85241', opacity: 0.22, 'pointer-events': 'none'
          }));
        }
        g.appendChild(svgText('node-title', x + 256, y + 44, L.title, { style: 'font-size:16.5px' }));
        g.appendChild(svgText('node-sub', x + 256, y + 65, '4 warp schedulers / SM · 64 FP32 + 64 INT32 lanes · 0 Tensor / 0 RT'));
        g.appendChild(svgText('node-cap', x + 256, y + 83, '1024 threads · 32 warps · 16 blocks / SM · 65,536 regs / SM'));
      } else if (L.tall) {
        // tall node (RAM): extra spec lines
        g.appendChild(svgText('node-id', x + 15, y + 19, L.id));
        g.appendChild(svgText('node-scale', x + w - 12, y + 19, `${mn.scale}-SCALE · ${mn.kind}`, { 'text-anchor': 'end' }));
        g.appendChild(svgText('node-title', x + 15, y + 53, L.title, { style: 'font-size:18px' }));
        g.appendChild(svgText('node-cap', x + 15, y + 77, L.cap, { style: 'font-size:11.5px' }));
        g.appendChild(svgText('node-sub', x + 15, y + 97, L.sub, { style: 'font-size:11.5px' }));
        g.appendChild(svgText('node-sub', x + 15, y + 116, `channels: ${model.device.ram_channels} · DDR4-${model.device.ram_speed_mts}`, { style: 'font-size:11px' }));
        g.appendChild(svgText('node-sub', x + 15, y + 132, '1 DIMM only — no second channel', { style: 'font-size:11px', fill: '#d4a253' }));
      } else {
        const small = w < 130;
        g.appendChild(svgText('node-id', x + 14, y + 17, L.id));
        if (!small) g.appendChild(svgText('node-scale', x + w - 10, y + 17, `${mn.scale}-SCALE`, { 'text-anchor': 'end' }));
        const titleBase = y + 17 + Math.round(h * (small ? 0.36 : 0.32));
        g.appendChild(svgText('node-title', x + 14, titleBase, L.title, small ? { style: 'font-size:14px' } : null));
        g.appendChild(svgText('node-cap', x + 14, titleBase + 17, L.cap, small ? { style: 'font-size:9.5px' } : null));
        g.appendChild(svgText('node-sub', x + 14, titleBase + 32, L.sub, small ? { style: 'font-size:9.5px' } : null));
      }
      attachNodeEvents(g, L.id);
      nodesLayer.appendChild(g);
      state.nodeEls.set(L.id, g);
    }
  }
  // ----------------------------------------------------------- annotations
  function buildNotes(g, model) {
    const dev = model.device;
    const mc = model.measured_compute;
    const cliffs = model.cliffs;
    const cpuRaw = model.raw_sweeps.cpu;
    const bw = cpuRaw.bw_scaling;
    const gpuRaw = model.raw_sweeps.gpu;
    const nv = model.raw_sweeps.nvme;
    const safe = model.safety_envelope;

    // --- RAM zone side notes (right of the RAM box, above the DMA lanes)
    const rl = NOTES.ramLines;
    const f = (v, d = 2) => fmt(v, d);
    [
      { t: '1× DIMM single-channel — NOT 2×64-bit dual-channel', fill: '#d4a253' },
      { t: `${dev.ram_total_mib} MiB total · ${dev.ram_free_mib} MiB free · DDR4-${dev.ram_speed_mts}`, fill: '#c8bfab' },
      { t: `4C: read ${f(bw['4C'].r)} · triad ${f(bw['4C'].tr)} · NT-triad ${f(bw['4C'].nt_tr)} GB/s`, fill: '#c8bfab' },
      { t: 'online says 51.2 GB/s dual-ch — never seen on this box', fill: '#8f8776' }
    ].forEach((ln, i) => {
      g.appendChild(svgText('note-text', rl.x, rl.y + i * rl.step, ln.t, { style: `fill:${ln.fill}` }));
    });

    // --- RAM→CPU gap notes? handled by edge plates.

    // --- safety envelope (center column, under the DMA trunk)
    const sb = NOTES.safety;
    g.appendChild(svgEl('rect', { class: 'note-box', x: sb.x, y: sb.y, width: sb.w, height: sb.h, style: '--accent:#c46d49' }));
    g.appendChild(svgText('note-title', sb.x + 12, sb.y + 19, 'SAFETY ENVELOPE', { style: '--accent:#c46d49' }));
    const safeLines = [
      `GPU abort ${safe.gpu_temp_abort_c} °C · resume ${safe.gpu_temp_resume_c} °C · peak ${safe.gpu_temp_peak_seen_c} °C`,
      `CPU temp: ${String(safe.cpu_temp_c).replace(/_/g, ' ')}`,
      `min free RAM ${safe.min_free_ram_mib} MiB · VRAM ${safe.min_free_vram_mib} MiB`,
      `trial timeout ${safe.max_trial_timeout_s} s · max ${safe.max_consecutive_crashes} consecutive crashes`
    ];
    safeLines.forEach((t, i) => g.appendChild(svgText('note-text', sb.x + 12, sb.y + 38 + i * 16, t)));
    g.appendChild(svgText('note-text', sb.x + 12, sb.y + 38 + 4 * 16 + 3, 'ledger guards every measured probe', { style: 'fill:#8f8776;font-size:9.5px' }));

    // --- GPU memory note (left of gpu_l2, above vram)
    const gm = NOTES.gpuMem;
    g.appendChild(svgEl('rect', { class: 'note-box', x: gm.x - 8, y: gm.y - 14, width: gm.w + 10, height: 92, style: '--accent:#c85241' }));
    g.appendChild(svgText('note-title', gm.x, gm.y, 'GDDR6 VRAM · 128-BIT', { style: '--accent:#c85241' }));
    const vramPct = (cliffs.vram_bw_gbs / dev.peak_vram_bw_gbs) * 100;
    [
      `pin ${fmt(dev.peak_vram_bw_gbs, 2)} GB/s → measured ${fmt(cliffs.vram_bw_gbs, 2)} (${fmt(vramPct, 1)}%)`,
      `copy ${fmt(cliffs.vram_copy_bw_gbs, 2)} GB/s · cold miss ${fmt(cliffs.vram_ns, 1)} ns`,
      `L2 ${fmt(cliffs.l2g_bw_gbs, 2)} GB/s (W ≤ ${fmt(dev.l2_mib, 1)} MiB) · ${fmt(dev.l2_mib, 1)} MiB total`,
      `32 B sectors / 128 B lines · ${fmt(gpuRaw.vram_total_mib / 1024, 1)} GiB total · ${fmt(gpuRaw.vram_free_wddm_mib, 1)} MiB free`
    ].forEach((t, i) => g.appendChild(svgText('note-text', gm.x, gm.y + 17 + i * 14.5, t, { style: 'font-size:9.6px' })));

    // --- GPU compute summary (top-right inside dGPU zone)
    const gc = NOTES.gpuCompute;
    g.appendChild(svgEl('rect', { class: 'note-box', x: gc.x - 10, y: gc.y, width: gc.w + 10, height: gc.h, style: '--accent:#c85241' }));
    g.appendChild(svgText('note-title', gc.x, gc.y + 20, 'GPU COMPUTE · MEASURED', { style: '--accent:#c85241' }));
    const sl = mc.serial_lat;
    const compLines = [
      `clk ${fmt(mc.eff_clk_mhz, 1)} MHz · ${dev.sms} SM × ${dev.fp32_per_sm} FP32 lanes`,
      `FP32 ${fmt(mc.fp32_gflops, 1)} GF · FP16×2 ${fmt(mc.fp16x2_gflops, 1)} GF (${fmt(mc.fp16_to_fp32_ratio, 2)}×)`,
      `INT32 ${fmt(mc.int32_giops, 1)} GI · dual ${fmt(mc.dual_issue_ratio, 2)}× = ${fmt(mc.dual_fp32_int32_gops, 1)} GOP/s`,
      `DP4A ${fmt(mc.dp4a_gmacs, 0)} GMAC/s · ridge ${fmt(cliffs.dp4a_ridge_op_per_b, 0)} Op/B`,
      `L1 ${fmt(cliffs.l1g_ns, 1)} ns · L2 ${fmt(cliffs.l2g_ns, 1)} ns · VRAM ${fmt(cliffs.vram_ns, 1)} ns`,
      `launch ${fmt(mc.launch_us, 3)} µs gap · WDDM sync ${fmt(mc.wddm_sync_launch_us, 1)} µs`,
      `fma ${fmt(sl.fma_f32.cycles, 2)} cyc · ex2 ${fmt(sl.ex2_sfu.cycles, 2)} · rsqrt ${fmt(sl.rsqrt_sfu.cycles, 2)}`,
      `${dev.tensor_cores} Tensor · ${dev.rt_cores} RT · BF16 ${dev.bf16 ? 'yes' : 'no'} · ${dev.warp_schedulers_sm} sched/SM`,
      `const ${fmt(gpuRaw.memory.const_cache_cycles, 1)} cyc · shfl ${fmt(gpuRaw.memory.shfl_bfly_cycles, 1)} cyc · 32 banks`
    ];
    compLines.forEach((t, i) => g.appendChild(svgText('note-text', gc.x, gc.y + 38 + i * 15.5, t, { style: 'font-size:9.6px' })));

    // --- CPU footnotes (two blocks under the cache row)
    const a = NOTES.cpuNotes[0], b = NOTES.cpuNotes[1];
    for (const bx of [a, b]) {
      g.appendChild(svgEl('rect', { class: 'note-box', x: bx.x, y: bx.y, width: bx.w, height: bx.h, style: '--accent:#6c8ca8' }));
      g.appendChild(svgText('note-title', bx.x + 12, bx.y + 19, bx.title, { style: '--accent:#6c8ca8' }));
    }
    const tlb = cpuRaw.tlb_4k;
    const tlbP = (p) => tlb.find((t) => t.pages === p)?.min_ns;
    const coh = cpuRaw.coherence_8x8;
    const chaseAt = (kb) => cpuRaw.chase.find((c) => c.kb === kb)?.min_ns;
    const l1 = tlb && chaseAt(32), l2 = chaseAt(256), l3 = chaseAt(4096), dr = chaseAt(32768);
    const cohPairs = [], cohCross = [];
    for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) {
      const v = coh[i][j];
      if ((i ^ 1) === j) cohPairs.push(v); else cohCross.push(v);
    }
    const aLines = [
      `cache  L1d ${fmt(l1, 3)} · L2 ${fmt(l2, 3)} · L3 ${fmt(l3, 2)} ns`,
      `       DRAM ${fmt(dr, 3)} ns · L2 ${fmt(chaseAt(1280), 2)} ns edge (1.25 MiB)`,
      `dTLB   4K 16p ${fmt(tlbP(16), 3)} · 64p ${fmt(tlbP(64), 3)} · 96p ${fmt(tlbP(96), 3)} ns`,
      `       256p ${fmt(tlbP(256), 3)} · 1024p ${fmt(tlbP(1024), 3)} · 4096p ${fmt(tlbP(4096), 3)} ns`,
      `8×8    SMT pairs ${fmt(Math.min(...cohPairs), 2)}–${fmt(Math.max(...cohPairs), 2)} ns · cross-core`,
      `       L3 ${fmt(Math.min(...cohCross), 2)}–${fmt(Math.max(...cohCross), 2)} ns · pin to SMT pairs`,
      `clk    ${fmt(cpuRaw.cpu_clk_est_ghz, 3)} GHz est · dTLB 96 entries / STLB 2K`
    ];
    aLines.forEach((t, i) => g.appendChild(svgText('note-text', a.x + 12, a.y + 39 + i * 17, t, { style: 'font-size:9.6px' })));

    const isaG = cpuRaw.isa_gops, isaL = cpuRaw.isa_lat_ns;
    const bLines = [
      `DDR4   4C: read ${fmt(bw['4C'].r, 2)} · triad ${fmt(bw['4C'].tr, 2)} · NT-triad ${fmt(bw['4C'].nt_tr, 2)} GB/s`,
      `triad  1T ${fmt(bw['1T'].tr, 2)} · 2T ${fmt(bw['2T'].tr, 2)} · 3T ${fmt(bw['3T'].tr, 2)} · 4C ${fmt(bw['4C'].tr, 2)} GB/s`,
      `       6T ${fmt(bw['6T'].tr, 2)} · 8T ${fmt(bw['8T'].tr, 2)} GB/s`,
      `NT-tr  1T ${fmt(bw['1T'].nt_tr, 2)} · 2T ${fmt(bw['2T'].nt_tr, 2)} · 3T ${fmt(bw['3T'].nt_tr, 2)} · 4C ${fmt(bw['4C'].nt_tr, 2)} GB/s`,
      `       6T ${fmt(bw['6T'].nt_tr, 2)} · 8T ${fmt(bw['8T'].nt_tr, 2)} GB/s`,
      `ISA    AVX2 ${fmt(isaG.avx2_fp32_1t, 1)}/${fmt(isaG.avx2_fp32_4t, 1)} · AVX-512 ${fmt(isaG.avx512_fp32_1t, 1)}/${fmt(isaG.avx512_fp32_4t, 1)} GOPS`,
      `VNNI   ${fmt(isaG.avx512_vnni_1t, 1)} (1T) · ${fmt(isaG.avx512_vnni_4t, 1)} (4T) GOPS`,
      `lat ns scalar ${fmt(isaL.scalar_fma, 3)} · AVX2 ${fmt(isaL.avx2_fma, 3)} · AVX-512 ${fmt(isaL.avx512_fma, 3)} · VNNI ${fmt(isaL.avx512_vnni, 3)}`,
      `NVMe   4K ${fmt(nv.chunk_read_gbs['4k'], 3)} · 64K ${fmt(nv.chunk_read_gbs['64k'], 3)} · 128K ${fmt(nv.chunk_read_gbs['128k'], 2)} · 1M ${fmt(nv.chunk_read_gbs['1024k'], 3)} GB/s`,
      `       cached ${fmt(nv.cached_read_gbs, 3)} GB/s · 4K Q1T1 ${fmt(nv.rand4k_q1t1_median_us, 2)} µs · ${nv.rand4k_q1t1_iops} IOPS`
    ];
    bLines.forEach((t, i) => g.appendChild(svgText('note-text', b.x + 12, b.y + 38 + i * 14.6, t, { style: 'font-size:9.6px' })));
  }

  function rawBand(r, t, nt) {
    return `${fmt(r, 2)} · ${fmt(t, 2)} · ${fmt(nt, 2)}`;
  }
  // ------------------------------------------------------- legend + title block
  function buildChrome(g, model) {
    // ---------------- LEGEND
    const L = LEGEND;
    const lg = svgEl('g', { class: 'legend' });
    lg.appendChild(svgEl('rect', { class: 'legend-box', x: L.x, y: L.y, width: L.w, height: L.h }));
    lg.appendChild(svgText('legend-title', L.x + 16, L.y + 20, 'LEGEND'));

    const y1 = L.y + 30;
    // sample 1: primary cost edge
    lg.appendChild(svgEl('line', { x1: 52, y1, x2: 80, y2: y1, stroke: '#d8ceb9', 'stroke-width': 2.2 }));
    lg.appendChild(svgEl('polygon', { points: arrowPoly([82, y1], [1, 0], 8, 4), fill: '#c46d49' }));
    lg.appendChild(svgText('legend-text', 92, y1 + 4, 'measured cost edge — mode + µs / GB/s / cyc·ns'));
    // sample 2: pageable
    lg.appendChild(svgEl('line', { x1: 392, y1, x2: 422, y2: y1, stroke: PALETTE.pageable, 'stroke-width': 1.8, 'stroke-dasharray': '6 4' }));
    lg.appendChild(svgText('legend-text', 432, y1 + 4, 'pageable alternate (h2d_pg · d2h_pg) — toggle above'));
    // sample 3: structural
    lg.appendChild(svgEl('line', { x1: 764, y1, x2: 794, y2: y1, stroke: 'rgba(180,171,152,.55)', 'stroke-width': 1.6, 'stroke-dasharray': '5 4' }));
    lg.appendChild(svgText('legend-text', 804, y1 + 4, 'structural link — uncosted physical path'));
    // sample 4: active route
    lg.appendChild(svgEl('line', { x1: 1046, y1, x2: 1076, y2: y1, stroke: PALETTE.route, 'stroke-width': 5, opacity: 0.24, 'stroke-linecap': 'square' }));
    lg.appendChild(svgEl('line', { x1: 1046, y1, x2: 1076, y2: y1, stroke: '#f7eac4', 'stroke-width': 2, 'stroke-linecap': 'square' }));
    lg.appendChild(svgEl('rect', { x: 1074, y: y1 - 6, width: 12, height: 12, fill: '#171c18', stroke: PALETTE.route, 'stroke-width': 1.4 }));
    lg.appendChild(svgText('legend-text', 1094, y1 + 4, 'active hb_route path + hop index'));
    // sample 5: hint
    lg.appendChild(svgText('legend-text', 1302, y1 + 4, 'hover previews · click pins', { style: 'fill:#a69d8b' }));

    // zone chips row
    const y2 = L.y + 58;
    const chips = [
      ['storage', 'STORAGE', 52], ['cpu', 'CPU SoC', 146], ['ram', 'RAM (1×DIMM)', 236],
      ['pch', 'PCH / bridge', 366], ['wddm', 'WDDM / OS', 492], ['gpu', 'dGPU', 598],
      ['igpu', 'iGPU (unmeasured)', 682]
    ];
    for (const [id, label, x] of chips) {
      lg.appendChild(svgEl('rect', { x, y: y2 - 9, width: 11, height: 11, rx: 0, fill: PALETTE[id], opacity: id === 'igpu' ? 0.55 : 0.92 }));
      lg.appendChild(svgText('legend-text', x + 16, y2, label, { style: id === 'igpu' ? 'fill:#878c84' : null }));
    }
    lg.appendChild(svgText('legend-text', 830, y2, 'online traps: RAM 1-ch not 2 · PCIe Gen3 ×4 not ×16 · WDDM 3.3G not 4G · NVMe VMD-RAID 1.5 GB/s not 2.5', { style: 'fill:#b4ab98;font-size:10px' }));

    // provenance row
    const y3 = L.y + 86;
    lg.appendChild(svgText('legend-text-mono', 52, y3, `schema ${model.schema} · ${model.device.board} · ${model.device.power_plan} · every figure comes from hb_model() in hw_atlas_view.wasm · orthographic schematic, not to scale`, { style: 'fill:#80796a;font-size:9.6px' }));
    g.appendChild(lg);

    // ---------------- TITLE BLOCK
    const T = TITLEBLOCK;
    const tb = svgEl('g', { class: 'titleblock' });
    tb.appendChild(svgEl('rect', { class: 'tb-outline', x: T.x, y: T.y, width: T.w, height: T.h }));
    const r1 = T.y + 31, r2 = r1 + 25, r3 = r2 + 25;
    tb.appendChild(svgEl('line', { class: 'tb-rule', x1: T.x, y1: r1, x2: T.x + T.w, y2: r1 }));
    tb.appendChild(svgEl('line', { class: 'tb-rule', x1: T.x, y1: r2, x2: T.x + T.w, y2: r2 }));
    tb.appendChild(svgEl('line', { class: 'tb-rule', x1: T.x, y1: r3, x2: T.x + T.w, y2: r3 }));
    const c1 = T.x + 152, c2 = T.x + 240;
    tb.appendChild(svgEl('line', { class: 'tb-rule', x1: c1, y1: r1, x2: c1, y2: T.y + T.h }));
    tb.appendChild(svgEl('line', { class: 'tb-rule', x1: c2, y1: r1, x2: c2, y2: T.y + T.h }));

    const big = svgEl('text', { class: 'tb-big', x: T.x + 13, y: T.y + 22 }, 'HW-ATLAS VIEW ');
    big.appendChild(svgEl('tspan', { class: 'tb-cyan' }, 'v3'));
    tb.appendChild(big);
    tb.appendChild(svgText('tb-k', T.x + T.w - 12, T.y + 12, 'DWG NO. · SHEET 1/1', { 'text-anchor': 'end' }));
    tb.appendChild(svgText('tb-v', T.x + T.w - 12, T.y + 25, 'HB-ATLAS-01', { 'text-anchor': 'end', style: 'font-size:10.5px' }));

    const cell = (x, yTop, w, k, v, vsize = 10.2) => {
      tb.appendChild(svgText('tb-k', x + 9, yTop + 9.5, k));
      tb.appendChild(svgText('tb-v', x + 9, yTop + 21, v, { style: `font-size:${vsize}px` }));
    };
    const dev = model.device;
    const cpuShort = dev.cpu
      .replace(/^11th Gen Intel\(R\) Core\(TM\) /, '')
      .replace(/ CPU.*$/, '')
      .replace(/ @ .*$/, '');
    cell(T.x, r1, 152, 'BOARD', dev.board);
    cell(c1, r1, 88, 'POWER PLAN', dev.power_plan);
    cell(c2, r1, 96, 'PCIE ACTIVE', `${dev.pcie_active} · max ${dev.pcie_max.replace('Gen3', '')}`.trim(), 9.8);
    cell(T.x, r2, 152, 'CPU', `${cpuShort} · ${dev.cores_threads}`);
    cell(c1, r2, 88, 'GPU', dev.gpu.replace('NVIDIA GeForce ', ''));
    cell(c2, r2, 96, 'ARCH', `${dev.arch} · ${dev.sms} SM`);
    cell(T.x, r3, 152, 'RAM', `${dev.ram_total_mib} MiB · DDR4-${dev.ram_speed_mts}`);
    cell(c1, r3, 88, 'VRAM', `${dev.vram_total_mib} MiB GDDR6`, 9.8);
    cell(c2, r3, 96, 'SOURCE', 'hb_model()');
    g.appendChild(tb);
  }
  // ---------------------------------------------------------------- interactivity
  function sameItem(a, b) {
    if (!a || !b) return a === b;
    return a.type === b.type && (a.id || a.key) === (b.id || b.key);
  }

  function applyClassState() {
    const { hover, pinned, route, routeKeys, routeNodes } = state;
    for (const [id, el] of state.nodeEls) {
      el.classList.toggle('is-selected', !!pinned && pinned.type === 'node' && pinned.id === id);
      el.classList.toggle('is-hover', !!hover && hover.type === 'node' && hover.id === id);
      el.classList.toggle('is-route', routeNodes.has(id));
      el.classList.toggle('is-dim', !!route && !routeNodes.has(id));
    }
    for (const [key, el] of state.edgeEls) {
      const pg = state.plateEls.get(key);
      const isPg = el.classList.contains('is-pageable');
      const sel = !!pinned && pinned.type === 'edge' && pinned.key === key;
      const hov = !!hover && hover.type === 'edge' && hover.key === key;
      const onRoute = routeKeys.has(key);
      const dim = !!route && !onRoute;
      const forced = onRoute && isPg;
      for (const n of [el, pg]) {
        if (!n) continue;
        n.classList.toggle('is-selected', sel);
        n.classList.toggle('is-hover', hov);
        n.classList.toggle('is-route', onRoute);
        n.classList.toggle('is-dim', dim && !isPg);
        n.classList.toggle('is-forced', forced);
      }
    }
  }

  function setHover(item) {
    if (sameItem(state.hover, item)) return;
    state.hover = item;
    applyClassState();
    renderInspector();
  }

  function setPinned(item) {
    state.pinned = item;
    applyClassState();
    renderInspector();
    if (item) onInspect?.(item);
  }

  function togglePin(item) {
    if (sameItem(state.pinned, item)) setPinned(null);
    else setPinned(item);
  }

  function setPageable(on) {
    state.pageable = !!on;
    state.svg.classList.toggle('show-pageable', state.pageable);
  }

  /** Highlight an hb_route result on the blueprint (null clears). */
  function setRoute(route) {
    if (!route || !route.ok) {
      state.route = null;
      state.routeKeys = new Set();
      state.routeNodes = new Set();
      clear(state.routeLayer);
      applyClassState();
      return;
    }
    state.route = route;
    state.routeKeys = new Set();
    state.routeNodes = new Set(route.path || []);
    clear(state.routeLayer);
    clear(state.hopLayer);
    (route.steps || []).forEach((st, i) => {
      const key = `${st.src}>${st.dst}:${st.mode}`;
      state.routeKeys.add(key);
      const layout = EDGE_ROUTES[key];
      const geom = state.plateGeom.get(key);
      if (!layout) return;
      let d;
      if (layout.loop) {
        const l = layout.loop;
        d = `M ${l.from[0]} ${l.from[1]} C ${l.c1[0]} ${l.c1[1]}, ${l.c2[0]} ${l.c2[1]}, ${l.to[0]} ${l.to[1]}`;
      } else {
        d = roundedPath(layout.pts, 9);
      }
      state.routeLayer.appendChild(svgEl('path', { class: 'route-glow-line', d }));
      state.routeLayer.appendChild(svgEl('path', { class: 'route-dash', d }));
      if (geom) {
        const bx = geom.cx + geom.w / 2 - 1;
        const by = geom.cy - geom.h / 2 + 1;
        const bg = svgEl('g', { class: 'hop' });
        bg.appendChild(svgEl('rect', { class: 'hop-badge', x: bx - 10, y: by - 10, width: 20, height: 20, rx: 0 }));
        bg.appendChild(svgEl('text', { class: 'hop-num', x: bx, y: by + 0.5 }, String(i + 1)));
        state.hopLayer.appendChild(bg);
      }
    });
    applyClassState();
  }
  // ------------------------------------------------------------------ inspector
  function edgeSummary(e) {
    const p = [];
    if (e.fixed_us != null) p.push(`${fmtUsNum(e.fixed_us)} µs fix`);
    if (e.bw_gbs != null) p.push(`${fmtGbs(e.bw_gbs)} GB/s`);
    if (e.lat_cyc != null) p.push(`${fmt(e.lat_cyc, 1)} cyc`);
    if (e.lat_ns != null) p.push(fmtNsFine(e.lat_ns));
    return p.join(' · ');
  }

  const STRUCT_BY_NODE = {
    nvme: ['→ VMD 9A0B: NVMe Gen3 ×4 (structural, uncosted)'],
    vmd_9a0b: ['← NVMe SSD: NVMe Gen3 ×4', '→ PCH root complex: VMD/RAID upstream'],
    ram: ['↔ CPU IMC: DDR4-3200 single-channel (64-bit)', 'DMA trunk: RAM → IMC → DMI 3.0 ×4 → PCH → PCIe Gen3 ×4 → VRAM'],
    pch_a0bc: ['← VMD 9A0B (NVMe upstream)', '↔ CPU SoC: DMI 3.0 ×4', '→ RAM ↔ VRAM DMA trunk: this root port is the Gen3 ×4 bridge'],
    wddm: ['launch → GPU SM: measured edge on the right', 'spill beyond usable VRAM crosses PCIe to host RAM'],
    igpu: ['↔ CPU IMC: shared DDR4 · Optimus muxless display', 'no measured cost edge — dimmed on blueprint'],
    gpu_sm: ['← WDDM launch dispatch (measured edge from host driver)'],
    vram: ['↔ RAM: PCH root port + PCIe Gen3 ×4 DMA trunk']
  };

  function inspectorDefault() {
    const m = state.model, dev = m.device, idx = state.idx, safe = m.safety_envelope;
    const zoneChips = [
      ['storage', 'STORAGE'], ['cpu', 'CPU SoC'], ['ram', 'RAM'], ['pch', 'PCH / bridge'],
      ['wddm', 'WDDM / OS'], ['gpu', 'dGPU'], ['igpu', 'iGPU (unmeasured)']
    ].map(([id, label]) => `<span class="legend-chip"><i style="background:${PALETTE[id]};height:9px;width:9px;border-radius:0"></i>${label}</span>`).join('');
    return `
      <div class="insp-kicker"><span class="kicker">INSPECTOR · OVERVIEW</span><span class="badge cyan">${esc(m.schema)}</span></div>
      <div class="insp-title"><span class="swatch" style="background:#cca356"></span>${esc(dev.board)}</div>
      <div class="insp-id">${m.nodes.length} nodes · ${m.edges.length} measured cost edges · ${idx.atlas.length} atlas nodes · ${Object.keys(idx.regimes).length} reference regimes</div>
      <p class="insp-desc">Physical blueprint of the measured machine. Hover any node or cost edge to preview it here, click to pin it. Run a route in <b>Route Lab</b> to light its path through the buses.</p>
      <div class="insp-section"><h3>Measured platform</h3>
        <dl class="kv">
          <dt>CPU</dt><dd>${esc(dev.cpu)} · ${esc(dev.cores_threads)}</dd>
          <dt>RAM</dt><dd>${dev.ram_total_mib} MiB · ${esc(dev.ram_channels)} DDR4-${dev.ram_speed_mts}</dd>
          <dt>dGPU</dt><dd>${esc(dev.gpu)} · ${esc(dev.arch)} · ${dev.sms} SM · ${dev.vram_total_mib} MiB</dd>
          <dt>bridge</dt><dd>${esc(dev.pcie_active)} active (max ${esc(dev.pcie_max)}) via PCH A0BC</dd>
          <dt>iGPU</dt><dd>${esc(dev.igpu)} · unmeasured</dd>
          <dt>NVMe</dt><dd>${esc(dev.nvme)}</dd>
        </dl>
      </div>
      <div class="insp-section"><h3>How to read the drawing</h3>
        <div class="legend-chips">
          <span class="legend-chip"><i style="background:#d8ceb9"></i>measured cost edge (solid)</span>
          <span class="legend-chip"><i style="background:${PALETTE.pageable}"></i>pageable alternate (dashed, toggle)</span>
          <span class="legend-chip"><i style="background:#8f8776"></i>structural link (uncosted)</span>
          <span class="legend-chip"><i style="background:${PALETTE.route}"></i>active route (gold leaf)</span>
        </div>
        <div class="legend-chips" style="margin-top:8px">${zoneChips}</div>
      </div>
      <div class="insp-section"><h3>Safety envelope</h3>
        <dl class="kv">
          <dt>GPU temp</dt><dd class="mono">abort ${safe.gpu_temp_abort_c} °C · resume ${safe.gpu_temp_resume_c} °C · peak ${safe.gpu_temp_peak_seen_c} °C</dd>
          <dt>CPU temp</dt><dd class="mono">${esc(safe.cpu_temp_c)}</dd>
          <dt>free mem</dt><dd class="mono">RAM ≥ ${safe.min_free_ram_mib} MiB · VRAM ≥ ${safe.min_free_vram_mib} MiB</dd>
          <dt>trials</dt><dd class="mono">timeout ${safe.max_trial_timeout_s} s · max ${safe.max_consecutive_crashes} crashes</dd>
        </dl>
      </div>
      <div class="insp-section"><h3>Measured cliff notes</h3>
        <div class="legend-chips">
          <span class="badge warn">RAM 1ch</span>
          <span class="badge warn">PCIe Gen3 ×4</span>
          <span class="badge warn">WDDM 3.3 GiB</span>
          <span class="badge warn">NVMe VMD 1.5 GB/s</span>
          <span class="badge cyan">FP16×2 ${fmt(m.measured_compute.fp16_to_fp32_ratio, 3)}×</span>
        </div>
      </div>`;
  }

  function inspectorNode(id) {
    const mn = state.idx.nodes.get(id);
    if (!mn) return inspectorDefault();
    const L = layoutById.get(id);
    const color = L?.color || '#cca356';
    const edges = state.idx.edges.filter((e) => e.src === id || e.dst === id);
    const atlasI = state.idx.atlasIdx.get(id);
    const structs = [...(STRUCT_BY_NODE[id] || [])];
    if (id.startsWith('cpu_') && id !== 'cpu_cores') structs.push('SoC ↔ PCH: DMI 3.0 ×4 · ↔ iGPU: shared DDR4 (unmeasured)');
    if (id === 'cpu_cores') structs.push('SoC ↔ PCH: DMI 3.0 ×4 · ↔ iGPU: shared DDR4 (unmeasured)');

    let atlasHtml = '';
    if (atlasI != null) {
      const r64 = state.idx.regimes['64B'], r16 = state.idx.regimes['16MiB'];
      const rows = [];
      state.idx.atlas.forEach((dst, j) => {
        if (j === atlasI) return;
        const c64 = r64.cost_us[atlasI][j], c16 = r16.cost_us[atlasI][j];
        if (c64 == null && c16 == null) return;
        rows.push(`<tr><td class="mono">${esc(dst)}</td><td class="num">${c64 == null ? '—' : fmtUsNum(c64)}</td><td class="num">${c16 == null ? '—' : fmtUsNum(c16)}</td><td class="num">${r16.hops[atlasI][j] < 0 ? '—' : r16.hops[atlasI][j]}</td></tr>`);
      });
      atlasHtml = `
      <div class="insp-section"><h3>Atlas row · node #${atlasI}</h3>
        ${rows.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Dest</th><th class="num">64 B µs</th><th class="num">16 MiB µs</th><th class="num">Hops</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>` : '<p class="insp-desc">Sink node: no outgoing atlas routes.</p>'}
        <div class="match-note">costs from model.all_pairs_atlas (flags = 0)</div>
      </div>`;
    }
    return `
      <div class="insp-kicker"><span class="kicker">NODE · ${esc(mn.kind)}</span><span class="badge cyan">${esc(mn.scale)}-SCALE</span></div>
      <div class="insp-title"><span class="swatch" style="background:${color}"></span>${esc(L?.title || id)} <span class="muted" style="font-family:var(--mono);font-size:12px;font-weight:400">${esc(id)}</span></div>
      <div class="insp-id">${atlasI != null ? `atlas node #${atlasI}` : 'not in the 12-node atlas'} · ${edges.length} measured edge${edges.length === 1 ? '' : 's'}</div>
      <p class="insp-desc">${esc(mn.detail)}</p>
      <div class="insp-section"><h3>Specification</h3>
        <dl class="kv">
          <dt>id</dt><dd class="mono">${esc(mn.id)}</dd>
          <dt>scale</dt><dd class="mono">${esc(mn.scale)}</dd>
          <dt>kind</dt><dd class="mono">${esc(mn.kind)}</dd>
          <dt>capacity</dt><dd class="mono">${esc(mn.cap)}</dd>
          <dt>detail</dt><dd>${esc(mn.detail)}</dd>
        </dl>
      </div>
      ${structs.length ? `<div class="insp-section"><h3>Physical links</h3><dl class="kv"><dt>wiring</dt><dd>${structs.map(esc).join('<br>')}</dd></dl></div>` : ''}
      <div class="insp-section"><h3>Incident measured edges · ${edges.length}</h3>
        ${edges.map((e) => {
          const out = e.src === id;
          return `<button class="insp-edge" data-edge-key="${esc(e.key)}">
            <div class="insp-edge-top"><span>${out ? '→' : '←'} ${esc(out ? e.dst : e.src)} · ${esc(e.src)}→${esc(e.dst)}</span><span class="mode">${esc(e.mode)}</span></div>
            <div class="insp-edge-sub">${esc(edgeSummary(e))}</div>
          </button>`;
        }).join('')}
        ${edges.length === 0 ? '<p class="insp-desc">No measured cost edges touch this node.</p>' : ''}
      </div>
      ${atlasHtml}`;
  }

  function inspectorEdge(key) {
    const e = state.idx.edgesByKey.get(key);
    if (!e) return inspectorDefault();
    const layout = EDGE_ROUTES[key];
    const isPg = !!layout?.pageable;
    const fixed = e.fixed_us ?? 0;
    const latNs = e.lat_ns ?? 0;
    const overlay = Math.max(fixed, latNs / 1000);
    const hasBw = e.bw_gbs != null;
    const costAt = (B) => overlay + (hasBw ? B / (e.bw_gbs * 1000) : 0);
    const kind = isPg ? 'PAGEABLE ALTERNATE' : (fixed >= 10 ? 'FIXED OVERHEAD + BW' : (e.lat_cyc != null ? 'LATENCY · CYCLES' : 'LATENCY / BW'));
    const badgeCls = isPg ? 'warn' : 'cyan';
    const samples = [64, 4096, 1048576, 16777216].map((B) => {
      const bwT = hasBw ? B / (e.bw_gbs * 1000) : 0;
      return `<tr><td class="mono">${B === 64 ? '64 B' : B === 4096 ? '4 KiB' : B === 1048576 ? '1 MiB' : '16 MiB'}</td><td class="num">${fmtUsNum(overlay)}</td><td class="num">${hasBw ? fmtUsNum(bwT) : '—'}</td><td class="num" style="color:var(--yellow)">${fmtUsNum(costAt(B))} µs</td></tr>`;
    }).join('');
    const srcAtlas = state.idx.atlasIdx.has(e.src), dstAtlas = state.idx.atlasIdx.has(e.dst);
    const ovLine = latNs > 0
      ? `overhead = max(fixed_us, lat_ns / 1000) = max(${fmtUsNum(fixed)}, ${fmtNsFine(latNs)}) = ${fmtUsNum(overlay)} µs`
      : `overhead = max(fixed_us, lat_ns / 1000) = max(${fmtUsNum(fixed)}, –) = ${fmtUsNum(overlay)} µs`;
    const bwLine = hasBw
      ? `bw term  = B / (bw_gbs · 1000) = B / (${fmtGbs(e.bw_gbs)} · 1000) = B / ${fmt(e.bw_gbs * 1000, 1)} µs`
      : 'bw term  = none (bw_gbs is null → no bandwidth term)';
    return `
      <div class="insp-kicker"><span class="kicker">MEASURED COST EDGE</span><span class="badge ${badgeCls}">${kind}</span></div>
      <div class="insp-title"><span class="swatch" style="background:${layout?.ec || '#d8ceb9'}"></span>${esc(e.mode)}</div>
      <div class="insp-id">${esc(e.src)} → ${esc(e.dst)} · key ${esc(key)}</div>
      <p class="insp-desc">${esc(e.note || 'No note recorded.')}</p>
      <div class="insp-section"><h3>Raw edge fields</h3>
        <dl class="kv">
          <dt>src</dt><dd class="mono">${esc(e.src)}</dd>
          <dt>dst</dt><dd class="mono">${esc(e.dst)}</dd>
          <dt>mode</dt><dd class="mono">${esc(e.mode)}</dd>
          <dt>fixed_us</dt><dd class="mono">${e.fixed_us == null ? 'null' : `${fmt(e.fixed_us, 4)} µs`}</dd>
          <dt>bw_gbs</dt><dd class="mono">${e.bw_gbs == null ? 'null' : `${fmt(e.bw_gbs, 4)} GB/s`}</dd>
          <dt>lat_cyc</dt><dd class="mono">${e.lat_cyc == null ? 'null' : `${fmt(e.lat_cyc, 2)} cyc`}</dd>
          <dt>lat_ns</dt><dd class="mono">${e.lat_ns == null ? 'null' : `${fmt(e.lat_ns, 3)} ns`}</dd>
          <dt>note</dt><dd>${esc(e.note || '—')}</dd>
        </dl>
      </div>
      <div class="insp-section"><h3>Cost formula</h3>
        <div class="formula">${esc(ovLine)}
${esc(bwLine)}
cost(B)  = ${hasBw ? `${fmtUsNum(overlay)} + B / ${fmt(e.bw_gbs * 1000, 1)}` : `${fmtUsNum(overlay)} (flat)`}  µs</div>
        <div class="tbl-wrap" style="margin-top:8px"><table class="tbl">
          <thead><tr><th>Payload</th><th class="num">Overhead µs</th><th class="num">BW µs</th><th class="num">Solo cost</th></tr></thead>
          <tbody>${samples}</tbody>
        </table></div>
        <div class="match-note">route total = solo cost × contention (×1.131 / ×1.231 / ×0.788 in Route Lab)</div>
      </div>
      <div class="insp-section"><h3>Actions</h3>
        ${srcAtlas && dstAtlas ? `<button class="btn btn-primary" data-act="route" data-src="${esc(e.src)}" data-dst="${esc(e.dst)}">Open ${esc(e.src)} → ${esc(e.dst)} in Route Lab</button>` : '<p class="insp-desc">One endpoint is not an atlas routing node, so this edge is inspected only.</p>'}
        <button class="btn btn-ghost" data-act="clear" style="margin-left:6px">Back to overview</button>
      </div>`;
  }

  function renderInspector() {
    const cur = state.hover || state.pinned;
    if (!cur) inspector.innerHTML = inspectorDefault();
    else if (cur.type === 'node') inspector.innerHTML = inspectorNode(cur.id);
    else inspector.innerHTML = inspectorEdge(cur.key);
  }

  inspector.addEventListener('click', (ev) => {
    const eb = ev.target.closest('[data-edge-key]');
    if (eb) {
      togglePin({ type: 'edge', key: eb.dataset.edgeKey });
      return;
    }
    const act = ev.target.closest('[data-act]');
    if (!act) return;
    if (act.dataset.act === 'clear') setPinned(null);
    if (act.dataset.act === 'route') onOpenRoute?.(act.dataset.src, act.dataset.dst);
  });
  return {
    init(model) {
      state.model = model;
      state.idx = buildIndex(model);
      clear(host);
      state.svg = buildSvg(model);
      host.appendChild(state.svg);
      renderInspector();
    },
    setPageable,
    setRoute,
    setPinned,
    togglePin,
    setHover,
    clearSelection: () => setPinned(null),
    renderInspector,
    edgeSummary,
    get model() { return state.model; }
  };
}
