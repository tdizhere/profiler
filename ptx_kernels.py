"""Parametric sm_75 PTX 7.0 kernel emitters for microbenchmarks and INT8 DP4A / FP32 GEMV."""
from __future__ import annotations


# ---------------------------------------------------------------------------
# Profiler Microbenchmark Kernels (sm_75, PTX 7.0, zero atomics/sys-fences)
# ---------------------------------------------------------------------------

def gen_null_kernel() -> str:
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_null(.param .u64 p_out) {
    ret;
}
"""


def gen_vram_chase_kernel() -> str:
    """Single-thread pointer-chase returning cycles per hop via %clock64."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_vram_chase(
    .param .u64 p_buf,
    .param .u32 p_iters,
    .param .u64 p_out_cycles,
    .param .u64 p_out_sink
) {
    .reg .pred %p<2>;
    .reg .u32 %r<4>;
    .reg .u64 %rd<9>;

    ld.param.u64 %rd0, [p_buf];
    ld.param.u32 %r0, [p_iters];
    ld.param.u64 %rd1, [p_out_cycles];
    ld.param.u64 %rd2, [p_out_sink];

    mov.u32 %r1, 0;
    mov.u32 %r2, 0;
    mov.u64 %rd5, %clock64;
L_LOOP:
    mul.wide.u32 %rd3, %r1, 4;
    add.u64 %rd4, %rd0, %rd3;
    ld.global.ca.u32 %r1, [%rd4];
    add.u32 %r2, %r2, 1;
    setp.lt.u32 %p0, %r2, %r0;
    @%p0 bra L_LOOP;
    mov.u64 %rd6, %clock64;

    sub.u64 %rd7, %rd6, %rd5;
    st.global.u64 [%rd1], %rd7;
    cvt.u64.u32 %rd8, %r1;
    st.global.u64 [%rd2], %rd8;
    ret;
}
"""


def gen_l2_chase_kernel() -> str:
    """Single-thread .cg (bypass L1, hit L2) pointer-chase returning cycles."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_l2_chase(
    .param .u64 p_buf,
    .param .u32 p_iters,
    .param .u64 p_out_cycles,
    .param .u64 p_out_sink
) {
    .reg .pred %p<2>;
    .reg .u32 %r<4>;
    .reg .u64 %rd<9>;

    ld.param.u64 %rd0, [p_buf];
    ld.param.u32 %r0, [p_iters];
    ld.param.u64 %rd1, [p_out_cycles];
    ld.param.u64 %rd2, [p_out_sink];

    mov.u32 %r1, 0;
    mov.u32 %r2, 0;
    mov.u64 %rd5, %clock64;
L_LOOP:
    mul.wide.u32 %rd3, %r1, 4;
    add.u64 %rd4, %rd0, %rd3;
    ld.global.cg.u32 %r1, [%rd4];
    add.u32 %r2, %r2, 1;
    setp.lt.u32 %p0, %r2, %r0;
    @%p0 bra L_LOOP;
    mov.u64 %rd6, %clock64;

    sub.u64 %rd7, %rd6, %rd5;
    st.global.u64 [%rd1], %rd7;
    cvt.u64.u32 %rd8, %r1;
    st.global.u64 [%rd2], %rd8;
    ret;
}
"""


def gen_shared_chase_kernel() -> str:
    """Single-thread bank-clean shared-memory pointer-chase returning cycles."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_shared_chase(
    .param .u32 p_iters,
    .param .u64 p_out_cycles,
    .param .u64 p_out_sink
) {
    .shared .align 16 .u32 sh_ring[1024];
    .reg .pred %p<3>;
    .reg .u32 %r<7>;
    .reg .u64 %rd<8>;

    ld.param.u32 %r0, [p_iters];
    ld.param.u64 %rd1, [p_out_cycles];
    ld.param.u64 %rd2, [p_out_sink];

    cvta.shared.u64 %rd0, sh_ring;
    mov.u32 %r1, 0;
L_INIT:
    add.u32 %r3, %r1, 33;
    and.b32 %r3, %r3, 1023;
    mul.wide.u32 %rd3, %r1, 4;
    add.u64 %rd4, %rd0, %rd3;
    st.u32 [%rd4], %r3;
    add.u32 %r1, %r1, 1;
    setp.lt.u32 %p0, %r1, 1024;
    @%p0 bra L_INIT;

    mov.u32 %r1, 0;
    mov.u32 %r2, 0;
    mov.u64 %rd5, %clock64;
L_LOOP:
    mul.wide.u32 %rd3, %r1, 4;
    add.u64 %rd4, %rd0, %rd3;
    ld.u32 %r1, [%rd4];
    add.u32 %r2, %r2, 1;
    setp.lt.u32 %p1, %r2, %r0;
    @%p1 bra L_LOOP;
    mov.u64 %rd6, %clock64;

    sub.u64 %rd7, %rd6, %rd5;
    st.global.u64 [%rd1], %rd7;
    cvt.u64.u32 %rd3, %r1;
    st.global.u64 [%rd2], %rd3;
    ret;
}
"""


def gen_stream_copy_v4_kernel() -> str:
    """Coalesced 16B/thread vectorized global copy for sustained VRAM / L2 bandwidth."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_copy_v4(
    .param .u64 p_src,
    .param .u64 p_dst,
    .param .u32 p_n_vec4,
    .param .u32 p_repeats
) {
    .reg .pred %p<3>;
    .reg .u32 %r<10>;
    .reg .u64 %rd<7>;

    ld.param.u64 %rd0, [p_src];
    ld.param.u64 %rd1, [p_dst];
    ld.param.u32 %r0, [p_n_vec4];
    ld.param.u32 %r1, [p_repeats];

    mov.u32 %r2, %ctaid.x;
    mov.u32 %r3, %ntid.x;
    mov.u32 %r4, %tid.x;
    mad.lo.u32 %r5, %r2, %r3, %r4;
    setp.ge.u32 %p0, %r5, %r0;
    @%p0 bra L_END;

    mul.wide.u32 %rd2, %r5, 16;
    add.u64 %rd3, %rd0, %rd2;
    add.u64 %rd4, %rd1, %rd2;

    mov.u32 %r2, 0;
L_REP:
    ld.global.cs.v4.u32 {%r6, %r7, %r8, %r9}, [%rd3];
    st.global.cs.v4.u32 [%rd4], {%r6, %r7, %r8, %r9};
    add.u32 %r2, %r2, 1;
    setp.lt.u32 %p1, %r2, %r1;
    @%p1 bra L_REP;
L_END:
    ret;
}
"""


def gen_l2_read_v4_kernel() -> str:
    """Repeated read over a buffer smaller than 1 MiB L2 to measure L2 aggregate BW."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_l2_read_v4(
    .param .u64 p_src,
    .param .u64 p_dst,
    .param .u32 p_n_vec4,
    .param .u32 p_repeats
) {
    .reg .pred %p<2>;
    .reg .u32 %r<15>;
    .reg .u64 %rd<6>;

    ld.param.u64 %rd0, [p_src];
    ld.param.u64 %rd1, [p_dst];
    ld.param.u32 %r0, [p_n_vec4];
    ld.param.u32 %r1, [p_repeats];

    mov.u32 %r2, %ctaid.x;
    mov.u32 %r3, %ntid.x;
    mov.u32 %r4, %tid.x;
    mad.lo.u32 %r5, %r2, %r3, %r4;
    mov.u32 %r14, 0;
    mov.u32 %r2, 0;
L_REP:
    rem.u32 %r10, %r5, %r0;
    mul.wide.u32 %rd2, %r10, 16;
    add.u64 %rd3, %rd0, %rd2;
    ld.global.cg.v4.u32 {%r6, %r7, %r8, %r9}, [%rd3];
    add.u32 %r14, %r14, %r6;
    add.u32 %r14, %r14, %r7;
    add.u32 %r14, %r14, %r8;
    add.u32 %r14, %r14, %r9;
    add.u32 %r5, %r5, 1;
    add.u32 %r2, %r2, 1;
    setp.lt.u32 %p0, %r2, %r1;
    @%p0 bra L_REP;

    mov.u32 %r3, %ctaid.x;
    mov.u32 %r4, %ntid.x;
    mov.u32 %r5, %tid.x;
    mad.lo.u32 %r5, %r3, %r4, %r5;
    setp.eq.u32 %p0, %r5, 0;
    @%p0 st.global.u32 [%rd1], %r14;
    ret;
}
"""


def gen_compute_fp32_kernel() -> str:
    """Register-resident 8-chain FP32 FMA peak throughput + active %clock64."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_cmp_fp32(
    .param .u32 p_iters,
    .param .u64 p_out,
    .param .u64 p_clk
) {
    .reg .pred %p<2>;
    .reg .u32 %r<6>;
    .reg .u64 %rd<6>;
    .reg .f32 %f<11>;

    ld.param.u32 %r0, [p_iters];
    ld.param.u64 %rd0, [p_out];
    ld.param.u64 %rd1, [p_clk];

    mov.f32 %f0, 0f3f800000;
    mov.f32 %f1, 0f3f800001;
    mov.f32 %f2, 0f3f800002;
    mov.f32 %f3, 0f3f800003;
    mov.f32 %f4, 0f3f800004;
    mov.f32 %f5, 0f3f800005;
    mov.f32 %f6, 0f3f800006;
    mov.f32 %f7, 0f3f800007;
    mov.f32 %f8, 0f3f7ffff0;
    mov.f32 %f9, 0f38d1b717;

    mov.u32 %r1, 0;
    mov.u64 %rd3, %clock64;
L_LOOP:
    fma.rn.f32 %f0, %f0, %f8, %f9;
    fma.rn.f32 %f1, %f1, %f8, %f9;
    fma.rn.f32 %f2, %f2, %f8, %f9;
    fma.rn.f32 %f3, %f3, %f8, %f9;
    fma.rn.f32 %f4, %f4, %f8, %f9;
    fma.rn.f32 %f5, %f5, %f8, %f9;
    fma.rn.f32 %f6, %f6, %f8, %f9;
    fma.rn.f32 %f7, %f7, %f8, %f9;
    fma.rn.f32 %f0, %f0, %f8, %f9;
    fma.rn.f32 %f1, %f1, %f8, %f9;
    fma.rn.f32 %f2, %f2, %f8, %f9;
    fma.rn.f32 %f3, %f3, %f8, %f9;
    fma.rn.f32 %f4, %f4, %f8, %f9;
    fma.rn.f32 %f5, %f5, %f8, %f9;
    fma.rn.f32 %f6, %f6, %f8, %f9;
    fma.rn.f32 %f7, %f7, %f8, %f9;
    add.u32 %r1, %r1, 1;
    setp.lt.u32 %p0, %r1, %r0;
    @%p0 bra L_LOOP;
    mov.u64 %rd4, %clock64;

    add.f32 %f10, %f0, %f1;
    add.f32 %f10, %f10, %f2;
    add.f32 %f10, %f10, %f3;
    add.f32 %f10, %f10, %f4;
    add.f32 %f10, %f10, %f5;
    add.f32 %f10, %f10, %f6;
    add.f32 %f10, %f10, %f7;

    mov.u32 %r2, %ctaid.x;
    mov.u32 %r3, %ntid.x;
    mov.u32 %r4, %tid.x;
    mad.lo.u32 %r4, %r2, %r3, %r4;
    setp.eq.u32 %p1, %r4, 0;
    @%p1 st.global.f32 [%rd0], %f10;
    sub.u64 %rd5, %rd4, %rd3;
    @%p1 st.global.u64 [%rd1], %rd5;
    ret;
}
"""


def gen_compute_fp16x2_kernel() -> str:
    """Register-resident 8-chain FP16x2 FMA microkernel to empirically verify TU117 2:1 ratio."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_cmp_fp16x2(
    .param .u32 p_iters,
    .param .u64 p_out
) {
    .reg .pred %p<2>;
    .reg .u32 %r<5>;
    .reg .b32 %b<11>;
    .reg .u64 %rd<3>;

    ld.param.u32 %r0, [p_iters];
    ld.param.u64 %rd0, [p_out];

    mov.b32 %b0, 0x3c003c00;
    mov.b32 %b1, 0x3c013c01;
    mov.b32 %b2, 0x3c023c02;
    mov.b32 %b3, 0x3c033c03;
    mov.b32 %b4, 0x3c043c04;
    mov.b32 %b5, 0x3c053c05;
    mov.b32 %b6, 0x3c063c06;
    mov.b32 %b7, 0x3c073c07;
    mov.b32 %b8, 0x3bff3bff;
    mov.b32 %b9, 0x211f211f;

    mov.u32 %r1, 0;
L_LOOP:
    fma.rn.f16x2 %b0, %b0, %b8, %b9;
    fma.rn.f16x2 %b1, %b1, %b8, %b9;
    fma.rn.f16x2 %b2, %b2, %b8, %b9;
    fma.rn.f16x2 %b3, %b3, %b8, %b9;
    fma.rn.f16x2 %b4, %b4, %b8, %b9;
    fma.rn.f16x2 %b5, %b5, %b8, %b9;
    fma.rn.f16x2 %b6, %b6, %b8, %b9;
    fma.rn.f16x2 %b7, %b7, %b8, %b9;
    fma.rn.f16x2 %b0, %b0, %b8, %b9;
    fma.rn.f16x2 %b1, %b1, %b8, %b9;
    fma.rn.f16x2 %b2, %b2, %b8, %b9;
    fma.rn.f16x2 %b3, %b3, %b8, %b9;
    fma.rn.f16x2 %b4, %b4, %b8, %b9;
    fma.rn.f16x2 %b5, %b5, %b8, %b9;
    fma.rn.f16x2 %b6, %b6, %b8, %b9;
    fma.rn.f16x2 %b7, %b7, %b8, %b9;
    add.u32 %r1, %r1, 1;
    setp.lt.u32 %p0, %r1, %r0;
    @%p0 bra L_LOOP;

    xor.b32 %b10, %b0, %b1;
    xor.b32 %b10, %b10, %b2;
    xor.b32 %b10, %b10, %b3;
    xor.b32 %b10, %b10, %b4;
    xor.b32 %b10, %b10, %b5;
    xor.b32 %b10, %b10, %b6;
    xor.b32 %b10, %b10, %b7;

    mov.u32 %r2, %ctaid.x;
    mov.u32 %r3, %ntid.x;
    mov.u32 %r4, %tid.x;
    mad.lo.u32 %r4, %r2, %r3, %r4;
    setp.eq.u32 %p1, %r4, 0;
    @%p1 st.global.b32 [%rd0], %b10;
    ret;
}
"""


def gen_compute_dp4a_kernel() -> str:
    """Register-resident 8-chain INT8 DP4A peak throughput."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_cmp_dp4a(
    .param .u32 p_iters,
    .param .u64 p_out
) {
    .reg .pred %p<2>;
    .reg .u32 %r<5>;
    .reg .s32 %s<11>;
    .reg .u64 %rd<3>;

    ld.param.u32 %r0, [p_iters];
    ld.param.u64 %rd0, [p_out];

    mov.s32 %s0, 0;
    mov.s32 %s1, 1;
    mov.s32 %s2, 2;
    mov.s32 %s3, 3;
    mov.s32 %s4, 4;
    mov.s32 %s5, 5;
    mov.s32 %s6, 6;
    mov.s32 %s7, 7;
    mov.s32 %s8, 0x01020304;
    mov.s32 %s9, 0x04030201;

    mov.u32 %r1, 0;
L_LOOP:
    dp4a.s32.s32 %s0, %s8, %s9, %s0;
    dp4a.s32.s32 %s1, %s8, %s9, %s1;
    dp4a.s32.s32 %s2, %s8, %s9, %s2;
    dp4a.s32.s32 %s3, %s8, %s9, %s3;
    dp4a.s32.s32 %s4, %s8, %s9, %s4;
    dp4a.s32.s32 %s5, %s8, %s9, %s5;
    dp4a.s32.s32 %s6, %s8, %s9, %s6;
    dp4a.s32.s32 %s7, %s8, %s9, %s7;
    dp4a.s32.s32 %s0, %s8, %s9, %s0;
    dp4a.s32.s32 %s1, %s8, %s9, %s1;
    dp4a.s32.s32 %s2, %s8, %s9, %s2;
    dp4a.s32.s32 %s3, %s8, %s9, %s3;
    dp4a.s32.s32 %s4, %s8, %s9, %s4;
    dp4a.s32.s32 %s5, %s8, %s9, %s5;
    dp4a.s32.s32 %s6, %s8, %s9, %s6;
    dp4a.s32.s32 %s7, %s8, %s9, %s7;
    add.u32 %r1, %r1, 1;
    setp.lt.u32 %p0, %r1, %r0;
    @%p0 bra L_LOOP;

    add.s32 %s10, %s0, %s1;
    add.s32 %s10, %s10, %s2;
    add.s32 %s10, %s10, %s3;
    add.s32 %s10, %s10, %s4;
    add.s32 %s10, %s10, %s5;
    add.s32 %s10, %s10, %s6;
    add.s32 %s10, %s10, %s7;

    mov.u32 %r2, %ctaid.x;
    mov.u32 %r3, %ntid.x;
    mov.u32 %r4, %tid.x;
    mad.lo.u32 %r4, %r2, %r3, %r4;
    setp.eq.u32 %p1, %r4, 0;
    @%p1 st.global.s32 [%rd0], %s10;
    ret;
}
"""


# ---------------------------------------------------------------------------
# Benchmark A / B GEMV Kernels
# ---------------------------------------------------------------------------

def gen_gemv_fp32_naive() -> str:
    """Naive baseline: 1 thread per row, strided uncoalesced global scalar FP32 loads."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_gemv_fp32_naive(
    .param .u64 p_w,
    .param .u64 p_x,
    .param .u64 p_y,
    .param .u32 p_m,
    .param .u32 p_k
) {
    .reg .pred %p<3>;
    .reg .u32 %r<7>;
    .reg .u64 %rd<9>;
    .reg .f32 %f<4>;

    ld.param.u64 %rd0, [p_w];
    ld.param.u64 %rd1, [p_x];
    ld.param.u64 %rd2, [p_y];
    ld.param.u32 %r0, [p_m];
    ld.param.u32 %r1, [p_k];

    mov.u32 %r2, %ctaid.x;
    mov.u32 %r3, %ntid.x;
    mov.u32 %r4, %tid.x;
    mad.lo.u32 %r4, %r2, %r3, %r4;
    setp.ge.u32 %p0, %r4, %r0;
    @%p0 bra L_END;

    mul.wide.u32 %rd3, %r4, %r1;
    shl.b64 %rd3, %rd3, 2;
    add.u64 %rd4, %rd0, %rd3;

    mov.f32 %f0, 0f00000000;
    mov.u32 %r5, 0;
L_K:
    ld.global.f32 %f1, [%rd4];
    mul.wide.u32 %rd5, %r5, 4;
    add.u64 %rd6, %rd1, %rd5;
    ld.global.f32 %f2, [%rd6];
    fma.rn.f32 %f0, %f1, %f2, %f0;
    add.u64 %rd4, %rd4, 4;
    add.u32 %r5, %r5, 1;
    setp.lt.u32 %p1, %r5, %r1;
    @%p1 bra L_K;

    mul.wide.u32 %rd7, %r4, 4;
    add.u64 %rd8, %rd2, %rd7;
    st.global.f32 [%rd8], %f0;
L_END:
    ret;
}
"""


def gen_gemv_dp4a_1tpr() -> str:
    """Worst-case sanity check: 1 thread/row strided INT8 DP4A (severe L2 sector amplification)."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_gemv_dp4a_1tpr(
    .param .u64 p_w,
    .param .u64 p_x,
    .param .u64 p_y,
    .param .u32 p_m,
    .param .u32 p_k_u32
) {
    .reg .pred %p<3>;
    .reg .u32 %r<7>;
    .reg .s32 %s<4>;
    .reg .u64 %rd<9>;

    ld.param.u64 %rd0, [p_w];
    ld.param.u64 %rd1, [p_x];
    ld.param.u64 %rd2, [p_y];
    ld.param.u32 %r0, [p_m];
    ld.param.u32 %r1, [p_k_u32];

    mov.u32 %r2, %ctaid.x;
    mov.u32 %r3, %ntid.x;
    mov.u32 %r4, %tid.x;
    mad.lo.u32 %r4, %r2, %r3, %r4;
    setp.ge.u32 %p0, %r4, %r0;
    @%p0 bra L_END;

    mul.wide.u32 %rd3, %r4, %r1;
    shl.b64 %rd3, %rd3, 2;
    add.u64 %rd4, %rd0, %rd3;

    mov.s32 %s0, 0;
    mov.u32 %r5, 0;
L_K:
    ld.global.s32 %s1, [%rd4];
    mul.wide.u32 %rd5, %r5, 4;
    add.u64 %rd6, %rd1, %rd5;
    ld.global.s32 %s2, [%rd6];
    dp4a.s32.s32 %s0, %s1, %s2, %s0;
    add.u64 %rd4, %rd4, 4;
    add.u32 %r5, %r5, 1;
    setp.lt.u32 %p1, %r5, %r1;
    @%p1 bra L_K;

    mul.wide.u32 %rd7, %r4, 4;
    add.u64 %rd8, %rd2, %rd7;
    st.global.s32 [%rd8], %s0;
L_END:
    ret;
}
"""


def gen_gemv_dp4a_warp(
    k_bytes: int,
    rows_per_block: int = 8,
    vec_bytes: int = 16,
    use_shared_x: bool = True,
    cache_op: str = "nc",
    unroll: int = 1,
    maxnreg: int | None = None,
) -> tuple[str, str]:
    """Parametric warp-per-row coalesced INT8 DP4A GEMV kernel (sm_75, PTX 7.0).

    Notes:
    - k_bytes is K (number of int8 elements per row). Must be divisible by 32 * vec_bytes * unroll.
    - When use_shared_x=True, ALL CTA threads load sh_x and execute bar.sync 0 unconditionally.
    - cache_op: 'nc' (ld.global.nc), 'ca' (ld.global.ca), 'cg' (ld.global.cg), 'cs' (ld.global.cs).
    - shfl.sync.bfly.b32 uses c=0x1f and membermask=0xffffffff for full 32-lane warp reduction.
    """
    if vec_bytes not in (4, 8, 16):
        raise ValueError(f"vec_bytes must be 4, 8, or 16, got {vec_bytes}")
    words_per_thr = vec_bytes // 4
    if k_bytes % (32 * vec_bytes * unroll) != 0:
        raise ValueError(
            f"k_bytes={k_bytes} must be divisible by 32*vec_bytes*unroll={32 * vec_bytes * unroll}"
        )
    if cache_op not in ("nc", "ca", "cg", "cs"):
        raise ValueError(f"Invalid cache_op={cache_op}")
    if use_shared_x and k_bytes > 16384:
        raise ValueError(f"k_bytes={k_bytes} exceeds safe static shared buffer cap 16 KiB")

    entry = (
        f"k_dp4a_r{rows_per_block}_v{vec_bytes}_{'sh' if use_shared_x else 'l2'}"
        f"_{cache_op}_u{unroll}" + (f"_mr{maxnreg}" if maxnreg else "")
    )
    maxnreg_clause = f" .maxnreg {maxnreg}" if maxnreg else ""
    load_mod = ".nc" if cache_op == "nc" else f".{cache_op}"
    block_threads = rows_per_block * 32
    k_u32 = k_bytes // 4
    step_bytes = 32 * vec_bytes
    stride_u32 = step_bytes // 4

    sh_decl = f"    .shared .align 16 .b8 sh_x[{k_bytes}];\n" if use_shared_x else ""
    # Reserve enough typed registers cleanly
    sh_load_block = ""
    if use_shared_x:
        sh_load_block = f"""
    // Cooperative full-block load into shared memory (uniform bar.sync 0; NO early return before barrier!)
    cvta.shared.u64 %rd_sh_base, sh_x;
    mov.u32 %r_sh_i, %tid.x;
L_LOAD_SH:
    mul.wide.u32 %rd_sh_off, %r_sh_i, 4;
    add.u64 %rd_sh_g, %rd_x, %rd_sh_off;
    add.u64 %rd_sh_s, %rd_sh_base, %rd_sh_off;
    ld.global.nc.u32 %r_sh_tmp, [%rd_sh_g];
    st.u32 [%rd_sh_s], %r_sh_tmp;
    add.u32 %r_sh_i, %r_sh_i, {block_threads};
    setp.lt.u32 %p_sh, %r_sh_i, {k_u32};
    @%p_sh bra L_LOAD_SH;
    bar.sync 0;
"""

    def _emit_step(u_idx: int) -> str:
        byte_off = u_idx * step_bytes
        if vec_bytes == 16:
            ld_w = f"ld.global{load_mod}.v4.s32 {{%sw0, %sw1, %sw2, %sw3}}, [%rd_wptr + {byte_off}];"
            if use_shared_x:
                ld_x = f"ld.v4.s32 {{%sx0, %sx1, %sx2, %sx3}}, [%rd_xptr + {byte_off}];"
            else:
                ld_x = f"ld.global.nc.v4.s32 {{%sx0, %sx1, %sx2, %sx3}}, [%rd_xptr + {byte_off}];"
            dp = (
                "    dp4a.s32.s32 %s_acc, %sw0, %sx0, %s_acc;\n"
                "    dp4a.s32.s32 %s_acc, %sw1, %sx1, %s_acc;\n"
                "    dp4a.s32.s32 %s_acc, %sw2, %sx2, %s_acc;\n"
                "    dp4a.s32.s32 %s_acc, %sw3, %sx3, %s_acc;"
            )
        elif vec_bytes == 8:
            ld_w = f"ld.global{load_mod}.v2.s32 {{%sw0, %sw1}}, [%rd_wptr + {byte_off}];"
            if use_shared_x:
                ld_x = f"ld.v2.s32 {{%sx0, %sx1}}, [%rd_xptr + {byte_off}];"
            else:
                ld_x = f"ld.global.nc.v2.s32 {{%sx0, %sx1}}, [%rd_xptr + {byte_off}];"
            dp = (
                "    dp4a.s32.s32 %s_acc, %sw0, %sx0, %s_acc;\n"
                "    dp4a.s32.s32 %s_acc, %sw1, %sx1, %s_acc;"
            )
        else:
            ld_w = f"ld.global{load_mod}.s32 %sw0, [%rd_wptr + {byte_off}];"
            if use_shared_x:
                ld_x = f"ld.s32 %sx0, [%rd_xptr + {byte_off}];"
            else:
                ld_x = f"ld.global.nc.s32 %sx0, [%rd_xptr + {byte_off}];"
            dp = "    dp4a.s32.s32 %s_acc, %sw0, %sx0, %s_acc;"
        return f"    {ld_w}\n    {ld_x}\n{dp}"

    loop_body = "\n".join(_emit_step(u) for u in range(unroll))
    loop_iters = k_bytes // (step_bytes * unroll)
    loop_byte_adv = step_bytes * unroll

    x_base_init = (
        "mov.u64 %rd_xbase, %rd_sh_base;" if use_shared_x else "mov.u64 %rd_xbase, %rd_x;"
    )

    ptx = f""".version 7.0
.target sm_75
.address_size 64
.visible .entry {entry}(
    .param .u64 p_w,
    .param .u64 p_x,
    .param .u64 p_y,
    .param .u32 p_m,
    .param .u32 p_k_u32
){maxnreg_clause} {{
{sh_decl}    .reg .pred %p_row, %p_sh, %p_loop, %p_lane0;
    .reg .u32 %r_m, %r_ku, %r_tid, %r_ctaid, %r_lane, %r_warp, %r_row, %r_i, %r_sh_i, %r_sh_tmp;
    .reg .s32 %s_acc, %s_tmp, %sw0, %sw1, %sw2, %sw3, %sx0, %sx1, %sx2, %sx3;
    .reg .u64 %rd_w, %rd_x, %rd_y, %rd_sh_base, %rd_sh_off, %rd_sh_g, %rd_sh_s;
    .reg .u64 %rd_row_off, %rd_lane_off, %rd_wptr, %rd_xbase, %rd_xptr, %rd_yptr;

    ld.param.u64 %rd_w, [p_w];
    ld.param.u64 %rd_x, [p_x];
    ld.param.u64 %rd_y, [p_y];
    ld.param.u32 %r_m, [p_m];
    ld.param.u32 %r_ku, [p_k_u32];
{sh_load_block}
    mov.u32 %r_tid, %tid.x;
    mov.u32 %r_ctaid, %ctaid.x;
    and.b32 %r_lane, %r_tid, 31;
    shr.u32 %r_warp, %r_tid, 5;
    mad.lo.u32 %r_row, %r_ctaid, {rows_per_block}, %r_warp;
    setp.ge.u32 %p_row, %r_row, %r_m;
    @%p_row bra L_EXIT;

    // Row start = r_row * (k_bytes)
    mul.wide.u32 %rd_row_off, %r_row, {k_bytes};
    mul.wide.u32 %rd_lane_off, %r_lane, {vec_bytes};
    add.u64 %rd_wptr, %rd_w, %rd_row_off;
    add.u64 %rd_wptr, %rd_wptr, %rd_lane_off;
    {x_base_init}
    add.u64 %rd_xptr, %rd_xbase, %rd_lane_off;

    mov.s32 %s_acc, 0;
    mov.u32 %r_i, 0;
L_KLOOP:
{loop_body}
    add.u64 %rd_wptr, %rd_wptr, {loop_byte_adv};
    add.u64 %rd_xptr, %rd_xptr, {loop_byte_adv};
    add.u32 %r_i, %r_i, 1;
    setp.lt.u32 %p_loop, %r_i, {loop_iters};
    @%p_loop bra L_KLOOP;

    // Warp butterfly reduction across all 32 lanes (full mask 0xffffffff, clamp 0x1f)
    shfl.sync.bfly.b32 %s_tmp, %s_acc, 16, 0x1f, 0xffffffff;
    add.s32 %s_acc, %s_acc, %s_tmp;
    shfl.sync.bfly.b32 %s_tmp, %s_acc, 8, 0x1f, 0xffffffff;
    add.s32 %s_acc, %s_acc, %s_tmp;
    shfl.sync.bfly.b32 %s_tmp, %s_acc, 4, 0x1f, 0xffffffff;
    add.s32 %s_acc, %s_acc, %s_tmp;
    shfl.sync.bfly.b32 %s_tmp, %s_acc, 2, 0x1f, 0xffffffff;
    add.s32 %s_acc, %s_acc, %s_tmp;
    shfl.sync.bfly.b32 %s_tmp, %s_acc, 1, 0x1f, 0xffffffff;
    add.s32 %s_acc, %s_acc, %s_tmp;

    setp.eq.u32 %p_lane0, %r_lane, 0;
    mul.wide.u32 %rd_row_off, %r_row, 4;
    add.u64 %rd_yptr, %rd_y, %rd_row_off;
    @%p_lane0 st.global.s32 [%rd_yptr], %s_acc;
L_EXIT:
    ret;
}}
"""
    _ = words_per_thr, stride_u32
    return entry, ptx


# ---------------------------------------------------------------------------
# v2 Bare-Metal Deep Microbenchmark Kernels
# ---------------------------------------------------------------------------

def gen_clock_calib_kernel() -> str:
    """Measures exact active SM clock: reads BOTH %clock64 and %globaltimer (ns) in 1 thread."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_clock_calib(
    .param .u32 p_iters,
    .param .u64 p_out_cyc,
    .param .u64 p_out_ns,
    .param .u64 p_out_sink
) {
    .reg .pred %p<2>;
    .reg .u32 %r<3>;
    .reg .f32 %f<5>;
    .reg .u64 %rd<9>;

    ld.param.u32 %r0, [p_iters];
    ld.param.u64 %rd0, [p_out_cyc];
    ld.param.u64 %rd1, [p_out_ns];
    ld.param.u64 %rd2, [p_out_sink];

    mov.f32 %f0, 0f3f800000;
    mov.f32 %f1, 0f3f800001;
    mov.f32 %f2, 0f3f7ffff0;
    mov.f32 %f3, 0f38d1b717;
    mov.u32 %r1, 0;
    mov.u64 %rd3, %globaltimer;
    mov.u64 %rd4, %clock64;
L_CAL:
    fma.rn.f32 %f0, %f0, %f2, %f3;
    fma.rn.f32 %f1, %f1, %f2, %f3;
    fma.rn.f32 %f0, %f0, %f2, %f3;
    fma.rn.f32 %f1, %f1, %f2, %f3;
    add.u32 %r1, %r1, 1;
    setp.lt.u32 %p0, %r1, %r0;
    @%p0 bra L_CAL;
    mov.u64 %rd5, %clock64;
    mov.u64 %rd6, %globaltimer;

    sub.u64 %rd7, %rd5, %rd4;
    sub.u64 %rd8, %rd6, %rd3;
    st.global.u64 [%rd0], %rd7;
    st.global.u64 [%rd1], %rd8;
    add.f32 %f4, %f0, %f1;
    st.global.f32 [%rd2], %f4;
    ret;
}
"""


def gen_vram_copy_once_kernel() -> str:
    """Single non-repeating coalesced 16B/thread copy (eliminates v1 repeat-cache >192 GB/s bug)."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_vram_copy_once(
    .param .u64 p_src,
    .param .u64 p_dst,
    .param .u32 p_n_vec4
) {
    .reg .pred %p0;
    .reg .u32 %r<10>;
    .reg .u64 %rd<5>;

    ld.param.u64 %rd0, [p_src];
    ld.param.u64 %rd1, [p_dst];
    ld.param.u32 %r0, [p_n_vec4];

    mov.u32 %r1, %ctaid.x;
    mov.u32 %r2, %ntid.x;
    mov.u32 %r3, %tid.x;
    mad.lo.u32 %r4, %r1, %r2, %r3;
    setp.ge.u32 %p0, %r4, %r0;
    @%p0 bra L_END;

    mul.wide.u32 %rd2, %r4, 16;
    add.u64 %rd3, %rd0, %rd2;
    add.u64 %rd4, %rd1, %rd2;
    ld.global.cs.v4.u32 {%r5, %r6, %r7, %r8}, [%rd3];
    st.global.cs.v4.u32 [%rd4], {%r5, %r6, %r7, %r8};
L_END:
    ret;
}
"""


def gen_vram_read_once_kernel() -> str:
    """Single non-repeating coalesced 16B/thread read-only sweep (no write traffic)."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_vram_read_once(
    .param .u64 p_src,
    .param .u64 p_out,
    .param .u32 p_n_vec4
) {
    .reg .pred %p<2>;
    .reg .u32 %r<11>;
    .reg .u64 %rd<4>;

    ld.param.u64 %rd0, [p_src];
    ld.param.u64 %rd1, [p_out];
    ld.param.u32 %r0, [p_n_vec4];

    mov.u32 %r1, %ctaid.x;
    mov.u32 %r2, %ntid.x;
    mov.u32 %r3, %tid.x;
    mad.lo.u32 %r4, %r1, %r2, %r3;
    setp.ge.u32 %p0, %r4, %r0;
    @%p0 bra L_END;

    mul.wide.u32 %rd2, %r4, 16;
    add.u64 %rd3, %rd0, %rd2;
    ld.global.cs.v4.u32 {%r5, %r6, %r7, %r8}, [%rd3];
    xor.b32 %r9, %r5, %r6;
    xor.b32 %r10, %r7, %r8;
    xor.b32 %r9, %r9, %r10;
    setp.eq.u32 %p1, %r4, 0;
    @%p1 st.global.u32 [%rd1], %r9;
L_END:
    ret;
}
"""


def gen_chase_mode_kernel(cache_op: str = "ca") -> tuple[str, str]:
    """Single-thread pointer chase parameterized by cache op (.ca, .cg, .nc, .cs)."""
    if cache_op not in ("ca", "cg", "nc", "cs"):
        raise ValueError(f"bad cache_op: {cache_op}")
    entry = f"k_chase_{cache_op}"
    ptx = f""".version 7.0
.target sm_75
.address_size 64
.visible .entry {entry}(
    .param .u64 p_buf,
    .param .u32 p_iters,
    .param .u64 p_out_cyc,
    .param .u64 p_out_sink
) {{
    .reg .pred %p<2>;
    .reg .u32 %r<4>;
    .reg .u64 %rd<9>;

    ld.param.u64 %rd0, [p_buf];
    ld.param.u32 %r0, [p_iters];
    ld.param.u64 %rd1, [p_out_cyc];
    ld.param.u64 %rd2, [p_out_sink];

    mov.u32 %r1, 0;
    mov.u32 %r2, 0;
    mov.u64 %rd5, %clock64;
L_LOOP:
    mul.wide.u32 %rd3, %r1, 4;
    add.u64 %rd4, %rd0, %rd3;
    ld.global.{cache_op}.u32 %r1, [%rd4];
    add.u32 %r2, %r2, 1;
    setp.lt.u32 %p0, %r2, %r0;
    @%p0 bra L_LOOP;
    mov.u64 %rd6, %clock64;

    sub.u64 %rd7, %rd6, %rd5;
    st.global.u64 [%rd1], %rd7;
    cvt.u64.u32 %rd8, %r1;
    st.global.u64 [%rd2], %rd8;
    ret;
}}
"""
    return entry, ptx


def gen_shared_bank_conflict_kernel(stride_words: int) -> tuple[str, str]:
    """Warp-level shared memory access latency for stride=1,2,4,8,16,32 words (1..32-way conflict)."""
    entry = f"k_shbank_s{stride_words}"
    ptx = f""".version 7.0
.target sm_75
.address_size 64
.visible .entry {entry}(
    .param .u32 p_iters,
    .param .u64 p_out_cyc,
    .param .u64 p_out_sink
) {{
    .shared .align 16 .u32 sh_buf[4096];
    .reg .pred %p<2>;
    .reg .u32 %r<9>;
    .reg .u64 %rd<7>;

    ld.param.u32 %r0, [p_iters];
    ld.param.u64 %rd1, [p_out_cyc];
    ld.param.u64 %rd2, [p_out_sink];
    cvta.shared.u64 %rd0, sh_buf;

    mov.u32 %r1, %tid.x;
    mul.lo.u32 %r2, %r1, {stride_words};
    and.b32 %r2, %r2, 4095;
    mul.wide.u32 %rd3, %r2, 4;
    add.u64 %rd4, %rd0, %rd3;
    st.u32 [%rd4], %r2;
    bar.sync 0;

    mov.u32 %r3, 0;
    mov.u32 %r4, 0;
    mov.u64 %rd5, %clock64;
L_LOOP:
    ld.u32 %r5, [%rd4];
    add.u32 %r4, %r4, %r5;
    add.u32 %r3, %r3, 1;
    setp.lt.u32 %p0, %r3, %r0;
    @%p0 bra L_LOOP;
    mov.u64 %rd6, %clock64;

    setp.eq.u32 %p1, %r1, 0;
    sub.u64 %rd5, %rd6, %rd5;
    @%p1 st.global.u64 [%rd1], %rd5;
    cvt.u64.u32 %rd3, %r4;
    @%p1 st.global.u64 [%rd2], %rd3;
    ret;
}}
"""
    return entry, ptx


def gen_shfl_latency_kernel() -> str:
    """Dependent serial chain of shfl.sync.bfly.b32 returning exact cycles per shuffle."""
    body = "\n".join(
        "    shfl.sync.bfly.b32 %r2, %r2, 1, 0x1f, 0xffffffff;" for _ in range(8)
    )
    return f""".version 7.0
.target sm_75
.address_size 64
.visible .entry k_shfl_lat(
    .param .u32 p_iters,
    .param .u64 p_out_cyc,
    .param .u64 p_out_sink
) {{
    .reg .pred %p<2>;
    .reg .u32 %r<5>;
    .reg .u64 %rd<5>;

    ld.param.u32 %r0, [p_iters];
    ld.param.u64 %rd0, [p_out_cyc];
    ld.param.u64 %rd1, [p_out_sink];
    mov.u32 %r1, %tid.x;
    mov.u32 %r2, %r1;
    mov.u32 %r3, 0;
    mov.u64 %rd2, %clock64;
L_LOOP:
{body}
    add.u32 %r3, %r3, 1;
    setp.lt.u32 %p0, %r3, %r0;
    @%p0 bra L_LOOP;
    mov.u64 %rd3, %clock64;

    setp.eq.u32 %p1, %r1, 0;
    sub.u64 %rd4, %rd3, %rd2;
    @%p1 st.global.u64 [%rd0], %rd4;
    cvt.u64.u32 %rd2, %r2;
    @%p1 st.global.u64 [%rd1], %rd2;
    ret;
}}
"""


def gen_const_latency_kernel() -> str:
    """Uniform dependent chase inside .const cache (64 KiB pool)."""
    vals = ", ".join(str((i * 17 + 13) & 255) for i in range(256))
    return f""".version 7.0
.target sm_75
.address_size 64
.const .align 16 .u32 c_lut[256] = {{{vals}}};
.visible .entry k_const_lat(
    .param .u32 p_iters,
    .param .u64 p_out_cyc,
    .param .u64 p_out_sink
) {{
    .reg .pred %p<2>;
    .reg .u32 %r<4>;
    .reg .u64 %rd<8>;

    ld.param.u32 %r0, [p_iters];
    ld.param.u64 %rd0, [p_out_cyc];
    ld.param.u64 %rd1, [p_out_sink];
    mov.u64 %rd2, c_lut;
    mov.u32 %r1, 0;
    mov.u32 %r2, 0;
    mov.u64 %rd4, %clock64;
L_LOOP:
    mul.wide.u32 %rd3, %r1, 4;
    add.u64 %rd5, %rd2, %rd3;
    ld.const.u32 %r1, [%rd5];
    add.u32 %r2, %r2, 1;
    setp.lt.u32 %p0, %r2, %r0;
    @%p0 bra L_LOOP;
    mov.u64 %rd6, %clock64;

    sub.u64 %rd7, %rd6, %rd4;
    st.global.u64 [%rd0], %rd7;
    cvt.u64.u32 %rd3, %r1;
    st.global.u64 [%rd1], %rd3;
    ret;
}}
"""


def gen_compute_int32_kernel() -> str:
    """Pure INT32 independent multiply-add throughput."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_cmp_int32(
    .param .u32 p_iters,
    .param .u64 p_out
) {
    .reg .pred %p<2>;
    .reg .u32 %r<14>;
    .reg .u64 %rd0;

    ld.param.u32 %r0, [p_iters];
    ld.param.u64 %rd0, [p_out];
    mov.u32 %r1, 1; mov.u32 %r2, 2; mov.u32 %r3, 3; mov.u32 %r4, 4;
    mov.u32 %r5, 5; mov.u32 %r6, 6; mov.u32 %r7, 7; mov.u32 %r8, 8;
    mov.u32 %r9, 1664525; mov.u32 %r10, 1013904223;
    mov.u32 %r11, 0;
L_LOOP:
    mad.lo.u32 %r1, %r1, %r9, %r10;
    mad.lo.u32 %r2, %r2, %r9, %r10;
    mad.lo.u32 %r3, %r3, %r9, %r10;
    mad.lo.u32 %r4, %r4, %r9, %r10;
    mad.lo.u32 %r5, %r5, %r9, %r10;
    mad.lo.u32 %r6, %r6, %r9, %r10;
    mad.lo.u32 %r7, %r7, %r9, %r10;
    mad.lo.u32 %r8, %r8, %r9, %r10;
    mad.lo.u32 %r1, %r1, %r9, %r10;
    mad.lo.u32 %r2, %r2, %r9, %r10;
    mad.lo.u32 %r3, %r3, %r9, %r10;
    mad.lo.u32 %r4, %r4, %r9, %r10;
    mad.lo.u32 %r5, %r5, %r9, %r10;
    mad.lo.u32 %r6, %r6, %r9, %r10;
    mad.lo.u32 %r7, %r7, %r9, %r10;
    mad.lo.u32 %r8, %r8, %r9, %r10;
    add.u32 %r11, %r11, 1;
    setp.lt.u32 %p0, %r11, %r0;
    @%p0 bra L_LOOP;

    xor.b32 %r1, %r1, %r2; xor.b32 %r1, %r1, %r3; xor.b32 %r1, %r1, %r4;
    xor.b32 %r1, %r1, %r5; xor.b32 %r1, %r1, %r6; xor.b32 %r1, %r1, %r7; xor.b32 %r1, %r1, %r8;
    mov.u32 %r11, %ctaid.x;
    mov.u32 %r12, %ntid.x;
    mov.u32 %r13, %tid.x;
    mad.lo.u32 %r13, %r11, %r12, %r13;
    setp.eq.u32 %p1, %r13, 0;
    @%p1 st.global.u32 [%rd0], %r1;
    ret;
}
"""


def gen_compute_dual_fp32_int32_kernel() -> str:
    """Interleaved independent FP32 FMA + INT32 IMAD proving Turing concurrent datapaths."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_cmp_dual(
    .param .u32 p_iters,
    .param .u64 p_out
) {
    .reg .pred %p<2>;
    .reg .u32 %r<10>;
    .reg .f32 %f<7>;
    .reg .u64 %rd0;

    ld.param.u32 %r0, [p_iters];
    ld.param.u64 %rd0, [p_out];
    mov.f32 %f0, 0f3f800000; mov.f32 %f1, 0f3f800001; mov.f32 %f2, 0f3f800002; mov.f32 %f3, 0f3f800003;
    mov.f32 %f4, 0f3f7ffff0; mov.f32 %f5, 0f38d1b717;
    mov.u32 %r1, 1; mov.u32 %r2, 2; mov.u32 %r3, 3; mov.u32 %r4, 4;
    mov.u32 %r5, 1664525; mov.u32 %r6, 1013904223;
    mov.u32 %r7, 0;
L_LOOP:
    fma.rn.f32 %f0, %f0, %f4, %f5; mad.lo.u32 %r1, %r1, %r5, %r6;
    fma.rn.f32 %f1, %f1, %f4, %f5; mad.lo.u32 %r2, %r2, %r5, %r6;
    fma.rn.f32 %f2, %f2, %f4, %f5; mad.lo.u32 %r3, %r3, %r5, %r6;
    fma.rn.f32 %f3, %f3, %f4, %f5; mad.lo.u32 %r4, %r4, %r5, %r6;
    fma.rn.f32 %f0, %f0, %f4, %f5; mad.lo.u32 %r1, %r1, %r5, %r6;
    fma.rn.f32 %f1, %f1, %f4, %f5; mad.lo.u32 %r2, %r2, %r5, %r6;
    fma.rn.f32 %f2, %f2, %f4, %f5; mad.lo.u32 %r3, %r3, %r5, %r6;
    fma.rn.f32 %f3, %f3, %f4, %f5; mad.lo.u32 %r4, %r4, %r5, %r6;
    add.u32 %r7, %r7, 1;
    setp.lt.u32 %p0, %r7, %r0;
    @%p0 bra L_LOOP;

    add.f32 %f6, %f0, %f1; add.f32 %f6, %f6, %f2; add.f32 %f6, %f6, %f3;
    xor.b32 %r1, %r1, %r2; xor.b32 %r1, %r1, %r3; xor.b32 %r1, %r1, %r4;
    mov.u32 %r7, %ctaid.x;
    mov.u32 %r8, %ntid.x;
    mov.u32 %r9, %tid.x;
    mad.lo.u32 %r9, %r7, %r8, %r9;
    setp.eq.u32 %p1, %r9, 0;
    @%p1 st.global.f32 [%rd0], %f6;
    @%p1 st.global.u32 [%rd0 + 4], %r1;
    ret;
}
"""


# ---------------------------------------------------------------------------
# v3 Star-to-Star True Micro-Probes (Fixed bank conflicts, 16+16 dual-issue,
# serial ALU/SFU latencies, coalescing stride curve, bar.sync latency)
# ---------------------------------------------------------------------------

def gen_true_smem_bank_chase_kernel() -> str:
    """TRUE 1..32-way bank-conflict dependent pointer-chase (4 pages x 1024 words = 16 KiB)."""
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_smem_bank_chase(
    .param .u64 p_out,
    .param .u32 p_stride_words,
    .param .u32 p_iters
) {
    .shared .align 16 .u32 sh_ring[4096];
    .reg .pred %p<3>;
    .reg .u32 %r<10>;
    .reg .u64 %rd<7>;

    mov.u32 %r0, %tid.x;
    mov.u32 %r1, %ntid.x;
    ld.param.u64 %rd0, [p_out];
    ld.param.u32 %r2, [p_stride_words];
    ld.param.u32 %r3, [p_iters];
    cvta.shared.u64 %rd1, sh_ring;

    mov.u32 %r4, %r0;
L_INIT:
    setp.lt.u32 %p0, %r4, 4096;
    @!%p0 bra L_INIT_DONE;
    add.u32 %r5, %r4, 1024;
    and.b32 %r5, %r5, 4095;
    mul.wide.u32 %rd2, %r4, 4;
    add.u64 %rd3, %rd1, %rd2;
    st.u32 [%rd3], %r5;
    add.u32 %r4, %r4, %r1;
    bra L_INIT;
L_INIT_DONE:
    bar.sync 0;

    and.b32 %r6, %r0, 31;
    mul.lo.u32 %r7, %r6, %r2;
    and.b32 %r7, %r7, 1023;
    mov.u32 %r8, 0;
    mov.u64 %rd4, %clock64;
L_CHASE:
    mul.wide.u32 %rd2, %r7, 4;
    add.u64 %rd3, %rd1, %rd2;
    ld.u32 %r7, [%rd3];
    add.u32 %r8, %r8, 1;
    setp.lt.u32 %p1, %r8, %r3;
    @%p1 bra L_CHASE;
    mov.u64 %rd5, %clock64;

    sub.u64 %rd6, %rd5, %rd4;
    setp.eq.u32 %p2, %r0, 0;
    @%p2 st.global.u64 [%rd0], %rd6;
    mul.wide.u32 %rd2, %r0, 4;
    add.u64 %rd3, %rd0, %rd2;
    st.global.u32 [%rd3 + 8], %r7;
    ret;
}
"""


def gen_true_dual_issue_kernel(dual: bool = True) -> tuple[str, str]:
    """16 fma.rn.f32 vs 16 fma.rn.f32 + 16 mad.lo.u32 (32 ops/iter -> proves Turing dual pipe!)."""
    entry = "k_dual_both" if dual else "k_dual_fp32"
    lines = []
    for _ in range(4):
        for j in range(4):
            lines.append(f"    fma.rn.f32 %f{j}, %f{j}, %f4, %f5;")
            if dual:
                lines.append(f"    mad.lo.u32 %r{4+j}, %r{4+j}, %r8, %r9;")
    body = "\n".join(lines)
    ptx = f""".version 7.0
.target sm_75
.address_size 64
.visible .entry {entry}(
    .param .u64 p_out,
    .param .f32 p_fa,
    .param .u32 p_ia,
    .param .u32 p_iters
) {{
    .reg .pred %p<2>;
    .reg .f32 %f<6>;
    .reg .u32 %r<11>;
    .reg .u64 %rd<5>;

    mov.u32 %r0, %tid.x;
    ld.param.u64 %rd0, [p_out];
    ld.param.f32 %f4, [p_fa];
    ld.param.u32 %r8, [p_ia];
    ld.param.u32 %r1, [p_iters];
    cvt.rn.f32.u32 %f0, %r0;
    mov.f32 %f1, %f0; mov.f32 %f2, %f0; mov.f32 %f3, %f0;
    mov.f32 %f5, 0f38d1b717;
    mov.u32 %r4, %r0; mov.u32 %r5, %r0; mov.u32 %r6, %r0; mov.u32 %r7, %r0;
    mov.u32 %r9, 1; mov.u32 %r2, 0;
    bar.sync 0;
    mov.u64 %rd1, %clock64;
L_LOOP:
{body}
    add.u32 %r2, %r2, 1;
    setp.lt.u32 %p0, %r2, %r1;
    @%p0 bra L_LOOP;
    mov.u64 %rd2, %clock64;

    sub.u64 %rd3, %rd2, %rd1;
    setp.eq.u32 %p1, %r0, 0;
    @%p1 st.global.u64 [%rd0], %rd3;
    add.f32 %f0, %f0, %f1; add.f32 %f2, %f2, %f3; add.f32 %f0, %f0, %f2;
    add.u32 %r4, %r4, %r5; add.u32 %r6, %r6, %r7; add.u32 %r4, %r4, %r6;
    cvt.rni.u32.f32 %r10, %f0;
    add.u32 %r10, %r10, %r4;
    mul.wide.u32 %rd4, %r0, 4;
    add.u64 %rd4, %rd0, %rd4;
    @%p1 st.global.u32 [%rd4 + 8], %r10;
    ret;
}}
"""
    return entry, ptx


_SERIAL_OPS = {
    "fma_f32":   ("fma.rn.f32 %f0, %f0, %f1, %f2;", "mov.b32 %r3, %f0;"),
    "fma_f16x2": ("fma.rn.f16x2 %b0, %b0, %b1, %b2;", "mov.b32 %r3, %b0;"),
    "mad_u32":   ("mad.lo.u32 %r3, %r3, %r4, %r5;", ""),
    "dp4a_s32":  ("dp4a.s32.s32 %s0, %s1, %s2, %s0;", "mov.b32 %r3, %s0;"),
    "rsqrt_sfu": ("rsqrt.approx.f32 %f0, %f0;", "mov.b32 %r3, %f0;"),
    "ex2_sfu":   ("neg.f32 %f0, %f0;\n    ex2.approx.f32 %f0, %f0;", "mov.b32 %r3, %f0;"),
}


def gen_serial_latency_kernel(op_key: str) -> tuple[str, str]:
    insn, sink = _SERIAL_OPS[op_key]
    entry = f"k_lat_{op_key}"
    unroll = "\n".join([f"    {insn}"] * 16)
    ptx = f""".version 7.0
.target sm_75
.address_size 64
.visible .entry {entry}(
    .param .u64 p_out,
    .param .f32 p_fa,
    .param .u32 p_ua,
    .param .u32 p_iters
) {{
    .reg .pred %p<2>;
    .reg .f32 %f<3>;
    .reg .b32 %b<3>;
    .reg .s32 %s<3>;
    .reg .u32 %r<6>;
    .reg .u64 %rd<4>;

    mov.u32 %r0, %tid.x;
    ld.param.u64 %rd0, [p_out];
    ld.param.f32 %f1, [p_fa];
    ld.param.u32 %r4, [p_ua];
    ld.param.u32 %r1, [p_iters];
    cvt.rn.f32.u32 %f0, %r0;
    add.f32 %f0, %f0, 0f3f000000;
    mov.f32 %f2, 0f38d1b717;
    mov.b32 %b0, %r4; mov.b32 %b1, 0x3bff3bff; mov.b32 %b2, 0x14001400;
    mov.u32 %r3, %r0; mov.u32 %r5, 1;
    mov.b32 %s0, %r0; mov.b32 %s1, %r4; mov.s32 %s2, 0x01010101;
    mov.u32 %r2, 0;
    mov.u64 %rd1, %clock64;
L_LOOP:
{unroll}
    add.u32 %r2, %r2, 1;
    setp.lt.u32 %p0, %r2, %r1;
    @%p0 bra L_LOOP;
    mov.u64 %rd2, %clock64;

    sub.u64 %rd3, %rd2, %rd1;
    setp.eq.u32 %p1, %r0, 0;
    @%p1 st.global.u64 [%rd0], %rd3;
    {sink}
    @%p1 st.global.u32 [%rd0 + 8], %r3;
    ret;
}}
"""
    return entry, ptx


def gen_coalesce_stride_kernel(cache_op: str = "cg") -> tuple[str, str]:
    entry = f"k_coal_stride_{cache_op}"
    ptx = f""".version 7.0
.target sm_75
.address_size 64
.visible .entry {entry}(
    .param .u64 p_buf,
    .param .u64 p_out,
    .param .u32 p_stride_words,
    .param .u32 p_mask_words,
    .param .u32 p_iters
) {{
    .reg .pred %p<2>;
    .reg .u32 %r<13>;
    .reg .u64 %rd<7>;

    mov.u32 %r0, %tid.x;
    mov.u32 %r1, %ctaid.x;
    mov.u32 %r2, %ntid.x;
    mov.u32 %r11, %nctaid.x;
    mad.lo.u32 %r3, %r1, %r2, %r0;
    ld.param.u64 %rd0, [p_buf];
    ld.param.u64 %rd1, [p_out];
    ld.param.u32 %r4, [p_stride_words];
    ld.param.u32 %r5, [p_mask_words];
    ld.param.u32 %r6, [p_iters];

    mul.lo.u32 %r7, %r3, %r4;
    mul.lo.u32 %r12, %r2, %r11;
    mul.lo.u32 %r12, %r12, %r4;
    mov.u32 %r8, 0;
    mov.u32 %r9, 0;
    mov.u64 %rd2, %clock64;
L_LOOP:
    and.b32 %r10, %r7, %r5;
    mul.wide.u32 %rd3, %r10, 4;
    add.u64 %rd3, %rd0, %rd3;
    ld.global.{cache_op}.u32 %r10, [%rd3];
    xor.b32 %r9, %r9, %r10;
    add.u32 %r7, %r7, %r12;
    add.u32 %r8, %r8, 1;
    setp.lt.u32 %p0, %r8, %r6;
    @%p0 bra L_LOOP;
    mov.u64 %rd4, %clock64;

    sub.u64 %rd5, %rd4, %rd2;
    setp.eq.u32 %p1, %r3, 0;
    @%p1 st.global.u64 [%rd1], %rd5;
    @%p1 st.global.u32 [%rd1 + 8], %r9;
    ret;
}}
"""
    return entry, ptx


def gen_bar_sync_latency_kernel() -> str:
    return """.version 7.0
.target sm_75
.address_size 64
.visible .entry k_bar_sync_lat(
    .param .u64 p_out,
    .param .u32 p_iters
) {
    .reg .pred %p<2>;
    .reg .u32 %r<3>;
    .reg .u64 %rd<4>;

    mov.u32 %r0, %tid.x;
    ld.param.u64 %rd0, [p_out];
    ld.param.u32 %r1, [p_iters];
    mov.u32 %r2, 0;
    bar.sync 0;
    mov.u64 %rd1, %clock64;
L_LOOP:
    bar.sync 0;
    add.u32 %r2, %r2, 1;
    setp.lt.u32 %p0, %r2, %r1;
    @%p0 bra L_LOOP;
    mov.u64 %rd2, %clock64;

    sub.u64 %rd3, %rd2, %rd1;
    setp.eq.u32 %p1, %r0, 0;
    @%p1 st.global.u64 [%rd0], %rd3;
    ret;
}
"""
