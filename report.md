# HW-IR v3 Astronomical Full-System Atlas — Verification Report

## 1. Online Spec vs. This Exact Machine
| Metric | Online Spec | Real Measured | Verdict |
| :--- | :--- | :--- | :---: |
| **RAM Channels & Peak BW** | `DDR4-3200 dual-ch 51.2 GB/s` | **`1xDIMM_single (17.73R/9.36T GB/s)`** | `MUST_MEASURE` |
| **GPU PCIe Bridge & H2D BW** | `Gen3x16 -> 12.6-13.1 GB/s` | **`PCH DEV_A0BC Gen3x4 -> 2.815 GB/s`** | `MUST_MEASURE (4.5x gap!)` |
| **WDDM Free VRAM** | `4096 MiB GDDR6` | **`3299.3 MiB usable`** | `MUST_MEASURE` |
| **CUDA Launch Tax** | `~3-5 us (Linux TCC)` | **`16.282us gap / 11.8us WDDM sync`** | `MUST_MEASURE` |
| **TU117 FP16x2/FP32 Ratio** | `Disputed w/o Tensor Cores` | **`1.883x (4466.5 GF)`** | `MUST_MEASURE` |
| **NVMe PM991a Direct Read** | `2.2-2.5 GB/s NVMe` | **`VMD/RAID; 4K=0.082/1M=1.514 GB/s`** | `MUST_MEASURE` |
| **SM Count / L2 / Regs / Sectors** | `14 SM, 1 MiB L2, 256 KiB reg, 32B` | **`Exact match via Driver API`** | `TRUST_ONLINE` |

## 2. Universe / Galaxy / Star Measured Findings & Safety
- **Board / Power / Bridges:** `LENOVO LNVNB161216` · `Balanced` · dGPU bridge **`pch_a0bc` (`Gen3x4`, max `Gen3x16`)** · NVMe **`NVMe SAMSUNG MZALQ512HBLU-00BL2 (RAID)`** · iGPU `Intel(R) Iris(R) Xe Graphics`
- **CPU (`11th Gen Intel(R) Core(TM) i5-11320H @ 3.20GHz`, `4c/8t`):** `L1=1.169ns L2=3.379ns L3=19.24ns DRAM=150.624ns` · dTLB(4K): `16p=1.421ns, 32p=1.166ns, 64p=1.143ns, 96p=2.672ns, 128p=2.672ns, 256p=2.745ns, 512p=2.673ns, 1024p=4.678ns, 2048p=7.267ns, 4096p=11.808ns`
- **RAM (`1xDIMM_single` `M471A1G44BB0-CWE` DDR4-`3200`):** Read/Triad/NT-Triad `1T=11.23/7.28/12.36` · `4C=17.73/9.36/14.64` · `8T=118.53/17.46/10.07` GB/s
- **8×8 Coherence Range:** SMT `0↔1` = **`22.61 ns`**, cross-core L3 `0↔2/4/6` = `76.25/77.45/76.11 ns`
- **CPU ISA (`GOPS`):** AVX2 FP32 `1T/4T` = `112.6/322.4`, AVX-512 FP32 `1T/4T` = `127.2/429.2`, **AVX-512 VNNI `1T/4T` = `644.1/2144.4`**
- **GPU (`NVIDIA GeForce GTX 1650`, `sm_75`, `14` SMs, `3299.3 MiB` free):** clk **`1365.7 MHz`**, FP32 `2372.1 GF`, FP16x2 `4466.5 GF` (**`1.883x`**), INT32 `2426.0 GI`, **TRUE Dual FP32+INT32 = `1.016x` (`1206.8 GOP/s`)**, DP4A `4863.5 GMAC/s` (`9727.0 GOP/s`)
- **GPU Serial ALU/SFU Latencies:** `fma_f32`=4.18cyc (3.06ns) · `fma_f16x2`=6.63cyc (4.86ns) · `mad_u32`=4.18cyc (3.06ns) · `dp4a_s32`=4.18cyc (3.06ns) · `rsqrt_sfu`=38.57cyc (28.24ns) · `ex2_sfu`=30.38cyc (22.24ns)
- **GPU Memory Ladder:** VRAM Read **`170.67 GB/s`** (`88.9%` peak), Copy `166.14 GB/s`, L2 `236.47 GB/s`; `L1g=30.9ns`, `L2g=152.1ns`, `VRAM=296.4ns`, `Const=32.0cyc`, `SHFL=23.0cyc`
- **TRUE Shared Bank Conflicts:** `1way`=34.0cyc (24.9ns) · `2way`=36.0cyc (26.4ns) · `4way`=40.0cyc (29.3ns) · `8way`=48.0cyc (35.2ns) · `16way`=64.0cyc (46.9ns) · `32way`=96.0cyc (70.3ns)
- **CTA `bar.sync 0`:** `1w`=27.6cyc · `2w`=29.6cyc · `4w`=33.6cyc · `8w`=41.6cyc · `16w`=57.6cyc · `32w`=89.6cyc
- **Coalescing Stride (`.cg`):** `4B`=157.0cyc (1.0x) · `8B`=176.6cyc (1.12x) · `16B`=423.8cyc (2.7x) · `32B`=833.7cyc (5.31x) · `64B`=1664.3cyc (10.6x) · `128B`=1676.3cyc (10.68x)
- **NVMe (`NVMe SAMSUNG MZALQ512HBLU-00BL2 (RAID)`):** `4K=0.082/64K=0.818/128K=1.13/1M=1.514 GB/s`, cached `0.971 GB/s`, 4K Q1T1 `107.75 us` (`9281 IOPS`)
- **Cross-Bus Contention:** `h2d_pin_16m+cpu_ram_read_stream` = **`1.131x`** (5998.5→6783.8us) · `h2d_pin_16m+nvme_direct_16m` = **`1.231x`** (5998.5→7386.2us) · `h2d_async_16m+gpu_fp32_compute` = **`0.788x`** (8038.8→6332.9us)
- **Safety:** Hard cap `55°C` GPU (resume `48°C`); peak **profile `39.0°C` / bench `40.0°C`**; CPU temp: `unavailable_unprivileged`; Ledger: `{"CIM_STATIC": 5, "NVME": 5, "CPU_RAM": 5, "GPU_PCIE_PROFILE": 5, "GPU_BENCH": 3}`

## 3. Benchmark A — Single-Token LLM Decode (`2048×2048` INT8 DP4A GEMV, 5 Trials)
- **CPU Reference:** NumPy int32-cast `13000.3 us`, NumPy FP32 `1019.7 us`, PyTorch CPU FP32 `1188.2 us`
- **Best GPU Winner:** `dp4a_r16_v16_sh_nc_u2` @ **`39.5 us`** (**`16.4x`** vs naive PTX, **`329.1x`** vs NumPy int32, **`30.1x`** vs PyTorch CPU FP32)
- **Prediction Accuracy (v3 LSU+loop+MIO):** MAPE **`13.9%`**, Spearman $\rho$ = **`1.0`**

| Role | Strategy | OK | Err | Regs (est/act/spillB) | Occ % | Pred (us) | Actual Med (us) | p10–p90 | Pred Err % | Eff GB/s (% measured VRAM) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `baseline` | `naive_fp32_1tpr` | PASS | 0.0 | 22/22/0 | 100.0 | 683.12 | **649.65** | 613.52–705.32 | +5.2% | 25.85 (15.1%) |
| `top1` | `dp4a_r16_v16_sh_nc_u2` | PASS | 0 | 42/42/0 | 100.0 | 38.41 | **39.5** | 34.82–41.29 | -2.8% | 106.43 (62.4%) |
| `top2` | `dp4a_r16_v16_sh_nc_u1` | PASS | 0 | 40/42/0 | 100.0 | 38.91 | **53.38** | 51.55–80.6 | -27.1% | 78.77 (46.2%) |
| `top3` | `dp4a_r16_v4_sh_nc_u2` | PASS | 0 | 38/44/0 | 100.0 | 42.91 | **57.81** | 36.56–102.03 | -25.8% | 72.73 (42.6%) |
| `worst_sanity` | `dp4a_1tpr_strided` | PASS | 0 | 22/22/0 | 100.0 | 179.39 | **165.2** | 163.84–172.44 | +8.6% | 25.45 (14.9%) |

## 4. Mathematical Validation Proof (D-Optimality & $N=5$ Identifiability)
- **Design Matrix:** `n=5`, `p=3`, `df=2`, `rank=3`, $\kappa(X)$=`6.374`, `VIF=[2.364, 2.364]`, `leverages=[1.0, 0.3333, 0.3333, 0.3333, 1.0]`
- **Max D-Opt Gain $\Delta\log\det(X^T X)$:** `0.2877` (threshold `0.5`)
- **Conclusion:** rank=3/3, df=2, kappa=6.37, max_VIF=2.36, max_dopt=0.288 (thr=0.5). 5 trials mathematically sufficient.
- **Exact $N=5$ Spearman Caveat:** Exact N=5 (120 perms): one adjacent swap gives d^2=2 -> rho=0.900 (two-sided p=0.0833); only rho=1.0 reaches p=0.0167<0.05.

## 5. Benchmark B — Full-Path Cost-Graph Validation (`4096×4096` INT8 = `16 MiB`)
| Mode | OK | NVMe Pred/Act (us) | H2D Pred/Act (us) | Kernel Pred/Act (us) | D2H Pred/Act (us) | Total Pred/Act (us) | Err % |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `pageable` | PASS | 11189.13/7710.7 | 7044.74/8155.7 | 115.67/170.0 | 41.68/144.3 | 18391.22/**16180.7** | +13.7% |
| `pinned` | PASS | 11189.13/8819.2 | 6001.69/6967.1 | 115.67/488.5 | 34.25/176.5 | 17340.75/**16451.3** | +5.4% |
| `resident_warm` | PASS | 0.0/0.0 | 41.76/239.9 | 115.67/244.2 | 34.25/129.8 | 191.68/**613.9** | -68.8% |
