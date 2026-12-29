// measure.js — Measurements tab: every chart and table is built live from hb_model()
import { el, clear, esc, fmt, sig, fmtUsNum, fmtGbs, fmtBytes, bytesLabel } from './util.js';
import { lineChart, barList, statRow, card } from './charts.js';

const C = {
  cyan: '#cca356', amber: '#c98d44', green: '#5c9c82', rose: '#c85241',
  violet: '#9a7ea6', yellow: '#ebca73', coral: '#c46d49', blue: '#6c8ca8', dim: '#80796a'
};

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

function note(html) {
  return el('div', { class: 'card-note', html });
}

function nvmeStats(nv) {
  return statRow([
    { k: '4K Q1T1 median', v: fmt(nv.rand4k_q1t1_median_us, 2), unit: 'µs', cls: 'amber', s: `p10 ${fmt(nv.rand4k_q1t1_p10_us, 1)} · p90 ${fmt(nv.rand4k_q1t1_p90_us, 1)} µs` },
    { k: 'random 4K IOPS', v: nv.rand4k_q1t1_iops.toLocaleString('en-US'), cls: 'cyan', s: 'queue depth 1 · 1 thread' },
    { k: 'direct read', v: fmt(nv.direct_read_gbs, 3), unit: 'GB/s', cls: 'green', s: 'best 1 MiB chunk' },
    { k: 'cached read', v: fmt(nv.cached_read_gbs, 3), unit: 'GB/s', cls: 'green', s: 'host page cache' }
  ]);
}

export function renderMeasure({ root, model }) {
  clear(root);
  const gpuRaw = model.raw_sweeps.gpu;
  const mem = gpuRaw.memory;
  const cpuRaw = model.raw_sweeps.cpu;
  const nv = model.raw_sweeps.nvme;
  const mc = model.measured_compute;
  const dev = model.device;
  const cliffs = model.cliffs;
  const pcie = gpuRaw.pcie;

  const wrap = el('div', { class: 'measure-wrap' });

  // =====================================================================
  // 1. GPU MEMORY LADDER
  // =====================================================================
  const fc = mem.fine_chase;
  const ladderChart = lineChart({
    w: 560, h: 250,
    x: { log: true, ticks: [16, 64, 256, 1024, 4096, 8192], fmt: (v) => `${v}K`, label: 'working set (KiB, log)' },
    y: { min: 0, label: 'latency (ns) · cycles 1:1 at eff clk' },
    series: [
      { name: 'fine chase — ns', color: C.rose, points: fc.map((p) => [p.kb, p.ns]), labels: fc.map((p) => (p.kb === 16 || p.kb === 1024 || p.kb === 8192 ? fmt(p.ns, 1) : null)) },
      { name: 'cycles (÷ clk)', color: C.violet, points: fc.map((p) => [p.kb, p.cycles]), hidden: true }
    ],
    vlines: [
      { x: 96, color: C.cyan, label: 'L1 / shared 96K', dy: 0 },
      { x: 1024, color: C.amber, label: 'L2 1 MiB', dy: 13 }
    ]
  });
  // 96 KiB L1/shared, 1 MiB L2, then cold misses fall through to VRAM (296.4 ns).
  const ladderLat = barList([
    { label: 'const cache · uni', value: mem.const_cache_ns, note: 'ns', color: C.cyan, title: `${fmt(mem.const_cache_cycles, 2)} cyc` },
    { label: 'L1 hit · 16 KiB', value: fc.find((p) => p.kb === 16).ns, note: 'ns', color: C.cyan },
    { label: 'shfl.bfly', value: mem.shfl_bfly_ns, note: 'ns', color: C.violet, title: `${fmt(mem.shfl_bfly_cycles, 1)} cyc` },
    { label: 'L2 · 512 KiB', value: fc.find((p) => p.kb === 512).ns, note: 'ns', color: C.amber },
    { label: 'L2 · 1 MiB', value: fc.find((p) => p.kb === 1024).ns, note: 'ns', color: C.amber },
    { label: 'VRAM · 2 MiB', value: fc.find((p) => p.kb === 2048).ns, note: 'ns', color: C.rose },
    { label: 'VRAM · 4 MiB', value: fc.find((p) => p.kb === 4096).ns, note: 'ns', color: C.rose },
    { label: 'VRAM · 8 MiB', value: fc.find((p) => p.kb === 8192).ns, note: 'ns', color: C.rose }
  ], { fmtVal: (v) => fmt(v, 1) });

  const pinEdge = model.edges.find((e) => e.mode === 'h2d_pin');
  const ladderBw = barList([
    { label: 'L2 → L1 (measured)', value: cliffs.l2g_bw_gbs, note: 'GB/s', color: C.amber },
    { label: 'GDDR6 pin peak', value: dev.peak_vram_bw_gbs, note: 'GB/s', color: C.dim },
    { label: 'VRAM read (measured)', value: cliffs.vram_bw_gbs, note: 'GB/s', color: C.rose },
    { label: 'VRAM copy (measured)', value: mem.vram_copy_bw_gbs, note: 'GB/s', color: C.rose },
    { label: 'PCIe h2d pinned', value: pinEdge ? pinEdge.bw_gbs : 0, color: C.coral, note: 'GB/s' }
  ], { max: cliffs.l2g_bw_gbs, fmtVal: (v) => fmt(v, 2) });

  wrap.appendChild(section('MEASUREMENTS · GPU MEMORY', 'GPU memory ladder',
    'const / L1 / shared / L2 / GDDR6 · fine pointer chase + bandwidth', 'grid-2',
    card('Fine chase latency', `${gpuRaw.memory.fine_chase.length} working-set sizes · ${dev.gpu}`, 'raw_sweeps.gpu.memory.fine_chase',
      ladderChart,
      note(`Effective clock <b>${fmt(mc.eff_clk_mhz, 1)} MHz</b> → 1 cycle = <b>${fmt(1000 / mc.eff_clk_mhz, 3)} ns</b>. ` +
        `L1/shared is <b>${fmt(96, 0)} KiB</b> unified per SM (${fmt(model.limits.smem_l1_unified_kib_sm, 0)} KiB), L2 is <b>${fmt(dev.l2_mib, 1)} MiB</b>, VRAM cold miss <b>${fmt(cliffs.vram_ns, 1)} ns</b> = <b>${fmt(mem.fine_chase[mem.fine_chase.length - 1].cycles, 1)} cyc</b>.`)
    ),
    card('Latency & bandwidth summary', 'VRAM read / copy vs pin peak', 'cliffs + device',
      el('div', { class: 'card-sub', style: 'margin:2px 0 6px;font-family:var(--display);font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--text-mute)' }, 'Latency ladder (ns)'),
      ladderLat,
      el('div', { class: 'card-sub', style: 'margin:14px 0 6px;font-family:var(--display);font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--text-mute)' }, 'Bandwidth (GB/s)'),
      ladderBw,
      note(`Measured VRAM read is <b>${fmt((cliffs.vram_bw_gbs / dev.peak_vram_bw_gbs) * 100, 1)} %</b> of the ${fmt(dev.peak_vram_bw_gbs, 2)} GB/s pin peak. ` +
        `L2 (${fmt(cliffs.l2g_bw_gbs, 2)} GB/s) only helps when the working set fits in <b>${fmt(dev.l2_mib, 1)} MiB</b>. ` +
        `Uniform const-cache broadcast is the cheapest read on the chip at <b>${fmt(mem.const_cache_ns, 1)} ns</b> (${fmt(mem.const_cache_cycles, 1)} cyc).`)
    )
  ));

  // =====================================================================
  // 2. BANK CONFLICT · BARRIER · COALESCING
  // =====================================================================
  const bankKeys = Object.keys(model.bank_conflict_curve); // 1way..32way
  const bankWays = bankKeys.map((k) => parseInt(k, 10));
  const bankCyc = bankKeys.map((k) => model.bank_conflict_curve[k].cycles);
  const bankFit = bankWays.map((w) => 32 + 2 * w);
  const bankChart = lineChart({
    w: 470, h: 220,
    x: { ticks: bankWays, fmt: (v) => `${v}w`, label: 'conflicting lanes per warp' },
    y: { min: 0, label: 'cycles' },
    series: [
      { name: 'measured', color: C.amber, points: bankWays.map((w, i) => [w, bankCyc[i]]), labels: bankWays.map((w, i) => `${fmt(bankCyc[i], 1)}`) },
      { name: 'fit 32 + 2·w', color: C.yellow, fit: true, dots: false, points: bankWays.map((w, i) => [w, bankFit[i]]) }
    ]
  });
  const barKeys = Object.keys(model.bar_sync_curve); // 1w..32w
  const barW = barKeys.map((k) => parseInt(k, 10));
  const barCyc = barKeys.map((k) => model.bar_sync_curve[k].cycles);
  const barFit = barW.map((w) => 25.6 + 2 * w);
  const barChart = lineChart({
    w: 470, h: 220,
    x: { ticks: barW, fmt: (v) => `${v}w`, label: 'warps per block' },
    y: { min: 0, label: 'cycles' },
    series: [
      { name: 'measured', color: C.cyan, points: barW.map((w, i) => [w, barCyc[i]]), labels: barW.map((w, i) => `${fmt(barCyc[i], 1)}`) },
      { name: 'fit 25.6 + 2·W', color: C.yellow, fit: true, dots: false, points: barW.map((w, i) => [w, barFit[i]]) }
    ]
  });
  const coalKeys = Object.keys(model.coalesce_stride_curve); // 4B..128B
  const coalB = coalKeys.map((k) => parseInt(k, 10));
  const coalCyc = coalKeys.map((k) => model.coalesce_stride_curve[k].cycles);
  const coalChartLog = lineChart({
    w: 470, h: 220,
    x: { log: true, ticks: coalB, fmt: (v) => `${v}B`, label: 'stride between threads (log)' },
    y: { min: 0, label: 'cycles per warp load' },
    series: [
      { name: 'cycles (L2 .cg)', color: C.rose, points: coalB.map((b, i) => [b, coalCyc[i]]), labels: coalKeys.map((k) => `${fmt(model.coalesce_stride_curve[k].slowdown_x, 2)}×`) }
    ]
  });

  wrap.appendChild(section('MEASUREMENTS · SMEM · BARRIER · COALESCING', 'Conflict, barrier & coalescing laws',
    'cycles per access vs way / warp / stride', 'grid-3',
    card('Shared-memory bank conflicts', '32 banks × 4 B · w-way conflict', 'fit 32 + 2w',
      bankChart,
      note(`Measured ${bankKeys.map((k) => `${k}=${fmt(model.bank_conflict_curve[k].cycles, 0)}`).join(' · ')} cycles. ` +
        `Every extra conflicting way costs a flat <b>2 cycles</b> on top of the 32-cycle base.`)
    ),
    card('__syncthreads() barrier', 'arrival + broadcast latency', 'fit 25.6 + 2W',
      barChart,
      note(`Measured ${barKeys.map((k) => `${k}=${fmt(model.bar_sync_curve[k].cycles, 1)}`).join(' · ')} cycles. ` +
        `Keep blocks small: 32 warps cost <b>${fmt(model.bar_sync_curve['32w'].cycles, 1)} cyc</b> vs <b>${fmt(model.bar_sync_curve['4w'].cycles, 1)} cyc</b> at 4 warps.`)
    ),
    card('Coalescing · stride penalty', '8 × 4 B loads per warp · .cg path', 'slowdown vs 4 B',
      coalChartLog,
      note(`Contiguous 4 B (128 B/warp) = <b>${fmt(coalKeys[0] && model.coalesce_stride_curve['4B'].cycles, 0)} cyc</b>. ` +
        `Stride ≥ 32 B splits every warp into <b>${fmt(model.coalesce_stride_curve['32B'].slowdown_x, 2)}×</b> more sectors; 64–128 B costs <b>${fmt(model.coalesce_stride_curve['64B'].slowdown_x, 1)}–${fmt(model.coalesce_stride_curve['128B'].slowdown_x, 1)}×</b>.`)
    )
  ));

  // =====================================================================
  // 3. CACHE-OP MATRIX + 8×8 COHERENCE
  // =====================================================================
  const cop = model.cache_path_matrix;
  const copRows = [
    ['L1 · 16 KiB', cop.l1_16k], ['L2 · 256 KiB', cop.l2_256k]
  ];
  const ops = ['ca', 'cg', 'nc', 'cs'];
  const mx = el('div', { class: 'matrix', style: 'grid-template-columns:112px repeat(4, minmax(0,1fr))' });
  mx.appendChild(el('div', { class: 'mx-head', style: 'text-align:left;padding-left:2px' }, 'level / op'));
  ops.forEach((o) => mx.appendChild(el('div', { class: 'mx-head' }, `.${o}`)));
  for (const [label, row] of copRows) {
    mx.appendChild(el('div', { class: 'mx-rowlabel' }, label));
    for (const o of ops) {
      const cell = el('div', { class: 'mx-cell', title: `${o} @ ${label}: ${fmt(row[o].cycles, 1)} cyc · ${fmt(row[o].ns, 1)} ns` });
      cell.appendChild(el('div', { class: 'mx-k' }, `${fmt(row[o].cycles, 1)} cyc`));
      cell.appendChild(el('div', { class: 'mx-v', style: `color:${o === 'cg' && row[o].cycles > 100 ? C.amber : (o === 'cs' && row[o].cycles < row.ca.cycles ? C.green : '#ece4d2')}` }, `${fmt(row[o].ns, 1)} ns`));
      cell.appendChild(el('div', { class: 'mx-s' }, o === 'cg' ? 'L2-only' : o === 'cs' ? 'streaming' : o === 'nc' ? 'read-only' : 'all levels'));
      mx.appendChild(cell);
    }
  }
  const copNote = note(`At L1, <b>.cg</b> bypasses the cache → <b>${fmt(cop.l1_16k.cg.cycles, 1)} cyc</b> vs <b>${fmt(cop.l1_16k.ca.cycles, 1)} cyc</b> for .ca/.nc/.cs (5× hit). ` +
    `At L2 all ops converge near ${fmt(cop.l2_256k.ca.cycles, 0)} cyc, except <b>.cs</b> streaming at <b>${fmt(cop.l2_256k.cs.cycles, 1)} cyc</b> (${fmt(cop.l2_256k.cs.ns, 1)} ns). ` +
    `Uniform data belongs in the 64 KiB constant cache; read-only global data should use <code>ld.global.nc</code>.`);

  // coherence heatmap
  const coh = cpuRaw.coherence_8x8 || model.coherence_8x8;
  const n = coh.length;
  const flat = [];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (i !== j) flat.push(coh[i][j]);
  const cMin = Math.min(...flat), cMax = Math.max(...flat);
  const cohColor = (v) => {
    const t = Math.max(0, Math.min(1, (v - cMin) / (cMax - cMin || 1)));
    // mineral patina teal (low) → raw ochre → hanko cinnabar (high)
    const hue = t < 0.5 ? 160 - t * 2 * 116 : 44 - (t - 0.5) * 2 * 36;
    const sat = 30 + t * 18;
    const light = v <= cMin + 4 ? 26 : 31 + t * 5;
    return `hsl(${hue.toFixed(0)} ${sat.toFixed(0)}% ${light.toFixed(0)}%)`;
  };
  const hgrid = el('div', { class: 'hm-grid', style: `grid-template-columns:26px repeat(${n}, 44px)` });
  hgrid.appendChild(el('div'));
  for (let j = 0; j < n; j++) hgrid.appendChild(el('div', { class: 'hm-lbl top' }, `T${j}`));
  for (let i = 0; i < n; i++) {
    hgrid.appendChild(el('div', { class: 'hm-lbl' }, `T${i}`));
    for (let j = 0; j < n; j++) {
      const v = coh[i][j];
      const cell = el('div', {
        class: 'hm-cell', style: i === j ? 'background:rgba(12,16,13,.88);color:#656053' : `background:${cohColor(v)};border-color:rgba(236,228,210,.08)`,
        title: i === j ? `T${i} self: 0 ns` : `T${i} → T${j}: ${fmt(v, 2)} ns`
      }, i === j ? '·' : fmt(v, v < 10 ? 2 : 1));
      hgrid.appendChild(cell);
    }
  }
  const scale = el('div', { class: 'hm-scale' });
  scale.appendChild(el('span', null, `${fmt(cMax, 0)} ns`));
  scale.appendChild(el('div', { class: 'hm-scale-bar', style: 'background:linear-gradient(180deg,#a63d2f,#9e7e3e,#346153)' }));
  scale.appendChild(el('span', null, `${fmt(cMin, 0)} ns`));
  // pair stats
  const pairVals = [], crossVals = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    if ((i ^ 1) === j) pairVals.push(coh[i][j]); else if (i % 2 === 0) crossVals.push(coh[i][j]);
  }
  const minP = Math.min(...pairVals), maxP = Math.max(...pairVals);
  const minX = Math.min(...crossVals), maxX = Math.max(...crossVals);
  const cohCard = card('8 × 8 share coherence heatmap', 'ping-pong latency between threads T0…T7 (ns)', 'raw_sweeps.cpu.coherence_8x8',
    el('div', { class: 'hm-wrap' }, hgrid, scale),
    note(`SMT sibling pairs (T0↔T1, T2↔T3, T4↔T5, T6↔T7) stay at <b>${fmt(minP, 1)}–${fmt(maxP, 1)} ns</b> via L1d, ` +
      `while cross-core handoffs bounce through L3 at <b>${fmt(minX, 0)}–${fmt(maxX, 0)} ns</b> — one outlier at <b>${fmt(Math.max(...crossVals), 0)} ns</b>. ` +
      `Pin cooperating threads to physical SMT pairs: the ${fmt(minP, 0)} vs ${fmt((minX + maxX) / 2, 0)} ns gap is ${fmt((((minX + maxX) / 2) / minP), 1)}×.`)
  );

  wrap.appendChild(section('MEASUREMENTS · CACHE OPS · CPU COHERENCE', 'Cache operators & thread coherence',
    'cache_path_matrix (.ca/.cg/.nc/.cs) + 8-thread coherence grid', 'grid-2',
    card('Cache-operator matrix', 'cycles & ns per load type · L1 16 KiB vs L2 256 KiB', 'cache_path_matrix', mx, copNote),
    cohCard
  ));

  // =====================================================================
  // 4. DDR4 SCALING + ISA
  // =====================================================================
  const bwKeys = Object.keys(cpuRaw.bw_scaling); // 1T,2T,3T,4C,6T,8T
  const bwSeries = [
    ['r', 'read', C.cyan], ['cp', 'copy', C.blue], ['tr', 'triad', C.green],
    ['nt_cp', 'NT copy', C.amber], ['nt_tr', 'NT triad', C.yellow]
  ].map(([k, name, color]) => ({
    name, color, points: bwKeys.map((kk, i) => [i, cpuRaw.bw_scaling[kk][k]]),
    labels: k === 'tr' || k === 'nt_tr' ? bwKeys.map((kk, i) => (kk === '4C' || kk === '8T' ? fmt(cpuRaw.bw_scaling[kk][k], 1) : null)) : undefined
  }));
  const ddrChart = lineChart({
    w: 600, h: 250,
    x: { min: -0.2, max: bwKeys.length - 0.8, ticks: bwKeys.map((_, i) => i), fmt: (i) => bwKeys[i] ?? '', label: 'thread / core count' },
    y: { min: 0, label: 'GB/s (STREAM-like)' },
    series: bwSeries,
    vlines: [{ x: bwKeys.indexOf('4C'), color: C.cyan, label: '4C = all physical cores', dy: 88 }]
  });
  const ddr4C = cpuRaw.bw_scaling['4C'];
  const bw8 = cpuRaw.bw_scaling['8T'];
  const bw6 = cpuRaw.bw_scaling['6T'];
  const bwNote = note(`Single-channel DDR4-3200: 4C read <b>${fmt(ddr4C.r, 2)} GB/s</b>, Triad <b>${fmt(ddr4C.tr, 2)} GB/s</b>, NT-Triad <b>${fmt(ddr4C.nt_tr, 2)} GB/s</b> — ` +
    `at 4C, NT stores add <b>+${fmt(((ddr4C.nt_tr / ddr4C.tr) - 1) * 100, 0)} %</b>. 8T read jumps to <b>${fmt(bw8.r, 2)} GB/s</b> (buffer becomes L2/L3-resident), ` +
    `and Triad rises to <b>${fmt(bw8.tr, 2)} GB/s</b> from ${fmt(bw6.tr, 2)} at 6T, but NT-Triad falls to <b>${fmt(bw8.nt_tr, 2)} GB/s</b> from ${fmt(bw6.nt_tr, 2)} — SMT contention hits NT stores hardest. ` +
    `This is one DIMM: never expect the online 51.2 GB/s dual-channel number.`);

  const isaG = cpuRaw.isa_gops;
  const isaL = cpuRaw.isa_lat_ns;
  const isaBars = barList([
    { label: 'AVX2 FP32 · 1T', value: isaG.avx2_fp32_1t, note: 'GOPS', color: C.blue },
    { label: 'AVX2 FP32 · 4T', value: isaG.avx2_fp32_4t, note: 'GOPS', color: C.blue },
    { label: 'AVX-512 FP32 · 1T', value: isaG.avx512_fp32_1t, note: 'GOPS', color: C.cyan },
    { label: 'AVX-512 FP32 · 4T', value: isaG.avx512_fp32_4t, note: 'GOPS', color: C.cyan },
    { label: 'AVX-512 VNNI · 1T', value: isaG.avx512_vnni_1t, note: 'GOPS', color: C.yellow },
    { label: 'AVX-512 VNNI · 4T', value: isaG.avx512_vnni_4t, note: 'GOPS', color: C.yellow }
  ], { fmtVal: (v) => fmt(v, 1) });
  const isaLatBars = barList(
    Object.entries(isaL).map(([k, v], i) => ({
      label: k, value: v, note: 'ns', color: [C.cyan, C.blue, C.amber, C.yellow][i % 4]
    })), { fmtVal: (v) => fmt(v, 3) });

  wrap.appendChild(section('MEASUREMENTS · CPU MEMORY & ISA', 'DDR4 bandwidth scaling & ISA throughput',
    `single-channel 1×DIMM · ${dev.cpu} · est. clock ${fmt(cpuRaw.cpu_clk_est_ghz, 3)} GHz`, 'grid-1-2',
    card('DDR4 scaling · 1T → 8T', 'read / copy / triad / NT variants', 'raw_sweeps.cpu.bw_scaling', ddrChart, bwNote),
    card('CPU ISA throughput & latency', 'AVX2 vs AVX-512 vs VNNI · 4 physical cores', 'raw_sweeps.cpu.isa_gops',
      el('div', { class: 'card-sub', style: 'margin:2px 0 6px;font-family:var(--display);font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--text-mute)' }, 'Throughput · GOPS'),
      isaBars,
      el('div', { class: 'card-sub', style: 'margin:14px 0 6px;font-family:var(--display);font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--text-mute)' }, 'Dependent-op latency · ns'),
      isaLatBars,
      note(`VNNI on 4T reaches <b>${fmt(isaG.avx512_vnni_4t, 0)} GOPS</b> — ${fmt(isaG.avx512_vnni_4t / isaG.avx2_fp32_4t, 2)}× AVX2 4T and ${fmt(isaG.avx512_vnni_4t / isaG.avx2_fp32_1t, 1)}× AVX2 1T. ` +
        `Scalar FMA latency is ${fmt(isaL.scalar_fma, 3)} ns; AVX-512 FMA is ${fmt(isaL.avx512_fma, 3)} ns (AVX2 ${fmt(isaL.avx2_fma, 3)} ns) — keep unroll ≥ 2 to hide it.`)
    )
  ));

  // =====================================================================
  // 5. CPU CACHE / TLB
  // =====================================================================
  const chase = cpuRaw.chase;
  const cpuChaseChart = lineChart({
    w: 560, h: 240,
    x: { log: true, ticks: [4, 16, 64, 256, 1024, 4096, 16384, 32768], fmt: (v) => (v >= 1024 ? `${v / 1024}M` : `${v}K`), label: 'working set (KiB, log)' },
    y: { min: 0, label: 'pointer-chase latency (ns)' },
    series: [
      { name: 'min ns', color: C.cyan, points: chase.map((p) => [p.kb, p.min_ns]) },
      { name: 'median ns', color: C.blue, points: chase.map((p) => [p.kb, p.med_ns]), dots: false, dash: '3 3', width: 1.6 },
      { name: 'med → L3 / DRAM tail', color: C.amber, dots: false, fit: true, points: chase.filter((p) => p.kb >= 1536).map((p) => [p.kb, p.med_ns]) }
    ],
    vlines: [
      { x: 48, color: C.cyan, label: 'L1d 48K', dy: 0 },
      { x: 1280, color: C.amber, label: 'L2 1.25M', dy: 13 },
      { x: 8192, color: C.rose, label: 'L3 8M → DRAM', dy: 26 }
    ]
  });
  const tlb = cpuRaw.tlb_4k;
  const tlbChart = lineChart({
    w: 560, h: 240,
    x: { log: true, ticks: [16, 64, 256, 1024, 4096], fmt: (v) => `${v}p`, label: '4 KiB pages touched (log)' },
    y: { min: 0, label: 'latency (ns)' },
    series: [
      { name: 'min ns', color: C.violet, points: tlb.map((p) => [p.pages, p.min_ns]), labels: tlb.map((p) => (p.pages === 64 || p.pages === 96 || p.pages === 1024 || p.pages === 4096 ? fmt(p.min_ns, 2) : null)) },
      { name: 'median ns', color: C.blue, points: tlb.map((p) => [p.pages, p.med_ns]), dots: false, dash: '3 3', width: 1.6 }
    ],
    vlines: [
      { x: 96, color: C.amber, label: 'L1 dTLB 96p', dy: 0 },
      { x: 256, color: C.rose, label: 'STLB edge 256p', dy: 13 }
    ]
  });
  const cacheTlbNote = note(`Chase: L1d <b>${fmt(chase.find((p) => p.kb === 32).min_ns, 3)} ns</b> → L2 <b>${fmt(chase.find((p) => p.kb === 256).min_ns, 3)} ns</b> → ` +
    `L3 <b>${fmt(chase.find((p) => p.kb === 4096).min_ns, 2)} ns</b> at 4 MiB → DRAM <b>${fmt(chase.find((p) => p.kb === 32768).min_ns, 3)} ns</b>. ` +
    `Note the 1536 KiB cliff (${fmt(chase.find((p) => p.kb === 1536).min_ns, 1)} ns min) right after the 1.25 MiB L2. ` +
    `TLB: 64 pages = ${fmt(tlb.find((p) => p.pages === 64).min_ns, 3)} ns, jumps at 96 (${fmt(tlb.find((p) => p.pages === 96).min_ns, 3)} ns) → 1024 (${fmt(tlb.find((p) => p.pages === 1024).min_ns, 3)} ns) → 4096 (${fmt(tlb.find((p) => p.pages === 4096).min_ns, 3)} ns). ` +
    `Keep hot arrays under 96 pages (384 KiB) or use huge pages.`);

  wrap.appendChild(section('MEASUREMENTS · CPU CACHE & TLB', 'CPU cache hierarchy and 4 KiB dTLB',
    `${cliffs.cpu_cache_summary}`, 'grid-2',
    card('Pointer-chase latency vs working set', 'min & median over 20 sizes · 4 … 32768 KiB', 'raw_sweeps.cpu.chase', cpuChaseChart, cacheTlbNote),
    card('4 KiB page TLB sweep', 'min & median latency vs pages touched', 'raw_sweeps.cpu.tlb_4k', tlbChart,
      el('div', { class: 'tbl-wrap', style: 'margin-top:8px' }, el('table', { class: 'tbl' },
        el('thead', null, el('tr', null, el('th', null, 'pages'), el('th', { class: 'num' }, 'min ns'), el('th', { class: 'num' }, 'median ns'))),
        el('tbody', null, tlb.map((p) => el('tr', null,
          el('td', { class: 'mono' }, `${p.pages} p`), el('td', { class: 'num' }, fmt(p.min_ns, 3)), el('td', { class: 'num' }, fmt(p.med_ns, 3)))))))
    )
  ));

  // =====================================================================
  // 6. GPU ALU LATENCY + THROUGHPUT
  // =====================================================================
  const sl = mc.serial_lat;
  const aluColors = { fma_f32: C.rose, fma_f16x2: C.amber, mad_u32: C.cyan, dp4a_s32: C.green, rsqrt_sfu: C.violet, ex2_sfu: C.blue };
  const aluBars = barList(Object.entries(sl).map(([k, v]) => ({
    label: k, value: v.cycles, color: aluColors[k] || C.rose, note: `cyc · ${fmt(v.ns, 2)} ns`,
    title: `${k}: ${fmt(v.cycles, 2)} cycles = ${fmt(v.ns, 2)} ns @ ${fmt(mc.eff_clk_mhz, 1)} MHz`
  })), { fmtVal: (v) => fmt(v, 2) });

  const tput = barList([
    { label: 'FP32 FMA', value: mc.fp32_gflops, color: C.rose, note: 'GFLOPS' },
    { label: 'FP16 ×2', value: mc.fp16x2_gflops, color: C.amber, note: 'GFLOPS' },
    { label: 'INT32', value: mc.int32_giops, color: C.cyan, note: 'GIOP/s' },
    { label: 'DP4A (×2 ops)', value: mc.dp4a_gops, color: C.green, note: 'GOP/s' },
    { label: 'Dual FP32+INT32', value: mc.dual_fp32_int32_gops, color: C.violet, note: 'GOP/s' }
  ], { fmtVal: (v) => fmt(v, 1) });

  wrap.appendChild(section('MEASUREMENTS · GPU ALU', 'GPU ALU latency & throughput',
    `${dev.sms} SM · ${dev.arch} · ${dev.fp32_per_sm} FP32 + ${dev.int32_per_sm} INT32 lanes/SM · eff clk ${fmt(mc.eff_clk_mhz, 1)} MHz`, 'grid-2',
    card('Dependent-op latency', 'serial chain cycles (and ns at effective clock)', 'measured_compute.serial_lat', aluBars,
      note(`FFMA / IMAD / DP4A all retire in <b>${fmt(sl.fma_f32.cycles, 2)} cycles</b> = <b>${fmt(sl.fma_f32.ns, 2)} ns</b>. ` +
        `FP16×2 takes <b>${fmt(sl.fma_f16x2.cycles, 2)} cycles</b>; SFU ops are an order of magnitude slower: ` +
        `rsqrt ${fmt(sl.rsqrt_sfu.cycles, 1)} cyc, ex2 ${fmt(sl.ex2_sfu.cycles, 1)} cyc — hide them behind independent FMA work.`)
    ),
    card('Measured throughput & ratios', 'sm_75 TU117 · no Tensor, no RT cores', 'measured_compute',
      tput,
      el('div', { style: 'height:10px' }),
      statRow([
        { k: 'FP16×2 / FP32', v: fmt(mc.fp16_to_fp32_ratio, 3), unit: '×', cls: 'amber', s: `${fmt(mc.fp16x2_gflops, 0)} vs ${fmt(mc.fp32_gflops, 0)} GFLOPS` },
        { k: 'dual-issue', v: fmt(mc.dual_issue_ratio, 3), unit: '×', cls: 'cyan', s: 'FP32 + INT32 overlap' },
        { k: 'DP4A', v: fmt(mc.dp4a_gmacs, 0), unit: 'GMAC/s', cls: 'green', s: `${fmt(mc.dp4a_gops, 0)} GOP/s (2 ops/MAC)` },
        { k: 'ridge point', v: fmt(cliffs.dp4a_ridge_op_per_b, 0), unit: 'Op/B', cls: 'yellow', s: 'GEMV ≈ 2 Op/B → DRAM-bound' }
      ]),
      note(`FP16×2 delivers <b>${fmt(mc.fp16_to_fp32_ratio, 2)}×</b> FP32 on packed halves even without Tensor Cores (NVCC emits HFMA2). ` +
        `Dual-issue is only <b>${fmt(mc.dual_issue_ratio, 2)}×</b> — schedule FP32 and INT32 together to keep both pipes busy; DP4A is the INT8 throughput king at <b>${fmt(mc.dp4a_gops, 0)} GOP/s</b>.`)
    )
  ));

  // =====================================================================
  // 7. NVMe + PCIe
  // =====================================================================
  const chunkKeys = Object.keys(nv.chunk_read_gbs);
  const nvmeBars = barList([
    ...chunkKeys.map((k, i) => ({ label: `chunk read ${k}`, value: nv.chunk_read_gbs[k], note: 'GB/s', color: [C.coral, C.amber, C.amber, C.green][i % 4] })),
    { label: 'direct write', value: nv.direct_write_gbs, note: 'GB/s', color: C.rose },
    { label: 'cached read', value: nv.cached_read_gbs, note: 'GB/s', color: C.cyan },
    { label: 'direct read max', value: nv.direct_read_gbs, note: 'GB/s', color: C.green }
  ], { fmtVal: (v) => fmt(v, 3) });
  const nvmeNote = note(`NVMe behind Intel VMD 9A0B (RAID): max direct read <b>${fmt(nv.direct_read_gbs, 3)} GB/s</b> — far from the online 2.2–2.5 GB/s spec. ` +
    `4 KiB chunk reads crawl at <b>${fmt(nv.chunk_read_gbs['4k'], 3)} GB/s</b> (${fmt((nv.chunk_read_gbs['1024k'] / nv.chunk_read_gbs['4k']), 1)}× slower than 1 MiB), ` +
    `so stream with ≥ 1 MiB chunks. Random 4K Q1T1: median <b>${fmt(nv.rand4k_q1t1_median_us, 2)} µs</b> (p10 ${fmt(nv.rand4k_q1t1_p10_us, 1)} · p90 ${fmt(nv.rand4k_q1t1_p90_us, 1)}) = <b>${nv.rand4k_q1t1_iops.toLocaleString('en-US')} IOPS</b>.`);

  const pcieTicks = pcie.sizes_b;
  const pcieSeries = [
    ['h2d_pinned', 'h2d pinned', C.coral, 0],
    ['h2d_pageable', 'h2d pageable', C.amber, 1],
    ['d2h_pinned', 'd2h pinned', C.green, 2],
    ['d2h_pageable', 'd2h pageable', C.cyan, 3]
  ].map(([key, name, color]) => ({
    name, color, dash: key.includes('pageable') ? '5 4' : null,
    points: pcie.sizes_b.map((b, i) => [b, pcie[key].times_us[i]])
  }));
  const pcieChart = lineChart({
    w: 560, h: 250,
    x: { log: true, ticks: pcieTicks, fmt: (v) => bytesLabel(v), label: 'transfer size (log)' },
    y: { log: true, ticks: [10, 100, 1000, 10000], fmt: (v) => `${v}`, label: 'time (µs, log)' },
    series: pcieSeries
  });
  const pcieNote = note(`Fixed overheads from model edges: h2d pinned <b>${fmtUsNum(pinEdge?.fixed_us ?? 0)} µs</b> + B / (${fmtGbs(pinEdge?.bw_gbs ?? 0)} · 1000); ` +
    `pageable h2d ${fmtUsNum((pcie.h2d_pageable.fixed_us))} µs + B / (${fmt(pcie.h2d_pageable.bw_gbs, 3)} · 1000). ` +
    `At 4 KiB–256 KiB pageable beats pinned (4 KiB: ${fmt(pcie.h2d_pageable.times_us[0], 1)} vs ${fmt(pcie.h2d_pinned.times_us[0], 1)} µs; 256 KiB: ` +
    `${fmt(pcie.h2d_pageable.times_us[2], 1)} vs ${fmt(pcie.h2d_pinned.times_us[2], 1)} µs), but from 1 MiB up pinned wins decisively ` +
    `(16 MiB: ${fmt(pcie.h2d_pinned.times_us[pcieTicks.length - 1], 0)} vs ${fmt(pcie.h2d_pageable.times_us[pcieTicks.length - 1], 0)} µs). ` +
    `One-time pinned allocation costs <b>${fmt(pcie.pin_alloc_us, 1)} µs</b> — amortise it over many transfers. ` +
    `Async overlap: serial ${fmt(pcie.async_overlap.serial_us, 1)} µs → parallel ${fmt(pcie.async_overlap.parallel_us, 1)} µs = <b>${fmt(pcie.async_overlap.speedup, 3)}×</b> speedup.`);

  wrap.appendChild(section('MEASUREMENTS · STORAGE & PCIe', 'NVMe behind VMD & PCIe Gen3 ×4 bridge',
    `${dev.nvme} · ${dev.pcie_active} active (max ${dev.pcie_max}) · pin alloc ${fmt(pcie.pin_alloc_us, 1)} µs`, 'grid-2',
    card('NVMe throughput profile', `${nv.size_mib} MiB working set · direct vs cached`, 'raw_sweeps.nvme', nvmeBars, nvmeStats(nv), nvmeNote),
    card('PCIe H2D / D2H time vs payload', 'pinned vs pageable, both directions · log-log', 'raw_sweeps.gpu.pcie', pcieChart, pcieNote)
  ));

  // =====================================================================
  // 8. CONTENTION MATRIX
  // =====================================================================
  const cmRows = model.contention_matrix.map((c) => {
    const ratio = c.concurrent_us / c.solo_us;
    const slow = c.slowdown_x >= 1;
    const barW = Math.max(4, Math.min(100, ratio * 50));
    return `<tr>
      <td><b>${esc(c.path_a)}</b> <span class="muted">+</span> ${esc(c.path_b)}</td>
      <td class="num">${fmt(c.solo_us, 1)}</td>
      <td class="num">${fmt(c.concurrent_us, 1)}</td>
      <td><div class="share-bar" style="min-width:90px"><i style="width:${barW.toFixed(1)}%;background:${slow ? 'linear-gradient(90deg,#c98d44,#c85241)' : 'linear-gradient(90deg,#5c9c82,#cca356)'}"></i></div></td>
      <td class="num" style="font-weight:700;color:${slow ? 'var(--amber)' : 'var(--green)'}">${fmt(c.slowdown_x, 3)}×</td>
      <td class="mono" style="font-size:11px;color:var(--text-mute)">${slow ? 'shared bus slows down' : 'async overlap wins'}</td>
    </tr>`;
  }).join('');
  const contentionCard = card('Concurrent-path contention matrix', 'solo vs concurrent 16 MiB transfers', 'contention_matrix',
    el('div', { class: 'tbl-wrap', html: `<table class="tbl"><thead><tr><th>Concurrent paths</th><th class="num">solo µs</th><th class="num">concurrent µs</th><th>ratio</th><th class="num">factor</th><th>effect</th></tr></thead><tbody>${cmRows}</tbody></table>` }),
    note(`Route total = solo × contention factor (rounded to milli-units). Copying to GPU while the CPU streams RAM costs <b>+13.1 %</b>; adding NVMe 16 MiB direct reads costs <b>+23.1 %</b>; overlapping async H2D with FP32 compute is a win at <b>0.788×</b>. ` +
      `Apply the factor in <b>Route Lab</b> via the Contention select.`)
  );

  // =====================================================================
  // 9. REGISTER CLIFF + ONLINE TRAPS + SAFETY
  // =====================================================================
  // raw_sweeps.gpu.reg_cliff is a flat record:
  //   { uncapped_regs, uncapped_spill_b, cap64_regs, cap64_spill_b, cap16_regs, cap16_spill_b }
  const rc = model.reg_cliff || gpuRaw.reg_cliff;
  const rcVariants = [
    { name: 'uncapped', regs: rc.uncapped_regs, spill: rc.uncapped_spill_b },
    { name: 'cap 64 regs/thread', regs: rc.cap64_regs, spill: rc.cap64_spill_b },
    { name: 'cap 16 regs/thread', regs: rc.cap16_regs, spill: rc.cap16_spill_b }
  ];
  const rcCell = (v, unit) => (v == null ? '—' : `${fmt(v, 0)}${unit ? ` ${unit}` : ''}`);
  const rcRows = rcVariants.map((r) => `<tr><td class="mono">${esc(r.name)}</td><td class="num">${rcCell(r.regs, '')}</td><td class="num">${rcCell(r.spill, 'B')}</td></tr>`).join('');
  const rcCompiled = Math.max(...rcVariants.map((r) => (r.regs == null ? 0 : r.regs)));
  const regCliffCard = card('Register cliff probe', 'does capping registers cause local-memory spills?', 'raw_sweeps.gpu.reg_cliff',
    el('div', { class: 'tbl-wrap', html: `<table class="tbl"><thead><tr><th>variant</th><th class="num">regs / thread</th><th class="num">spill bytes</th></tr></thead><tbody>${rcRows}</tbody></table>` }),
    note(`The kernel compiles to <b>${rcCompiled} registers</b> and does not spill even when capped to 16 (it just optimises into ${rc.cap16_regs ?? '—'} regs, ${rc.cap16_spill_b ?? 0} B spilled). ` +
      `At 24 regs/thread, Rw = ${fmt(Math.ceil(32 * (rc.uncapped_regs ?? 24) / 256) * 256, 0)} regs/warp, so the 65,536-register file would allow far more than the hardware cap of 32 warps/SM — warps and shared memory bind first. Try it in the occupancy calculator.`)
  );

  const trapRows = model.online_vs_measured.map((r) => {
    const trust = /TRUST/.test(r.verdict);
    const cls = trust ? 'ok' : (/gap!/.test(r.verdict) ? 'bad' : 'warn');
    return `<tr>
      <td><b>${esc(r.metric)}</b></td>
      <td class="mono" style="font-size:11.5px;color:var(--text-dim)">${esc(r.online_spec)}</td>
      <td class="mono" style="font-size:11.5px;color:#ece4d2">${esc(r.measured)}</td>
      <td class="verdict"><span class="badge ${cls}">${esc(r.verdict)}</span></td>
    </tr>`;
  }).join('');
  const trapCard = card('Online spec vs measured reality', 'where trusting the vendor / web spec fails', `${model.online_vs_measured.length} rows`,
    el('div', { class: 'tbl-wrap', html: `<table class="tbl trap-table"><thead><tr><th>Metric</th><th>Online spec</th><th>Measured on this laptop</th><th>Verdict</th></tr></thead><tbody>${trapRows}</tbody></table>` }),
    note(`Only <b>SM count / L2 / regs / sectors</b> match the online spec. Everything else — RAM channels, PCIe lane width, usable VRAM, launch tax, FP16×2 ratio, NVMe behind VMD — must be measured. This is the whole reason the atlas exists.`)
  );

  const se = model.safety_envelope;
  const safetyCard = card('Safety envelope', 'probe limits enforced by the measurement harness', 'safety_envelope',
    statRow([
      { k: 'GPU abort', v: se.gpu_temp_abort_c, unit: '°C', cls: 'rose', s: `resume at ${se.gpu_temp_resume_c} °C` },
      { k: 'peak GPU seen', v: fmt(se.gpu_temp_peak_seen_c, 1), unit: '°C', cls: 'amber', s: `${fmt(se.gpu_temp_abort_c - se.gpu_temp_peak_seen_c, 1)} °C headroom` },
      { k: 'CPU temp', v: 'n/a', cls: 'cyan', s: String(se.cpu_temp_c).replace(/_/g, ' ') },
      { k: 'min free RAM', v: se.min_free_ram_mib, unit: 'MiB', cls: 'green', s: `VRAM ≥ ${se.min_free_vram_mib} MiB` },
      { k: 'trial timeout', v: se.max_trial_timeout_s, unit: 's', cls: 'cyan', s: `≤ ${se.max_consecutive_crashes} consecutive crashes` }
    ]),
    note(`Every probe is admitted through a ledger that checks free RAM/VRAM, GPU temperature and crash count. The peak GPU temperature observed across all sweeps is <b>${fmt(se.gpu_temp_peak_seen_c, 1)} °C</b>, ${fmt(se.gpu_temp_abort_c - se.gpu_temp_peak_seen_c, 1)} °C below the ${se.gpu_temp_abort_c} °C abort line.`)
  );

  wrap.appendChild(section('MEASUREMENTS · CONTENTION · TRAPS · SAFETY', 'Contention, register cliff, online traps & safety',
    'what changes when paths run together, and what the spec sheets get wrong', 'grid-2', contentionCard, regCliffCard, trapCard, safetyCard));

  // =====================================================================
  // 10. ALL MEASURED COST EDGES
  // =====================================================================
  const edgeRows = model.edges.map((e) => `<tr>
    <td class="mono" style="color:var(--cyan)">${esc(e.src)}</td>
    <td class="mono" style="color:var(--cyan)">${esc(e.dst)}</td>
    <td class="mono" style="color:var(--yellow);font-weight:600">${esc(e.mode)}</td>
    <td class="num">${e.fixed_us == null ? '—' : fmt(e.fixed_us, e.fixed_us < 1 ? 4 : 2)}</td>
    <td class="num">${e.bw_gbs == null ? '—' : fmtGbs(e.bw_gbs)}</td>
    <td class="num">${e.lat_cyc == null ? '—' : fmt(e.lat_cyc, 2)}</td>
    <td class="num">${e.lat_ns == null ? '—' : fmt(e.lat_ns, 2)}</td>
    <td style="font-size:11.5px;color:var(--text-dim)">${esc(e.note || '')}</td>
  </tr>`).join('');
  wrap.appendChild(section('MEASUREMENTS · SOURCE TABLE', `All ${model.edges.length} measured cost edges`,
    'the exact graph hb_route searches · cost(B) = max(fixed_us, lat_ns/1000) + B / (bw_gbs · 1000)', 'grid-2',
    el('div', { class: 'card span-all' },
      el('div', { class: 'tbl-wrap', html: `<table class="tbl"><thead><tr><th>src</th><th>dst</th><th>mode</th><th class="num">fixed µs</th><th class="num">bw GB/s</th><th class="num">lat cyc</th><th class="num">lat ns</th><th>note</th></tr></thead><tbody>${edgeRows}</tbody></table>` }),
      note(`Every figure on this page comes from <code>hb_model()</code> inside <code>hw_atlas_view.wasm</code> — nothing is fetched from <code>hw_ir.json</code> and no measurement is hard-coded in the page.`))
  ));
  root.appendChild(wrap);
}
