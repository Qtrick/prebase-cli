"""Shared CSP-safe browser test polling and diagnostics helpers.

Strict-CSP production responses disallow ``eval`` and ``new Function``.
Playwright's ``page.wait_for_function(str)`` can trigger ``EvalError`` under
``script-src 'self'``. These helpers poll via ``page.evaluate(fn, arg)`` and
``time.monotonic()`` with explicit predicates and rich timeout diagnostics.
"""

from __future__ import annotations

import time
from typing import Any, Callable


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
