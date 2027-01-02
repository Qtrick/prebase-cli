#!/usr/bin/env python3
"""
Portable strict-CSP lint guard for browser test scripts.

Rejects active `wait_for_function(...)` calls (which require unsafe-eval under strict CSP);
tests must use `browser_test_helpers.poll_until` instead.
"""

from __future__ import annotations

import pathlib
import sys
import tokenize


def check_directory(scripts_dir: pathlib.Path) -> list[str]:
    bad: list[str] = []
    for path in sorted(scripts_dir.glob("*.py")):
        with path.open("rb") as fh:
            tokens = list(tokenize.tokenize(fh.readline))
        for i in range(len(tokens) - 1):
            if (
                tokens[i].type == tokenize.NAME
                and tokens[i].string == "wait_for_function"
                and tokens[i + 1].string == "("
            ):
                bad.append(f"{path}:{tokens[i].start[0]}: active wait_for_function(")
    return bad


def main() -> int:
    root = pathlib.Path(__file__).resolve().parent.parent
    scripts_dir = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else (root / "scripts")
    bad = check_directory(scripts_dir)
    if bad:
        print(
            "Strict-CSP violation: active wait_for_function() found "
            "(use browser_test_helpers.poll_until):",
            file=sys.stderr,
        )
        print("\n".join(bad), file=sys.stderr)
        return 1
    print("Strict-CSP browser script check passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
