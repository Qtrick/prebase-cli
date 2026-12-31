# Campaign 41D Closeout Record — Pipe EOF / Child Process Exit Race

- **Status:** `LOCAL_GATE_PASSED_REMOTE_PENDING`
- **Baseline Commit:** `8ddd8b719eea7fd070c3cc356e70a882da443ec5` (`main`)
- **Predecessor:** [CAMPAIGN_41C_CLOSEOUT.md](CAMPAIGN_41C_CLOSEOUT.md)
- **Authoritative Remote Baseline (#93):** GitHub Actions [Run #93](https://github.com/Qtrick/prebase-cli/actions/runs/53012862107) — `173 / 174` top-level required executions passed (`macos-latest` [`164146781210`](https://github.com/Qtrick/prebase-cli/actions/runs/53012862107/job/164146781210): `62/62` PASS including `dev-workflow` `542.763s`; `ubuntu-latest` [`164146781618`](https://github.com/Qtrick/prebase-cli/actions/runs/53012862107/job/164146781618): `62/62` PASS; `windows-latest` [`164146781501`](https://github.com/Qtrick/prebase-cli/actions/runs/53012862107/job/164146781501): `49/50`, `campaign41` PASS in `13.594s` and only `ci-runner-self-test` failed; `CI Aggregate Gate` [`164159273317`](https://github.com/Qtrick/prebase-cli/actions/runs/53012862107/job/164159273317): failed as intended).

---

## 1. Root Cause & Fix
- **Exact Fault in `#93`:** `scripts/test_ci_suite_runner.py` (`test_process_helpers_and_redaction`) called `bth.wait_for_bootstrap_url_from_pipe(p_err, timeout_s=5.0)`. In `scripts/browser_test_helpers.py`, closing stdout/stderr anonymous pipe write handles before the child signaled exit caused the reader thread to set `state["eof"] = True` and wake the condition loop while non-blocking `proc.poll()` still returned `None`, causing `wait_for_bootstrap_url_from_pipe` to raise a false premature `TimeoutError` instead of `RuntimeError` (`Server exited early (2)`).
- **Pre-Patch Real-Child Reproduction (macOS):** Spawning a subprocess that writes `bootstrap=SYNTHETIC_SECRET`, closes file descriptors `1` and `2`, sleeps `0.35s`, and exits `2` reproduced `TimeoutError` in `0.0078s` with `p.poll() is None` (and synthetic `_EofBeforeExitPopen` failed with `TimeoutError: Timed out after 2.0s` before the patch).
- **Targeted Official Reference Applied:** Python 3.11 `subprocess.Popen.poll` / `Popen.wait` + `time.monotonic`, and Microsoft Win32 Anonymous Pipe Operations (`ReadFile` sees `ERROR_BROKEN_PIPE` / EOF independently of child exit signaling).
- **Minimal Portable Fix (`scripts/browser_test_helpers.py`):** Snapshot `pipe_ended = bool(state["eof"])` alongside `safe_tail` inside `with cond:`. Outside `cond`, when `pipe_ended and proc.poll() is None`, wait for exit within the remaining caller budget (`remaining = deadline - time.monotonic()`, `proc.wait(timeout=remaining)`, catching `subprocess.TimeoutExpired`). Successful bootstrap URL returns immediately without waiting for child exit, bounded `deque(maxlen=40)` draining is preserved, and `RuntimeError(f"Server exited early ({exit_code}): {safe_tail}")` vs `TimeoutError` remain accurately separated.
- **Deterministic Regression (`scripts/test_ci_suite_runner.py`):** Added `_EofBeforeExitPopen`, real `os.close(1); os.close(2); os._exit(2)` delayed exit (`p_eof_real`), `_PipeEndedStillLivePopen`, and live `p_no_url` open-pipe timeout + cleanup assertions, confirming `(2)` exit-code preservation and synthetic credential redaction (`LEAK_EOF_RACE`, `LEAK_REAL_EOF`, `LEAK_STILL_ALIVE`, `LEAK_NO_URL` absent).

---

## 2. Campaign 41D Completion Ledger (`D41.01`–`D41.05`)

| Gate | Status | Proof Summary |
|---|---|---|
| `D41.01 — diagnosis` | **PASS** | `#93` Windows-only failure (`164146781501`) isolated to `ci-runner-self-test` / `wait_for_bootstrap_url_from_pipe`; reproduced on macOS (`0.0078s` `TimeoutError`) |
| `D41.02 — implementation` | **PASS** | Bounded `pipe_ended` + `proc.wait(timeout=remaining)` reconciliation in [browser_test_helpers.py](file:///Users/qunyingfan/prebase-cli/scripts/browser_test_helpers.py); zero product Rust/TS/UI/workflow files touched |
| `D41.03 — focused regression` | **PASS** | Failed before fix with `TimeoutError`; `3/3` plain + `3/3` `GITHUB_ACTIONS=true` [test_ci_suite_runner.py](file:///Users/qunyingfan/prebase-cli/scripts/test_ci_suite_runner.py) + targeted `ci-runner-self-test` (`3.409s`) pass after fix |
| `D41.04 — existing local verification` | **PASS** | `./scripts/check.sh` (`89/89` Vitest `992/992`, `39` Cargo targets `311 passed / 0 failed / 3 ignored`), `./scripts/build.sh` (`sha256: 13b8c591aa41964eb01acc5b2f46bae378f81a5118469ee81f505c3fd21866fd`), `ci_suite_runner.py --os macos` (**`62/62 PASS`**, `504.288s`, `ci-runner-self-test` `3.425s`), `code-reviewer-editor` & `security-reviewer` both **PASS** (`0` findings); `git diff --check` clean |
| `D41.05 — exact native remote gate` | **REMOTE PENDING** | Awaits owner manual commit & push to verify `62/62` macOS, `62/62` Ubuntu, `50/50` Windows (`ci-runner-self-test` PASS), and `CI Aggregate Gate` on the pushed SHA |

---

## 3. Next Action & Remaining Backlog
- **Deferred (C42 / C43):** npm-only installation engineering (`npm install -g @prebase/cli` provisional until scope/ownership & GitHub Releases are wired), pre-publish `cargo audit --locked`, native `x86_64` macOS & glibc floor validation, version-aware daemon replacement/rollback, and `.network-mode-switcher` P2 roving `tabIndex`.
- **Owner Continuation:** Review `git status --short` and `git diff`, commit and push manually to `origin main`, and inspect the next GitHub Actions run. Once `ubuntu-latest` (`62/62`), `macos-latest` (`62/62`), `windows-latest` (`50/50`), and `CI Aggregate Gate` pass on the committed SHA (`D41.05`), close Campaign 41 and proceed to **Campaign 42** upon owner authorization.
