// proof.js — Math / Proof tab: hb_verify, occupancy calculator, derivations, cycle↔ns
import { el, clear, esc, fmt, sig, fmtUs, fmtUsNum, fmtGbs, fmtBytes, debounce } from './util.js';

function section(kicker, title, note, gridCls, ...children) {
  const sec = el('div', { class: 'section' });
  const head = el('div', { class: 'section-head' });
  const left = el('div');
  left.appendChild(el('div', { class: 'kicker' }, kicker));
  left.appendChild(el('h2', null, title));
  head.appendChild(left);
  if (note) head.appendChild(el('div', { class: 'sec-note' }, note));
  sec.appendChild(head);
  const grid = el('div', { class: `grid ${gridCls}` });
  for (const ch of children.flat()) if (ch) grid.appendChild(ch);
  sec.appendChild(grid);
  return sec;
}

function fcard(title, body, note) {
  const c = el('div', { class: 'formula-card' });
  c.appendChild(el('div', { class: 'fc-title' }, title));
  c.appendChild(el('div', { class: 'fc-body' }, body));
  if (note) c.appendChild(el('div', { class: 'fc-note', html: note }));
  return c;
}

export function createProof({ api, model, initialVerify, initialVerifyUs, onVerify }) {
  const root = document.getElementById('proof-root');
  clear(root);
  const mc = model.measured_compute;
  const lim = model.limits;
  const dev = model.device;
  const nsPerCycle = 1000 / mc.eff_clk_mhz;
  const presetsBytes = [64, 4096, 1048576, 16777216];
  const ridge = mc.dp4a_gops / model.cliffs.vram_bw_gbs;

  const state = { verify: initialVerify, verifyUs: initialVerifyUs, lastOcc: null };

  // =====================================================================
  // 1. hb_verify
  // =====================================================================
  const verifyWrap = el('div');
  const verifyCard = el('div', { class: 'card' });
  const vHead = el('div', { class: 'card-head' });
  const vLeft = el('div');
  vLeft.appendChild(el('div', { class: 'card-title' }, 'Live self-test · hb_verify()'));
  vLeft.appendChild(el('div', { class: 'card-sub' }, 'recomputes all 4 reference regimes with hb_route and diffs against the embedded all_pairs_atlas'));
  vHead.appendChild(vLeft);
  const vBtn = el('button', { class: 'btn btn-primary', id: 'verify-rerun', type: 'button' }, 'Re-run hb_verify()');
  const vTag = el('div', { class: 'card-tag' }, '');
  vHead.appendChild(vTag);
  verifyCard.appendChild(vHead);
  verifyCard.appendChild(verifyWrap);
  verifyCard.appendChild(vBtn);
  function renderVerify() {
    const v = state.verify;
    clear(verifyWrap);
    vTag.textContent = state.verifyUs != null ? `wasm call ${fmt(state.verifyUs, 1)} µs` : 'hb_verify';
    if (!v || v.ok === false) {
      verifyWrap.appendChild(el('div', { class: 'route-error' }, `hb_verify failed: ${esc(v?.error || 'no reply')}`));
      return;
    }
    const good = v.mismatches === 0;
    const hero = el('div', { class: 'verify-hero' });
    hero.appendChild(el('div', { class: `verify-big ${good ? '' : 'bad'}` }, `${v.matched}`, el('small', null, ` / ${v.reference_cells} cells matched`)));
    const stats = el('div', { class: 'stat-row', style: 'flex:1;min-width:320px' });
    const stat = (k, val, cls = '') => {
      const b = el('div', { class: `stat ${cls}` });
      b.appendChild(el('div', { class: 'k' }, k));
      b.appendChild(el('div', { class: 'v' }, val));
      return b;
    };
    stats.appendChild(stat('mismatches', `${v.mismatches} cost · ${v.hop_mismatches} hops`, good ? 'green' : 'rose'));
    stats.appendChild(stat('max |Δ|', `${sig(v.max_abs_err_us, 3)} µs`, 'cyan'));
    stats.appendChild(stat('tolerance', `${v.tol_us} µs`, 'amber'));
    stats.appendChild(stat('regimes', `${v.regimes} · ${v.total_cells} total cells`, ''));
    hero.appendChild(stats);
    verifyWrap.appendChild(hero);
    const rows = v.per_regime.map((r) => `
      <tr>
        <td class="mono">${esc(r.label)}</td>
        <td class="num">${r.bytes.toLocaleString('en-US')}</td>
        <td class="num">${r.reference_cells}</td>
        <td class="num">${r.matched}</td>
        <td class="num">${r.mismatches}</td>
        <td class="num">${r.hop_mismatches}</td>
        <td class="num">${sig(r.max_abs_err_us, 3)}</td>
        <td><span class="badge ${r.ok ? 'ok' : 'bad'}">${r.ok ? 'ok' : 'FAIL'}</span></td>
      </tr>`).join('');
    verifyWrap.appendChild(el('div', { class: 'tbl-wrap', style: 'margin-top:10px' }, el('div', {
      html: `<table class="tbl"><thead><tr><th>regime</th><th class="num">bytes</th><th class="num">reference cells</th><th class="num">matched</th><th class="num">mismatches</th><th class="num">hop mism.</th><th class="num">max |Δ| µs</th><th>status</th></tr></thead><tbody>${rows}</tbody></table>`
    })));
    verifyWrap.appendChild(el('div', { class: 'match-note' },
      `hb_route reproduces ${v.matched} of ${v.reference_cells} non-null stored reference cells (flags = 0) within ±${v.tol_us} µs and with identical hop counts. ` +
      `Worst absolute error across all regimes: ${sig(v.max_abs_err_us, 3)} µs.`));
  }
  renderVerify();
  vBtn.addEventListener('click', () => {
    const t0 = performance.now();
    const { res, us } = api.verify();
    state.verify = res;
    state.verifyUs = us;
    renderVerify();
    onVerify?.(res, us);
    vBtn.textContent = res && res.ok ? `Re-run hb_verify() ✓ ${fmt(us, 1)} µs` : 'Re-run hb_verify()';
    setTimeout(() => { vBtn.textContent = 'Re-run hb_verify()'; }, 1600);
  });

  // =====================================================================
  // 2. Occupancy calculator
  // =====================================================================
  const occ = el('div', { class: 'card' });
  const occHead = el('div', { class: 'card-head' });
  const ohLeft = el('div');
  ohLeft.appendChild(el('div', { class: 'card-title' }, 'Occupancy calculator · hb_occupancy(regs, warps, smem_blk, smem_sm)'));
  ohLeft.appendChild(el('div', { class: 'card-sub' }, 'Plaquette maths from hw_ir.md EQ — every result comes from the wasm call'));
  occHead.appendChild(ohLeft);
  occHead.appendChild(el('div', { class: 'card-tag' }, `sm_75 · ${lim.max_warps_sm} warps · ${lim.max_blocks_sm} blocks · ${lim.max_regs_sm.toLocaleString('en-US')} regs / SM`));
  occ.appendChild(occHead);

  const form = el('div', { class: 'form-grid' });
  const fields = [
    { id: 'occ-regs', label: 'Regs / thread (R)', value: 24, min: 0, max: 255, hint: 'granule 256 / warp' },
    { id: 'occ-warps', label: 'Warps / block (W)', value: 4, min: 0, max: lim.max_warps_sm, hint: 'alloc granule 4' },
    { id: 'occ-smem-blk', label: 'Shared mem / block (B)', value: 0, min: 0, max: lim.smem_max_kib_blk_default * 1024, hint: 'bytes · default 0' },
    { id: 'occ-smem-sm', label: 'Shared mem / SM', value: lim.smem_max_kib_blk_default * 1024, min: 0, max: lim.smem_l1_unified_kib_sm * 1024, hint: `bytes · up to ${lim.smem_l1_unified_kib_sm} KiB` }
  ];
  for (const f of fields) {
    const fw = el('div', { class: 'field' });
    fw.appendChild(el('label', { for: f.id }, f.label));
    fw.appendChild(el('input', { class: 'input', id: f.id, type: 'number', min: f.min, max: f.max, step: 1, value: f.value }));
    fw.appendChild(el('div', { class: 'hint', style: 'font-family:var(--mono);font-size:10.5px;color:var(--text-mute)' }, f.hint));
    form.appendChild(fw);
  }
  occ.appendChild(form);

  const presetRow = el('div', { class: 'preset-row' });
  const occPresets = [
    { label: '24 regs · 4 warps · no smem', regs: 24, warps: 4, smemBlk: 0, smemSm: lim.smem_max_kib_blk_default * 1024 },
    { label: '32 regs · 8 warps · no smem', regs: 32, warps: 8, smemBlk: 0, smemSm: lim.smem_max_kib_blk_default * 1024 },
    { label: '64 regs · 8 warps · 16 KiB/blk', regs: 64, warps: 8, smemBlk: 16384, smemSm: lim.smem_max_kib_blk_default * 1024 },
    { label: '64 regs · 4 warps · 48 KiB/blk', regs: 64, warps: 4, smemBlk: lim.smem_max_kib_blk_default * 1024, smemSm: lim.smem_max_kib_blk_default * 1024 },
    { label: 'cliff: regs = 0 → 0 blocks', regs: 0, warps: 4, smemBlk: 0, smemSm: lim.smem_max_kib_blk_default * 1024 }
  ];
  for (const p of occPresets) {
    presetRow.appendChild(el('button', {
      class: 'chip', type: 'button', onclick: () => {
        setOccInputs(p.regs, p.warps, p.smemBlk, p.smemSm);
      }
    }, p.label));
  }
  occ.appendChild(presetRow);

  const occOut = el('div');
  occ.appendChild(occOut);

  const occInput = (id) => occ.querySelector(`#${id}`);

  function setOccInputs(regs, warps, smemBlk, smemSm) {
    occInput('occ-regs').value = String(regs);
    occInput('occ-warps').value = String(warps);
    occInput('occ-smem-blk').value = String(smemBlk);
    occInput('occ-smem-sm').value = String(smemSm);
    runOcc();
  }

  function readU32(id) {
    const v = Number(occInput(id).value);
    if (!Number.isFinite(v) || v < 0) return 0;
    return Math.min(0xffffffff, Math.floor(v));
  }

  function runOcc() {
    const regs = readU32('occ-regs'), warps = readU32('occ-warps');
    const smemBlk = readU32('occ-smem-blk'), smemSm = readU32('occ-smem-sm');
    const { res, us } = api.occupancy(regs, warps, smemBlk, smemSm);
    state.lastOcc = res;
    renderOcc(res, us, { regs, warps, smemBlk, smemSm });
  }

  function renderOcc(r, us, inp) {
    clear(occOut);
    if (!r || r.ok === false) {
      occOut.appendChild(el('div', { class: 'route-error', style: 'margin-top:12px' }, `hb_occupancy failed: ${esc(r?.error || 'no reply')}`));
      return;
    }
    const zero = r.blk_sm === 0;
    const out = el('div', { class: 'calc-out' });
    const stat = (k, v, unit, cls, s) => {
      const b = el('div', { class: `stat ${cls || ''}` });
      b.appendChild(el('div', { class: 'k' }, k));
      b.appendChild(el('div', { class: 'v', html: `${v}${unit ? ` <small>${unit}</small>` : ''}` }));
      if (s) b.appendChild(el('div', { class: 's' }, s));
      return b;
    };
    out.appendChild(stat('Rw · regs / warp', r.Rw.toLocaleString('en-US'), 'regs', 'cyan', `ceil(32·${inp.regs}/${lim.reg_alloc_gran_warp})·${lim.reg_alloc_gran_warp}`));
    out.appendChild(stat('Wa · warps / block', r.Wa, 'warps', 'cyan', `ceil(${inp.warps}/${lim.warp_alloc_gran_blk})·${lim.warp_alloc_gran_blk}`));
    out.appendChild(stat('blocks / SM', r.blk_sm, zero ? 'BLOCKED' : `of ${lim.max_blocks_sm}`, zero ? 'rose' : 'green', `min(blocks, warps, regs, smem)`));
    out.appendChild(stat('warps / SM', r.warps_sm, `of ${lim.max_warps_sm}`, 'amber', `blk_sm · Wa = ${r.blk_sm} · ${r.Wa}`));
    out.appendChild(stat('threads / SM', r.threads_sm.toLocaleString('en-US'), `of ${lim.max_threads_sm}`, 'amber', `warps_sm · 32`));
    out.appendChild(stat('occupancy', fmt(r.occupancy_pct, 2), '%', r.occupancy_pct >= 75 ? 'green' : r.occupancy_pct >= 40 ? 'amber' : 'rose', `100 · warps_sm / ${lim.max_warps_sm}`));
    out.appendChild(stat('by blocks cap', r.by_blocks, 'blocks', '', `min(${lim.max_blocks_sm}, …)`));
    out.appendChild(stat('by warps cap', r.by_warps, 'blocks', '', `${lim.max_warps_sm} // Wa(${r.Wa})`));
    occOut.appendChild(out);

    const meter = el('div', { class: 'occ-meter', title: `occupancy ${fmt(r.occupancy_pct, 2)} %` });
    meter.appendChild(el('i', { style: `width:${Math.max(0, Math.min(100, r.occupancy_pct)).toFixed(2)}%` }));
    occOut.appendChild(meter);

    const smemCap = inp.smemBlk > 0 ? r.by_smem : lim.max_blocks_sm;
    const smemTxt = inp.smemBlk > 0
      ? `smemSM // smemBlk = ${inp.smemSm} // ${inp.smemBlk} = ${r.by_smem}`
      : `smemBlk = 0 → no smem limit (use block cap ${lim.max_blocks_sm})`;
    const regDen = r.Wa * r.Rw;
    const regTxt = regDen > 0 ? `${lim.max_regs_sm} // (${r.Wa} · ${r.Rw}) = ${Math.floor(lim.max_regs_sm / regDen)}` : 'division by zero → 0';
    const warpTxt = r.Wa > 0 ? `${lim.max_warps_sm} // ${r.Wa} = ${Math.floor(lim.max_warps_sm / r.Wa)}` : 'division by zero → 0';
    const eq = el('div', { class: 'formula calc-eq' });
    eq.textContent = [
      `inputs   R = ${inp.regs} regs/thread · W = ${inp.warps} warps/block · smem_blk = ${inp.smemBlk} B · smem_sm = ${inp.smemSm} B`,
      `Rw       = ceil(32·R / ${lim.reg_alloc_gran_warp}) · ${lim.reg_alloc_gran_warp} = ceil(${32 * inp.regs} / ${lim.reg_alloc_gran_warp}) · ${lim.reg_alloc_gran_warp} = ${r.Rw} regs/warp`,
      `Wa       = ceil(W / ${lim.warp_alloc_gran_blk}) · ${lim.warp_alloc_gran_blk} = ceil(${inp.warps} / ${lim.warp_alloc_gran_blk}) · ${lim.warp_alloc_gran_blk} = ${r.Wa} warps/block`,
      `by_blocks= ${lim.max_blocks_sm}`,
      `by_warps = ${warpTxt} → ${r.by_warps}`,
      `by_regs  = ${regTxt} → ${r.by_regs}`,
      `by_smem  = ${smemTxt} → ${r.by_smem}`,
      `blk_sm   = min(${r.by_blocks}, ${r.by_warps}, ${r.by_regs}, ${smemCap}) = ${r.blk_sm}`,
      `warps_sm = blk_sm · Wa = ${r.blk_sm} · ${r.Wa} = ${r.warps_sm}`,
      `threads  = warps_sm · 32 = ${r.threads_sm}`,
      `occupancy= 100 · ${r.warps_sm} / ${lim.max_warps_sm} = ${fmt(r.occupancy_pct, 2)} %`
    ].join('\n');
    occOut.appendChild(eq);
    occOut.appendChild(el('div', { class: 'match-note' },
      zero
        ? `blk_sm = 0 → zero occupancy. Guard condition: regs == 0, warps == 0, or smem_blk > smem_sm. hb_occupancy still returns ok:true with zeroed placement.`
        : `hb_occupancy call took ${us != null ? fmt(us, 3) : '—'} µs. Limiting resource: ${minName([['blocks', r.by_blocks], ['warps', r.by_warps], ['regs', r.by_regs], ['smem', smemCap]])}.`));
  }

  function minName(pairs) {
    let best = pairs[0];
    for (const p of pairs) if (p[1] < best[1]) best = p;
    return best[0];
  }

  const occDebounced = debounce(runOcc, 90);
  ['occ-regs', 'occ-warps', 'occ-smem-blk', 'occ-smem-sm'].forEach((id) => {
    const inp = occInput(id);
    inp.addEventListener('input', occDebounced);
    inp.addEventListener('change', runOcc);
  });

  // =====================================================================
  // 3. Cycle ↔ ns converter
  // =====================================================================
  const convCard = el('div', { class: 'card' });
  const cHead = el('div', { class: 'card-head' });
  const chL = el('div');
  chL.appendChild(el('div', { class: 'card-title' }, 'Cycle ↔ nanosecond converter'));
  chL.appendChild(el('div', { class: 'card-sub' }, `uses measured_compute.eff_clk_mhz = ${fmt(mc.eff_clk_mhz, 1)} MHz → 1 cycle = ${fmt(nsPerCycle, 4)} ns`));
  cHead.appendChild(chL);
  cHead.appendChild(el('div', { class: 'card-tag' }, `1 / ${fmt(mc.eff_clk_mhz, 1)} MHz`));
  convCard.appendChild(cHead);

  const convGrid = el('div', { class: 'conv-grid' });
  const fCyc = el('div', { class: 'field' });
  fCyc.appendChild(el('label', { for: 'conv-cycles' }, 'cycles'));
  const iCyc = el('input', { class: 'input', id: 'conv-cycles', type: 'number', step: 'any', min: 0, value: fmt(mc.serial_lat.fma_f32.cycles, 2) });
  fCyc.appendChild(iCyc);
  const fNs = el('div', { class: 'field' });
  fNs.appendChild(el('label', { for: 'conv-ns' }, 'nanoseconds'));
  const iNs = el('input', { class: 'input', id: 'conv-ns', type: 'number', step: 'any', min: 0, value: fmt(mc.serial_lat.fma_f32.ns, 2) });
  fNs.appendChild(iNs);
  convGrid.appendChild(fCyc);
  convGrid.appendChild(el('div', { class: 'conv-mid' }, '⇄'));
  convGrid.appendChild(fNs);
  convCard.appendChild(convGrid);
  const convEq = el('div', { class: 'formula', style: 'margin-top:10px' });
  convCard.appendChild(convEq);
  let convFrom = 'cycles';
  function renderConv(badge) {
    const cyc = Number(iCyc.value), ns = Number(iNs.value);
    convEq.textContent = [
      `ns  = cycles · 1000 / clk_mhz = ${fmt(cyc, 4)} · 1000 / ${fmt(mc.eff_clk_mhz, 1)} = ${fmt(cyc * nsPerCycle, 4)} ns`,
      `cyc = ns · clk_mhz / 1000   = ${fmt(ns, 4)} · ${fmt(mc.eff_clk_mhz, 1)} / 1000 = ${fmt(ns / nsPerCycle, 4)} cycles`,
      `reference: ${fmt(mc.eff_clk_mhz, 1)} MHz = ${fmt(mc.eff_clk_mhz / 1000, 4)} GHz · period ${fmt(nsPerCycle, 4)} ns${badge ? ` · ${badge}` : ''}`
    ].join('\n');
  }
  iCyc.addEventListener('input', () => {
    convFrom = 'cycles';
    const c = Number(iCyc.value);
    if (Number.isFinite(c)) iNs.value = String(Number((c * nsPerCycle).toFixed(4)));
    renderConv('edited cycles');
  });
  iNs.addEventListener('input', () => {
    convFrom = 'ns';
    const n = Number(iNs.value);
    if (Number.isFinite(n)) iCyc.value = String(Number((n / nsPerCycle).toFixed(4)));
    renderConv('edited ns');
  });
  const convPresets = el('div', { class: 'preset-row' });
  Object.entries(mc.serial_lat).forEach(([k, v]) => {
    convPresets.appendChild(el('button', {
      class: 'chip', type: 'button', title: `${fmt(v.cycles, 2)} cyc = ${fmt(v.ns, 2)} ns`,
      onclick: () => { iCyc.value = String(Number(v.cycles.toFixed(2))); iNs.value = String(Number(v.ns.toFixed(2))); renderConv(`preset ${k}`); }
    }, `${k} · ${fmt(v.cycles, 1)} cyc`));
  });
  convPresets.appendChild(el('button', {
    class: 'chip', type: 'button', onclick: () => { iCyc.value = '100'; iNs.value = String(Number((100 * nsPerCycle).toFixed(4))); renderConv('preset 100 cyc'); }
  }, '100 cycles'));
  convCard.appendChild(convPresets);
  renderConv();

  // =====================================================================
  // 4. Contention multipliers + ceiling costs
  // =====================================================================
  const contCard = el('div', { class: 'card' });
  const ctHead = el('div', { class: 'card-head' });
  const ctL = el('div');
  ctL.appendChild(el('div', { class: 'card-title' }, 'Contention multipliers & launch ceilings'));
  ctL.appendChild(el('div', { class: 'card-sub' }, 'applied to the solo route cost: total = solo × contend_milli / 1000'));
  ctHead.appendChild(ctL);
  contCard.appendChild(ctHead);
  const ctRows = model.contention_matrix.map((c) => `
    <tr>
      <td class="mono" style="font-size:11.5px">${esc(c.path_a)}</td>
      <td class="mono" style="font-size:11.5px">${esc(c.path_b)}</td>
      <td class="num">${fmt(c.solo_us, 1)}</td>
      <td class="num">${fmt(c.concurrent_us, 1)}</td>
      <td class="num" style="color:${c.slowdown_x < 1 ? 'var(--green)' : 'var(--amber)'};font-weight:700">${fmt(c.slowdown_x, 3)}× <span class="muted">(${Math.round(c.slowdown_x * 1000)} ‰)</span></td>
    </tr>`).join('');
  contCard.appendChild(el('div', { class: 'tbl-wrap', html: `<table class="tbl"><thead><tr><th>path A</th><th>path B</th><th class="num">solo µs</th><th class="num">concurrent µs</th><th class="num">multiplier</th></tr></thead><tbody>${ctRows}</tbody></table>` }));
  const ceils = el('div', { class: 'stat-row', style: 'margin-top:12px' });
  const pcieRaw = model.raw_sweeps.gpu.pcie;
  [
    ['GPU launch gap', mc.launch_us, 'µs', 'cyan', 'event-to-event gap'],
    ['WDDM sync launch', mc.wddm_sync_launch_us, 'µs', 'amber', 'driver round-trip'],
    ['pinned alloc (one-time)', pcieRaw.pin_alloc_us, 'µs', 'rose', 'cudaHostAlloc / register'],
    ['async overlap', fmt(pcieRaw.async_overlap.speedup, 3), '×', 'green', `serial ${fmt(pcieRaw.async_overlap.serial_us, 0)} → parallel ${fmt(pcieRaw.async_overlap.parallel_us, 0)} µs`],
    ['WDDM usable VRAM', `${fmt(dev.vram_free_wddm_mib, 1)} / ${dev.vram_total_mib}`, 'MiB', '', `driver guard ${model.safety_envelope.min_free_vram_mib} MiB`]
  ].forEach(([k, v, u, cls, s]) => {
    const b = el('div', { class: `stat ${cls}` });
    b.appendChild(el('div', { class: 'k' }, k));
    b.appendChild(el('div', { class: 'v', html: `${v} <small>${u}</small>` }));
    b.appendChild(el('div', { class: 's' }, s));
    ceils.appendChild(b);
  });
  contCard.appendChild(ceils);

  // =====================================================================
  // 5. Formula derivations
  // =====================================================================
  const formulas = el('div', { class: 'formula-list' });
  const h2d = model.edges.find((e) => e.mode === 'h2d_pin');
  const exB = 16777216;
  const exBw = h2d ? exB / (h2d.bw_gbs * 1000) : 0;
  const exFixed = h2d ? Math.max(h2d.fixed_us ?? 0, (h2d.lat_ns ?? 0) / 1000) : 0;
  formulas.appendChild(fcard('1 · Edge cost function',
    `overhead_us = max(fixed_us, lat_ns / 1000)          (missing = 0)\nbw_term_us  = bw_gbs != null ? bytes / (bw_gbs · 1000) : 0\ncost_e(B)   = overhead_us + bw_term_us\n\nflat latency edge (no bw_gbs):   cost_e = overhead_us\nbandwidth edge (no fixed/lat):   cost_e = B / (bw_gbs · 1000)`,
    h2d ? `Example: ${h2d.src} → ${h2d.dst} ${h2d.mode} at 16 MiB: ${fmtUsNum(exFixed)} + 16 777 216 / (${fmtGbs(h2d.bw_gbs)} · 1000) = ${fmtUsNum(exFixed)} + ${fmt(exBw, 4)} = ${fmtUsNum(exFixed + exBw)} µs.` : ''));
  formulas.appendChild(fcard('2 · Route total & contention',
    `solo_us   = Σ cost_e(B) over the min-cost path   (ties → fewer hops)\ntotal_us  = solo_us · contend_milli / 1000\neff_gbs   = bytes / (solo_us · 1000)             (0 when solo = 0)\nsrc == dst → solo = 0, hops = 0, path = [src]`,
    `Contention factors measured: ${model.contention_matrix.map((c) => `${fmt(c.slowdown_x, 3)}×`).join(' · ')}. ` +
      `The 0.788× factor is an async overlap win, not a slowdown.`));
  formulas.appendChild(fcard('3 · Stored-atlas reference & Δ',
    `atlas_ref_us   = all_pairs_atlas[regime].cost_us[src][dst]\n                 when bytes ∈ {${presetsBytes.join(', ')}} AND flags == 0\n               else null\natlas_delta_us = solo_us − atlas_ref_us\nmatch ⇔ |Δ| ≤ 0.0002 µs   (reference rounded to 4 decimals)`,
    `${state.verify ? `Current hb_verify: ${state.verify.matched}/${state.verify.reference_cells} cells matched, max |Δ| ${sig(state.verify.max_abs_err_us, 3)} µs.` : ''} ` +
      `With flags = 1 the solver may pick h2d_pg / d2h_pg, so no stored reference applies.`));
  formulas.appendChild(fcard('4 · Occupancy (Plaquette EQ)',
    `Rw    = ceil(32 · R / ${lim.reg_alloc_gran_warp}) · ${lim.reg_alloc_gran_warp}\nWa    = ceil(W / ${lim.warp_alloc_gran_blk}) · ${lim.warp_alloc_gran_blk}\nblkSM = min(${lim.max_blocks_sm}, ${lim.max_warps_sm} // Wa, ${lim.max_regs_sm} // (Wa · Rw), smemSM // smemBlk)\nwarps_sm    = blkSM · Wa\nthreads_sm  = warps_sm · 32\noccupancy_% = 100 · warps_sm / ${lim.max_warps_sm}`,
    `Guard: R = 0 or W = 0 or smemSM < smemBlk → blkSM = 0 (ok stays true). The block cap is ${lim.max_blocks_sm}, warp cap ${lim.max_warps_sm}, register file ${lim.max_regs_sm.toLocaleString('en-US')} regs = ${lim.reg_file_kib_sm} KiB per SM.`));
  formulas.appendChild(fcard('5 · Roofline & GEMV bound',
    `ridge = peak_DP4A_GOP/s / measured_VRAM_BW\n      = ${fmt(mc.dp4a_gops, 0)} / ${fmt(model.cliffs.vram_bw_gbs, 2)} GB/s\n      = ${fmt(ridge, 1)} Op/B   (model cliffs value: ${model.cliffs.dp4a_ridge_op_per_b})\nGEMV arithmetic intensity ≈ 2 · MACs / bytes ≈ 2 Op/B  ≪  ridge`,
    `Any kernel below ${fmt(ridge, 0)} Op/B is DRAM-bandwidth-bound on this laptop: the roofline ridge is ${fmt(mc.dp4a_gops, 0)} GOPS ÷ ${fmt(model.cliffs.vram_bw_gbs, 2)} GB/s = ${fmt(ridge, 1)} Op/B, and GEMV sits at ≈ 2 Op/B — roughly ${fmt(ridge / 2, 0)}× below the ridge, so DP4A ALU headroom (${fmt(mc.dp4a_gops / mc.fp32_gflops, 2)}× FP32) cannot rescue it. ` +
      `Keep the working set inside the ${fmt(dev.l2_mib, 1)} MiB L2 (${fmt(model.cliffs.l2g_bw_gbs, 0)} GB/s) or fuse ops to raise reuse.`));
  formulas.appendChild(fcard('6 · Cycle ↔ nanosecond',
    `ns_per_cycle = 1000 / eff_clk_mhz = 1000 / ${fmt(mc.eff_clk_mhz, 1)} = ${fmt(nsPerCycle, 4)} ns\nns  = cycles · 1000 / eff_clk_mhz\ncyc = ns · eff_clk_mhz / 1000`,
    `Effective clock ${fmt(mc.eff_clk_mhz, 1)} MHz is derived from measured serial-latency cycles vs ns, not the boost spec. ` +
      `GPU L1 hit ${fmt(model.cliffs.l1g_ns, 1)} ns ≈ ${fmt(model.cliffs.l1g_ns / nsPerCycle, 1)} cyc · L2 ${fmt(model.cliffs.l2g_ns, 1)} ns ≈ ${fmt(model.cliffs.l2g_ns / nsPerCycle, 1)} cyc · VRAM cold miss ${fmt(model.cliffs.vram_ns, 1)} ns ≈ ${fmt(model.cliffs.vram_ns / nsPerCycle, 0)} cyc.`));

  // =====================================================================
  // assemble
  // =====================================================================
  root.appendChild(section('MATH / PROOF', 'Proof against the stored atlas',
    'hb_verify() recomputes 4 regimes × 144 pairs = 576 cells live in wasm, then diffs the stored reference cells', 'grid-1', verifyCard));
  root.appendChild(section('MATH / PROOF · OCCUPANCY', 'Occupancy calculator',
    'Rw · Wa · blkSM straight from hb_occupancy()', 'grid-1', occ));
  root.appendChild(section('MATH / PROOF · CLOCK & CONTENTION', 'Cycle↔ns, contention multipliers & ceilings',
    'eff_clk_mhz + contention_matrix + measured_compute', 'grid-2', convCard, contCard));
  root.appendChild(section('MATH / PROOF · DERIVATIONS', 'Every formula the wasm executes',
    'hw_ir.md EQ + LAWS, with live substitutions', 'grid-2', formulas));

  // first occupancy call
  runOcc();

  return {
    rerunVerify() { vBtn.click(); },
    getVerify: () => state.verify,
    calcOccupancy: () => state.lastOcc
  };
}
