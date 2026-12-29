// app.js — boots the wasm, wires HUD, tabs, blueprint, route lab, measurements, atlas & proof
import { el, esc, fmt, fmtUs, fmtUsNum, bytesLabel } from './util.js';
import { loadAtlas } from './wasm.js';
import { createBlueprint } from './blueprint.js';
import { createRouteLab } from './route.js';
import { renderMeasure } from './measure.js';
import { createAtlas } from './atlas.js';
import { createProof } from './proof.js';

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ error safety net
function showBanner(msg) {
  let bar = $('err-banner');
  if (!bar) {
    bar = el('div', {
      id: 'err-banner',
      style: 'position:fixed;left:14px;bottom:14px;z-index:200;max-width:560px;padding:10px 12px;border-radius:8px;border:1px solid rgba(255,92,108,.6);background:rgba(70,14,22,.94);color:#ffd7db;font-family:var(--mono);font-size:11.5px;box-shadow:0 10px 30px rgba(0,0,0,.5);display:flex;gap:10px;align-items:flex-start'
    });
    bar.appendChild(el('span', { style: 'flex:1;overflow-wrap:anywhere' }, `Runtime issue: ${msg}`));
    bar.appendChild(el('button', { class: 'btn btn-ghost', style: 'padding:2px 8px', onclick: () => bar.remove() }, 'dismiss'));
    document.body.appendChild(bar);
  } else {
    bar.firstChild.textContent = `Runtime issue: ${msg}`;
  }
}
window.addEventListener('error', (ev) => {
  if (ev.message) showBanner(ev.message);
});
window.addEventListener('unhandledrejection', (ev) => {
  const r = ev.reason;
  showBanner(r && r.message ? r.message : String(r));
});

// ------------------------------------------------------------------ tabs
function switchTab(name) {
  document.querySelectorAll('#tabs .tab').forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('main .tab-panel').forEach((p) => {
    p.classList.toggle('is-active', p.id === `tab-${name}`);
  });
}
$('tabs').addEventListener('click', (ev) => {
  const b = ev.target.closest('.tab[data-tab]');
  if (b) switchTab(b.dataset.tab);
});
const TABS = ['blueprint', 'route', 'measure', 'atlas', 'proof'];
function tabFromHash() {
  const h = (location.hash || '').replace(/^#/, '');
  return TABS.includes(h) ? h : null;
}
window.addEventListener('hashchange', () => {
  const t = tabFromHash();
  if (t) switchTab(t);
});

// ------------------------------------------------------------------ HUD
function setHud(id, text, hot = false) {
  const node = $(id);
  if (!node) return;
  node.textContent = text;
  node.closest('.hud-item')?.classList.toggle('is-hot', hot);
}

// ------------------------------------------------------------------ boot
const overlay = $('boot-overlay');
const bootCard = overlay.querySelector('.boot-card');

function bootFail(err) {
  const msg = err && err.message ? err.message : String(err);
  bootCard.classList.add('error');
  bootCard.innerHTML = '';
  bootCard.appendChild(el('div', { class: 'boot-spinner' }));
  bootCard.appendChild(el('div', { class: 'boot-title' }, 'Could not load hw_atlas_view.wasm'));
  bootCard.appendChild(el('div', { class: 'boot-sub' }, msg));
  const retry = el('button', { class: 'btn btn-primary', type: 'button', onclick: () => location.reload() }, 'Retry');
  bootCard.appendChild(retry);
  bootCard.appendChild(el('div', { class: 'boot-sub', style: 'max-width:460px' },
    'Serve the folder over HTTP (ES modules do not load from file://) — e.g. node tools/serve.mjs from view/, then open http://localhost:8137/web/. Keep build/ next to web/ so ../build/hw_atlas_view.wasm or wasm_embed.js resolves.'));
  const chip = $('chip-wasm');
  chip.textContent = 'wasm · failed';
  chip.classList.add('bad');
  showBanner(msg);
}

async function boot() {
  let api;
  try {
    api = await loadAtlas();
  } catch (err) {
    bootFail(err);
    return;
  }
  const model = api.model;
  const meta = api.meta;
  const root = document.documentElement;

  // ---- brand + chips + first HUD values
  $('brand-device').textContent =
    `${model.device.board} · ${model.device.cpu.replace(/^11th Gen Intel\(R\) Core\(TM\) /, '').replace(/ CPU.*$/, '')} · ${model.device.gpu.replace('NVIDIA GeForce ', '')} · ${model.device.pcie_active} · ${model.schema}`;
  document.title = `HW-ATLAS · ${model.device.board} · measured hardware blueprint`;

  setHud('hud-wasm', `${fmt(meta.wasmBytes / 1024, 1)} KiB`);
  setHud('hud-init', `${fmt(meta.initMs, 1)} ms`);
  setHud('hud-model', `${fmt(meta.modelBytes / 1024, 1)} KiB`);
  const chipWasm = $('chip-wasm');
  chipWasm.textContent = `wasm · ${meta.source}${meta.source === 'embed' ? ' (base64)' : ''} · ${(meta.wasmBytes / 1024).toFixed(1)} KiB`;
  chipWasm.title = `hw_atlas_view.wasm loaded via ${meta.source}${meta.loadError ? ` (fetch failed: ${meta.loadError})` : ''}`;

  // ---- hb_verify once for the header chip + Atlas / Proof
  const ver = api.verify();
  const vres = ver.res;
  const chipVerify = $('chip-verify');
  if (vres && vres.ok) {
    const good = vres.mismatches === 0;
    chipVerify.textContent = `verify · ${vres.matched}/${vres.reference_cells} cells · ${vres.mismatches} mismatches · Δ≤${vres.tol_us}µs`;
    chipVerify.classList.add(good ? 'ok' : 'bad');
    chipVerify.title = `hb_verify(): ${vres.matched}/${vres.reference_cells} reference cells matched, max |Δ| ${vres.max_abs_err_us} µs, ${vres.hop_mismatches} hop mismatches`;
  } else {
    chipVerify.textContent = `verify · failed (${vres?.error || 'error'})`;
    chipVerify.classList.add('bad');
  }

  // ---- blueprint
  const bpLayout = $('bp-layout');
  const drawerMode = () => window.innerWidth <= 1660;
  const openInspector = () => {
    if (drawerMode()) bpLayout.classList.add('show-inspector');
  };
  const isIndex = (id) => {
    const nodes = model.all_pairs_atlas.regimes['64B'].nodes;
    return nodes.indexOf(id);
  };
  let lab = null;
  const bp = createBlueprint({
    host: $('bp-host'),
    inspector: $('inspector'),
    onOpenRoute: (srcId, dstId) => {
      if (!lab) return;
      const s = isIndex(srcId), d = isIndex(dstId);
      if (s < 0 || d < 0) return;
      const st = lab.getState();
      lab.applyExternal({ src: s, dst: d, bytes: st.bytes, flags: 0, contendMilli: 1000 });
      switchTab('route');
    },
    onInspect: openInspector
  });
  api.blueprint = bp;
  bp.init(model);

  $('toggle-pageable').addEventListener('change', (ev) => bp.setPageable(ev.target.checked));
  $('bp-toggle-inspector').addEventListener('click', () => {
    if (drawerMode()) bpLayout.classList.toggle('show-inspector');
    else bpLayout.classList.toggle('hide-inspector');
  });
  $('bp-clear-route').addEventListener('click', () => {
    bp.setRoute(null);
    $('bp-route-pill').hidden = true;
    $('bp-clear-route').hidden = true;
  });

  // ---- route lab
  const pill = $('bp-route-pill');
  const clearBtn = $('bp-clear-route');
  let activeRoute = null;
  lab = createRouteLab({
    api, model,
    onRoute(res, us) {
      if (us != null) setHud('hud-last', `${fmt(us, 1)} µs`, true);
      if (res && res.ok) {
        activeRoute = res;
        bp.setRoute(res);
        pill.hidden = false;
        clearBtn.hidden = false;
        pill.innerHTML = `<span class="k">ROUTE</span> <b>${esc(res.src_id)} → ${esc(res.dst_id)}</b> · ${esc(bytesLabel(res.bytes))} · <b>${fmtUsNum(res.total_us)} µs</b> · ${esc(res.bottleneck || 'self')}`;
      } else {
        activeRoute = null;
        bp.setRoute(null);
        pill.hidden = true;
        clearBtn.hidden = true;
      }
    },
    onOpenBlueprint: () => switchTab('blueprint'),
    onNotice: (msg) => showBanner(msg)
  });

  // ---- measurements
  renderMeasure({ root: $('measure-root'), model });

  // ---- atlas
  const atlas = createAtlas({
    api, model, verify: vres,
    onPick: (opts) => {
      const res = lab.applyExternal(opts);
      if (res && res.ok) {
        switchTab('route');
      } else {
        switchTab('route');
      }
    }
  });

  // ---- proof
  const proof = createProof({
    api, model, initialVerify: vres, initialVerifyUs: ver.us,
    onVerify: (res) => {
      if (res && res.ok) {
        const good = res.mismatches === 0;
        chipVerify.textContent = `verify · ${res.matched}/${res.reference_cells} cells · ${res.mismatches} mismatches · Δ≤${res.tol_us}µs`;
        chipVerify.classList.toggle('ok', good);
        chipVerify.classList.toggle('bad', !good);
        atlas.refreshVerify(res);
      }
    }
  });

  // ---- default route (highlights ram → vram 16 MiB on the blueprint at load)
  lab.run();

  // deep link: #route / #measure / #atlas / #proof opens that tab directly
  const initialTab = tabFromHash();
  if (initialTab) switchTab(initialTab);

  // ---- footer call counter
  const footerCalls = $('footer-calls');
  const tickCalls = () => { footerCalls.textContent = `calls ${api.callCount().toLocaleString('en-US')}`; };
  tickCalls();
  setInterval(tickCalls, 900);

  // ---- quick benchmark for the avg-route HUD (deferred so first paint is fast)
  setTimeout(() => {
    try {
      const b = api.benchmark(120);
      setHud('hud-avg', b.avgUs != null ? `${fmt(b.avgUs, 2)} µs` : '—', b.avgUs != null);
      $('hud-bench-n').textContent = `· ${b.calls} calls`;
      $('hud-avg').title = b.avgUs != null
        ? `wall-clock average over ${b.calls} hb_route calls (${fmt(b.wallUs, 1)} µs total) · per-call spans sit below the browser clock clamp`
        : `hb_route benchmark ran ${b.calls} calls but the browser timer is frozen in this environment`;
    } catch (err) {
      setHud('hud-avg', 'bench failed');
      showBanner(`benchmark failed: ${err.message || err}`);
    }
    tickCalls();
  }, 80);

  // expose for debugging / verification
  window.__HW = { api, model, bp, lab, atlas, proof, activeRoute: () => activeRoute };

  // ---- dismiss boot overlay
  overlay.classList.add('is-done');
  setTimeout(() => { overlay.style.display = 'none'; }, 320);
  void root;
}

boot().catch((err) => bootFail(err));
