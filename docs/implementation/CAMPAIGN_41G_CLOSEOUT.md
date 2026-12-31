# Campaign 41G Closeout Record — `campaign33` Clock IPC Margin & `benchmark-robustness` Signal Cleanup

- **Status:** `LOCAL_GATE_PASSED_REMOTE_PENDING`
- **Baseline Commit:** `c74364b12a0dc2098f3f84aba7bcc49661c1ff8a` (`main`)
- **Predecessor:** [CAMPAIGN_41F_CLOSEOUT.md](CAMPAIGN_41F_CLOSEOUT.md)
- **Authoritative Remote Baseline (#96):** Commit `c74364b12a0dc2098f3f84aba7bcc49661c1ff8a` — `ubuntu-latest` PASS, `windows-latest` PASS, `macos-latest` `60/62` PASS (`campaign13` **PASS** in `5.849s`, confirming the Campaign 41F `usePresence` fix; `benchmark-robustness` and `campaign33` failed on macOS).

---

## 1. Exact Faults & Fixes

1. **`campaign33` (`scripts/verify_campaign33_area_rearrangement_and_motion_browser.py` line `653`):**
   - **Fault:** `clock_page.clock.pause_at(now_s + 0.05)` raised `playwright._impl._errors.Error: Clock.pause_at: Error: Cannot fast-forward to the past` because Playwright's installed clock keeps ticking in real time until `pause_at` runs, and >50ms elapsed between `now_s = clock_page.evaluate(...)` and `pause_at(...)` over CI IPC.
   - **Fix:** Changed target timestamp to `now_s + 10.0` (10 seconds ahead of settled `f_a3`) so IPC latency cannot cause a backward jump.

2. **`benchmark-robustness` (`scripts/test_benchmark_robustness.py` line `597`):**
   - **Fault:** In `_run_benchmark_signal_test` (`SIGINT`), `proc.communicate(timeout=8)` timed out after 8 seconds on the slow macOS CI runner (`dev-workflow` `404.7s`, `cookie-port-scoping` `37.036s`), compared to `timeout=15` in `test_server_startup_failure_cleanup`.
   - **Fix:** Increased `proc.communicate` timeout to `20`s, decoded `TimeoutExpired.stdout`/`stderr` (`bytes` in Python 3.11) via `_decode_tail`, extracted `bench_dir` before error returns so `finally:` cleans scratch directories on timeout/failure, and added bounded `proc.wait(timeout=5)` and pipe closing in `finally:`.

- **UI Quality Gate:** Not applicable (`ui-quality-gate.md`) because zero UI, styling, rendering, or runtime product files were modified.

---

## 2. Verification Results (Final Working Tree)
- **3/3 `campaign33` + 3/3 `test_benchmark_robustness.py`:** `3/3` PASS (`verify_campaign33` + `test_benchmark_robustness.py`).
- **3/3 post-final-edit `test_benchmark_robustness.py`:** `3/3` PASS (`SIGINT` exit `130` & `SIGTERM` exit `143` verified).
- **`./scripts/check.sh`:** **PASS** — strict-CSP check, shell syntax, Vitest `89/89` files (`993/993` tests), `tsc --noEmit`, `cargo fmt`, `cargo clippy`, and `cargo test --workspace --locked` across `39` test targets (`311 passed; 0 failed; 3 ignored`).
- **`ci_suite_runner.py --os macos` (full):** **`62 / 62` PASS** on binary SHA-256 `715615156635ad9261cd1ebbe28531a929c72cc358458521d31950238143308f` (`benchmark-robustness` `2.536s`, `campaign33` `19.871s`, `campaign13` `4.008s`, `ci-runner-self-test` `3.624s`, `dev-workflow` `155.572s`).
- **`code-reviewer-editor`:** Reviewed final `verify_campaign33_area_rearrangement_and_motion_browser.py` and `test_benchmark_robustness.py` — sound.

---

## 3. Next Action
- Review `git status --short` and `git diff`, commit and push manually to `origin main`, and confirm `62/62` macOS, `62/62` Ubuntu, `50/50` Windows, and `CI Aggregate Gate` pass on the pushed SHA.
