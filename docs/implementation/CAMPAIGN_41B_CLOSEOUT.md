# Campaign 41B Closeout Record — Release-Blocker Resolution

- **Status:** `LOCAL_GATE_PASSED_REMOTE_PENDING`
- **Baseline Commit:** `04f545380afcbb4fb98a7506742df0f083008669` (`main`)
- **Predecessor:** [CAMPAIGN_41_DECISION_RECORD.md](CAMPAIGN_41_DECISION_RECORD.md)
- **Remote Baseline (#91):** GitHub Actions [Run #91](https://github.com/Qtrick/prebase-cli/actions/runs/52695410134) — `Test & Lint (macos-latest)` (`163562318702`: **62/62 PASS**), `Test & Lint (ubuntu-latest)` (`163562321887`: **62/62 PASS**), `Test & Lint (windows-latest)` (`163562321636`: **49/50**, failed in `distribution-self-test`), `CI Aggregate Gate` (`163654758322`: correctly failed due to Windows failure).

---

## 1. Work Items A–G Summary

| Item | Severity | Root Cause / Seam Fixed | Primary Files Changed | Focused Verification |
|---|---|---|---|---|
| **A** | **P1** | Windows `ZipInfo` normalized `sub\evil` to `sub/evil` (`P41.8`) and `validate_archive_members` read normalized `info.filename` instead of `info.orig_filename` | `scripts/generate_distribution.py` | `generate_distribution.py --self-test` (raw backslash + NUL byte + simulated `os.sep='\\'`) PASS; awaits remote `windows-latest` |
| **B** | **P0/P1** | `validate_inventory` / `evaluate_run_summary` lacked checked-in suite contract, bool `exit_code` rejection, finite non-negative `duration_s` check, and `GITHUB_ACTIONS` host/SHA check | `scripts/ci_suite_runner.py`, `scripts/test_ci_suite_runner.py` | `test_ci_suite_runner.py` (`62`-ID / `12`-Windows-exclusion contract, `bool` / `NaN` / empty rejection, `targeted` mode) PASS |
| **C** | **P1** | `wait_for_bootstrap_url_from_pipe` accumulated unbounded lines in `queue.Queue()` / `lines` list after URL readiness | `scripts/browser_test_helpers.py`, `scripts/test_ci_suite_runner.py` | 2,500-line post-bootstrap drain + bounded `deque(maxlen=40)` + sanitized `_FakePage` failure artifact PASS |
| **D** | **P1** | `workspaceRoute.ts` flipped destination on conflicting `?view=temporal&destination=network` reload; `App.tsx` failed to clear `pendingInitialRevRef` when superseded by a failing request; C41 lacked same-port stale-cookie rejection & outside-repo CLI checks | `frontend/src/app/workspaceRoute.ts`, `frontend/src/app/revisionSwitch.ts`, `frontend/src/app/App.tsx`, `scripts/verify_campaign41_release_blocking_stabilization_browser.py` | `workspaceRoute.test.ts` (7 tests), `revisionSwitch.test.ts` (2 deferred race tests), C41 same-port restart `401` rejection & outside-repo CLI checks PASS |
| **E** | **P1** | Partial/truncated co-change outcomes (`ResultCompleteness::PartialTruncated`, etc.) and `--limit` display caps were not clearly distinguished from complete empty/full windows in Inspector UI or human CLI | `frontend/src/inspector/Inspector.tsx`, `crates/prebase-cli/src/commands/cochange.rs` | `Inspector.test.tsx` (`describeCochangeCompleteness`), `cochange.rs` unit tests (3 cases), C41 mocked `partial_truncated` browser test PASS |
| **F** | **P0/P1** | Copy/display CLI strings used `JSON.stringify` (`Inspector.tsx`) or unquoted path interpolation (`agentHandoff.ts`), lacked `--` before leading-`-` `<FILE>`, and needed control-char / PowerShell curly-quote fallback + literal backtick preservation in CommonMark inline code | `frontend/src/utils/cliCommand.ts`, `frontend/src/utils/agentHandoff.ts`, `frontend/src/inspector/Inspector.tsx`, `frontend/src/utils/__tests__/cliCommand.test.ts` | `cliCommand.test.ts` (POSIX/PowerShell/JSON-fallback/backtick tests) + real `prebase --json checks -- ...` & `prebase --json cochange --rev ... -- ...` PASS |
| **G** | **P1** | At narrow `820x720` with `Ask PreBase` docked (`~434px` center), `.primary-toolbar-left` / `.search-box-container` `min-width: 185px` clipped `More view options` (`SlidersHorizontal`) by `~19px` | `frontend/src/app/App.css`, `scripts/verify_campaign40_release_readiness_and_continuity_browser.py` | C40 verified `mcRight: 434, moreRight: 421, searchWidth: 140, moreWidth: 28` + menu click/Escape; `06_narrow_820_dark.png` inspected PASS |

---

## 2. Prior C41 Gates Mapped to 41B Closeout (`B41.01`–`B41.10`)

| Gate | Status | Proof & Notes |
|---|---|---|
| `B41.01 / A` | **LOCAL PASS / REMOTE PENDING** | `scripts/generate_distribution.py --self-test` passes (`orig_filename` raw ZIP checks + NUL byte + emulated `os.sep='\\'`); requires `windows-latest` CI pass on pushed SHA |
| `B41.02 / B` | **LOCAL PASS / REMOTE PENDING** | `scripts/test_ci_suite_runner.py` & `scripts/ci_suite_runner.py --os macos` (`62/62 PASS`, `mode: full`); requires remote `ci-gate` green across `ubuntu`, `macos`, `windows` |
| `B41.03 / C` | **PASS** | `deque(maxlen=40)` + `Condition` drain tested with 2,500 trailing lines + redacted `_FakePage` failure artifact test |
| `B41.04 / D` | **PASS** | `workspaceRoute.test.ts` + `revisionSwitch.test.ts` + C41 browser suite (conflicting route reload, delayed race logic, same-port `401` cookie rejection, outside-repo CLI) |
| `B41.05 / E` | **PASS** | `cochange.rs` (`3` unit tests), `Inspector.test.tsx`, C39 + C41 partial-result browser assertions PASS; `--json` schema preserved |
| `B41.06 / F` | **PASS (Audit Tooling Gap Logged)** | `cliCommand.test.ts` + actual CLI `--` tests PASS; `npm --prefix frontend audit --json` = `0` vulnerabilities; `cargo-audit` unavailable locally (publication gate for C42/43) |
| `B41.07 / G` | **PASS** | `verify_campaign40_release_readiness_and_continuity_browser.py` (`mcRight=434, moreRight=421`) + `ui-ux-reviewer` 10/10 rubric **Pass** |
| `B41.08 / final local` | **PASS** | `./scripts/check.sh` (`89/89` Vitest `992/992`, `39` Cargo targets `311 passed / 0 failed / 3 ignored`), `./scripts/build.sh` (binary SHA-256 `13b8c591aa41964eb01acc5b2f46bae378f81a5118469ee81f505c3fd21866fd`), `ci_suite_runner.py --os macos` (`62/62`), 2× targeted repeats (`C36`/`C39`/`C41` = `6/6`) |
| `B41.09 / docs/governance` | **PASS** | Updated `CAMPAIGN_41_DECISION_RECORD.md` + `CAMPAIGN_41B_CLOSEOUT.md`; zero unauthorized git/release mutations; `git diff --check` clean |
| `B41.10 / final remote` | **REMOTE PENDING** | Awaits owner manual commit & push of these changes so GitHub Actions verifies exact SHA on `ubuntu-latest`, `macos-latest`, `windows-latest`, and `CI Aggregate Gate` |

---

## 3. Residual Backlog (P2 / Future Release Scope)

- **[Future C42] npm Publishing & Clean-Machine Package Verification:** Create/verify `@prebase/cli` + platform binary packages backed by GitHub Releases and verify clean `npm install -g @prebase/cli` across targets without local Rust/Node build prerequisites.
- **[Future C42/C43] External Cargo Dependency Advisory Audit:** `cargo-audit` is not installed in this local macOS environment (`npm audit` = `0` vulnerabilities); run `cargo audit --locked` against RustSec before public publication.
- **[Future C42] Intel macOS (`x86_64`) & Linux Distribution Baseline Proof:** Local verification ran on `Darwin arm64`; native `x86_64-apple-darwin` artifact smoke and glibc floor testing belong to C42 release engineering.
- **[Future C43] Version-Aware Daemon Upgrade / Rollback:** Replacing an older already-running background daemon cleanly across upgrades.
- **[P2 Polish] Keyboard Focus Polish on `.network-mode-switcher`:** Existing `3D` / `2D` segmented control remains clickable/accessible via Tab; roving `tabIndex` is non-blocking P2 polish.
