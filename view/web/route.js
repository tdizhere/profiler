// route.js — Route Lab: hb_route form, result maths, per-hop arithmetic, spotlights & laws
import { el, clear, esc, fmt, fmtUs, fmtUsNum, fmtGbs, fmtBytes, bytesLabel, shortNode } from './util.js';

const PRESETS = [64, 4096, 1048576, 16777216];
const MATCH_TOL_US = 0.0002;

const LAWS = [
  'Keep weights ≤ 3.3 GiB in VRAM — PCH Gen3 ×4 (~2.8 GB/s) is ~61× slower than GDDR6 (~171 GB/s). Use 1 MiB direct NVMe + a pinned async pool (0.79× overlap); never 4 KiB direct / pageable.',
  'GEMV on sm_75: <b>dp4a.s32 + ld.global.nc.v4 + .shared</b>, unroll 1–2. Arithmetic intensity 2 Op/B ≪ 57 Op/B ridge → <b>DRAM-bound</b>; never 1 thread/row, unroll 4, or regs &gt; 64 (with 8 warps/block: 4 → 3 blocks/SM).',
  'CPU fallback: AVX-512 VNNI on 4C. NT stores add +56 % Triad at ≤ 4C, but at 8T SMT contention hits NT-Triad (13.5 → 10.1 GB/s) while plain Triad rises to 17.5 GB/s. Fit L1d ≤ 48 K, L2 ≤ 1.25 MiB, pages ≤ 96 (L1 dTLB) / ≤ 256 (STLB). Pin threads to SMT pairs (23 ns vs 76 ns L3).',
  'ONLINE_TRAPS: RAM is 1-channel not 2 · PCIe is Gen3 ×4 via PCH not ×16 · WDDM shows 3.3 GiB not 4 GiB · NVMe behind VMD-RAID runs 1.5 GB/s not 2.5 · FP16×2 is 1.88×. Trust online specs only for SM count, registers, sectors and ISA.'
];

export function createRouteLab({ api, model, onRoute, onOpenBlueprint, onNotice }) {
  const $ = (id) => document.getElementById(id);
  const nodes = model.all_pairs_atlas.regimes['64B'].nodes;
  const nodeById = new Map(model.nodes.map((n) => [n.id, n]));
  const nodeLabel = (id) => {
    const i = nodes.indexOf(id);
    const kind = nodeById.get(id)?.kind || '';
    return `${i} · ${id}${kind ? ` — ${kind}` : ''}`;
  };

  const dom = {
    src: $('route-src'), dst: $('route-dst'), swap: $('route-swap'), presets: $('route-presets'),
    bytes: $('route-bytes'), hint: $('route-bytes-hint'), contend: $('route-contend'),
    pageable: $('route-pageable'), run: $('route-run'), error: $('route-error'),
    result: $('route-result'), steps: $('route-steps'), spotlights: $('route-spotlights'),
    contention: $('route-contention'), laws: $('route-laws')
  };

  const state = {
    src: 1, dst: 6, bytes: 16777216, flags: 0, contendMilli: 1000,
    last: null, lastErr: null, autoRun: true, busy: false
  };

  // ------------------------------------------------------------- controls
  for (const sel of [dom.src, dom.dst]) {
    clear(sel);
    nodes.forEach((id, i) => sel.appendChild(el('option', { value: String(i) }, `${i} · ${id}`)));
  }
  dom.src.value = String(state.src);
  dom.dst.value = String(state.dst);

  // contention options
  clear(dom.contend);
  dom.contend.appendChild(el('option', { value: '1000' }, 'none — solo timing (1.000×)'));
  model.contention_matrix.forEach((c, i) => {
    const milli = Math.round(c.slowdown_x * 1000);
    dom.contend.appendChild(el('option', { value: String(milli) },
      `${c.path_a} + ${c.path_b} (${fmt(c.slowdown_x, 3)}×)`)
    );
    c._milli = milli;
  });

  function readBytes(raw) {
    // Number('') is 0 — treat an empty field as invalid rather than 0 B.
    const s = String(raw ?? '').trim();
    if (s === '') return null;
    const n = Number(s);
    if (!Number.isFinite(n) || n < 0 || n > Number.MAX_SAFE_INTEGER) return null;
    return Math.floor(n);
  }

  function syncBytesUi() {
    const b = state.bytes;
    dom.bytes.value = String(b);
    dom.hint.textContent = b > 0 ? `= ${fmtBytes(b)} · ${b.toLocaleString('en-US')} B` : '0 B (overhead only)';
    for (const chip of dom.presets.querySelectorAll('.chip')) {
      chip.classList.toggle('is-active', Number(chip.dataset.bytes) === b);
    }
  }

  function setContend(milli) {
    state.contendMilli = milli;
    dom.contend.value = String(milli);
  }

  // ------------------------------------------------------------- run route
  function run(opts = {}) {
    const src = Number(opts.src ?? dom.src.value);
    const dst = Number(opts.dst ?? dom.dst.value);
    const bytes = opts.bytes ?? readBytes(dom.bytes.value);
    const flags = opts.flags ?? (dom.pageable.checked ? 1 : 0);
    const contendMilli = opts.contendMilli ?? Number(dom.contend.value);

    // keep controls in sync when invoked programmatically
    dom.src.value = String(src);
    dom.dst.value = String(dst);
    dom.pageable.checked = !!(flags & 1);
    if (bytes != null) { state.bytes = bytes; syncBytesUi(); }
    setContend(contendMilli);

    if (bytes == null || !Number.isFinite(Number(bytes))) {
      showError({ error: 'bad_bytes', detail: 'payload must be a non-negative number of bytes' }, { src, dst, bytes, flags, contendMilli });
      return null;
    }
    state.src = src; state.dst = dst; state.bytes = Number(bytes); state.flags = flags; state.contendMilli = contendMilli;

    const { res, us } = api.route(src, dst, Number(bytes), flags, contendMilli);
    if (!res || res.ok !== true) {
      state.last = null;
      state.lastErr = res || { error: 'empty_reply' };
      showError(state.lastErr, { src, dst, bytes: Number(bytes), flags, contendMilli, us });
      onRoute?.(null, us);
      return null;
    }
    state.last = res;
    state.lastErr = null;
    dom.error.hidden = true;
    dom.error.innerHTML = '';
    renderResult(res, us);
    onChange();
    onRoute?.(res, us);
    return res;
  }

  function onChange() {
    // reserved for future hooks; result is pushed through onRoute
  }

  const debouncedRun = (() => {
    let t = null;
    return (delay = 160) => {
      clearTimeout(t);
      t = setTimeout(() => { if (state.autoRun) run(); }, delay);
    };
  })();

  // ------------------------------------------------------------- error view
  function showError(err, ctx) {
    const code = err?.error || 'error';
    const srcId = nodes[ctx.src] ?? `#${ctx.src}`;
    const dstId = nodes[ctx.dst] ?? `#${ctx.dst}`;
    let title = `hb_route failed: ${code}`;
    let hint = '';
    if (code === 'unreachable') {
      title = `No route from ${srcId} to ${dstId}`;
      hint = 'The atlas graph is mostly directed: storage → RAM → CPU caches ↑, and RAM ↔ VRAM → GPU memory hierarchy. Try swapping source and destination, or pick a destination downstream of the source.';
    } else if (code === 'bad_node') {
      title = 'Node index out of range';
      hint = `Source and destination must be integers in 0…${nodes.length - 1}.`;
    } else if (code === 'bad_bytes') {
      title = 'Invalid payload size';
      hint = 'Enter a non-negative integer number of bytes.';
    } else if (code === 'wasm_trap' || code === 'empty_or_small_buffer' || code === 'bad_json' || code === 'export_missing') {
      hint = `The wasm call did not return a usable JSON reply (${err?.detail || code}). The page keeps running — try again or reload.`;
    } else {
      hint = err?.detail ? `detail: ${err.detail}` : 'The wasm returned ok:false for this request.';
    }
    dom.error.hidden = false;
    dom.error.innerHTML = `
      <div style="font-weight:700;color:#f2d1ca;font-family:var(--display);letter-spacing:.04em">${esc(title)}</div>
      <div style="margin-top:4px">${esc(hint)}</div>
      <div style="margin-top:6px;color:#c99d94">source: ${esc(srcId)} → ${esc(dstId)} · ${esc(fmtBytes(ctx.bytes))} · flags=${esc(ctx.flags)} · contend=${esc(ctx.contendMilli)} ‰${ctx.us != null ? ` · ${fmtUs(ctx.us)}` : ''}</div>`;
    dom.result.innerHTML = `
      <div class="empty-note" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
        <span class="badge bad">${esc(code)}</span>
        <span>${esc(title)} — nothing to show for this pair.</span>
        <button class="btn btn-ghost" data-act="swap-err">⇄ Swap src / dst</button>
        <button class="btn btn-ghost" data-act="sugg-err">Try ram → gpu_reg (4 KiB)</button>
      </div>`;
    dom.result.querySelector('[data-act="swap-err"]')?.addEventListener('click', () => swap());
    dom.result.querySelector('[data-act="sugg-err"]')?.addEventListener('click', () => {
      run({ src: 1, dst: 11, bytes: 4096, flags: 0, contendMilli: 1000 });
    });
    clear(dom.steps);
    dom.steps.appendChild(el('div', { class: 'empty-note' }, 'No hops — hb_route returned ', el('code', null, JSON.stringify({ ok: false, error: code })), '.'));
  }

  // ------------------------------------------------------------- success view
  function renderResult(r, us) {
    const bLabel = bytesLabel(r.bytes);
    const isPreset = PRESETS.includes(r.bytes);
    const contended = r.contend_milli !== 1000;
    const cMult = r.contend_milli / 1000;
    const same = r.src === r.dst;
    const bnLabel = same ? '— (source = destination)' : (r.bottleneck || '—');
    const bnFrac = r.bottleneck_frac ?? (same ? 0 : 1);
    const bnPct = Math.max(0, Math.min(100, bnFrac * 100));

    // atlas reference badge
    let atlasBadge = '';
    let refText = 'n/a';
    let deltaText = 'n/a';
    let matchCls = 'warn';
    let matchText = 'reference n/a';
    if (r.atlas_ref_us != null) {
      refText = `${fmtUsNum(r.atlas_ref_us)} µs`;
      const d = r.atlas_delta_us ?? (r.solo_us - r.atlas_ref_us);
      deltaText = `${d >= 0 ? '+' : '−'}${fmtUs(Math.abs(d))}`;
      if (Math.abs(d) <= MATCH_TOL_US) {
        matchCls = 'ok'; matchText = 'matches stored atlas';
      } else {
        matchCls = 'bad'; matchText = 'differs from stored atlas';
      }
    } else if (r.flags !== 0) {
      matchText = 'reference n/a — flags & 1 (pageable allowed)';
    } else if (!isPreset) {
      matchText = 'reference n/a — custom payload';
    } else {
      matchText = 'reference n/a — unreachable in stored atlas';
    }
    atlasBadge = `<span class="badge ${matchCls}">${esc(matchText)}</span>`;

    dom.result.innerHTML = `
      <div class="panel-head" style="margin-bottom:10px">
        <div>
          <span class="kicker">RESULT · hb_route COMPUTED</span>
          <h2>${esc(r.src_id)} <span class="muted">→</span> ${esc(r.dst_id)} <span class="muted">· ${esc(bLabel)}</span></h2>
        </div>
        <div class="panel-head-note">wasm call ${us != null ? fmtUs(us) : '—'}</div>
      </div>
      <div class="route-hero">
        <div class="hero-total">
          <div class="k">Total time (with contention)</div>
          <div class="v">${fmtUsNum(r.total_us)}<small>µs</small></div>
          <div class="sub">${same ? 'source = destination · 0 hops · 0 µs' :
            `solo ${fmtUsNum(r.solo_us)} µs${contended ? ` × ${fmt(cMult, 3)} contention` : ' · no contention (1.000×)'} · ${r.hops} hop${r.hops === 1 ? '' : 's'}`}</div>
        </div>
        <div class="hero-grid">
          <div class="metric accent"><div class="k">Effective BW</div><div class="v">${fmt(r.eff_gbs ?? 0, 4)} <small>GB/s</small></div></div>
          <div class="metric"><div class="k">Hops</div><div class="v">${r.hops}</div></div>
          <div class="metric"><div class="k">Flags</div><div class="v">${r.flags} <small>${r.flags & 1 ? 'pageable ok' : 'pinned only'}</small></div></div>
          <div class="metric"><div class="k">Contention</div><div class="v">${fmt(cMult, 3)}×</div></div>
          <div class="metric"><div class="k">Atlas ref (flags=0)</div><div class="v">${esc(refText)}</div></div>
          <div class="metric ${r.atlas_ref_us == null ? '' : (Math.abs(r.atlas_delta_us ?? 0) <= MATCH_TOL_US ? 'ok' : 'warn')}"><div class="k">Δ vs reference</div><div class="v">${esc(deltaText)}</div></div>
        </div>
      </div>

      <div class="bottleneck-row">
        <span class="bottleneck-label">BOTTLENECK <b style="color:var(--yellow)">${esc(bnLabel)}</b>${!same && r.bottleneck_src ? ` · ${esc(r.bottleneck_src)} → ${esc(r.bottleneck_dst)}` : ''}</span>
        <div class="share-bar" title="${fmt(bnFrac, 4)} of solo cost"><i style="width:${bnPct.toFixed(1)}%"></i><i class="rest" style="width:${(100 - bnPct).toFixed(1)}%"></i></div>
        <span class="bottleneck-label">${fmt(bnFrac * 100, 1)}% of solo cost</span>
      </div>

      <div class="path-row">
        ${(r.path || []).map((p, i) => `${i ? '<span class="path-arrow">→</span>' : ''}<span class="path-node">${esc(p)}</span>`).join('')}
      </div>

      <div class="result-actions">
        <button class="btn btn-primary" data-act="blueprint">Show on blueprint ↑</button>
        <button class="btn" data-act="copy">Copy variant</button>
        ${r.flags === 0 ? '<button class="btn btn-ghost" data-act="retry-pg">Re-run allowing pageable (flags=1)</button>' : '<button class="btn btn-ghost" data-act="retry-pin">Re-run pinned only (flags=0)</button>'}
        ${contended ? '<button class="btn btn-ghost" data-act="retry-solo">Re-run solo (1.000×)</button>' : ''}
      </div>
      <div class="match-note">${atlasBadge} &nbsp;total = solo × contend_milli / 1000; eff_gbs = bytes / (solo_us · 1000) — both straight from <code>hb_route</code>.</div>`;

    const b = dom.result;
    b.querySelector('[data-act="blueprint"]')?.addEventListener('click', () => onOpenBlueprint?.());
    b.querySelector('[data-act="copy"]')?.addEventListener('click', async () => {
      const variant = `hb_route(src=${r.src}, dst=${r.dst}, bytes=${r.bytes}, flags=${r.flags}, contend_milli=${r.contend_milli}) → total ${fmt(r.total_us, 4)} µs · solo ${fmt(r.solo_us, 4)} µs · ${r.eff_gbs} GB/s`;
      try {
        await navigator.clipboard.writeText(variant);
        onNotice?.('Variant copied to clipboard');
      } catch (_) {
        onNotice?.(variant);
      }
    });
    b.querySelector('[data-act="retry-pg"]')?.addEventListener('click', () => run({ flags: 1 }));
    b.querySelector('[data-act="retry-pin"]')?.addEventListener('click', () => run({ flags: 0 }));
    b.querySelector('[data-act="retry-solo"]')?.addEventListener('click', () => run({ contendMilli: 1000 }));

    renderSteps(r);
  }

  // ------------------------------------------------------------- per-hop maths
  function renderSteps(r) {
    clear(dom.steps);
    if (!r.steps || r.steps.length === 0) {
      dom.steps.appendChild(el('div', { class: 'empty-note' },
        `Source and destination are the same node (${r.src_id}) — zero hops, zero cost. Pick two different nodes to see per-hop arithmetic.`));
      return;
    }
    const solo = r.solo_us || 1e-12;
    const mult = r.contend_milli / 1000;
    const n = r.steps.length;
    r.steps.forEach((st, i) => {
      const share = Math.max(0, Math.min(100, (st.cost_us / solo) * 100));
      const isBn = st.mode === r.bottleneck && st.src === r.bottleneck_src && st.dst === r.bottleneck_dst;
      const fixedTxt = st.fixed_us == null ? 'null' : fmtUsNum(st.fixed_us);
      const latTxt = st.lat_ns == null ? 'null' : `${fmt(st.lat_ns, 2)} ns`;
      const latDiv = st.lat_ns == null ? '0' : `${fmt(st.lat_ns / 1000, 4)} µs`;
      const ov = `overhead = max(fixed_us, lat_ns / 1000) = max(${fixedTxt}, ${latTxt} → ${latDiv}) = <b>${fmtUsNum(st.overhead_us)} µs</b>`;
      const bw = st.bw_gbs == null
        ? `bw term &nbsp;= none — bw_gbs is null (flat latency edge)`
        : `bw term &nbsp;= B / (bw_gbs · 1000) = ${r.bytes.toLocaleString('en-US')} / (${fmtGbs(st.bw_gbs)} · 1000) = <b>${fmtUsNum(st.bw_term_us)} µs</b>`;
      const cost = `cost &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;= ${fmtUsNum(st.overhead_us)} + ${fmtUsNum(st.bw_term_us)} = <span class="res">${fmtUsNum(st.cost_us)} µs</span>`;
      const tots = mult !== 1
        ? `contended = ${fmtUsNum(st.cost_us)} × ${fmt(mult, 3)} = <b>${fmtUsNum(st.cost_us * mult)} µs</b> of total`
        : null;

      const card = el('div', { class: 'step', style: 'grid-template-columns:26px minmax(0,1.05fr) minmax(0,1.35fr)' });
      card.appendChild(el('div', { class: 'step-idx' }, String(i + 1)));
      const who = el('div', { class: 'step-who' });
      who.appendChild(el('div', { class: 'step-route', html: `<b>${esc(st.src)}</b> → ${esc(st.dst)}` }));
      const modeRow = el('div', { class: 'step-mode' });
      modeRow.appendChild(el('span', { class: `badge ${isBn ? 'warn' : 'cyan'}` }, st.mode));
      if (st.fixed_us != null) modeRow.appendChild(el('span', { class: 'badge' }, `fixed ${fmtUsNum(st.fixed_us)} µs`));
      if (st.bw_gbs != null) modeRow.appendChild(el('span', { class: 'badge' }, `${fmtGbs(st.bw_gbs)} GB/s`));
      if (st.lat_ns != null) modeRow.appendChild(el('span', { class: 'badge' }, `${fmt(st.lat_ns, 2)} ns`));
      if (isBn) modeRow.appendChild(el('span', { class: 'badge warn' }, `bottleneck ${fmt((r.bottleneck_frac ?? 0) * 100, 1)}%`));
      who.appendChild(modeRow);
      if (st.note) who.appendChild(el('div', { class: 'step-note' }, st.note));
      card.appendChild(who);

      const math = el('div', { class: 'step-math' });
      math.appendChild(el('div', { html: ov }));
      math.appendChild(el('div', { html: bw }));
      math.appendChild(el('div', { html: cost }));
      if (tots) math.appendChild(el('div', { html: tots }));
      card.appendChild(math);

      const bar = el('div', { class: 'step-bar', title: `${fmt(share, 1)} % of solo cost` });
      bar.appendChild(el('i', { style: `width:${share.toFixed(1)}%` }));
      card.appendChild(bar);
      dom.steps.appendChild(card);
    });

    // total reconciliation strip
    const sum = r.steps.reduce((s, st) => s + st.cost_us, 0);
    const foot = el('div', { class: 'step', style: 'grid-template-columns:26px minmax(0,1fr) minmax(0,1.35fr);border-style:dashed' });
    foot.appendChild(el('div', { class: 'step-idx', style: 'border-color:var(--cyan);color:var(--cyan)' }, 'Σ'));
    foot.appendChild(el('div', { class: 'step-who', html: `<div class="step-route">Σ ${n} hop${n === 1 ? '' : 's'} · solo</div><div class="step-note">sum of per-edge costs along the shortest path</div>` }));
    const fm = el('div', { class: 'step-math' });
    fm.appendChild(el('div', { html: `Σ cost = <b>${fmtUsNum(sum)} µs</b> vs hb_route solo_us = <b>${fmtUsNum(r.solo_us)} µs</b> · hops ${r.hops}` }));
    fm.appendChild(el('div', { html: `total = solo × ${r.contend_milli}/1000 = ${fmtUsNum(r.solo_us)} × ${fmt(mult, 3)} = <span class="res">${fmtUsNum(r.total_us)} µs</span>` }));
    fm.appendChild(el('div', { html: `eff GB/s = bytes / (solo_us · 1000) = ${r.bytes.toLocaleString('en-US')} / (${fmtUsNum(r.solo_us)} · 1000) = <b>${fmt(r.eff_gbs, 4)} GB/s</b>` }));
    foot.appendChild(fm);
    dom.steps.appendChild(foot);
  }
  // ------------------------------------------------------------- side panels
  function renderSpotlights() {
    clear(dom.spotlights);
    const spots = model.all_pairs_atlas.spotlights || [];
    spots.forEach((s, i) => {
      const srcI = nodes.indexOf(s.src);
      const dstI = nodes.indexOf(s.dst);
      const btn = el('button', {
        class: 'spot-item', type: 'button', title: `Load ${s.src} → ${s.dst} @ ${bytesLabel(s.bytes)} (stored reference ${fmtUsNum(s.total_us)} µs)`,
        onclick: () => {
          run({ src: srcI, dst: dstI, bytes: s.bytes, flags: 0, contendMilli: 1000 });
          onOpenBlueprint?.();
        }
      });
      btn.appendChild(el('span', { class: 'spot-route' }, `${s.src} → ${s.dst}`));
      btn.appendChild(el('span', { class: 'spot-us' }, `${fmtUsNum(s.total_us)} µs`));
      btn.appendChild(el('span', { class: 'spot-meta' },
        `${bytesLabel(s.bytes)} · ${s.hops} hop${s.hops === 1 ? '' : 's'} · ${s.bottleneck || '—'} · ${fmt(s.eff_gbs, 3)} GB/s`));
      dom.spotlights.appendChild(btn);
    });
    dom.spotlights.appendChild(el('div', { class: 'match-note' },
      `stored all_pairs_atlas spotlights · clicks run live hb_route and jump to the blueprint`));
  }

  function renderContention() {
    const rows = model.contention_matrix.map((c, i) => `
      <tr>
        <td><div class="mono" style="font-size:11.5px">${esc(c.path_a)}</div><div class="muted" style="font-size:11px">+ ${esc(c.path_b)}</div></td>
        <td class="num">${fmt(c.solo_us, 1)}</td>
        <td class="num">${fmt(c.concurrent_us, 1)}</td>
        <td class="num" style="color:${c.slowdown_x < 1 ? 'var(--green)' : 'var(--amber)'};font-weight:700">${fmt(c.slowdown_x, 3)}×</td>
        <td class="num"><button class="btn btn-ghost" data-contend="${i}" style="padding:2px 8px;font-size:11px">use</button></td>
      </tr>`).join('');
    dom.contention.innerHTML = `
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th>Concurrent pair</th><th class="num">solo µs</th><th class="num">concurrent</th><th class="num">factor</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
      <div class="match-note">Multiply a solo route by the factor: &gt; 1× slows down from shared buses (RAM / PCIe), &lt; 1× overlaps async copy with compute.</div>`;
    dom.contention.querySelectorAll('[data-contend]').forEach((b) => {
      b.addEventListener('click', () => {
        const c = model.contention_matrix[Number(b.dataset.contend)];
        setContend(Math.round(c.slowdown_x * 1000));
        run();
      });
    });
  }

  function renderLaws() {
    clear(dom.laws);
    LAWS.forEach((t, i) => {
      dom.laws.appendChild(el('div', { class: 'law' },
        el('span', { class: 'n' }, String(i + 1).padStart(2, '0')),
        el('span', { html: t })));
    });
    dom.laws.appendChild(el('div', { class: 'match-note' }, 'Rules distilled from hw_ir.md LAWS / EQ; every numeric input is live from hb_model().'));
  }
  // ------------------------------------------------------------- events + API
  function swap() {
    const a = dom.src.value;
    dom.src.value = dom.dst.value;
    dom.dst.value = a;
    run();
  }

  dom.src.addEventListener('change', () => run());
  dom.dst.addEventListener('change', () => run());
  dom.swap.addEventListener('click', swap);
  dom.presets.addEventListener('click', (ev) => {
    const chip = ev.target.closest('.chip');
    if (!chip) return;
    state.bytes = Number(chip.dataset.bytes);
    syncBytesUi();
    run({ bytes: state.bytes });
  });
  dom.bytes.addEventListener('input', () => {
    const b = readBytes(dom.bytes.value);
    if (b == null) return;
    state.bytes = b;
    for (const chip of dom.presets.querySelectorAll('.chip')) {
      chip.classList.toggle('is-active', Number(chip.dataset.bytes) === b);
    }
    dom.hint.textContent = `= ${fmtBytes(b)} · ${b.toLocaleString('en-US')} B`;
    debouncedRun(180);
  });
  dom.bytes.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') run(); });
  dom.contend.addEventListener('change', () => run());
  dom.pageable.addEventListener('change', () => run());
  dom.run.addEventListener('click', () => run());

  syncBytesUi();
  setContend(1000);
  renderSpotlights();
  renderContention();
  renderLaws();

  return {
    run,
    swap,
    /** Programmatic entry (Atlas tab etc.): runs + highlights + returns the result. */
    applyExternal(opts) {
      return run({
        src: opts.src, dst: opts.dst, bytes: opts.bytes,
        flags: opts.flags ?? 0, contendMilli: opts.contendMilli ?? 1000
      });
    },
    getResult: () => state.last,
    getState: () => ({ ...state })
  };
}
