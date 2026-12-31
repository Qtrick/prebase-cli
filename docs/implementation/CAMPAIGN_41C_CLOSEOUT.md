# Campaign 41C Closeout Record — Bounded CI #92 Recovery

- **Status:** `LOCAL_GATE_PASSED_REMOTE_PENDING`
- **Baseline Commit:** `6a79f57b804663edb9a9895d58b1f5acfa98833b` (`main`)
- **Predecessor:** [CAMPAIGN_41B_CLOSEOUT.md](CAMPAIGN_41B_CLOSEOUT.md)
- **Authoritative Remote Baseline (#92):** GitHub Actions [Run #92](https://github.com/Qtrick/prebase-cli/actions/runs/52905578556) — `169 / 174` suite executions passed (`macos-latest` [`163790457233`](https://github.com/Qtrick/prebase-cli/actions/runs/52905578556/job/163790457233): `60/62`, `ubuntu-latest` [`163790457490`](https://github.com/Qtrick/prebase-cli/actions/runs/52905578556/job/163790457490): `61/62`, `windows-latest` [`163790457523`](https://github.com/Qtrick/prebase-cli/actions/runs/52905578556/job/163790457523): `48/50`, `CI Aggregate Gate` [`163803821870`](https://github.com/Qtrick/prebase-cli/actions/runs/52905578556/job/163803821870): failed as expected). Note: `distribution-self-test` passed natively on all three OSes in `#92`.

---

## 1. Targeted Research Applied
- **GitHub Actions `GITHUB_ACTIONS` / `GITHUB_SHA` / `timeout-minutes`:** Default runner env vars are inherited by child test scripts (`ci-runner-self-test`), so self-tests invoking `run_suites(..., suites=None)` against the live repo must use checked-out `HEAD` rather than a fake `"abc"` SHA.
- **Python 3.11 `subprocess` / `json` / `unittest.mock.patch.dict`:** `text=True` without `encoding=` decodes stdout using `locale.getpreferredencoding(False)` (`cp1252` on Windows), which can turn UTF-8 `"café"` into `"cafÃ©"` before `json.loads`. Reading raw bytes and decoding strictly with `.decode("utf-8", errors="strict")` keeps machine JSON independent of host locale.

---

## 2. Work Items A–C Summary

| Item | Root Cause in `#92` | Smallest Fix Applied | Local Proof | Remote Status |
|---|---|---|---|---|
| **A (`ci-runner-self-test`)** | `test_failure_isolation_and_timeout_execution` called `csr.run_suites(..., suites=None, sha="abc")` on real checkout; under `GITHUB_ACTIONS=true`, the production SHA guard rejected `"abc" != HEAD` | Pass `git rev-parse HEAD` when `.git` exists; add `test_ci_identity_guard_under_github_actions` (`patch.dict`) proving `suites=None` + `GITHUB_ACTIONS=true` rejects wrong OS, rejects wrong SHA before suite execution, and passes targeted `license-compliance` on matching host + `HEAD` | Plain + `GITHUB_ACTIONS=true` `test_ci_suite_runner.py` PASS; targeted `ci_suite_runner.py --suite ci-runner-self-test` PASS (`2.804s`) | `REMOTE PENDING` (`ubuntu`, `macos`, `windows`) |
| **B (`dev-workflow` macOS timeout)** | `dev-workflow` reached `[M] Release build & build.rs release enforcement` at `~385s` (`215s` remaining in old `600s` outer timeout, vs `#91` macOS `521.6s` / `#92` Ubuntu `430.8s`) | Increase `dev-workflow` `SuiteSpec.timeout_s` from `600` -> `1200` (inside 45m CI job ceiling); add `run_timed_stage_cmd` inside `test_M` & `test_N` of `scripts/verify_dev_workflow.py` logging per-step elapsed durations & sanitized (`mask_credentials`) timeout tails | Full `A`–`O` completed on macOS in `148.561s` (`M.0a` `10.9s`, `M.0b` `5.8s`, `M.1a–M.2` `0.2s` each, `M.3` `27.6s`, `N.1–N.2` `1.5s`) | `REMOTE PENDING` (`macos`, `ubuntu`) |
| **C (Windows `campaign41` JSON assertion)** | `verify_campaign41_release_blocking_stabilization_browser.py:453` invoked `prebase --json checks` with `text=True` (no `encoding=`), risking locale mojibake on `src/nested dir/café file.ts` | Capture raw `bytes` via `run_cli_utf8_json` + `parse_strict_utf8_json` (`decode("utf-8", errors="strict")`) with `ascii(...)` expected-vs-observed diagnostics across `--json checks` and `--json cochange`; add deterministic UTF-8 vs `cp1252` & invalid-bytes check in `test_ci_suite_runner.py` | Local C41 PASS (`4.931s`, including same-port `401` rejection & changed-port checks) + unit UTF-8/`cp1252` check PASS *(zero Rust/TS app files changed)* | `REMOTE PENDING` (authoritative native `windows-latest` proof) |

---

## 3. Campaign 41C Acceptance Ledger (`C41.01`–`C41.06`)

| Gate | Status | Evidence Summary |
|---|---|---|
| **C41.01 — A** | **LOCAL PASS / REMOTE PENDING** | Reproduced `ValueError: CI SHA mismatch`; fixed [test_ci_suite_runner.py](file:///Users/qunyingfan/prebase-cli/scripts/test_ci_suite_runner.py); plain, `GITHUB_ACTIONS=true`, and targeted `ci-runner-self-test` PASS (`0` real-guard weakening) |
| **C41.02 — B** | **LOCAL PASS / REMOTE PENDING** | Bounded `dev-workflow` `timeout_s=1200` in [ci_suite_runner.py](file:///Users/qunyingfan/prebase-cli/scripts/ci_suite_runner.py) + timed M/N diagnostics in [verify_dev_workflow.py](file:///Users/qunyingfan/prebase-cli/scripts/verify_dev_workflow.py); full `A`–`O` PASS (`148.561s`) |
| **C41.03 — C** | **LOCAL PASS / REMOTE PENDING** | Strict UTF-8 `bytes` decoding + `ascii(...)` diagnostics added to [verify_campaign41_release_blocking_stabilization_browser.py](file:///Users/qunyingfan/prebase-cli/scripts/verify_campaign41_release_blocking_stabilization_browser.py); local C41 & UTF-8/`cp1252` checks PASS; native Windows run pending |
| **C41.04 — Regressions** | **PASS** | `62` macOS / `62` Ubuntu / `50` Windows (`12` documented exclusions) preserved verbatim; `./scripts/check.sh` (`89/89` Vitest `992/992`, `39` Cargo `311 passed / 0 failed / 3 ignored`), `./scripts/build.sh` (`sha256: 13b8c591aa41964eb01acc5b2f46bae378f81a5118469ee81f505c3fd21866fd`), `generate_distribution.py --self-test`, `verify_license_compliance.py`, `ci_suite_runner.py --os macos` (**`62 / 62 PASS`**, `498.774s`) |
| **C41.05 — Governance** | **PASS** | Zero product app mutations; `code-reviewer-editor` and `security-reviewer` both **PASS** (`0` findings); `git diff --check` clean; no git/release actions executed |
| **C41.06 — Remote gate** | **REMOTE PENDING** | Awaits owner manual commit & push so GitHub Actions verifies `ubuntu-latest` (`62/62`), `macos-latest` (`62/62`), `windows-latest` (`50/50`), and `CI Aggregate Gate` on exact committed SHA |

---

## 4. Residual Limits & Next Phase
- **Deferred (C42 / C43):** npm package distribution (`npm install -g @prebase/cli` after scope/name check & GitHub Release artifacts), external `cargo audit --locked` pre-publish scan (`cargo-audit` not installed locally), Intel `x86_64` macOS & glibc baseline, version-aware daemon upgrades, `.network-mode-switcher` P2 roving `tabIndex`.
- **Owner Continuation:** Manually review `git status --short` and `git diff`, commit and push to `origin main`, and inspect the resulting CI run. Once all 4 checks pass with full `62`/`62`/`50` coverage, close Campaign 41 and proceed to **Campaign 42**.
