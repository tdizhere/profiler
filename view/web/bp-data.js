// bp-data.js — explicit geometry for the physical bus blueprint (viewBox 1840 × 1080).
// This file only defines WHERE things sit and which physical lane each cost edge follows;
// every number rendered in labels, specs and notes is filled from hb_model() at runtime.

export const VB = { w: 1840, h: 1080 };

export const PALETTE = {
  storage: '#c98d44',
  ram: '#5c9c82',
  cpu: '#6c8ca8',
  pch: '#c46d49',
  wddm: '#9a7ea6',
  igpu: '#767d75',
  gpu: '#c85241',
  nvme: '#c98d44',
  transfer: '#c46d49',
  gpuEdge: '#c85241',
  launch: '#9a7ea6',
  cpuEdge: '#6c8ca8',
  pageable: '#d4a253',
  route: '#ebca73'
};

/** Zone rectangles: [x, y, w, h] */
export const ZONES = [
  { id: 'storage', rect: [36, 36, 664, 180], color: PALETTE.storage, title: 'STORAGE · NVMe / VMD RAID', sub: 'NVMe Gen3 ×4 → VMD 9A0B' },
  { id: 'ram', rect: [36, 262, 664, 194], color: PALETTE.ram, title: 'SYSTEM RAM · 1× DIMM', sub: 'DDR4-3200 · single-channel 64-bit' },
  { id: 'cpu', rect: [36, 552, 664, 378], color: PALETTE.cpu, title: 'CPU SoC · i5-11320H', sub: null },
  { id: 'pch', rect: [800, 96, 240, 214], color: PALETTE.pch, title: 'PCH · ROOT COMPLEX', sub: null, narrow: true },
  { id: 'wddm', rect: [800, 584, 240, 220], color: PALETTE.wddm, title: 'WDDM · HOST DRIVER', sub: null, narrow: true },
  { id: 'igpu', rect: [800, 812, 240, 118], color: PALETTE.igpu, title: 'iGPU · UNMEASURED', sub: null, narrow: true, dimmed: true },
  { id: 'gpu', rect: [1084, 36, 722, 894], color: PALETTE.gpu, title: 'dGPU · GTX 1650 · SM 7.5', sub: '14 SM · 4 GiB GDDR6 · PCIe Gen3 ×4 active' }
];

/** Nested sub-zone inside the dGPU: per-SM caches + register file + compute block */
export const SUBZONES = [
  {
    id: 'sm', rect: [1098, 470, 694, 444], color: '#b86c5c',
    title: 'SM ARRAY · PER-SM CACHES + REGISTERS',
    sub: 'unified L1 / shared · const cache · 256 KiB regs / SM'
  }
];

/** Node boxes: geometry + static titles; numbers in the inspector come from hb_model() */
export const NODES = [
  { id: 'nvme', x: 52, y: 84, w: 248, h: 100, zone: 'storage', color: PALETTE.nvme, title: 'NVMe SSD', cap: '477 GiB RAID array', sub: 'SAMSUNG MZALQ512 · DRAMless' },
  { id: 'vmd_9a0b', x: 402, y: 84, w: 244, h: 100, zone: 'storage', color: PALETTE.nvme, title: 'VMD 9A0B', cap: 'RAID / VMD controller', sub: 'Intel RST VMD wrapper' },
  { id: 'ram', x: 52, y: 298, w: 272, h: 144, zone: 'ram', color: PALETTE.ram, tall: true, title: 'System RAM', cap: '7975 MiB usable', sub: 'M471A1G44BB0-CWE · 3200 MT/s' },
  { id: 'cpu_l3', x: 50, y: 610, w: 114, h: 88, zone: 'cpu', color: PALETTE.cpu, small: true, title: 'L3 cache', cap: '8 MiB shared', sub: 'dual-ring' },
  { id: 'cpu_l2', x: 230, y: 610, w: 108, h: 88, zone: 'cpu', color: PALETTE.cpu, small: true, title: 'L2 cache', cap: '1.25 MiB/core', sub: '20-way' },
  { id: 'cpu_l1d', x: 404, y: 610, w: 108, h: 88, zone: 'cpu', color: PALETTE.cpu, small: true, title: 'L1d cache', cap: '48 KiB/core', sub: '12-way' },
  { id: 'cpu_cores', x: 574, y: 604, w: 110, h: 100, zone: 'cpu', color: PALETTE.cpu, small: true, title: 'CPU cores', cap: '4C/8T Willow', sub: '5-wide · AVX-512' },
  { id: 'pch_a0bc', x: 816, y: 168, w: 208, h: 100, zone: 'pch', color: PALETTE.pch, title: 'PCH Root Port', cap: 'Gen3 ×4 active', sub: 'max ×16 · DMI 3.0 ×4' },
  { id: 'wddm', x: 816, y: 632, w: 208, h: 92, zone: 'wddm', color: PALETTE.wddm, title: 'WDDM · dxgkrnl', cap: '3.3 GiB usable VRAM', sub: 'spill past free → PCIe' },
  { id: 'igpu', x: 812, y: 840, w: 216, h: 84, zone: 'igpu', color: PALETTE.igpu, custom: 'igpu', dimNode: true, title: 'Iris Xe iGPU', cap: 'shared DDR4 · unmeasured', sub: 'Optimus muxless display' },
  { id: 'vram', x: 1106, y: 354, w: 190, h: 102, zone: 'gpu', color: PALETTE.gpu, title: 'GDDR6 VRAM', cap: '4096 MiB · 128-bit', sub: '170.7 GB/s measured' },
  { id: 'gpu_l2', x: 1338, y: 128, w: 196, h: 90, zone: 'gpu', color: PALETTE.gpu, title: 'GPU L2', cap: '1.0 MiB · 4 slices', sub: '236.5 GB/s · 152 ns' },
  { id: 'gpu_const', x: 1114, y: 512, w: 184, h: 84, zone: 'gpu', color: PALETTE.gpu, title: 'Const cache', cap: '64 KiB uniform', sub: '23.5 ns broadcast' },
  { id: 'gpu_l1', x: 1353, y: 512, w: 184, h: 84, zone: 'gpu', color: PALETTE.gpu, title: 'L1 / shared', cap: '96 KiB unified', sub: '236.5 GB/s · 30.9 ns' },
  { id: 'gpu_smem', x: 1592, y: 512, w: 184, h: 84, zone: 'gpu', color: PALETTE.gpu, title: 'Shared mem', cap: '48 KiB / block', sub: '32 banks × 4 B' },
  { id: 'gpu_reg', x: 1353, y: 650, w: 184, h: 92, zone: 'gpu', color: PALETTE.gpu, title: 'Register file', cap: '64K regs · 256 KiB', sub: '256-reg alloc granule' },
  { id: 'gpu_sm', x: 1114, y: 800, w: 662, h: 100, zone: 'gpu', color: PALETTE.gpu, custom: 'sm', title: 'Turing TU117 · 14 SM' }
];

// ---------------------------------------------------------------------------
// Measured cost-edge lanes. Key = `${src}>${dst}:${mode}`.
//   pts      orthogonal polyline (SVG units) — first point at src, last at dst
//   loop     Bezier self-loop (gpu_reg → gpu_reg shfl_bfly)
//   plate    [cx, cy] centre of the edge label plate (placed clear of every other plate)
//   ec       glow / arrow colour
//   pageable hidden by default, shown behind the toolbar toggle
// ---------------------------------------------------------------------------
export const EDGE_ROUTES = {
  'nvme>ram:direct_1m': { pts: [[112, 184], [112, 298]], plate: [186, 236], ec: PALETTE.storage },
  'ram>vram:h2d_pin': { pts: [[324, 392], [1106, 392]], plate: [452, 392], ec: PALETTE.transfer },
  'ram>vram:h2d_pg': { pts: [[324, 372], [1106, 372]], plate: [844, 372], ec: PALETTE.pageable, pageable: true },
  'vram>ram:d2h_pin': { pts: [[1106, 420], [324, 420]], plate: [596, 420], ec: PALETTE.transfer },
  'vram>ram:d2h_pg': { pts: [[1106, 432], [324, 432]], plate: [844, 438], ec: PALETTE.pageable, pageable: true },
  'wddm>gpu_sm:launch': { pts: [[1024, 678], [1060, 678], [1060, 850], [1114, 850]], plate: [920, 764], ec: PALETTE.launch },
  'vram>gpu_l2:rd_once': { pts: [[1160, 354], [1160, 173], [1338, 173]], plate: [1250, 173], ec: PALETTE.gpuEdge },
  'gpu_l2>gpu_l1:hit': { pts: [[1500, 218], [1500, 512]], plate: [1568, 367], ec: PALETTE.gpuEdge },
  'gpu_l1>gpu_reg:hit': { pts: [[1445, 596], [1445, 650]], plate: [1504, 624], ec: PALETTE.gpuEdge },
  'gpu_smem>gpu_reg:bank_chase': { pts: [[1684, 596], [1684, 696], [1537, 696]], plate: [1620, 656], ec: PALETTE.gpuEdge },
  'gpu_const>gpu_reg:uni_hit': { pts: [[1206, 596], [1206, 696], [1353, 696]], plate: [1280, 650], ec: PALETTE.gpuEdge },
  'gpu_reg>gpu_reg:shfl_bfly': { loop: { from: [1416, 742], c1: [1416, 794], c2: [1472, 794], to: [1472, 742] }, plate: [1546, 770], ec: PALETTE.gpuEdge },
  'ram>cpu_l3:dram': { pts: [[112, 442], [112, 610]], plate: [178, 498], ec: PALETTE.ram },
  'cpu_l3>cpu_l2:rd': { pts: [[164, 654], [230, 654]], plate: [197, 654], ec: PALETTE.cpuEdge },
  'cpu_l2>cpu_l1d:rd': { pts: [[338, 654], [404, 654]], plate: [371, 654], ec: PALETTE.cpuEdge },
  'cpu_l1d>cpu_cores:rd': { pts: [[512, 654], [574, 654]], plate: [543, 654], ec: PALETTE.cpuEdge },
  'ram>cpu_cores:triad_4c': { pts: [[290, 442], [290, 524], [629, 524], [629, 604]], plate: [458, 510], ec: PALETTE.ram }
};

/** Lanes of the RAM ↔ VRAM DMA trunk (used for junction dots + DMI bridge hops). */
export const TRUNK_LANES = [
  { y: 372, pageable: true, edge: 'ram>vram:h2d_pg' },
  { y: 392, pageable: false, edge: 'ram>vram:h2d_pin' },
  { y: 420, pageable: false, edge: 'vram>ram:d2h_pin' },
  { y: 432, pageable: true, edge: 'vram>ram:d2h_pg' }
];

/** Uncosted physical links (dashed, non-interactive). */
export const STRUCT_LINKS = [
  { id: 'nvme-vmd', pts: [[300, 134], [402, 134]], label: { x: 351, y: 122, text: 'NVMe Gen3 ×4' } },
  { id: 'vmd-pch', pts: [[646, 134], [762, 134], [762, 218], [816, 218]], label: { x: 742, y: 118, text: 'VMD → PCH' } },
  { id: 'pch-drop', kind: 'drop', pts: [[920, 268], [920, 432]] },
  { id: 'dmi', kind: 'dmi', label: { x: 694, y: 500, text: 'DMI 3.0 ×4' } },
  { id: 'igpu-link', pts: [[700, 880], [812, 880]], dim: true, label: { x: 756, y: 848, lines: ['shared DDR4', 'unmeasured'], compact: true } }
];

// Fixed annotation blocks inside the drawing (content generated from the model in blueprint.js).
export const NOTES = {
  ramLines: { x: 342, y: 310, step: 16.5 },
  safety: { x: 798, y: 464, w: 246, h: 118 },
  gpuMem: { x: 1194, y: 244, w: 330, h: 100 },
  gpuCompute: { x: 1558, y: 108, w: 244, h: 198 },
  cpuNotes: [
    { x: 52, y: 720, w: 290, h: 186, title: 'CPU CACHE · TLB · COHERENCE' },
    { x: 352, y: 720, w: 332, h: 186, title: 'CPU BANDWIDTH · ISA · NVMe' }
  ]
};

// Static legend / title-block furniture
export const LEGEND = { x: 36, y: 946, w: 1414, h: 106 };
export const TITLEBLOCK = { x: 1470, y: 946, w: 336, h: 106 };
