/*
 * cpu_probe.c (v3 Atlas) - Complete Willow Cove i5-11320H bare-metal probe (zero inline asm, zero admin).
 * Measures: 20-pt cache chase (4K..32M), 10-pt dTLB (16..4096p), 8x8 T0..T7 coherence matrix,
 * 1T/2T/3T/4C/6T/8T Read/Copy/Triad/NT-Copy/NT-Triad BW, AVX2/AVX-512F/VNNI throughput & serial latency.
 * Compile: gcc -O3 -march=native -Wall -Wextra -o cpu_probe.exe cpu_probe.c
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <immintrin.h>
#include <malloc.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static volatile uint64_t g_sink_u64 = 0;
static volatile double g_sink_f64 = 0.0;

static double qpc_ns(LARGE_INTEGER t0, LARGE_INTEGER t1, LARGE_INTEGER f) {
    return ((double)(t1.QuadPart - t0.QuadPart) * 1e9) / (double)f.QuadPart;
}

static int cmp_d(const void *a, const void *b) {
    double d = *(const double *)a - *(const double *)b;
    return (d > 0.0) - (d < 0.0);
}

/* Sattolo single-cycle pointer-chase over arbitrary address array */
static void chase_addrs(uintptr_t *addrs, size_t n, size_t steps, LARGE_INTEGER f, double *min_ns, double *med_ns) {
    uint64_t s = 0x9E3779B97F4A7C15ULL ^ (uint64_t)n * 2654435761ULL;
    for (size_t i = n - 1; i > 0; --i) {
        s ^= s << 13; s ^= s >> 7; s ^= s << 17;
        size_t j = (size_t)(s % i);
        uintptr_t tmp = addrs[i]; addrs[i] = addrs[j]; addrs[j] = tmp;
    }
    for (size_t i = 0; i < n; ++i) {
        *(void **)addrs[i] = (void *)addrs[(i + 1) % n];
    }
    void *p = (void *)addrs[0];
    size_t warm = (n * 2 < 200000) ? n * 2 : 200000;
    for (size_t k = 0; k < warm; ++k) p = *(void **)p;

    double r[5];
    LARGE_INTEGER t0, t1;
    for (int t = 0; t < 5; ++t) {
        QueryPerformanceCounter(&t0);
        for (size_t k = 0; k < steps; k += 8) {
            p = *(void **)p; p = *(void **)p; p = *(void **)p; p = *(void **)p;
            p = *(void **)p; p = *(void **)p; p = *(void **)p; p = *(void **)p;
        }
        QueryPerformanceCounter(&t1);
        r[t] = qpc_ns(t0, t1, f) / (double)steps;
    }
    g_sink_u64 ^= (uintptr_t)p;
    qsort(r, 5, sizeof(double), cmp_d);
    *min_ns = r[0];
    *med_ns = r[2];
}

/* ---------- 8x8 Logical-Thread Coherence Ping-Pong Matrix ---------- */
typedef struct {
    _Alignas(64) volatile LONG v;
    _Alignas(64) volatile LONG go;
    int n;
    double ns;
} pp_ctx_t;

static DWORD WINAPI pp_ping(LPVOID arg) {
    pp_ctx_t *c = (pp_ctx_t *)arg;
    LARGE_INTEGER f, t0, t1;
    QueryPerformanceFrequency(&f);
    InterlockedIncrement(&c->go);
    while (c->go < 2) { _mm_pause(); }
    QueryPerformanceCounter(&t0);
    for (int i = 0; i < c->n; ++i) {
        while (c->v != 0) { _mm_pause(); }
        InterlockedExchange(&c->v, 1);
    }
    while (c->v != 0) { _mm_pause(); }
    QueryPerformanceCounter(&t1);
    /* 1 round-trip = 2 cache-line handoffs -> report 1-way handoff ns */
    c->ns = qpc_ns(t0, t1, f) / (double)(c->n * 2);
    return 0;
}

static DWORD WINAPI pp_pong(LPVOID arg) {
    pp_ctx_t *c = (pp_ctx_t *)arg;
    InterlockedIncrement(&c->go);
    while (c->go < 2) { _mm_pause(); }
    for (int i = 0; i < c->n; ++i) {
        while (c->v != 1) { _mm_pause(); }
        InterlockedExchange(&c->v, 0);
    }
    return 0;
}

/* ---------- Multi-Thread Bandwidth + Non-Temporal Store ---------- */
typedef struct {
    volatile LONG cnt;
    volatile LONG sense;
    LONG n;
} bar_t;

static void bar_wait(bar_t *b, LONG *ls) {
    LONG s = !*ls; *ls = s;
    if (InterlockedDecrement(&b->cnt) == 0) {
        InterlockedExchange(&b->cnt, b->n);
        InterlockedExchange(&b->sense, s);
    } else {
        while (b->sense != s) { _mm_pause(); }
    }
}

typedef struct {
    const float *a, *b;
    float *c;
    size_t n;
    int tid, nt, core;
    bar_t *bar;
    double gbps[5]; /* Read, Copy, Triad, NT-Copy, NT-Triad */
    double sink;
} bw_ctx_t;

static DWORD WINAPI bw_worker(LPVOID arg) {
    bw_ctx_t *w = (bw_ctx_t *)arg;
    SetThreadAffinityMask(GetCurrentThread(), 1ULL << w->core);
    LONG ls = 0;
    size_t s = ((w->n / 16) * (size_t)w->tid / (size_t)w->nt) * 16;
    size_t e = ((w->n / 16) * (size_t)(w->tid + 1) / (size_t)w->nt) * 16;
    const __m256 vk = _mm256_set1_ps(1.0001f);
    const double mult[5] = {1.0, 2.0, 3.0, 2.0, 3.0};
    LARGE_INTEGER f, t0, t1;
    QueryPerformanceFrequency(&f);
    double local_sink = 0.0;

    for (int m = 0; m < 5; ++m) {
        double best = 0.0;
        for (int rep = 0; rep < 3; ++rep) {
            bar_wait(w->bar, &ls);
            if (w->tid == 0) QueryPerformanceCounter(&t0);
            __m256 acc0 = _mm256_setzero_ps(), acc1 = _mm256_setzero_ps();
            if (m == 0) {
                for (size_t i = s; i < e; i += 16) {
                    acc0 = _mm256_add_ps(acc0, _mm256_load_ps(&w->a[i]));
                    acc1 = _mm256_add_ps(acc1, _mm256_load_ps(&w->a[i + 8]));
                }
                acc0 = _mm256_add_ps(acc0, acc1);
                local_sink += _mm256_cvtss_f32(acc0);
            } else if (m == 1) {
                for (size_t i = s; i < e; i += 8) _mm256_store_ps(&w->c[i], _mm256_load_ps(&w->a[i]));
            } else if (m == 2) {
                for (size_t i = s; i < e; i += 8) _mm256_store_ps(&w->c[i], _mm256_fmadd_ps(_mm256_load_ps(&w->b[i]), vk, _mm256_load_ps(&w->a[i])));
            } else if (m == 3) {
                for (size_t i = s; i < e; i += 8) _mm256_stream_ps(&w->c[i], _mm256_load_ps(&w->a[i]));
                _mm_sfence();
            } else {
                for (size_t i = s; i < e; i += 8) _mm256_stream_ps(&w->c[i], _mm256_fmadd_ps(_mm256_load_ps(&w->b[i]), vk, _mm256_load_ps(&w->a[i])));
                _mm_sfence();
            }
            bar_wait(w->bar, &ls);
            if (w->tid == 0) {
                QueryPerformanceCounter(&t1);
                double g = (mult[m] * (double)w->n * 4.0) / qpc_ns(t0, t1, f);
                if (g > best) best = g;
            }
        }
        if (w->tid == 0) w->gbps[m] = best;
    }
    w->sink = local_sink + w->c[s];
    return 0;
}

static void run_bw_topo(const float *a, const float *b, float *c, size_t n, const int *cores, int nt, double out[5]) {
    bar_t bar = {nt, 0, nt};
    bw_ctx_t ctx[8];
    HANDLE th[8];
    for (int i = 0; i < nt; ++i) {
        ctx[i].a = a; ctx[i].b = b; ctx[i].c = c; ctx[i].n = n;
        ctx[i].tid = i; ctx[i].nt = nt; ctx[i].core = cores[i]; ctx[i].bar = &bar;
        ctx[i].sink = 0.0;
        th[i] = CreateThread(NULL, 0, bw_worker, &ctx[i], 0, NULL);
    }
    WaitForMultipleObjects((DWORD)nt, th, TRUE, INFINITE);
    for (int m = 0; m < 5; ++m) out[m] = ctx[0].gbps[m];
    for (int i = 0; i < nt; ++i) { g_sink_f64 += ctx[i].sink; CloseHandle(th[i]); }
}

/* ---------- ISA Throughput (1T/4T) & Serial Latency ---------- */
typedef struct { int core, mode; uint64_t iters; volatile LONG *rdy, *go; double sink; } isa_t;
static DWORD WINAPI isa_worker(LPVOID arg) {
    isa_t *t = (isa_t *)arg;
    SetThreadAffinityMask(GetCurrentThread(), 1ULL << t->core);
    InterlockedIncrement(t->rdy);
    while (!*t->go) { _mm_pause(); }
    uint64_t it = t->iters;
    if (t->mode == 0) {
        __m256 a = _mm256_set1_ps(0.99991f), b = _mm256_set1_ps(1e-5f);
        __m256 x0=_mm256_set1_ps(1),x1=_mm256_set1_ps(1.1f),x2=_mm256_set1_ps(1.2f),x3=_mm256_set1_ps(1.3f);
        __m256 x4=_mm256_set1_ps(1.4f),x5=_mm256_set1_ps(1.5f),x6=_mm256_set1_ps(1.6f),x7=_mm256_set1_ps(1.7f);
        for (uint64_t i=0;i<it;++i){x0=_mm256_fmadd_ps(x0,a,b);x1=_mm256_fmadd_ps(x1,a,b);x2=_mm256_fmadd_ps(x2,a,b);x3=_mm256_fmadd_ps(x3,a,b);x4=_mm256_fmadd_ps(x4,a,b);x5=_mm256_fmadd_ps(x5,a,b);x6=_mm256_fmadd_ps(x6,a,b);x7=_mm256_fmadd_ps(x7,a,b);}
        t->sink = _mm256_cvtss_f32(_mm256_add_ps(_mm256_add_ps(x0,x1),_mm256_add_ps(_mm256_add_ps(x2,x3),_mm256_add_ps(_mm256_add_ps(x4,x5),_mm256_add_ps(x6,x7)))));
    } else if (t->mode == 1) {
#if defined(__AVX512F__)
        __m512 a = _mm512_set1_ps(0.99991f), b = _mm512_set1_ps(1e-5f);
        __m512 x0=_mm512_set1_ps(1),x1=_mm512_set1_ps(1.1f),x2=_mm512_set1_ps(1.2f),x3=_mm512_set1_ps(1.3f);
        __m512 x4=_mm512_set1_ps(1.4f),x5=_mm512_set1_ps(1.5f),x6=_mm512_set1_ps(1.6f),x7=_mm512_set1_ps(1.7f);
        for (uint64_t i=0;i<it;++i){x0=_mm512_fmadd_ps(x0,a,b);x1=_mm512_fmadd_ps(x1,a,b);x2=_mm512_fmadd_ps(x2,a,b);x3=_mm512_fmadd_ps(x3,a,b);x4=_mm512_fmadd_ps(x4,a,b);x5=_mm512_fmadd_ps(x5,a,b);x6=_mm512_fmadd_ps(x6,a,b);x7=_mm512_fmadd_ps(x7,a,b);}
        t->sink = _mm512_cvtss_f32(_mm512_add_ps(_mm512_add_ps(x0,x1),_mm512_add_ps(_mm512_add_ps(x2,x3),_mm512_add_ps(_mm512_add_ps(x4,x5),_mm512_add_ps(x6,x7)))));
#endif
    } else {
#if defined(__AVX512VNNI__)
        __m512i a=_mm512_set1_epi32(0x01020304), b=_mm512_set1_epi32(0x04030201);
        __m512i x0=_mm512_setzero_si512(),x1=x0,x2=x0,x3=x0,x4=x0,x5=x0,x6=x0,x7=x0;
        for (uint64_t i=0;i<it;++i){x0=_mm512_dpbusd_epi32(x0,a,b);x1=_mm512_dpbusd_epi32(x1,a,b);x2=_mm512_dpbusd_epi32(x2,a,b);x3=_mm512_dpbusd_epi32(x3,a,b);x4=_mm512_dpbusd_epi32(x4,a,b);x5=_mm512_dpbusd_epi32(x5,a,b);x6=_mm512_dpbusd_epi32(x6,a,b);x7=_mm512_dpbusd_epi32(x7,a,b);}
        __m512i s=_mm512_add_epi32(_mm512_add_epi32(x0,x1),_mm512_add_epi32(_mm512_add_epi32(x2,x3),_mm512_add_epi32(_mm512_add_epi32(x4,x5),_mm512_add_epi32(x6,x7))));
        t->sink = (double)_mm_cvtsi128_si32(_mm512_castsi512_si128(s));
#endif
    }
    return 0;
}

static double run_isa(int mode, int nt, uint64_t iters, LARGE_INTEGER f) {
    int c4[4] = {0, 2, 4, 6};
    volatile LONG rdy = 0, go = 0;
    isa_t ts[4]; HANDLE th[4];
    for (int i = 0; i < nt; ++i) {
        ts[i].core = c4[i]; ts[i].mode = mode; ts[i].iters = iters; ts[i].rdy = &rdy; ts[i].go = &go; ts[i].sink = 0;
        th[i] = CreateThread(NULL, 0, isa_worker, &ts[i], 0, NULL);
    }
    while (rdy < nt) { _mm_pause(); }
    LARGE_INTEGER t0, t1;
    QueryPerformanceCounter(&t0); InterlockedExchange(&go, 1);
    WaitForMultipleObjects((DWORD)nt, th, TRUE, INFINITE);
    QueryPerformanceCounter(&t1);
    for (int i = 0; i < nt; ++i) { g_sink_f64 += ts[i].sink; CloseHandle(th[i]); }
    double ops = (mode == 0) ? 128.0 : ((mode == 1) ? 256.0 : 1024.0);
    return (ops * (double)iters * (double)nt) / qpc_ns(t0, t1, f);
}

static int run_stream_ms(int ms, LARGE_INTEGER f) {
    size_t n = (32ULL * 1024ULL * 1024ULL) / sizeof(float);
    float *buf = (float *)_aligned_malloc(n * sizeof(float), 4096);
    if (!buf) return 1;
    for (size_t i = 0; i < n; ++i) buf[i] = 1.0f;
    LARGE_INTEGER t0, cur; QueryPerformanceCounter(&t0);
    double bytes = 0.0; __m256 acc = _mm256_setzero_ps();
    do {
        for (size_t i = 0; i + 16 <= n; i += 16) {
            acc = _mm256_add_ps(acc, _mm256_load_ps(buf + i));
            acc = _mm256_add_ps(acc, _mm256_load_ps(buf + i + 8));
        }
        bytes += (double)(n * sizeof(float));
        QueryPerformanceCounter(&cur);
    } while (qpc_ns(t0, cur, f) < (double)ms * 1e6);
    g_sink_f64 += _mm256_cvtss_f32(acc);
    _aligned_free(buf);
    printf("{\"stream_read_gbs\":%.3f,\"elapsed_ms\":%.2f}\n", bytes / qpc_ns(t0, cur, f), qpc_ns(t0, cur, f) / 1e6);
    return 0;
}

int main(int argc, char **argv) {
    LARGE_INTEGER f, t0, t1;
    QueryPerformanceFrequency(&f);
    if (argc >= 3 && strcmp(argv[1], "--stream-ms") == 0) {
        return run_stream_ms((int)strtol(argv[2], NULL, 10), f);
    }

    size_t max_mib = 32;
    if (argc >= 2) {
        long p = strtol(argv[1], NULL, 10);
        if (p >= 16 && p <= 32) max_mib = (size_t)p;
    }
    SetThreadAffinityMask(GetCurrentThread(), 1ULL);

    /* 1) 20-point Willow Cove Cache Sweep (4K..32M) */
    const size_t kbs[] = {4,8,16,32,48,64,96,128,256,512,1024,1280,1536,2048,4096,6144,8192,12288,16384,32768};
    const size_t nk = sizeof(kbs) / sizeof(kbs[0]);
    uint8_t *cbuf = (uint8_t *)_aligned_malloc(max_mib * 1024ULL * 1024ULL, 4096);
    uintptr_t *addrs = (uintptr_t *)malloc((max_mib * 1024ULL * 1024ULL / 64ULL) * sizeof(uintptr_t));
    printf("{\"chase\":[");
    int first = 1;
    for (size_t i = 0; i < nk; ++i) {
        if (kbs[i] > max_mib * 1024ULL) break;
        size_t n = (kbs[i] * 1024ULL) / 64ULL;
        for (size_t k = 0; k < n; ++k) addrs[k] = (uintptr_t)(cbuf + k * 64ULL);
        size_t steps = (kbs[i] <= 256) ? 600000ULL : ((kbs[i] <= 4096) ? 240000ULL : 120000ULL);
        double mn = 0, md = 0; chase_addrs(addrs, n, steps, f, &mn, &md);
        if (!first) printf(",");
        first = 0;
        printf("{\"kb\":%llu,\"min_ns\":%.3f,\"med_ns\":%.3f}", (unsigned long long)kbs[i], mn, md);
    }
    printf("],\"tlb_4k\":[");
    const size_t pgs[] = {16,32,64,96,128,256,512,1024,2048,4096};
    for (size_t i = 0; i < 10; ++i) {
        size_t n = pgs[i];
        if (n * 4096ULL > max_mib * 1024ULL * 1024ULL) break;
        for (size_t k = 0; k < n; ++k) addrs[k] = (uintptr_t)(cbuf + k * 4096ULL + ((k & 63) * 64ULL));
        double mn = 0, md = 0; chase_addrs(addrs, n, 160000ULL, f, &mn, &md);
        if (i) printf(",");
        printf("{\"pages\":%llu,\"min_ns\":%.3f,\"med_ns\":%.3f}", (unsigned long long)n, mn, md);
    }
    free(addrs); _aligned_free(cbuf);
    printf("],");

    /* 2) Full 8x8 T0..T7 Coherence Ping-Pong Matrix (15K RTT/pair ~30ms total) */
    double mat[8][8]; memset(mat, 0, sizeof(mat));
    for (int a = 0; a < 8; ++a) {
        for (int b = a + 1; b < 8; ++b) {
            pp_ctx_t ctx; memset(&ctx, 0, sizeof(ctx)); ctx.n = 15000;
            HANDLE ha = CreateThread(0, 0, pp_ping, &ctx, CREATE_SUSPENDED, 0);
            HANDLE hb = CreateThread(0, 0, pp_pong, &ctx, CREATE_SUSPENDED, 0);
            SetThreadAffinityMask(ha, 1ULL << a); SetThreadAffinityMask(hb, 1ULL << b);
            ResumeThread(ha); ResumeThread(hb);
            HANDLE hs[2] = {ha, hb}; WaitForMultipleObjects(2, hs, TRUE, INFINITE);
            CloseHandle(ha); CloseHandle(hb);
            mat[a][b] = mat[b][a] = ctx.ns;
        }
    }
    printf("\"coherence_8x8\":[");
    for (int a = 0; a < 8; ++a) {
        if (a) printf(",");
        printf("[");
        for (int b = 0; b < 8; ++b) { if (b) printf(","); printf("%.2f", mat[a][b]); }
        printf("]");
    }
    printf("],");

    /* 3) 1T/2T/3T/4C/6T/8T Bandwidth + Non-Temporal Store */
    size_t bw_b = max_mib * 1024ULL * 1024ULL;
    size_t nf = bw_b / sizeof(float);
    float *ba = (float *)_aligned_malloc(bw_b, 4096);
    float *bb = (float *)_aligned_malloc(bw_b, 4096);
    float *bc = (float *)_aligned_malloc(bw_b, 4096);
    for (size_t i = 0; i < nf; ++i) { ba[i] = 1.0f; bb[i] = 2.0f; bc[i] = 0.0f; }
    int c1[]={0}, c2[]={0,2}, c3[]={0,2,4}, c4[]={0,2,4,6}, c6[]={0,1,2,3,4,6}, c8[]={0,1,2,3,4,5,6,7};
    const char *tnames[] = {"1T","2T","3T","4C","6T","8T"};
    int *tarrs[] = {c1,c2,c3,c4,c6,c8};
    int tcnts[] = {1,2,3,4,6,8};
    printf("\"bw_scaling\":{");
    for (int k = 0; k < 6; ++k) {
        double o[5]; run_bw_topo(ba, bb, bc, nf, tarrs[k], tcnts[k], o);
        if (k) printf(",");
        printf("\"%s\":{\"r\":%.2f,\"cp\":%.2f,\"tr\":%.2f,\"nt_cp\":%.2f,\"nt_tr\":%.2f}", tnames[k], o[0], o[1], o[2], o[3], o[4]);
    }
    _aligned_free(ba); _aligned_free(bb); _aligned_free(bc);
    printf("},");

    /* 4) Serial ISA Latencies + Boost Clock + 1T/4T Throughput */
    volatile uint64_t lim = 100000000ULL; uint64_t cx = 0;
    QueryPerformanceCounter(&t0); while (cx < lim) { cx++; } QueryPerformanceCounter(&t1);
    g_sink_u64 ^= cx;
    double est_ghz = 1e8 / qpc_ns(t0, t1, f);

    volatile float vf = 1.0f; volatile int vn = 10000000; int N = vn;
    __m128 vs = _mm_set_ss(vf), vm1 = _mm_set_ss(0.999999f), va1 = _mm_set_ss(1e-6f);
    QueryPerformanceCounter(&t0);
    #pragma GCC unroll 1
    for (int i = 0; i < N; ++i) vs = _mm_fmadd_ss(vs, vm1, va1);
    QueryPerformanceCounter(&t1); g_sink_f64 += _mm_cvtss_f32(vs);
    double lat_sfma = qpc_ns(t0, t1, f) / N;

    __m256 v2 = _mm256_set1_ps(vf), m2 = _mm256_set1_ps(0.999999f), a2 = _mm256_set1_ps(1e-6f);
    QueryPerformanceCounter(&t0);
    #pragma GCC unroll 1
    for (int i = 0; i < N; ++i) v2 = _mm256_fmadd_ps(v2, m2, a2);
    QueryPerformanceCounter(&t1); g_sink_f64 += _mm256_cvtss_f32(v2);
    double lat_avx2 = qpc_ns(t0, t1, f) / N;

    double lat_avx512 = -1.0, lat_vnni = -1.0;
#if defined(__AVX512F__)
    __m512 v5 = _mm512_set1_ps(vf), m5 = _mm512_set1_ps(0.999999f), a5 = _mm512_set1_ps(1e-6f);
    QueryPerformanceCounter(&t0);
    #pragma GCC unroll 1
    for (int i = 0; i < N; ++i) v5 = _mm512_fmadd_ps(v5, m5, a5);
    QueryPerformanceCounter(&t1); g_sink_f64 += _mm512_cvtss_f32(v5);
    lat_avx512 = qpc_ns(t0, t1, f) / N;
#endif
#if defined(__AVX512VNNI__)
    __m512i vi = _mm512_set1_epi32(1), vu = _mm512_set1_epi8(1), vw = _mm512_set1_epi8(1);
    QueryPerformanceCounter(&t0);
    #pragma GCC unroll 1
    for (int i = 0; i < N; ++i) vi = _mm512_dpbusd_epi32(vi, vu, vw);
    QueryPerformanceCounter(&t1); g_sink_u64 ^= (uint64_t)_mm_cvtsi128_si32(_mm512_castsi512_si128(vi));
    lat_vnni = qpc_ns(t0, t1, f) / N;
#endif

    printf("\"cpu_clk_est_ghz\":%.3f,\"isa_lat_ns\":{\"scalar_fma\":%.3f,\"avx2_fma\":%.3f,\"avx512_fma\":%.3f,\"avx512_vnni\":%.3f},",
           est_ghz, lat_sfma, lat_avx2, lat_avx512, lat_vnni);
    printf("\"isa_gops\":{\"avx2_fp32_1t\":%.1f,\"avx2_fp32_4t\":%.1f,\"avx512_fp32_1t\":%.1f,\"avx512_fp32_4t\":%.1f,\"avx512_vnni_1t\":%.1f,\"avx512_vnni_4t\":%.1f}}\n",
           run_isa(0,1,6000000ULL,f), run_isa(0,4,6000000ULL,f),
           run_isa(1,1,6000000ULL,f), run_isa(1,4,6000000ULL,f),
           run_isa(2,1,6000000ULL,f), run_isa(2,4,6000000ULL,f));
    return 0;
}
