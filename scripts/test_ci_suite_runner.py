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

import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from unittest.mock import patch

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "scripts"))

import browser_test_helpers as bth  # noqa: E402
import ci_suite_runner as csr  # noqa: E402


EXPECTED_ALL_SUITE_IDS: frozenset[str] = frozenset(
    {
        "license-compliance",
        "version-consistency",
        "distribution-self-test",
        "release-artifacts-self-test",
        "publish-preflight-self-test",
        "csp-lint",
        "ci-runner-self-test",
        "release-binary-smoke",
        "cli-workflows",
        "installation-workflows",
        "dev-workflow",
        "real-product-cli-eval",
        "cookie-port-scoping",
        "benchmark-robustness",
        "e2e-stage2",
        "e2e-full",
        "orb-browser",
        "area-exploration-browser",
        "area-labels-browser",
        "temporal-lifecycle-browser",
        "watcher-feedback-loop",
        "behavioral-regression",
        "unrestricted-rotation-zoom",
        "session-reuse-browser",
        "navigation-browser",
        "revision-comparison-browser",
        "ai-infrastructure-browser",
        "ai-lifecycle-browser",
        "architecture-comparison-browser",
        "workspace-chrome-geometry",
        "campaign10",
        "campaign11",
        "campaign12",
        "campaign13",
        "campaign14",
        "campaign15",
        "campaign16",
        "campaign17",
        "campaign18",
        "campaign19",
        "campaign20",
        "campaign21",
        "campaign22-resource",
        "campaign22-perf",
        "campaign23",
        "campaign24",
        "campaign25",
        "campaign26",
        "campaign26b",
        "campaign27",
        "campaign28",
        "campaign29-horizontal",
        "campaign29-transitions",
        "campaign30",
        "campaign31",
        "campaign32",
        "campaign33",
        "campaign34",
        "campaign35",
        "campaign36",
        "campaign37",
        "campaign38",
        "campaign39",
        "campaign40",
        "campaign41",
        "unix-benchmarks",
    }
)
EXPECTED_WINDOWS_EXCLUDED_IDS: frozenset[str] = frozenset(
    {
        "cli-workflows",
        "installation-workflows",
        "dev-workflow",
        "benchmark-robustness",
        "e2e-stage2",
        "e2e-full",
        "orb-browser",
        "area-exploration-browser",
        "area-labels-browser",
        "temporal-lifecycle-browser",
        "session-reuse-browser",
        "unix-benchmarks",
    }
)


def test_inventory_and_gate_logic() -> None:
    csr.validate_inventory()
    actual_all = {s.id for s in csr.SUITES}
    assert actual_all == EXPECTED_ALL_SUITE_IDS, (
        f"Mandatory CI suite inventory drift: missing={sorted(EXPECTED_ALL_SUITE_IDS - actual_all)}, "
        f"extra={sorted(actual_all - EXPECTED_ALL_SUITE_IDS)}"
    )
    assert {s.id for s in csr.suites_for_os("linux")} == EXPECTED_ALL_SUITE_IDS
    assert {s.id for s in csr.suites_for_os("macos")} == EXPECTED_ALL_SUITE_IDS
    assert {s.id for s in csr.suites_for_os("windows")} == (EXPECTED_ALL_SUITE_IDS - EXPECTED_WINDOWS_EXCLUDED_IDS)

    # Removing a mandatory suite (e.g. campaign41) fails the checked-in contract; empty/invalid category fails validate_inventory
    reduced = tuple(s for s in csr.SUITES if s.id != "campaign41")
    assert {s.id for s in reduced} != EXPECTED_ALL_SUITE_IDS
    for bad_inv in (
        (),
        (csr.SuiteSpec("x", "scripts/test_ci_suite_runner.py", "bogus", csr.ALL_OS, requires_binary=False),),
    ):
        try:
            csr.validate_inventory(suites=bad_inv)
            raise AssertionError("Expected ValueError on invalid inventory")
        except ValueError:
            pass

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

    # Empty expected list, empty results, boolean exit_code, or NaN/negative duration all fail closed
    for bad_payload, exp in (
        ({"os": "linux", "sha": sha, "results": []}, []),
        ({"os": "linux", "sha": sha, "results": []}, expected),
        ({"os": "linux", "sha": sha, "results": [{"id": "a", "status": "PASS", "exit_code": False}, {"id": "b", "status": "PASS", "exit_code": 0}]}, expected),
        ({"os": "linux", "sha": sha, "results": [{"id": "a", "status": "PASS", "exit_code": 0, "duration_s": float("nan")}, {"id": "b", "status": "PASS", "exit_code": 0, "duration_s": 0.1}]}, expected),
    ):
        p_bad, r_bad = csr.evaluate_run_summary(bad_payload, exp)
        assert not p_bad and r_bad, f"Expected failure on {bad_payload!r}"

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
            csr.SuiteSpec("s-fail", fail_script.name, "ci", csr.ALL_OS, requires_binary=False, timeout_s=10),
            csr.SuiteSpec("s-pass", pass_script.name, "ci", csr.ALL_OS, requires_binary=False, timeout_s=10),
            csr.SuiteSpec("s-hang", hang_script.name, "ci", csr.ALL_OS, requires_binary=False, timeout_s=1),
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
        assert summary["mode"] == "full"

        # Targeted filter marks mode as targeted and rejects unknown filters
        targ_summary = tmp_path / "targeted-summary.json"
        rc_t = csr.run_suites(
            target_os=csr.detect_os(),
            bin_path=None,
            sha="abc123",
            suite_ids=["s-pass"],
            summary_json=targ_summary,
            suites=test_specs,
            root_dir=tmp_path,
        )
        assert rc_t == 0
        assert json.loads(targ_summary.read_text(encoding="utf-8"))["mode"] == "targeted"
        try:
            csr.run_suites(
                target_os=csr.detect_os(),
                bin_path=None,
                sha="abc123",
                suite_ids=["does-not-exist"],
                suites=test_specs,
                root_dir=tmp_path,
            )
            raise AssertionError("Unknown suite filter should fail closed")
        except ValueError:
            pass

        # Missing binary must mark binary-requiring suites BLOCKED and exit nonzero.
        # Pass the checked-out HEAD SHA when inside a Git repo so the real CI SHA guard passes.
        missing_bin = tmp_path / "does-not-exist-prebase"
        summary_path = tmp_path / "blocked-summary.json"
        head_sha = "abc"
        if (ROOT_DIR / ".git").exists():
            res_head = subprocess.run(
                ["git", "rev-parse", "HEAD"],
                cwd=str(ROOT_DIR),
                capture_output=True,
                text=True,
                check=False,
            )
            if res_head.returncode == 0 and res_head.stdout.strip():
                head_sha = res_head.stdout.strip()
        rc = csr.run_suites(
            target_os=csr.detect_os(),
            bin_path=missing_bin,
            sha=head_sha,
            suite_ids=["release-binary-smoke"],
            summary_json=summary_path,
        )
        assert rc != 0
        blocked = json.loads(summary_path.read_text(encoding="utf-8"))
        assert blocked["mode"] == "targeted"
        assert blocked["results"][0]["status"] == "BLOCKED"


def test_ci_identity_guard_under_github_actions() -> None:
    """Exercise the real suites=None GITHUB_ACTIONS=true host OS and commit SHA guard."""
    with tempfile.TemporaryDirectory(prefix="prebase-ci-identity-test-") as tmp:
        tmp_path = Path(tmp)
        actual_os = csr.detect_os()
        wrong_os = "windows" if actual_os != "windows" else "linux"

        real_head: str | None = None
        if (ROOT_DIR / ".git").exists():
            head_proc = subprocess.run(
                ["git", "rev-parse", "HEAD"],
                cwd=str(ROOT_DIR),
                capture_output=True,
                text=True,
                check=False,
            )
            if head_proc.returncode == 0 and head_proc.stdout.strip():
                real_head = head_proc.stdout.strip()

        with patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}, clear=False):
            # 1. Wrong OS rejected before running any suite
            bad_os_summary = tmp_path / "bad-os.json"
            try:
                csr.run_suites(
                    target_os=wrong_os,
                    bin_path=None,
                    sha=real_head or "0" * 40,
                    suite_ids=["license-compliance"],
                    summary_json=bad_os_summary,
                )
                raise AssertionError("Expected CI lane OS mismatch ValueError")
            except ValueError as exc:
                assert "CI lane OS mismatch" in str(exc), f"Unexpected error: {exc}"
            assert not bad_os_summary.exists(), "Suite summary should not be written when OS guard fails"

            if real_head is not None:
                # 2. Wrong SHA rejected before running any suite on real checkout
                bad_sha_summary = tmp_path / "bad-sha.json"
                wrong_sha = ("f" if real_head[0] != "f" else "0") + real_head[1:]
                try:
                    csr.run_suites(
                        target_os=actual_os,
                        bin_path=None,
                        sha=wrong_sha,
                        suite_ids=["license-compliance"],
                        summary_json=bad_sha_summary,
                    )
                    raise AssertionError("Expected CI SHA mismatch ValueError")
                except ValueError as exc:
                    assert "CI SHA mismatch" in str(exc), f"Unexpected error: {exc}"
                assert not bad_sha_summary.exists(), "Suite summary should not be written when SHA guard fails"

                # 3. Real host OS + real HEAD SHA accepted cleanly on targeted non-recursive suite
                ok_summary_path = tmp_path / "ok-targeted.json"
                rc_ok = csr.run_suites(
                    target_os=actual_os,
                    bin_path=None,
                    sha=real_head,
                    suite_ids=["license-compliance"],
                    summary_json=ok_summary_path,
                )
                assert rc_ok == 0
                ok_summary = json.loads(ok_summary_path.read_text(encoding="utf-8"))
                assert ok_summary["mode"] == "targeted"
                assert ok_summary["sha"] == real_head
                assert ok_summary["results"][0]["status"] == "PASS"

        # Verify strict UTF-8 decoding vs cp1252 mojibake on JSON containing Unicode filenames
        expected_unicode = "src/nested dir/caf\u00e9 file.ts"
        raw_utf8 = json.dumps({"query": {"file": expected_unicode}}, ensure_ascii=False).encode("utf-8")
        assert json.loads(raw_utf8.decode("cp1252"))["query"]["file"] != expected_unicode
        assert json.loads(raw_utf8.decode("utf-8", errors="strict"))["query"]["file"] == expected_unicode
        try:
            b"\xff\xfe\xfd".decode("utf-8", errors="strict")
            raise AssertionError("Invalid UTF-8 bytes must raise UnicodeDecodeError")
        except UnicodeDecodeError:
            pass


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
        assert "(2)" in str(exc), f"Expected exit code 2 in RuntimeError: {exc}"
        assert "LEAK999" not in str(exc), f"Bootstrap token leaked in exception: {exc}"
    finally:
        bth.stop_server_process(p_err)

    # Deterministic EOF-before-exit race: stdout reaches EOF while poll() is still None until wait(timeout=remaining)
    class _EofBeforeExitPopen:
        def __init__(self) -> None:
            self.stdout = io.StringIO("bootstrap=LEAK_EOF_RACE\n")
            self.returncode: int | None = None
            self.wait_timeouts: list[float | None] = []

        def poll(self) -> int | None:
            return self.returncode

        def wait(self, timeout: float | None = None) -> int:
            self.wait_timeouts.append(timeout)
            assert timeout is not None and 0 < timeout <= 2.0, f"Invalid bounded wait timeout: {timeout}"
            self.returncode = 2
            return 2

    fake_eof_exit = _EofBeforeExitPopen()
    try:
        bth.wait_for_bootstrap_url_from_pipe(fake_eof_exit, timeout_s=2.0)  # type: ignore[arg-type]
        raise AssertionError("Expected RuntimeError when pipe EOF precedes child exit")
    except RuntimeError as exc:
        assert "(2)" in str(exc), f"Expected exit code 2 in EOF race error: {exc}"
        assert "LEAK_EOF_RACE" not in str(exc), f"Token leaked in EOF race error: {exc}"
        assert len(fake_eof_exit.wait_timeouts) == 1, f"Expected single bounded wait(): {fake_eof_exit.wait_timeouts}"

    # Real subprocess closing inherited pipe descriptors before delayed exit (os._exit prevents exit-flush errors)
    p_eof_real = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import os, time; os.write(1, b'bootstrap=LEAK_REAL_EOF\\n'); os.close(1); os.close(2); time.sleep(0.2); os._exit(2)",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        bth.wait_for_bootstrap_url_from_pipe(p_eof_real, timeout_s=3.0)
        raise AssertionError("Expected RuntimeError on delayed real subprocess exit after pipe EOF")
    except RuntimeError as exc:
        assert "(2)" in str(exc), f"Expected exit code 2 from real EOF race child: {exc}"
        assert "LEAK_REAL_EOF" not in str(exc), f"Token leaked in real EOF race exception: {exc}"
    finally:
        bth.stop_server_process(p_eof_real)

    # Pipe-ended-but-still-live child must still respect original deadline and raise TimeoutError
    class _PipeEndedStillLivePopen:
        def __init__(self) -> None:
            self.stdout = io.StringIO("bootstrap=LEAK_STILL_ALIVE\n")
            self.returncode: int | None = None
            self.wait_timeouts: list[float | None] = []

        def poll(self) -> int | None:
            return None

        def wait(self, timeout: float | None = None) -> int:
            self.wait_timeouts.append(timeout)
            raise subprocess.TimeoutExpired(cmd="fake-live", timeout=float(timeout or 0))

    fake_still_live = _PipeEndedStillLivePopen()
    try:
        bth.wait_for_bootstrap_url_from_pipe(fake_still_live, timeout_s=0.25)  # type: ignore[arg-type]
        raise AssertionError("Expected TimeoutError when child stays alive after pipe EOF")
    except TimeoutError as exc:
        assert "LEAK_STILL_ALIVE" not in str(exc), f"Token leaked on pipe-ended timeout: {exc}"
        assert len(fake_still_live.wait_timeouts) == 1
        assert fake_still_live.wait_timeouts[0] is not None and fake_still_live.wait_timeouts[0] <= 0.25

    # Real open-pipe timeout without bootstrap URL raises TimeoutError after deadline and cleans up child
    p_no_url = subprocess.Popen(
        [sys.executable, "-c", "import sys, time; print('bootstrap=LEAK_NO_URL', flush=True); time.sleep(30)"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        bth.wait_for_bootstrap_url_from_pipe(p_no_url, timeout_s=0.35)
        raise AssertionError("Expected TimeoutError when child emits no bootstrap URL")
    except TimeoutError as exc:
        assert "LEAK_NO_URL" not in str(exc), f"Token leaked in open-pipe timeout: {exc}"
    finally:
        bth.stop_server_process(p_no_url)
        assert p_no_url.poll() is not None

    p_sleep = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(30)"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    bth.stop_server_process(p_sleep, timeout_s=0.5)
    assert p_sleep.poll() is not None

    # Bounded pipe draining test: emit bootstrap URL followed by 2500 noisy lines
    p_flood = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import sys; print('http://127.0.0.1:51235/?bootstrap=TOK_FLOOD_77&view=3d', flush=True)\n"
            "for i in range(2500): print(f'flood-line-{i}')\n"
            "sys.stdout.flush()",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        flood_url = bth.wait_for_bootstrap_url_from_pipe(p_flood, timeout_s=5.0)
        assert flood_url == "http://127.0.0.1:51235/?bootstrap=TOK_FLOOD_77&view=3d"
        rc_flood = p_flood.wait(timeout=5.0)
        assert rc_flood == 0, f"Child blocked or failed during post-bootstrap drain: rc={rc_flood}"
    finally:
        bth.stop_server_process(p_flood)

    # Failure artifact capture test: creates sanitized diagnostics without leaking secret token
    class _FakePage:
        url = "http://127.0.0.1:51235/?bootstrap=SECRET_PAGE_TOK&view=2d#hash"

        def is_closed(self) -> bool:
            return False

        def screenshot(self, *, path: str) -> None:
            Path(path).write_bytes(b"PNG_STUB")

        def evaluate(self, _expr: str) -> dict[str, object]:
            return {"viewport": {"width": 820, "height": 720}}

    art_dir = bth.capture_sanitized_failure_artifacts(ROOT_DIR, "ci-runner-self-test-artifact", _FakePage(), "synthetic-fail")
    try:
        diag_text = (art_dir / "failure-diagnostics.json").read_text(encoding="utf-8")
        assert "SECRET_PAGE_TOK" not in diag_text, f"Token leaked in failure diagnostics: {diag_text}"
        assert (art_dir / "failure.png").is_file()
    finally:
        shutil.rmtree(art_dir, ignore_errors=True)


def main() -> None:
    test_inventory_and_gate_logic()
    test_failure_isolation_and_timeout_execution()
    test_ci_identity_guard_under_github_actions()
    test_process_helpers_and_redaction()
    print("[PASS] CI suite inventory, failure isolation, CI identity guard, timeout, and process/redaction tests passed")


if __name__ == "__main__":
    main()
