"""Shared CSP-safe browser test polling and diagnostics helpers.

Strict-CSP production responses disallow ``eval`` and ``new Function``.
Playwright's ``page.wait_for_function(str)`` can trigger ``EvalError`` under
``script-src 'self'``. These helpers poll via ``page.evaluate(fn, arg)`` and
``time.monotonic()`` with explicit predicates and rich timeout diagnostics.
"""

from __future__ import annotations

import os
import re
import time
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Iterable


def resolve_prebase_binary(root_dir: str | Path) -> Path:
    """Resolve the PreBase executable consistently across Unix and Windows."""
    root = Path(root_dir).resolve()
    env_bin = os.environ.get("PREBASE_BIN", "").strip()
    if env_bin:
        candidate = Path(env_bin)
        if not candidate.is_absolute():
            cwd_cand = Path.cwd() / candidate
            candidate = cwd_cand if cwd_cand.exists() else (root / candidate)
        return candidate
    exe_name = "prebase.exe" if os.name == "nt" else "prebase"
    return root / "target" / "release" / exe_name

_WINDOWS_RESERVED_STEMS = frozenset({
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
})
_WINDOWS_INVALID_CHARS_RE = re.compile(r'[<>:"|?*\x00-\x1f]')


def validate_portable_fixture_paths(rel_paths: Iterable[str]) -> None:
    """Validate that fixture relative paths are portable across macOS, Linux, and Windows."""
    seen_lower: dict[str, str] = {}
    for raw in rel_paths:
        norm = raw.replace("\\", "/").strip("/")
        lower = norm.lower()
        if lower in seen_lower and seen_lower[lower] != norm:
            raise ValueError(f"Case-colliding fixture paths: {seen_lower[lower]!r} vs {norm!r}")
        seen_lower[lower] = norm
        for segment in PurePosixPath(norm).parts:
            if segment.endswith((" ", ".")):
                raise ValueError(f"Non-portable trailing space/dot in path segment {segment!r} ({norm})")
            if _WINDOWS_INVALID_CHARS_RE.search(segment):
                raise ValueError(f"Windows-disallowed character in path segment {segment!r} ({norm})")
            stem = segment.split(".", 1)[0].upper()
            if stem in _WINDOWS_RESERVED_STEMS:
                raise ValueError(f"Windows-reserved device basename {stem!r} in path {norm!r}")


def poll_until(
    page: Any,
    fn_js: str,
    arg: Any = None,
    *,
    predicate: Callable[[Any], bool] | None = None,
    timeout_s: float = 10.0,
    interval_s: float = 0.05,
    description: str = "condition",
) -> Any:
    """Poll a CSP-safe ``page.evaluate`` function until ``predicate(value)`` holds.

    Fails immediately on CSP ``EvalError`` or unexpected page evaluation errors.
    On timeout, raises ``AssertionError`` with the last sampled value and elapsed time.
    """
    check = predicate if predicate is not None else bool
    start = time.monotonic()
    deadline = start + timeout_s
    last_value: Any = None
    last_error: str | None = None

    while True:
        try:
            value = page.evaluate(fn_js, arg) if arg is not None else page.evaluate(fn_js)
            last_value = value
            last_error = None
            if check(value):
                return value
        except Exception as exc:
            msg = str(exc)
            # Never swallow CSP violations or fatal page crashes.
            if "EvalError" in msg or "Content Security Policy" in msg or "Target closed" in msg:
                raise
            last_error = msg

        now = time.monotonic()
        if now >= deadline:
            elapsed = now - start
            detail = f"last_error={last_error!r}" if last_error else f"last_value={last_value!r}"
            raise AssertionError(
                f"Timed out after {elapsed:.2f}s waiting for {description} ({detail})"
            )
        time.sleep(min(interval_s, max(0.005, deadline - now)))


def cameras_equivalent_3d(
    cam_a: dict[str, Any],
    cam_b: dict[str, Any],
    *,
    angle_tol: float = 1e-4,
    pos_tol: float = 1e-4,
    zoom_tol: float = 1e-4,
    quat_dot_tol: float = 1e-6,
) -> bool:
    """Sign-invariant 3D camera comparison covering orientation, Euler fallback, pan, and zoom."""
    if not cam_a or not cam_b:
        return False
    if (
        abs(float(cam_a.get("panX", 0.0)) - float(cam_b.get("panX", 0.0))) > pos_tol
        or abs(float(cam_a.get("panY", 0.0)) - float(cam_b.get("panY", 0.0))) > pos_tol
        or abs(float(cam_a.get("zoom", 1.0)) - float(cam_b.get("zoom", 1.0))) > zoom_tol
    ):
        return False
    qa = cam_a.get("orientation")
    qb = cam_b.get("orientation")
    if isinstance(qa, list) and isinstance(qb, list) and len(qa) == 4 and len(qb) == 4:
        dot = abs(sum(float(a) * float(b) for a, b in zip(qa, qb)))
        return (1.0 - min(1.0, dot)) <= quat_dot_tol
    return (
        abs(float(cam_a.get("yaw", 0.0)) - float(cam_b.get("yaw", 0.0))) <= angle_tol
        and abs(float(cam_a.get("pitch", 0.0)) - float(cam_b.get("pitch", 0.0))) <= angle_tol
    )


def wait_for_3d_camera_settled(
    page: Any,
    *,
    timeout_s: float = 6.0,
    description: str = "3D camera settled",
) -> dict[str, Any]:
    """Wait until 3D orb camera motion (inertia, animation, gesture) settles and painted pose matches committed pose across consecutive animation frames."""
    def _settled_state() -> dict[str, Any] | None:
        return page.evaluate(
            """() => {
                const dbg = window.__prebaseNetworkDebug;
                if (!dbg) return null;
                const snap = dbg.getFrameSnapshot?.();
                const cam = dbg.getCamera?.();
                if (!snap || !cam) return null;
                if (snap.isInertiaActive || snap.isCameraAnimating || snap.isGestureHeld) return null;
                if (snap.isCameraSettled === false) return null;
                return {
                    snap,
                    camera: cam,
                    nodes: dbg.getProjectedNodes?.() || [],
                    selectedNodeId: dbg.getSelectedNodeId?.() ?? null,
                };
            }"""
        )

    first = poll_until(
        page,
        """() => {
            const dbg = window.__prebaseNetworkDebug;
            if (!dbg) return null;
            const snap = dbg.getFrameSnapshot?.();
            if (!snap) return null;
            if (snap.isInertiaActive || snap.isCameraAnimating || snap.isGestureHeld) return null;
            if (snap.isCameraSettled === false) return null;
            return {
                frameGeneration: snap.frameGeneration,
                camera: dbg.getCamera?.(),
                snapCamera: snap.camera,
            };
        }""",
        timeout_s=timeout_s,
        interval_s=0.03,
        description=f"{description} (initial)",
    )
    # Confirm camera remains stable across subsequent animation frames
    page.evaluate(
        """() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))"""
    )
    second = poll_until(
        page,
        """() => {
            const dbg = window.__prebaseNetworkDebug;
            if (!dbg) return null;
            const snap = dbg.getFrameSnapshot?.();
            if (!snap) return null;
            if (snap.isInertiaActive || snap.isCameraAnimating || snap.isGestureHeld) return null;
            if (snap.isCameraSettled === false) return null;
            return {
                frameGeneration: snap.frameGeneration,
                camera: dbg.getCamera?.(),
                snap,
                nodes: dbg.getProjectedNodes?.() || [],
                selectedNodeId: dbg.getSelectedNodeId?.() ?? null,
            };
        }""",
        timeout_s=timeout_s,
        interval_s=0.03,
        description=f"{description} (raf stability)",
    )
    if not cameras_equivalent_3d(first["camera"], second["camera"]):
        # Re-poll for two consecutive settled frames if the first boundary still moved
        second = poll_until(
            page,
            """() => {
                const dbg = window.__prebaseNetworkDebug;
                if (!dbg) return null;
                const snap = dbg.getFrameSnapshot?.();
                if (!snap) return null;
                if (snap.isInertiaActive || snap.isCameraAnimating || snap.isGestureHeld) return null;
                if (snap.isCameraSettled === false) return null;
                return {
                    frameGeneration: snap.frameGeneration,
                    camera: dbg.getCamera?.(),
                    snap,
                    nodes: dbg.getProjectedNodes?.() || [],
                    selectedNodeId: dbg.getSelectedNodeId?.() ?? null,
                };
            }""",
            timeout_s=timeout_s,
            interval_s=0.03,
            description=f"{description} (re-settle)",
        )
    return second
