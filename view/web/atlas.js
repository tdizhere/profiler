// atlas.js — Atlas 12×12 tab: live hb_atlas(bytes, flags) matrix + hb_verify badge
import { el, clear, esc, fmt, fmtUs, fmtUsNum, fmtBytes, bytesLabel, sig } from './util.js';

const REGIMES = [
  { label: '64 B', bytes: 64 },
  { label: '4 KiB', bytes: 4096 },
  { label: '1 MiB', bytes: 1048576 },
  { label: '16 MiB', bytes: 16777216 }
];

/** log colour map: mineral slate-green (cheap) → patina teal → brass ochre → burnt copper → cinnabar (expensive). */
export function costColor(t) {
  const u = Math.max(0, Math.min(1, t));
  const stops = [
    [0.0, [29, 53, 47]],
    [0.32, [58, 108, 93]],
    [0.62, [156, 127, 58]],
    [0.84, [184, 94, 57]],
    [1.0, [166, 54, 42]]
  ];
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i], [t1, c1] = stops[i + 1];
    if (u <= t1) {
      const f = (u - t0) / (t1 - t0 || 1);
      const r = Math.round(c0[0] + (c1[0] - c0[0]) * f);
      const g = Math.round(c0[1] + (c1[1] - c0[1]) * f);
      const b = Math.round(c0[2] + (c1[2] - c0[2]) * f);
      return `rgb(${r}, ${g}, ${b})`;
    }
  }
  return 'rgb(166, 54, 42)';
}

export function createAtlas({ api, model, verify, onPick, onNotice }) {
  const root = document.getElementById('atlas-root');
  const nodes = model.all_pairs_atlas.regimes['64B'].nodes;
  const cache = new Map();
  const state = { bytes: 64, flags: 0, data: null, lastUs: null, hover: null };

  root.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <div>
          <span class="kicker">ATLAS · ALL PAIRS</span>
          <h2>Live 12 × 12 cost matrix from <code>hb_atlas(bytes, flags)</code></h2>
        </div>
        <div class="panel-head-note">rows = source · columns = destination · click any reachable cell to run it in Route Lab</div>
      </div>
      <div class="atlas-toolbar">
        <div class="atlas-controls">
          <div class="chip-row" id="atlas-regimes">
            ${REGIMES.map((r) => `<button class="chip" data-bytes="${r.bytes}" type="button">${r.label}</button>`).join('')}
          </div>
          <input type="number" class="input" id="atlas-bytes" min="0" step="1" value="64" aria-label="Custom payload bytes">
          <button class="btn" id="atlas-apply" type="button">Compute custom</button>
          <label class="check" title="flags & 1 — allow pageable H2D/D2H staging alternates"><input type="checkbox" id="atlas-pageable"><span>Allow pageable <code>flags &amp; 1</code></span></label>
        </div>
        <div class="atlas-status" id="atlas-status"></div>
      </div>
      <div id="atlas-verify"></div>
      <div class="atlas-scale">
        <span class="atlas-scale-lbl" id="atlas-scale-min">cheap</span>
        <div class="atlas-scale-bar" id="atlas-scale-bar"></div>
        <span class="atlas-scale-lbl" id="atlas-scale-max">expensive</span>
        <span class="atlas-scale-lbl" id="atlas-scale-info"></span>
      </div>
      <div class="atlas-scroll" style="margin-top:10px"><div class="atlas-matrix" id="atlas-matrix"></div></div>
      <div class="atlas-detail" id="atlas-detail">Hover a cell to inspect its cost and hop count. Click a non-empty off-diagonal cell to run that exact route in Route Lab and light it on the blueprint.</div>
    </div>`;

  const $ = (id) => root.querySelector(`#${id}`);
  const matrixEl = $('atlas-matrix');
  const detailEl = $('atlas-detail');
  const statusEl = $('atlas-status');
  const verifyEl = $('atlas-verify');

  // ---- verify summary (computed by app or on demand)
  let ver = verify;
  if (!ver) {
    try { ver = api.verify().res; } catch (_) { ver = null; }
  }
  function renderVerify() {
    if (!ver) { verifyEl.innerHTML = ''; return; }
    const ok = ver.ok && ver.mismatches === 0;
    const cells = ver.per_regime || [];
    verifyEl.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:4px 0 10px">
        <span class="badge ${ok ? 'ok' : 'bad'}">${ok ? '✓ VERIFIED' : '✗ VERIFY FAILED'}</span>
        <span class="mono" style="font-size:12px;color:#ece4d2">${ver.matched} / ${ver.reference_cells} reference cells matched</span>
        <span class="mono" style="font-size:11.5px;color:var(--text-dim)">${ver.mismatches} mismatches · ${ver.hop_mismatches} hop mismatches · max |Δ| ${sig(ver.max_abs_err_us, 3)} µs ≤ tol ${ver.tol_us} µs</span>
        <span class="mono" style="font-size:11px;color:var(--text-mute)">${cells.map((c) => `${c.label}: ${c.matched}/${c.reference_cells}${c.ok ? '' : ' ✗'}`).join(' · ')}</span>
      </div>`;
  }
  renderVerify();

  function getAtlas(bytes, flags) {
    const key = `${bytes}|${flags}`;
    if (cache.has(key)) return cache.get(key);
    // Batched timing inside wasm.js: a raw performance.now() delta around one ~40 µs
    // call is clamped to 0 / 100 µs by Chrome.
    const { res, us } = api.atlasTimed(bytes, flags);
    const entry = { res, us };
    cache.set(key, entry);
    return entry;
  }

  function setBytesUi() {
    $('atlas-bytes').value = String(state.bytes);
    root.querySelectorAll('#atlas-regimes .chip').forEach((c) => {
      c.classList.toggle('is-active', Number(c.dataset.bytes) === state.bytes);
    });
    $('atlas-pageable').checked = !!(state.flags & 1);
  }

  function render() {
    const { res, us } = getAtlas(state.bytes, state.flags);
    if (!res || res.ok === false) {
      matrixEl.innerHTML = `<div class="route-error" style="margin:0">hb_atlas failed: ${esc(res?.error || 'unknown')}</div>`;
      statusEl.innerHTML = `<span class="badge bad">${esc(res?.error || 'error')}</span>`;
      detailEl.textContent = 'hb_atlas returned an error — the matrix cannot be drawn for these inputs.';
      return;
    }
    state.data = res;
    state.lastUs = us;
    const costs = res.cost_us, hops = res.hops;
    const n = res.nodes.length;
    const valid = [];
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const c = costs[i]?.[j];
      if (c != null && Number.isFinite(c) && c > 0) valid.push(c);
    }
    const cMin = valid.length ? Math.min(...valid) : 0;
    const cMax = valid.length ? Math.max(...valid) : 1;
    const lmin = Math.log10(Math.max(cMin, 1e-9)), lmax = Math.log10(Math.max(cMax, cMin * 10));
    const tOf = (c) => (Math.log10(Math.max(c, 1e-9)) - lmin) / (lmax - lmin || 1);

    // scale bar
    const stops = [];
    for (let k = 0; k <= 10; k++) stops.push(`${costColor(k / 10)} ${(k * 10)}%`);
    const bar = $('atlas-scale-bar');
    bar.style.background = `linear-gradient(90deg, ${stops.join(',')})`;
    $('atlas-scale-min').textContent = `${fmtUsNum(cMin)} µs`;
    $('atlas-scale-max').textContent = `${fmtUs(cMax)}`;
    $('atlas-scale-info').textContent = `log₁₀ scale · ${valid.length} reachable off-diagonal cells · min ${fmt(cMin, 4)} µs · max ${fmt(cMax, 2)} µs`;

    statusEl.innerHTML = `
      <span class="badge cyan">${nodes.length} nodes</span>
      <span class="badge">${fmtBytes(res.bytes)} · flags ${res.flags ?? state.flags}</span>
      <span class="badge ${state.flags === 0 && REGIMES.some((r) => r.bytes === res.bytes) ? 'ok' : 'warn'}">${state.flags === 0 && REGIMES.some((r) => r.bytes === res.bytes) ? 'matches stored reference regime' : 'live only — no stored reference'}</span>
      <span class="mono" style="font-size:11px;color:var(--text-mute)">hb_atlas ${us == null ? '—' : (us < 1000 ? `${fmt(us, 1)} µs` : `${fmt(us / 1000, 2)} ms`)}</span>`;

    // matrix
    clear(matrixEl);
    matrixEl.style.gridTemplateColumns = `minmax(86px, auto) repeat(${n}, minmax(72px, 1fr))`;
    matrixEl.appendChild(el('div', { class: 'am-corner' }, 'src \\ dst'));
    res.nodes.forEach((id) => matrixEl.appendChild(el('div', { class: 'am-col', title: `destination ${id}` }, id)));
    for (let i = 0; i < n; i++) {
      matrixEl.appendChild(el('div', { class: 'am-row', title: `source ${res.nodes[i]}` }, `${i} ${res.nodes[i]}`));
      for (let j = 0; j < n; j++) {
        const c = costs[i]?.[j];
        const h = hops[i]?.[j];
        const cell = el('button', { class: 'am-cell', type: 'button', 'data-i': i, 'data-j': j });
        if (i === j) {
          cell.classList.add('diag');
          cell.appendChild(el('div', { class: 'am-us', style: 'color:#8f8776' }, '0'));
          cell.appendChild(el('div', { class: 'am-hop', style: 'color:#736c5e' }, 'self'));
          cell.disabled = true;
          cell.setAttribute('aria-label', `${res.nodes[i]} to itself: 0 microseconds`);
        } else if (c == null || !Number.isFinite(c)) {
          cell.classList.add('null');
          cell.appendChild(el('div', { class: 'am-us', style: 'color:#5c584e' }, '—'));
          cell.appendChild(el('div', { class: 'am-hop', style: 'color:#4d4a42' }, 'no path'));
          cell.disabled = true;
          cell.setAttribute('aria-label', `${res.nodes[i]} to ${res.nodes[j]}: unreachable`);
        } else {
          const col = costColor(tOf(c));
          cell.style.background = col;
          cell.style.borderColor = 'rgba(236,228,210,0.09)';
          cell.appendChild(el('div', { class: 'am-us' }, fmtUsNum(c)));
          cell.appendChild(el('div', { class: 'am-hop' }, `${h} hop${h === 1 ? '' : 's'}`));
          cell.setAttribute('aria-label', `${res.nodes[i]} to ${res.nodes[j]}: ${fmt(c, 4)} microseconds, ${h} hops`);
          cell.addEventListener('click', () => onPick?.({ src: i, dst: j, bytes: res.bytes, flags: 0, contendMilli: 1000 }));
        }
        cell.addEventListener('mouseenter', () => showDetail(i, j));
        cell.addEventListener('focus', () => showDetail(i, j));
        matrixEl.appendChild(cell);
      }
    }
    detailEl.innerHTML = `Active regime <b>${fmtBytes(res.bytes)}</b> · flags <b>${res.flags ?? state.flags}</b> · ${valid.length} reachable off-diagonal cells. Hover a cell for details; click a coloured cell to run it in Route Lab.`;
  }

  function showDetail(i, j) {
    const res = state.data;
    if (!res) return;
    const src = res.nodes[i], dst = res.nodes[j];
    const c = res.cost_us[i]?.[j], h = res.hops[i]?.[j];
    if (i === j) {
      detailEl.innerHTML = `<b>${esc(src)}</b> → <b>${esc(dst)}</b>: source equals destination → <b>0 µs</b>, 0 hops (self route).`;
    } else if (c == null) {
      detailEl.innerHTML = `<b>${esc(src)}</b> → <b>${esc(dst)}</b>: <span style="color:#e69889">unreachable</span> — no directed path exists at ${fmtBytes(res.bytes)} with flags ${res.flags}.`;
    } else {
      const maxCost = Math.max(...res.cost_us.flat().filter((v) => v != null && v > 0));
      const ratio = c / maxCost;
      detailEl.innerHTML = `<b>${esc(src)}</b> → <b>${esc(dst)}</b> · <b style="color:var(--yellow)">${fmt(c, 4)} µs</b> · ${h} hop${h === 1 ? '' : 's'} · ${fmt((c / 1000), 3)} ms · ${fmt(ratio * 100, 1)} % of the most expensive cell in this matrix · click to run <code>hb_route(${i}, ${j}, ${res.bytes}, 0, 1000)</code>.`;
    }
  }

  // ---- events
  root.querySelector('#atlas-regimes').addEventListener('click', (ev) => {
    const chip = ev.target.closest('.chip');
    if (!chip) return;
    state.bytes = Number(chip.dataset.bytes);
    setBytesUi();
    render();
  });
  $('atlas-apply').addEventListener('click', () => {
    const n = Number($('atlas-bytes').value);
    if (!Number.isFinite(n) || n < 0) {
      detailEl.innerHTML = '<span style="color:#e69889">Custom payload must be a non-negative number of bytes.</span>';
      return;
    }
    state.bytes = Math.floor(n);
    setBytesUi();
    render();
  });
  $('atlas-bytes').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') $('atlas-apply').click(); });
  $('atlas-pageable').addEventListener('change', () => {
    state.flags = $('atlas-pageable').checked ? 1 : 0;
    render();
  });

  setBytesUi();
  render();

  return {
    render,
    refreshVerify(v) { ver = v; renderVerify(); },
    select(bytes, flags = 0) {
      state.bytes = Math.floor(bytes); state.flags = flags;
      setBytesUi();
      render();
    },
    getState: () => ({ ...state, cacheSize: cache.size })
  };
}
