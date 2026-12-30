#!/usr/bin/env python3
"""
Deterministic tests for scripts/ci_suite_runner.py and browser_test_helpers.py:
- Inventory validation and OS parity accounting
- Independent failure isolation (first suite fails, later independent suite still runs, aggregate fails)
- Timeout handling and tree termination
- Missing/duplicate/unknown suite results & SHA/OS mismatch rejection
- Build-missing BLOCKED state (never runs tests on stale/missing binary)
- Portable child-process lifecycle & sanitized failure artifacts + token redaction
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "scripts"))

import browser_test_helpers as bth  # noqa: E402
import ci_suite_runner as csr  # noqa: E402


def test_inventory_and_gate_logic() -> None:
    csr.validate_inventory()
    for os_name in csr.ALL_OS:
        selected = csr.suites_for_os(os_name)
        assert len(selected) >= 35, f"Too few suites for {os_name}: {len(selected)}"
        ids = [s.id for s in selected]
        assert "distribution-self-test" in ids
        assert "campaign12" in ids
        assert "campaign19" in ids
        assert "campaign29-horizontal" in ids
        assert "campaign39" in ids
        assert "campaign40" in ids
        assert "cookie-port-scoping" in ids

    expected = ["a", "b"]
    sha = "deadbeef" * 5
    ok_summary = {
        "os": "linux",
        "sha": sha,
        "results": [
            {"id": "a", "status": "PASS", "exit_code": 0, "duration_s": 0.1},
            {"id": "b", "status": "PASS", "exit_code": 0, "duration_s": 0.2},
        ],
    }
    passed, reasons = csr.evaluate_run_summary(ok_summary, expected, expected_os="linux", expected_sha=sha)
    assert passed and not reasons, reasons

    # Missing suite
    passed, reasons = csr.evaluate_run_summary(
        {"os": "linux", "sha": sha, "results": [{"id": "a", "status": "PASS", "exit_code": 0}]},
        expected,
        expected_os="linux",
        expected_sha=sha,
    )
    assert not passed and any("Missing mandatory suite" in r for r in reasons), reasons

    # Duplicate suite
    passed, reasons = csr.evaluate_run_summary(
        {
            "os": "linux",
            "sha": sha,
            "results": [
                {"id": "a", "status": "PASS", "exit_code": 0},
                {"id": "a", "status": "PASS", "exit_code": 0},
                {"id": "b", "status": "PASS", "exit_code": 0},
            ],
        },
        expected,
        expected_os="linux",
        expected_sha=sha,
    )
    assert not passed and any("Duplicate suite" in r for r in reasons), reasons

    # Unknown suite
    passed, reasons = csr.evaluate_run_summary(
        {
            "os": "linux",
            "sha": sha,
            "results": [
                {"id": "a", "status": "PASS", "exit_code": 0},
                {"id": "b", "status": "PASS", "exit_code": 0},
                {"id": "extra", "status": "PASS", "exit_code": 0},
            ],
        },
        expected,
        expected_os="linux",
        expected_sha=sha,
    )
    assert not passed and any("Unexpected/unknown suite" in r for r in reasons), reasons

    # SHA / OS mismatch
    passed, reasons = csr.evaluate_run_summary(ok_summary, expected, expected_os="windows", expected_sha="0" * 40)
    assert not passed and len(reasons) == 2, reasons


def test_failure_isolation_and_timeout_execution() -> None:
    with tempfile.TemporaryDirectory(prefix="prebase-ci-runner-test-") as tmp:
        tmp_path = Path(tmp)
        fail_script = tmp_path / "fail_first.py"
        pass_script = tmp_path / "pass_second.py"
        hang_script = tmp_path / "hang_third.py"
        marker = tmp_path / "second_ran.txt"

        fail_script.write_text("import sys\nprint('fail-first')\nsys.exit(3)\n", encoding="utf-8")
        pass_script.write_text(
            f"from pathlib import Path\nPath({str(marker)!r}).write_text('ran', encoding='utf-8')\n",
            encoding="utf-8",
        )
        hang_script.write_text("import time\ntime.sleep(30)\n", encoding="utf-8")

        test_specs = (
            csr.SuiteSpec("s-fail", fail_script.name, "test", csr.ALL_OS, requires_binary=False, timeout_s=10),
            csr.SuiteSpec("s-pass", pass_script.name, "test", csr.ALL_OS, requires_binary=False, timeout_s=10),
            csr.SuiteSpec("s-hang", hang_script.name, "test", csr.ALL_OS, requires_binary=False, timeout_s=1),
        )
        summary_file = tmp_path / "isolation-summary.json"
        rc = csr.run_suites(
            target_os=csr.detect_os(),
            bin_path=None,
            sha="abc123",
            summary_json=summary_file,
            suites=test_specs,
            root_dir=tmp_path,
        )

        assert rc != 0
        assert marker.read_text(encoding="utf-8") == "ran", "Later independent suite did not run after earlier failure!"
        summary = json.loads(summary_file.read_text(encoding="utf-8"))
        results = summary["results"]
        assert results[0]["status"] == "FAIL" and results[0]["exit_code"] == 3
        assert results[1]["status"] == "PASS" and results[1]["exit_code"] == 0
        assert results[2]["status"] == "TIMEOUT" and results[2]["exit_code"] == -1
        assert summary["passed"] is False and len(summary["failure_reasons"]) == 2

        # Missing binary must mark binary-requiring suites BLOCKED and exit nonzero
        missing_bin = tmp_path / "does-not-exist-prebase"
        summary_path = tmp_path / "blocked-summary.json"
        rc = csr.run_suites(
            target_os=csr.detect_os(),
            bin_path=missing_bin,
            sha="abc",
            suite_ids=["release-binary-smoke"],
            summary_json=summary_path,
        )
        assert rc != 0
        blocked = json.loads(summary_path.read_text(encoding="utf-8"))
        assert blocked["results"][0]["status"] == "BLOCKED"


def test_process_helpers_and_redaction() -> None:
    # Redaction covers raw, percent-encoded, cookie, header, and bearer secrets
    sample = (
        "url=http://127.0.0.1:4123/?bootstrap=SECRET123&view=2d "
        "encoded=bootstrap%3DSECRET456 "
        "Cookie: prebase_session_4123=SESS999; x-prebase-session: HDR777 "
        "Authorization: Bearer BRR888"
    )
    redacted = bth.redact_bootstrap_url(sample)
    for secret in ("SECRET123", "SECRET456", "SESS999", "HDR777", "BRR888"):
        assert secret not in redacted, f"Secret leaked in redacted output: {redacted}"

    # Normal exit, already exited, early error without bootstrap URL, and timeout cleanup
    p_ok = subprocess.Popen(
        [sys.executable, "-c", "print('Server running at: http://127.0.0.1:51234/?bootstrap=TOK_OK_123&view=3d', flush=True)"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    url = bth.wait_for_bootstrap_url_from_pipe(p_ok, timeout_s=5.0)
    assert url == "http://127.0.0.1:51234/?bootstrap=TOK_OK_123&view=3d"
    bth.stop_server_process(p_ok)

    p_err = subprocess.Popen(
        [sys.executable, "-c", "import sys; print('bootstrap=LEAK999'); sys.exit(2)"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        bth.wait_for_bootstrap_url_from_pipe(p_err, timeout_s=5.0)
        raise AssertionError("Expected RuntimeError on early exit")
    except RuntimeError as exc:
        assert "LEAK999" not in str(exc), f"Bootstrap token leaked in exception: {exc}"
    finally:
        bth.stop_server_process(p_err)

    p_sleep = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(30)"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    bth.stop_server_process(p_sleep, timeout_s=0.5)
    assert p_sleep.poll() is not None


def main() -> None:
    test_inventory_and_gate_logic()
    test_failure_isolation_and_timeout_execution()
    test_process_helpers_and_redaction()
    print("[PASS] CI suite inventory, failure isolation, timeout, and process/redaction tests passed")


if __name__ == "__main__":
    main()
