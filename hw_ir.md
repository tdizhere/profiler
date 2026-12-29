# HW-IR v3 Atlas | LENOVO LNVNB161216 | Balanced | GPU<= 55C (res 48C) | minFree=512/512MiB
CPU: 11th Gen Intel(R) Core(TM) i5-11320H @ 3.20GHz 4c/8t ~3.78GHz AVX2+AVX512F+VNNI | iGPU: Intel(R) Iris(R) Xe Graphics (shared DDR4)
RAM: 7975MiB 1xDIMM_single DDR4-3200 (M471A1G44BB0-CWE) | NVMe: NVMe SAMSUNG MZALQ512HBLU-00BL2 (RAID) (DRAMless+64M HMB, 35-40G pSLC)
GPU: NVIDIA GeForce GTX 1650 sm_75 14SM x4sched 0Tensor/0RT noBF16 @1366MHz (1cyc=0.732ns) | FreeVRAM=3299/4096MiB | Bridge=PCH_A0BC Gen3x4 (max Gen3x16)
LIM: thr/SM=1024 warps/SM=32 blk/SM=16 regs/SM=65536(256K) rGran=256 wGran=4 L1/Sh=96K(48Kdef,32bank)
GPU_GOPS: fp32=2372 fp16x2=4466(1.88x) i32=2426 dual=1.02x dp4a=4864GMAC(9727GOP) launchGap=16.3us wddmSync=11.8us
CPU_GOPS(1T/4T): avx2=113/322 avx512=127/429 vnni=644/2144 | lat_ns:sf=0.95/a2=1.17/a5=1.12/vn=1.43

MEM_MAP (tiers+moduli mapped; dynamic VA->PA & DRAM row-hash unmapped by OS/MMU):
tiers: nvme(477G,VMD-RAID)>ram(8G,mod64B/4K)>L3c(8M)>L2c(1.25M/c)>L1c(48K/c,dTLB96/STLB2K)>cpu | ram>PCH_A0BC>WDDM(3.3G)>vram(4G,pin192GBs)>L2g(1M,4x256K,mod32B/128B)>L1g(96Kuni)/smem(32bk x4B)/const(64K)>reg(256K/SM)

edges[17]{src,dst,mode,fix_us,bw_gbs,cyc,ns}:
nvme,ram,direct_1m,107.8,1.51,-,107750.0
ram,vram,h2d_pin,28.5,2.81,-,-
ram,vram,h2d_pg,23.2,2.39,-,-
vram,ram,d2h_pin,17.3,3.18,-,-
vram,ram,d2h_pg,22.6,2.25,-,-
wddm,SM,launch,11.8,-,-,16282.0
vram,L2g,rd_once,16.3,170.67,404.8,296.4
L2g,L1g,hit,0.0,236.47,207.7,152.1
L1g,reg,hit,0.0,-,42.2,30.9
smem,reg,bank_chase,0.0,-,34.0,24.9
const,reg,uni_hit,0.0,-,32.0,23.5
reg,reg,shfl_bfly,0.0,-,23.0,16.8
ram,L3c,dram,0.0,9.36,-,150.6
L3c,L2c,rd,0.0,-,-,19.2
L2c,L1c,rd,0.0,-,-,3.4
L1c,cpu,rd,0.0,-,-,1.2
ram,cpu,triad_4c,0.0,9.36,-,150.6

routes[13]{src,dst,B,hops,us,gbs,bn}:
nvme,reg,64,5,152.8,0.00,nvme->ram
nvme,reg,4096,5,156.9,0.03,nvme->ram
nvme,reg,16777216,5,17363.3,0.97,nvme->ram
ram,reg,4096,4,46.5,0.09,ram->vram
ram,reg,16777216,4,6174.2,2.72,ram->vram
ram,vram,16777216,1,5988.4,2.80,ram->vram
vram,reg,64,3,16.5,0.00,vram->gpu_l2
vram,reg,1048576,3,27.0,38.77,vram->gpu_l2
L2g,reg,64,2,0.2,0.35,gpu_l2->gpu_l1
smem,reg,64,1,0.0,2.57,gpu_smem->gpu_reg
const,reg,64,1,0.0,2.72,gpu_const->gpu_reg
ram,cpu,64,1,0.2,0.41,ram->cpu_cores
ram,cpu,16777216,1,1792.6,9.36,ram->cpu_cores
contend: h2d_pin_16m+cpu_ram_read_stream=1.131x | h2d_pin_16m+nvme_direct_16m=1.231x | h2d_async_16m+gpu_fp32_compute=0.788x
nvme_chunk_gbs: 4K=0.082 64K=0.818 128K=1.13 1M=1.514 cached=0.971 q1t1=107.75us(9281IOPS)
pcie_pin_alloc=3324.3us | vram_copy=166.14GBs
cpu_coh_8x8_ns(T0..T7): 0,23,76,73,77,73,76,88 ; 23,0,67,76,79,79,75,77 ; 76,67,0,23,71,78,69,74 ; 73,76,23,0,75,76,116,78 ; 77,79,71,75,0,23,75,75 ; 73,79,78,76,23,0,74,75 ; 76,75,69,116,75,74,0,25 ; 88,77,74,78,75,75,25,0
ddr4_bw(R/T/NT-T GBs): 1T=11.23/7.28/12.36 2T=17.56/9.02/14.0 3T=15.95/9.25/13.0 4C=17.73/9.36/14.64 6T=26.57/8.38/13.49 8T=118.53/17.46/10.07
cpu_cache: L1=1.169ns L2=3.379ns L3=19.24ns DRAM=150.624ns | dTLB4K: 16p=1.421ns, 32p=1.166ns, 64p=1.143ns, 96p=2.672ns, 128p=2.672ns, 256p=2.745ns, 512p=2.673ns, 1024p=4.678ns, 2048p=7.267ns, 4096p=11.808ns
gpu_alu_cyc: fma_f32=4.18 fma_f16x2=6.63 mad_u32=4.18 dp4a_s32=4.18 rsqrt_sfu=38.57 ex2_sfu=30.38
smem_bank_cyc(32+2w): 1way=34.0 2way=36.0 4way=40.0 8way=48.0 16way=64.0 32way=96.0
bar_sync_cyc(25.6+2W): 1w=27.6 2w=29.6 4w=33.6 8w=41.6 16w=57.6 32w=89.6
coal_stride_cg(cyc/x): 4B=157.0/1.0x 8B=176.6/1.12x 16B=423.8/2.7x 32B=833.7/5.31x 64B=1664.3/10.6x 128B=1676.3/10.68x
cache_op_cyc: L1_16K(ca=42.9 cg=207.9 nc=42.9 cs=42.9) L2_256K(ca=207.1 cg=207.9 nc=207.1 cs=191.9)

EQ: T_us=sum(fix_us+(B*amp)/(bw*1e3*eta_occ*eta_wave))*contend | Rw=ceil(32R/256)*256 | Wa=ceil(W/4)*4 | blkSM=min(16,32//Wa,65536//(Wa*Rw),smemSM//smemBlk)
LAWS:
- Keep weights<=3.3G in VRAM (PCH Gen3x4 2.8GBs is 61x slower than 171GBs GDDR6). Use 1M direct NVMe + pinned async pool (0.79x overlap); never 4K direct/pageable.
- GEMV sm_75: dp4a.s32.s32 + ld.global.nc.v4.u32 + .shared x + u1..2 (2 Op/B<<57 ridge=DRAM-bound); never 1tpr/u4/regs>64(4->3 blk/SM).
- CPU fallback: AVX-512 VNNI 4C (avoid SMT Triad drop); NT-stores +56% Triad; fit L1d<=48K, L2<=1.25M, pages<=96(L1dTLB)/<=256(STLB); pin threads to SMT pairs(23ns vs 76ns L3).
- ONLINE_TRAPS: RAM=1ch not 2ch; PCIe=Gen3x4 PCH not x16; WDDM=3.3G not 4G; NVMe=VMD-RAID 1.5GBs not 2.5; FP16x2=1.88x; trust online only for SM/regs/sectors/ISA.
