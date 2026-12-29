"""CUDA 12.6 Driver API (nvcuda.dll) ctypes wrapper + static PTX sm_75 safety validator."""
from __future__ import annotations

import ctypes
import re
from contextlib import contextmanager
from typing import Any

# Verified CUDA 12.x Driver API enums (from docs.nvidia.com/cuda/cuda-driver-api)
CU_JIT_MAX_REGISTERS = 0
CU_JIT_INFO_LOG_BUFFER = 3
CU_JIT_INFO_LOG_BUFFER_SIZE_BYTES = 4
CU_JIT_ERROR_LOG_BUFFER = 5
CU_JIT_ERROR_LOG_BUFFER_SIZE_BYTES = 6
CU_JIT_LOG_VERBOSE = 12

CU_FUNC_ATTRIBUTE_MAX_THREADS_PER_BLOCK = 0
CU_FUNC_ATTRIBUTE_SHARED_SIZE_BYTES = 1
CU_FUNC_ATTRIBUTE_CONST_SIZE_BYTES = 2
CU_FUNC_ATTRIBUTE_LOCAL_SIZE_BYTES = 3
CU_FUNC_ATTRIBUTE_NUM_REGS = 4

CU_MEMHOSTALLOC_PORTABLE = 0x01
CU_EVENT_DEFAULT = 0x0

CU_DEVICE_ATTRIBUTES = {
    "max_threads_per_block": 1,
    "max_shared_mem_per_block": 8,
    "total_constant_mem": 9,
    "warp_size": 10,
    "max_registers_per_block": 12,
    "clock_rate_khz": 13,
    "multiprocessor_count": 16,
    "pci_bus_id": 33,
    "memory_clock_rate_khz": 36,
    "global_memory_bus_width_bits": 37,
    "l2_cache_size_bytes": 38,
    "max_threads_per_sm": 39,
    "async_engine_count": 40,
    "unified_addressing": 41,
    "compute_cap_major": 75,
    "compute_cap_minor": 76,
    "global_l1_cache_supported": 79,
    "local_l1_cache_supported": 80,
    "max_shared_mem_per_sm": 81,
    "max_registers_per_sm": 82,
    "max_blocks_per_sm": 106,
}

# Strict static PTX safety denylist (blocks bus-locking, MMIO/sys fences, traps, unbounded delays/externs)
_DENY_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("atom", re.compile(r"\batom\.", re.IGNORECASE)),
    ("red", re.compile(r"\bred\.", re.IGNORECASE)),
    ("membar.sys", re.compile(r"\bmembar\.sys\b", re.IGNORECASE)),
    ("fence.sc.sys", re.compile(r"\bfence(?:\.[a-z0-9_]+)*\.sys\b", re.IGNORECASE)),
    ("trap", re.compile(r"\btrap\s*;", re.IGNORECASE)),
    ("brkpt", re.compile(r"\bbrkpt\s*;", re.IGNORECASE)),
    ("nanosleep", re.compile(r"\bnanosleep\b", re.IGNORECASE)),
    ("syscall", re.compile(r"\bsyscall\b", re.IGNORECASE)),
    ("pmevent", re.compile(r"\bpmevent\b", re.IGNORECASE)),
    (".extern", re.compile(r"^\s*\.extern\b", re.MULTILINE | re.IGNORECASE)),
    (".global", re.compile(r"^\s*\.global\b", re.MULTILINE | re.IGNORECASE)),
]

_SHARED_DECL_RE = re.compile(
    r"\.shared\b[^;]*\[\s*(\d+)\s*\]\s*;", re.IGNORECASE
)
_SHARED_ELEM_RE = re.compile(r"\.(b8|u8|s8|b16|u16|s16|f16|b32|u32|s32|f32|b64|u64|s64|f64)\b", re.IGNORECASE)
_ELEM_BYTES = {
    "b8": 1, "u8": 1, "s8": 1,
    "b16": 2, "u16": 2, "s16": 2, "f16": 2,
    "b32": 4, "u32": 4, "s32": 4, "f32": 4,
    "b64": 8, "u64": 8, "s64": 8, "f64": 8,
}
_MAXNREG_RE = re.compile(r"\.maxnreg\s+(\d+)", re.IGNORECASE)


class PTXValidationError(ValueError):
    """Raised when PTX fails static admission checks prior to driver JIT."""


class CudaDriverError(RuntimeError):
    """Raised on any non-zero CUresult returned by nvcuda.dll."""


def _strip_ptx_comments(src: str) -> str:
    no_block = re.sub(r"/\*.*?\*/", "", src, flags=re.DOTALL)
    return re.sub(r"//[^\n]*", "", no_block)


def validate_ptx(
    src: str,
    max_shared_bytes: int = 49152,
    max_nreg: int = 128,
) -> dict[str, Any]:
    """Static safety admission gate run BEFORE cuModuleLoadDataEx."""
    if not src or not src.strip():
        raise PTXValidationError("Empty PTX source.")
    clean = _strip_ptx_comments(src)

    if not re.search(r"\.target\s+sm_75\b", clean):
        raise PTXValidationError("Missing required '.target sm_75' directive.")
    if not re.search(r"\.address_size\s+64\b", clean):
        raise PTXValidationError("Missing required '.address_size 64' directive.")
    if not re.search(r"\.visible\s+\.entry\s+\w+", clean):
        raise PTXValidationError("Missing '.visible .entry' kernel definition.")
    if not re.search(r"\bret\s*;", clean):
        raise PTXValidationError("Missing 'ret;' terminator.")

    for name, pat in _DENY_PATTERNS:
        m = pat.search(clean)
        if m:
            raise PTXValidationError(f"Denied PTX construct '{name}': {m.group(0)!r}")

    # Shift-left PTX rule: special regs (%tid, %ctaid, %ntid) may only appear in mov instructions
    for raw_ln in clean.splitlines():
        st = raw_ln.strip()
        if re.search(r"%(?:tid|ctaid|ntid|nctaid)\.[xyz]\b", st):
            if not re.match(r"^(?:@!?%?\w+\s+)?mov\.", st):
                raise PTXValidationError(
                    f"Special register used directly in non-mov instruction: {st!r}"
                )

    total_shared = 0
    for m in _SHARED_DECL_RE.finditer(clean):
        decl = m.group(0)
        count = int(m.group(1))
        em = _SHARED_ELEM_RE.search(decl)
        elem_sz = _ELEM_BYTES[em.group(1).lower()] if em else 1
        total_shared += count * elem_sz
    if total_shared > max_shared_bytes:
        raise PTXValidationError(
            f"Static .shared size {total_shared} B exceeds limit {max_shared_bytes} B."
        )

    maxnreg_vals = [int(x) for x in _MAXNREG_RE.findall(clean)]
    for nr in maxnreg_vals:
        if nr <= 0 or nr > max_nreg:
            raise PTXValidationError(f".maxnreg {nr} out of allowed bounds (1..{max_nreg}).")

    # Verify bar.sync / barrier.sync are NOT inside a predicated/branch-skipped region before the bar.
    # Simple conservative check: if a kernel contains bar.sync, reject any '@%p bra' or '@!%p bra'
    # targeting a label AFTER a bar.sync from BEFORE it (potential divergent barrier deadlock).
    # Split on ';' as well as newlines so single-line '@%p0 ret; bar.sync 0;' is caught!
    raw_parts = re.split(r"(?<=[;:])\s*|\n+", clean)
    lines = [ln.strip() for ln in raw_parts if ln.strip()]
    bar_indices = [i for i, ln in enumerate(lines) if re.search(r"\bbar(?:rier)?\.sync\b", ln)]
    if bar_indices:
        labels: dict[str, int] = {}
        for i, ln in enumerate(lines):
            lm = re.match(r"^([A-Za-z_$][A-Za-z0-9_$]*)\s*:", ln)
            if lm:
                labels[lm.group(1)] = i
        for i, ln in enumerate(lines):
            # Conditional branch or predicated return before a barrier can skip threads past bar.sync
            bm = re.search(r"@!?%?[A-Za-z0-9_]+\s+bra(?:\.uni)?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*;", ln)
            if bm and bm.group(1) in labels:
                tgt = labels[bm.group(1)]
                for bi in bar_indices:
                    if i < bi < tgt:
                        raise PTXValidationError(
                            f"Potential divergent branch '{ln}' skips bar.sync at stmt {bi} -> '{bm.group(1)}'."
                        )
            if re.search(r"@!?%?[A-Za-z0-9_]+\s+(?:ret|exit)\s*;", ln):
                for bi in bar_indices:
                    if i < bi:
                        raise PTXValidationError(
                            f"Conditional early return '{ln}' before bar.sync at stmt {bi} risks deadlock."
                        )

    return {
        "static_shared_bytes": total_shared,
        "maxnreg": maxnreg_vals,
        "has_barrier": bool(bar_indices),
    }


class CudaDriver:
    """Thin ctypes interface to Windows nvcuda.dll with explicit error reporting."""

    def __init__(self, dll_path: str = "nvcuda.dll"):
        self.lib = ctypes.WinDLL(dll_path)
        self._bind()
        self._check(self.lib.cuInit(0), "cuInit")

    def _bind(self) -> None:
        L = self.lib
        L.cuInit.argtypes = [ctypes.c_uint]
        L.cuInit.restype = ctypes.c_int

        L.cuDriverGetVersion.argtypes = [ctypes.POINTER(ctypes.c_int)]
        L.cuDriverGetVersion.restype = ctypes.c_int

        L.cuGetErrorName.argtypes = [ctypes.c_int, ctypes.POINTER(ctypes.c_char_p)]
        L.cuGetErrorName.restype = ctypes.c_int
        L.cuGetErrorString.argtypes = [ctypes.c_int, ctypes.POINTER(ctypes.c_char_p)]
        L.cuGetErrorString.restype = ctypes.c_int

        L.cuDeviceGet.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_int]
        L.cuDeviceGet.restype = ctypes.c_int
        L.cuDeviceGetName.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_int]
        L.cuDeviceGetName.restype = ctypes.c_int
        L.cuDeviceGetAttribute.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_int, ctypes.c_int]
        L.cuDeviceGetAttribute.restype = ctypes.c_int

        L.cuCtxCreate_v2.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_uint, ctypes.c_int]
        L.cuCtxCreate_v2.restype = ctypes.c_int
        L.cuCtxDestroy_v2.argtypes = [ctypes.c_void_p]
        L.cuCtxDestroy_v2.restype = ctypes.c_int
        L.cuCtxSynchronize.argtypes = []
        L.cuCtxSynchronize.restype = ctypes.c_int

        L.cuMemGetInfo_v2.argtypes = [ctypes.POINTER(ctypes.c_size_t), ctypes.POINTER(ctypes.c_size_t)]
        L.cuMemGetInfo_v2.restype = ctypes.c_int
        L.cuMemAlloc_v2.argtypes = [ctypes.POINTER(ctypes.c_uint64), ctypes.c_size_t]
        L.cuMemAlloc_v2.restype = ctypes.c_int
        L.cuMemFree_v2.argtypes = [ctypes.c_uint64]
        L.cuMemFree_v2.restype = ctypes.c_int

        L.cuMemHostAlloc.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_size_t, ctypes.c_uint]
        L.cuMemHostAlloc.restype = ctypes.c_int
        L.cuMemFreeHost.argtypes = [ctypes.c_void_p]
        L.cuMemFreeHost.restype = ctypes.c_int

        L.cuMemcpyHtoD_v2.argtypes = [ctypes.c_uint64, ctypes.c_void_p, ctypes.c_size_t]
        L.cuMemcpyHtoD_v2.restype = ctypes.c_int
        L.cuMemcpyHtoDAsync_v2.argtypes = [ctypes.c_uint64, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p]
        L.cuMemcpyHtoDAsync_v2.restype = ctypes.c_int
        L.cuMemcpyDtoH_v2.argtypes = [ctypes.c_void_p, ctypes.c_uint64, ctypes.c_size_t]
        L.cuMemcpyDtoH_v2.restype = ctypes.c_int

        L.cuStreamCreate.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_uint]
        L.cuStreamCreate.restype = ctypes.c_int
        L.cuStreamDestroy_v2.argtypes = [ctypes.c_void_p]
        L.cuStreamDestroy_v2.restype = ctypes.c_int
        L.cuStreamSynchronize.argtypes = [ctypes.c_void_p]
        L.cuStreamSynchronize.restype = ctypes.c_int

        L.cuEventCreate.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_uint]
        L.cuEventCreate.restype = ctypes.c_int
        L.cuEventDestroy_v2.argtypes = [ctypes.c_void_p]
        L.cuEventDestroy_v2.restype = ctypes.c_int
        L.cuEventRecord.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        L.cuEventRecord.restype = ctypes.c_int
        L.cuEventSynchronize.argtypes = [ctypes.c_void_p]
        L.cuEventSynchronize.restype = ctypes.c_int
        L.cuEventElapsedTime.argtypes = [ctypes.POINTER(ctypes.c_float), ctypes.c_void_p, ctypes.c_void_p]
        L.cuEventElapsedTime.restype = ctypes.c_int

        L.cuModuleLoadDataEx.argtypes = [
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.c_void_p,
            ctypes.c_uint,
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_void_p),
        ]
        L.cuModuleLoadDataEx.restype = ctypes.c_int
        L.cuModuleUnload.argtypes = [ctypes.c_void_p]
        L.cuModuleUnload.restype = ctypes.c_int
        L.cuModuleGetFunction.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p, ctypes.c_char_p]
        L.cuModuleGetFunction.restype = ctypes.c_int
        L.cuFuncGetAttribute.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_int, ctypes.c_void_p]
        L.cuFuncGetAttribute.restype = ctypes.c_int

        L.cuLaunchKernel.argtypes = [
            ctypes.c_void_p,
            ctypes.c_uint, ctypes.c_uint, ctypes.c_uint,
            ctypes.c_uint, ctypes.c_uint, ctypes.c_uint,
            ctypes.c_uint, ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p,
        ]
        L.cuLaunchKernel.restype = ctypes.c_int

    def _check(self, rc: int, op: str) -> None:
        if rc == 0:
            return
        name_p = ctypes.c_char_p()
        msg_p = ctypes.c_char_p()
        self.lib.cuGetErrorName(rc, ctypes.byref(name_p))
        self.lib.cuGetErrorString(rc, ctypes.byref(msg_p))
        name = name_p.value.decode(errors="replace") if name_p.value else str(rc)
        msg = msg_p.value.decode(errors="replace") if msg_p.value else ""
        raise CudaDriverError(f"{op} failed ({name}={rc}): {msg}")

    def driver_version(self) -> int:
        v = ctypes.c_int()
        self._check(self.lib.cuDriverGetVersion(ctypes.byref(v)), "cuDriverGetVersion")
        return int(v.value)

    def device_info(self, ordinal: int = 0) -> dict[str, Any]:
        dev = ctypes.c_int()
        self._check(self.lib.cuDeviceGet(ctypes.byref(dev), ordinal), "cuDeviceGet")
        name_buf = ctypes.create_string_buffer(128)
        self._check(self.lib.cuDeviceGetName(name_buf, 128, dev), "cuDeviceGetName")
        info: dict[str, Any] = {"name": name_buf.value.decode(errors="replace"), "ordinal": ordinal}
        val = ctypes.c_int()
        for k, aid in CU_DEVICE_ATTRIBUTES.items():
            rc = self.lib.cuDeviceGetAttribute(ctypes.byref(val), aid, dev)
            info[k] = int(val.value) if rc == 0 else None
        return info

    @contextmanager
    def context(self, ordinal: int = 0):
        dev = ctypes.c_int()
        self._check(self.lib.cuDeviceGet(ctypes.byref(dev), ordinal), "cuDeviceGet")
        ctx = ctypes.c_void_p()
        self._check(self.lib.cuCtxCreate_v2(ctypes.byref(ctx), 0, dev), "cuCtxCreate_v2")
        try:
            yield ctx
        finally:
            self.lib.cuCtxDestroy_v2(ctx)

    def mem_info_mib(self) -> tuple[float, float]:
        free_b = ctypes.c_size_t()
        total_b = ctypes.c_size_t()
        self._check(self.lib.cuMemGetInfo_v2(ctypes.byref(free_b), ctypes.byref(total_b)), "cuMemGetInfo_v2")
        return free_b.value / (1024.0 * 1024.0), total_b.value / (1024.0 * 1024.0)

    def alloc_device(self, nbytes: int) -> int:
        dptr = ctypes.c_uint64()
        self._check(self.lib.cuMemAlloc_v2(ctypes.byref(dptr), nbytes), f"cuMemAlloc_v2({nbytes})")
        return int(dptr.value)

    def free_device(self, dptr: int) -> None:
        if dptr:
            self.lib.cuMemFree_v2(ctypes.c_uint64(dptr))

    def alloc_pinned(self, nbytes: int) -> ctypes.c_void_p:
        p = ctypes.c_void_p()
        self._check(
            self.lib.cuMemHostAlloc(ctypes.byref(p), nbytes, CU_MEMHOSTALLOC_PORTABLE),
            f"cuMemHostAlloc({nbytes})",
        )
        return p

    def free_pinned(self, ptr: ctypes.c_void_p) -> None:
        if ptr and ptr.value:
            self.lib.cuMemFreeHost(ptr)

    def memcpy_h2d(self, dst_dptr: int, src_ptr: int | ctypes.c_void_p, nbytes: int) -> None:
        s = src_ptr if isinstance(src_ptr, ctypes.c_void_p) else ctypes.c_void_p(src_ptr)
        self._check(self.lib.cuMemcpyHtoD_v2(ctypes.c_uint64(dst_dptr), s, nbytes), "cuMemcpyHtoD_v2")

    def memcpy_h2d_async(self, dst_dptr: int, src_ptr: int | ctypes.c_void_p, nbytes: int, stream: ctypes.c_void_p) -> None:
        s = src_ptr if isinstance(src_ptr, ctypes.c_void_p) else ctypes.c_void_p(src_ptr)
        self._check(self.lib.cuMemcpyHtoDAsync_v2(ctypes.c_uint64(dst_dptr), s, nbytes, stream), "cuMemcpyHtoDAsync_v2")

    def create_stream(self, non_blocking: bool = True) -> ctypes.c_void_p:
        st = ctypes.c_void_p()
        self._check(self.lib.cuStreamCreate(ctypes.byref(st), 1 if non_blocking else 0), "cuStreamCreate")
        return st

    def destroy_stream(self, st: ctypes.c_void_p) -> None:
        if st and st.value:
            self.lib.cuStreamDestroy_v2(st)

    def sync_stream(self, st: ctypes.c_void_p) -> None:
        self._check(self.lib.cuStreamSynchronize(st), "cuStreamSynchronize")

    def memcpy_d2h(self, dst_ptr: int | ctypes.c_void_p, src_dptr: int, nbytes: int) -> None:
        d = dst_ptr if isinstance(dst_ptr, ctypes.c_void_p) else ctypes.c_void_p(dst_ptr)
        self._check(self.lib.cuMemcpyDtoH_v2(d, ctypes.c_uint64(src_dptr), nbytes), "cuMemcpyDtoH_v2")

    def create_event(self) -> ctypes.c_void_p:
        ev = ctypes.c_void_p()
        self._check(self.lib.cuEventCreate(ctypes.byref(ev), CU_EVENT_DEFAULT), "cuEventCreate")
        return ev

    def destroy_event(self, ev: ctypes.c_void_p) -> None:
        if ev and ev.value:
            self.lib.cuEventDestroy_v2(ev)

    def record_event(self, ev: ctypes.c_void_p, stream: ctypes.c_void_p | None = None) -> None:
        self._check(self.lib.cuEventRecord(ev, stream), "cuEventRecord")

    def sync_event(self, ev: ctypes.c_void_p) -> None:
        self._check(self.lib.cuEventSynchronize(ev), "cuEventSynchronize")

    def elapsed_ms(self, ev_start: ctypes.c_void_p, ev_end: ctypes.c_void_p) -> float:
        ms = ctypes.c_float()
        self._check(self.lib.cuEventElapsedTime(ctypes.byref(ms), ev_start, ev_end), "cuEventElapsedTime")
        return float(ms.value)

    def sync(self) -> None:
        self._check(self.lib.cuCtxSynchronize(), "cuCtxSynchronize")

    def load_ptx(
        self,
        ptx_src: str,
        entry_name: str,
        max_regs: int | None = None,
    ) -> dict[str, Any]:
        """Validate PTX statically, JIT-load via cuModuleLoadDataEx, and inspect compiled attributes."""
        static_info = validate_ptx(ptx_src)
        ptx_bytes = ptx_src.encode("ascii") + b"\x00"
        log_sz = 4096
        info_buf = ctypes.create_string_buffer(log_sz)
        err_buf = ctypes.create_string_buffer(log_sz)

        opts_list = [
            CU_JIT_INFO_LOG_BUFFER,
            CU_JIT_INFO_LOG_BUFFER_SIZE_BYTES,
            CU_JIT_ERROR_LOG_BUFFER,
            CU_JIT_ERROR_LOG_BUFFER_SIZE_BYTES,
        ]
        vals_list = [
            ctypes.cast(info_buf, ctypes.c_void_p),
            ctypes.c_void_p(log_sz),
            ctypes.cast(err_buf, ctypes.c_void_p),
            ctypes.c_void_p(log_sz),
        ]
        if max_regs is not None:
            opts_list.append(CU_JIT_MAX_REGISTERS)
            vals_list.append(ctypes.c_void_p(int(max_regs)))

        opts_arr = (ctypes.c_int * len(opts_list))(*opts_list)
        vals_arr = (ctypes.c_void_p * len(vals_list))(*vals_list)
        mod = ctypes.c_void_p()
        rc = self.lib.cuModuleLoadDataEx(
            ctypes.byref(mod),
            ctypes.c_char_p(ptx_bytes),
            len(opts_list),
            opts_arr,
            vals_arr,
        )
        if rc != 0:
            err_txt = err_buf.value.decode(errors="replace")
            try:
                self._check(rc, f"cuModuleLoadDataEx({entry_name})")
            except CudaDriverError as e:
                raise CudaDriverError(f"{e} | JIT log: {err_txt}") from e

        fn = ctypes.c_void_p()
        self._check(self.lib.cuModuleGetFunction(ctypes.byref(fn), mod, entry_name.encode("ascii")), "cuModuleGetFunction")

        def _attr(aid: int) -> int:
            v = ctypes.c_int()
            self._check(self.lib.cuFuncGetAttribute(ctypes.byref(v), aid, fn), f"cuFuncGetAttribute({aid})")
            return int(v.value)

        return {
            "module": mod,
            "func": fn,
            "num_regs": _attr(CU_FUNC_ATTRIBUTE_NUM_REGS),
            "shared_size_bytes": _attr(CU_FUNC_ATTRIBUTE_SHARED_SIZE_BYTES),
            "const_size_bytes": _attr(CU_FUNC_ATTRIBUTE_CONST_SIZE_BYTES),
            "local_size_bytes": _attr(CU_FUNC_ATTRIBUTE_LOCAL_SIZE_BYTES),
            "max_threads_per_block": _attr(CU_FUNC_ATTRIBUTE_MAX_THREADS_PER_BLOCK),
            "static_check": static_info,
            "jit_info": info_buf.value.decode(errors="replace").strip(),
        }

    def unload_module(self, mod: ctypes.c_void_p) -> None:
        if mod and mod.value:
            self.lib.cuModuleUnload(mod)

    def launch(
        self,
        func: ctypes.c_void_p,
        grid: tuple[int, int, int],
        block: tuple[int, int, int],
        params: list[Any],
        shared_bytes: int = 0,
        stream: ctypes.c_void_p | None = None,
    ) -> None:
        """Launch kernel where `params` is a list of ctypes scalar objects (c_uint64, c_uint32, c_int32, c_float)."""
        c_ptrs = (ctypes.c_void_p * len(params))()
        for i, p in enumerate(params):
            c_ptrs[i] = ctypes.cast(ctypes.byref(p), ctypes.c_void_p)
        self._check(
            self.lib.cuLaunchKernel(
                func,
                grid[0], grid[1], grid[2],
                block[0], block[1], block[2],
                shared_bytes, stream, c_ptrs, None,
            ),
            "cuLaunchKernel",
        )
