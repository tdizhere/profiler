"""Shift-left safety controller, dynamic headroom, 55C thermal guard, and component access ledger."""
from __future__ import annotations

import ctypes
import json
import os
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable

import psutil

PROJECT_DIR = Path(__file__).resolve().parent
LEDGER_PATH = PROJECT_DIR / "component_ledger.json"
TMP_BENCH_DIR = PROJECT_DIR / "tmp_bench"
CRASH_STATE_PATH = PROJECT_DIR / ".crash_state.json"

DEFAULT_MIN_FREE_RAM_MIB = 512.0
DEFAULT_MIN_FREE_VRAM_MIB = 512.0
DEFAULT_GPU_TEMP_ABORT_C = 55.0
DEFAULT_GPU_TEMP_RESUME_C = 48.0
DEFAULT_THERMAL_WAIT_S = 45.0
DEFAULT_TRIAL_TIMEOUT_S = 15.0
DEFAULT_MAX_CONSECUTIVE_CRASHES = 2
DEFAULT_MAX_TEMP_FILE_MIB = 64.0

COMPONENT_BUDGETS = {
    "CIM_STATIC": 5,
    "NVME": 5,
    "CPU_RAM": 5,
    "GPU_PCIE_PROFILE": 5,
    "GPU_BENCH": 5,
}


class SafetyAbort(RuntimeError):
    """Raised whenever any hard safety guardrail or component budget would be violated."""


def query_free_ram_mib() -> float:
    return psutil.virtual_memory().available / (1024.0 * 1024.0)


def query_nvidia_smi() -> dict[str, Any]:
    """Single lightweight read-only nvidia-smi query (VRAM free/total, temp, clocks, power, PCIe)."""
    fields = (
        "name,driver_version,memory.total,memory.free,memory.used,"
        "temperature.gpu,clocks.current.graphics,clocks.max.graphics,"
        "clocks.current.memory,power.draw,power.limit,"
        "pcie.link.gen.current,pcie.link.gen.max,pcie.link.width.current,pcie.link.width.max"
    )
    out = subprocess.check_output(
        ["nvidia-smi", f"--query-gpu={fields}", "--format=csv,noheader,nounits"],
        timeout=5,
        text=True,
        stderr=subprocess.DEVNULL,
    ).strip()
    parts = [p.strip() for p in out.splitlines()[0].split(",")]

    def _f(idx: int) -> float | None:
        try:
            v = parts[idx]
            return None if v in ("", "[N/A]", "N/A", "[Not Supported]") else float(v)
        except Exception:
            return None

    return {
        "name": parts[0],
        "driver": parts[1],
        "vram_total_mib": _f(2),
        "vram_free_mib": _f(3),
        "vram_used_mib": _f(4),
        "gpu_temp_c": _f(5),
        "cur_gfx_clk_mhz": _f(6),
        "max_gfx_clk_mhz": _f(7),
        "cur_mem_clk_mhz": _f(8),
        "power_draw_w": _f(9),
        "power_limit_w": _f(10),
        "pcie_gen_cur": int(_f(11)) if _f(11) is not None else None,
        "pcie_gen_max": int(_f(12)) if _f(12) is not None else None,
        "pcie_width_cur": int(_f(13)) if _f(13) is not None else None,
        "pcie_width_max": int(_f(14)) if _f(14) is not None else None,
    }


def query_gpu_temp_and_vram() -> tuple[float, float]:
    info = query_nvidia_smi()
    if info["gpu_temp_c"] is None or info["vram_free_mib"] is None:
        raise SafetyAbort("nvidia-smi did not return valid GPU temp/VRAM readings.")
    return float(info["gpu_temp_c"]), float(info["vram_free_mib"])


def check_headroom(
    req_ram_mib: float = 0.0,
    req_vram_mib: float = 0.0,
    min_free_ram_mib: float = DEFAULT_MIN_FREE_RAM_MIB,
    min_free_vram_mib: float = DEFAULT_MIN_FREE_VRAM_MIB,
    ram_probe: Callable[[], float] = query_free_ram_mib,
    vram_probe: Callable[[], float] | None = None,
) -> dict[str, float]:
    free_ram = float(ram_probe())
    proj_ram = free_ram - req_ram_mib
    if proj_ram < min_free_ram_mib:
        raise SafetyAbort(
            f"RAM headroom breach: free={free_ram:.1f} MiB, req={req_ram_mib:.1f} MiB, "
            f"projected={proj_ram:.1f} MiB < floor={min_free_ram_mib:.1f} MiB."
        )
    res: dict[str, float] = {"free_ram_mib": round(free_ram, 1), "proj_free_ram_mib": round(proj_ram, 1)}
    if req_vram_mib > 0.0 or vram_probe is not None:
        if vram_probe is None:
            _, free_vram = query_gpu_temp_and_vram()
        else:
            free_vram = float(vram_probe())
        proj_vram = free_vram - req_vram_mib
        if proj_vram < min_free_vram_mib:
            raise SafetyAbort(
                f"VRAM headroom breach: free={free_vram:.1f} MiB, req={req_vram_mib:.1f} MiB, "
                f"projected={proj_vram:.1f} MiB < floor={min_free_vram_mib:.1f} MiB."
            )
        res["free_vram_mib"] = round(free_vram, 1)
        res["proj_free_vram_mib"] = round(proj_vram, 1)
    return res


def check_thermal(
    abort_c: float = DEFAULT_GPU_TEMP_ABORT_C,
    resume_c: float = DEFAULT_GPU_TEMP_RESUME_C,
    max_wait_s: float = DEFAULT_THERMAL_WAIT_S,
    poll_s: float = 2.0,
    temp_probe: Callable[[], float] | None = None,
    cpu_temp_c: float | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    clock_fn: Callable[[], float] = time.monotonic,
) -> dict[str, Any]:
    """Hard thermal guard: blocks/cools at >=55C until <=48C; aborts cleanly after max_wait_s."""
    if cpu_temp_c is not None and cpu_temp_c >= abort_c:
        raise SafetyAbort(f"CPU temp {cpu_temp_c:.1f}C >= hard limit {abort_c:.1f}C.")

    probe = temp_probe if temp_probe is not None else (lambda: query_gpu_temp_and_vram()[0])
    temp = float(probe())
    if temp < abort_c:
        return {"gpu_temp_c": temp, "cooled_down": False, "waited_s": 0.0}

    start = clock_fn()
    while True:
        elapsed = clock_fn() - start
        if elapsed >= max_wait_s:
            raise SafetyAbort(
                f"GPU temp {temp:.1f}C >= limit {abort_c:.1f}C and did not cool to "
                f"<={resume_c:.1f}C within {max_wait_s:.1f}s."
            )
        sleep_fn(poll_s)
        temp = float(probe())
        if temp <= resume_c:
            return {"gpu_temp_c": temp, "cooled_down": True, "waited_s": round(clock_fn() - start, 2)}


class ComponentLedger:
    """Persists per-component batch access counts to enforce shift-left single-batch discipline."""

    def __init__(self, path: Path = LEDGER_PATH, budgets: dict[str, int] | None = None):
        self.path = Path(path)
        self.budgets = dict(budgets if budgets is not None else COMPONENT_BUDGETS)

    def _load(self) -> dict[str, Any]:
        if not self.path.exists():
            return {"counts": {}, "history": []}
        return json.loads(self.path.read_text(encoding="utf-8"))

    def _save(self, data: dict[str, Any]) -> None:
        self.path.write_text(json.dumps(data, indent=2), encoding="utf-8")

    def count(self, component: str) -> int:
        return int(self._load().get("counts", {}).get(component, 0))

    def acquire(self, component: str, note: str = "") -> int:
        if component not in self.budgets:
            raise SafetyAbort(f"Unknown component '{component}' not declared in access ledger.")
        data = self._load()
        cur = int(data.get("counts", {}).get(component, 0))
        limit = self.budgets[component]
        if cur >= limit:
            raise SafetyAbort(
                f"Component access budget exhausted for '{component}': used={cur} >= budget={limit}. "
                "Refusing to re-hit hardware component (shift-left rule)."
            )
        new_count = cur + 1
        data.setdefault("counts", {})[component] = new_count
        data.setdefault("history", []).append(
            {
                "component": component,
                "seq": new_count,
                "ts_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "note": note,
            }
        )
        self._save(data)
        return new_count

    def snapshot(self) -> dict[str, Any]:
        return self._load()


class CrashGuard:
    """Hard abort after 2 consecutive crashes, hangs, or timeouts on the same batch/config key."""

    def __init__(self, path: Path = CRASH_STATE_PATH, max_consecutive: int = DEFAULT_MAX_CONSECUTIVE_CRASHES):
        self.path = Path(path)
        self.max_consecutive = max_consecutive

    def _load(self) -> dict[str, int]:
        if not self.path.exists():
            return {}
        return json.loads(self.path.read_text(encoding="utf-8"))

    def _save(self, data: dict[str, int]) -> None:
        self.path.write_text(json.dumps(data, indent=2), encoding="utf-8")

    def assert_allowed(self, key: str) -> None:
        cnt = int(self._load().get(key, 0))
        if cnt >= self.max_consecutive:
            raise SafetyAbort(
                f"CrashGuard hard abort for '{key}': {cnt} consecutive failures >= {self.max_consecutive}."
            )

    def record_failure(self, key: str) -> int:
        data = self._load()
        cnt = int(data.get(key, 0)) + 1
        data[key] = cnt
        self._save(data)
        if cnt >= self.max_consecutive:
            raise SafetyAbort(
                f"CrashGuard hard abort for '{key}': reached {cnt} consecutive failures."
            )
        return cnt

    def record_success(self, key: str) -> None:
        data = self._load()
        if key in data:
            data[key] = 0
            self._save(data)


def run_isolated(
    module_name: str,
    func_name: str,
    payload: dict[str, Any],
    batch_key: str,
    timeout_s: float = DEFAULT_TRIAL_TIMEOUT_S,
    crash_guard: CrashGuard | None = None,
) -> dict[str, Any]:
    """Run a single GPU/CPU batch function inside a disposable child process with hard timeout."""
    guard = crash_guard if crash_guard is not None else CrashGuard()
    guard.assert_allowed(batch_key)
    TMP_BENCH_DIR.mkdir(parents=True, exist_ok=True)
    fd_in, in_path_s = tempfile.mkstemp(prefix="in_", suffix=".json", dir=str(TMP_BENCH_DIR))
    fd_out, out_path_s = tempfile.mkstemp(prefix="out_", suffix=".json", dir=str(TMP_BENCH_DIR))
    os.close(fd_in)
    os.close(fd_out)
    in_path, out_path = Path(in_path_s), Path(out_path_s)
    try:
        in_path.write_text(json.dumps(payload), encoding="utf-8")
        bootstrap = (
            "import importlib, json, sys; "
            f"sys.path.insert(0, {str(PROJECT_DIR)!r}); "
            f"m = importlib.import_module({module_name!r}); "
            f"res = getattr(m, {func_name!r})(json.loads(open({str(in_path)!r}, encoding='utf-8').read())); "
            f"open({str(out_path)!r}, 'w', encoding='utf-8').write(json.dumps(res))"
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", bootstrap],
            cwd=str(PROJECT_DIR),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            _, stderr = proc.communicate(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.communicate()
            guard.record_failure(batch_key)
            raise SafetyAbort(f"Isolated batch '{batch_key}' timed out after {timeout_s:.1f}s.")
        if proc.returncode != 0:
            guard.record_failure(batch_key)
            tail = (stderr or "").strip().splitlines()[-10:]
            raise SafetyAbort(
                f"Isolated batch '{batch_key}' failed (rc={proc.returncode}): " + " | ".join(tail)
            )
        result = json.loads(out_path.read_text(encoding="utf-8"))
        guard.record_success(batch_key)
        return result
    finally:
        for p in (in_path, out_path):
            try:
                p.unlink(missing_ok=True)
            except OSError:
                pass
        try:
            if TMP_BENCH_DIR.exists() and not any(TMP_BENCH_DIR.iterdir()):
                TMP_BENCH_DIR.rmdir()
        except OSError:
            pass


@contextmanager
def temp_bench_file(name: str, size_bytes: int, max_mib: float = DEFAULT_MAX_TEMP_FILE_MIB):
    """Confines benchmark temp files strictly inside <project>/tmp_bench/ with hard cap & auto-cleanup."""
    if size_bytes <= 0 or size_bytes > int(max_mib * 1024 * 1024):
        raise SafetyAbort(
            f"Temp file size {size_bytes} B exceeds cap {max_mib:.1f} MiB."
        )
    safe_name = Path(name).name
    if safe_name != name or ".." in name:
        raise SafetyAbort(f"Unsafe temp filename: {name!r}")
    TMP_BENCH_DIR.mkdir(parents=True, exist_ok=True)
    target = TMP_BENCH_DIR / safe_name
    try:
        yield target
    finally:
        try:
            target.unlink(missing_ok=True)
        except OSError:
            pass
        try:
            if TMP_BENCH_DIR.exists() and not any(TMP_BENCH_DIR.iterdir()):
                TMP_BENCH_DIR.rmdir()
        except OSError:
            pass


def alloc_aligned_buffer(size_bytes: int, alignment: int = 4096) -> tuple[Any, int]:
    """Allocate page-aligned Windows memory via VirtualAlloc for FILE_FLAG_NO_BUFFERING I/O."""
    if os.name != "nt":
        buf = (ctypes.c_uint8 * (size_bytes + alignment))()
        addr = ctypes.addressof(buf)
        aligned = (addr + alignment - 1) & ~(alignment - 1)
        return buf, aligned
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.VirtualAlloc.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint32, ctypes.c_uint32]
    k32.VirtualAlloc.restype = ctypes.c_void_p
    MEM_COMMIT_RESERVE = 0x3000
    PAGE_READWRITE = 0x04
    ptr = k32.VirtualAlloc(None, size_bytes, MEM_COMMIT_RESERVE, PAGE_READWRITE)
    if not ptr:
        raise OSError(ctypes.get_last_error(), "VirtualAlloc failed")
    return ptr, int(ptr)


def free_aligned_buffer(handle: Any) -> None:
    if os.name == "nt" and isinstance(handle, int) and handle:
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.VirtualFree.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint32]
        k32.VirtualFree.restype = ctypes.c_int
        MEM_RELEASE = 0x8000
        k32.VirtualFree(ctypes.c_void_p(handle), 0, MEM_RELEASE)
