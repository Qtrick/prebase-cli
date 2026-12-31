# Campaign 41 Decision Record — Release-Blocking CI Recovery, Cross-Platform Continuity & Final Stabilization

- **Status:** `LOCAL_GATE_PASSED_REMOTE_PENDING` (Campaign 41B closeout completed on top of baseline commit `04f545380afcbb4fb98a7506742df0f083008669`; see [CAMPAIGN_41B_CLOSEOUT.md](CAMPAIGN_41B_CLOSEOUT.md) for `#91` follow-up closeout evidence and exact final `B41.01`–`B41.10` acceptance ledger)
- **Campaign 41 Initial Baseline Commit:** `5f00ab3c08ff4efe1ed373c4990db4a3927f3382` (`main`); **Campaign 41B Baseline Commit:** `04f545380afcbb4fb98a7506742df0f083008669` (`main`)
- **Host / Toolchain Verified Locally:** macOS `Darwin 27.2.0` (`arm64`), `rustc 1.99.0 (b940084d7 2026-09-28)`, `cargo 1.99.0 (5f94df478 2026-08-27)`, `node v24.17.0`, `npm 12.2.0`, `Python 3.13.13`, `playwright 1.64.1`

---

## 1. Remote CI Baseline (#90) & Root-Cause Summary

Inspection of GitHub Actions Run `#90` (`52589604995` on `5f00ab3`) established two concrete failure mechanisms across all three runner lanes:

1. **`Test & Lint (windows-latest)` (`162727366684`) — Step 13 (`python scripts/generate_distribution.py --self-test`):**
   - Failed with `ValueError: Executable bit missing on prebase in ...prebase-macos-aarch64.tar.gz`.
   - **Root Cause:** The synthetic test fixture wrote files to the Windows host filesystem, called `os.chmod(bpath, 0o755)` (which on Windows only toggles the read-only attribute and drops POSIX `+x`), and added them via `tf.add(...)`.
   - **Downstream Masked Suites:** Windows `generate_distribution.py --self-test` ran immediately before browser verification suites, skipping Windows browser integration suites (native `smoke` / build / unit checks had already run prior to that step).
2. **`Test & Lint (macos-latest)` (`162727367083`) and `Test & Lint (ubuntu-latest)` (`162727367363`) — Step 40 (`scripts/verify_campaign12_motion_browser.py:334`):**
   - Timed out waiting for `canvas.network-canvas` after `page.reload()` on Settings > Appearance.
   - **Root Cause:** Campaign 40 intentionally made Settings destination and category persist across reload; C12 still asserted that reload reset the workspace to Network 3D.
   - **Downstream Masked Suites:** Campaigns 13–40 and `./scripts/benchmark.sh` were skipped on both Unix runners.

---

## 2. Verified External Research Applied

- **GitHub Actions workflow matrix, `needs`, `if: always()`, and `fail-fast`:** (`https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/evaluate-expressions-and-actions`, `workflow-syntax-reference#jobslt-job_idgtstrategyfail-fast`) — Applied `if: always()` on artifact uploads and a final `ci-gate` job (`needs: [test, test-windows]`, `if: always()`) enforcing `result == 'success'` on both runner lanes without silently swallowing cancelled/skipped jobs.
- **Python `tarfile.TarInfo` & Windows `os.chmod` semantics:** (`https://docs.python.org/3/library/tarfile.html`) — Replaced host-dependent `os.chmod` + `tf.add` archive creation with in-memory `tarfile.TarInfo` + `io.BytesIO` (`info.mode = 0o755` / `0o644` normalized via `stat.S_IFREG`) so macOS/Linux tarball self-tests produce byte-accurate POSIX permissions on Windows hosts.
- **Decoupled cross-platform CLI release & CI testing matrices:** (GitHub CLI / Biome / ripgrep patterns) — Consolidated all 62 test suites into one executable inventory (`scripts/ci_suite_runner.py`) with per-OS platform filtering and explicit exclusion reasons.
- **UI & Design Systems (Linear UI refresh 2024, Raycast Settings/Navigation, Vercel Geist, GitHub Primer `CounterLabel`):** Guided compact inline alert presentation, high-contrast active pill states in both themes (`>= 4.5:1`), and non-intrusive status labeling (`Committed (...)` vs `Working tree: Live`).

---

## 3. Ponytail Decision Ledger (Minimum Necessary Change)

| Area | Problem | Evidence | Alternative Rejected | Chosen Smallest Fix | Validation |
|---|---|---|---|---|---|
| Packaging fixture | Windows host drops POSIX `+x` in `tf.add` | CI #90 job `162727366684` | Skipping mode checks on Windows hosts | Build synthetic fixtures with `TarInfo` + `io.BytesIO` (`0o755`) and enforce negative traversal/mode/symlink tests P41.1–P41.10 | `generate_distribution.py --self-test` & `test_ci_suite_runner.py` |
| C12 reload contract | Asserted reset to Network canvas after Settings reload | CI #90 jobs `162727367083`, `162727367363` | Reverting C40 Settings reload continuity | Assert Settings > Appearance + motion toggle survive reload, then test explicit Network return and Settings round-trip | 5× C12 repeat runs on final binary |
| CI masking & orphans | First suite failure masked C13–C40; non-portable `server.log` handle & process shutdown | C12 masking in #90; Windows file-lock risk in C27–C32 | Duplicating YAML steps per suite | Single-source `scripts/ci_suite_runner.py` (`SUITES`), `ci-gate`, `resolve_prebase_binary`, piped bootstrap parsing, OS process-tree termination | `test_ci_suite_runner.py` + 62/62 macOS runner pass |
| Compound route persistence | Switching `2D -> History -> Settings -> reload` lost `2D` & `layout`; double-encoded `?focus=` lacked shape check | `workspaceRoute.ts` + `App.tsx` | Storing separate `localStorage` shadow route store | Add orthogonal `net=2d` when `view=temporal`, preserve `layout`, add `hasUnsafePathShape` + single-decode guard | `workspaceRoute.test.ts` + C40 + C41 browser suites |
| Pinned `?rev=` / `?focus=` race | Branch move or slow initial `?rev=` resolution could lose historical-only focus | `App.tsx` initial fetch lifecycle | Blocking entire UI behind full-screen modal until rev resolves | Pin URL `rev` to `viewContext.commitId`, track `pendingInitialRevRef` with `restoreGen` guard on `.finally()`, pass `{ preserveFocus: true }` | C41 R41.11–R41.12 (`01-historical-only-pinned-dark.png`) |
| Co-change work & cache bounds | Dense commits could cause superlinear pair enumeration outside pair retention check; routes blocked on sync Git checks | `crates/prebase-git/src/cochange.rs`, `crates/prebase-server/src/routes.rs` | Dropping arbitrary commits silently | Cap `MAX_PAIR_ENUMERATION_OPS = 2_000_000` cleanly between observations (`ResultCompleteness::PartialTruncated`), move Git checks into `spawn_blocking`, double-check `cochange_sample_cache` inside `revision_semaphore` | `campaign39_history_association_tests.rs`, `revision_context_tests.rs`, `revision.rs` |

---

## 4. Test Inventory & Route Contract

### 4.1 Single-Source CI Suite Inventory (`scripts/ci_suite_runner.py`)
- **Total defined suites:** `62` (`packaging`: 2, `ci`: 1, `smoke`: 1, `cli_integration`: 8, `foundational_browser`: 14, `campaigns`: 35, `benchmarks`: 1).
- **Explicit Unix-only exclusions on Windows (`platforms=UNIX_OS`, 12 suites):** `cli-workflows`, `installation-workflows`, `dev-workflow`, `benchmark-robustness`, `e2e-stage2`, `e2e-full`, `orb-browser`, `area-exploration-browser`, `area-labels-browser`, `temporal-lifecycle-browser`, `session-reuse-browser`, `unix-benchmarks` — each carrying an explicit `exclusion_reason` in `SUITES` rather than silently omitting coverage (`50` native Windows suites remain active, including packaging, CI runner self-test, smoke, security/cookie scoping, C10–C41 browsers, chrome geometry, watcher/AI lifecycle).
- **Failure Isolation & Gate Semantics:** Runner continues executing all platform-applicable suites even after a failure so downstream regressions surface in one run; emits `ci-summary-<os>.json`, appends `$GITHUB_STEP_SUMMARY`, terminates leaked subprocess trees (`taskkill /F /T /PID` on Windows, `os.killpg` on POSIX), and captures redacted failure artifacts. GitHub Actions `ci-gate` checks `needs.test.result == 'success' && needs.test-windows.result == 'success'`.

### 4.2 URL Route Schema & Backward Compatibility (`workspaceRoute.ts`)
- **Canonical Parameters (actual parser/serializer schema):**
  - `view`: `'3d' | '2d' | 'temporal'` (defaults to `'3d'` when absent; `'temporal'` represents History center)
  - `net`: `'2d'` (emitted only while `view=temporal` so active `2D` network mode survives `History`/`Settings`/`Analysis` round-trips)
  - `destination`: `'network' | 'history' | 'analysis' | 'settings'` (omitted in serialized URLs when active center matches `view`; takes precedence over `view` if both conflict on parse)
  - `layout`: `'relationships' | 'areas'` (present when `networkViewMode === '2d'`, omitted in `'3d'`)
  - `settings`: `'ai' | 'appearance' | 'graph' | 'analysis'` (present when `destination === 'settings'`)
  - `focus`: relative file path (when focused); `area`: relative area ID (when focused); `rev`: pinned revision commit SHA or ref name (normalized to immutable commit SHA once resolved)
- **Canonical Precedence & Backward Compatibility:** Active `destination` (`'network'` or `'history'`) sets `lastCenter`, and `serializeWorkspaceRoute` serializes `view` from `effectiveCenter` (`destination` when `'network'`/`'history'`, otherwise `lastCenter`) so conflicting deep links (e.g., `?view=temporal&destination=network&net=2d&layout=areas`) normalize cleanly on first parse and stay idempotent across reloads. `hasUnsafePathShape` and single-pass `decodeURIComponent` validation reject control bytes, `..` segments, Windows drive prefixes, UNC paths, and malformed `%`-encodings while preserving legitimate Unicode and space-containing paths (`src/nested dir/café file.ts`).

---

## 5. Security, Co-Change Bounds & Documentation Accuracy

- **Resource & Reactor Safety:** `cochange::query_cochange_with_budgets` bounds work at `MAX_PAIR_ENUMERATION_OPS = 2_000_000` (stopping deterministically between commit observations so Pass 1 and Pass 2 stay consistent and marking truncated responses `ResultCompleteness::PartialTruncated`). `RevisionLruCache` enforces both entry-count and byte budget (`cochange_sample_cache` 32 MiB; oversize single entries rejected). `handle_cochange` runs `is_git_repository`, `shallow_state_marker`, cache re-check, and sampling inside `spawn_blocking` after async semaphore acquisition (`revision_semaphore`).
- **Loopback / Auth / UI Safety:** Strict CSP preserved (`scripts/check.sh`); bootstrap tokens masked across browser test logs (`redact_bootstrap_url` covers query, URL-encoded `%3D`, and JSON `"bootstrap_token"`/`"session_token"` fields); `openCommittedRevision` strips `/api/v1/git/resolve?...` transport details before setting `branchSwitchError`.
- **Documentation Honesty:** `README.md` and `docs/implementation/PUBLIC_DISTRIBUTION_READINESS.md` updated to accurately reflect pending cross-platform remote CI status and that `v*` tags only create a draft GitHub Release rather than automatically publishing npm, Homebrew, or WinGet packages.

---

## 6. `prebase-ui-audit` Summary (Post-Fix Verification)

- **Scope & Baseline:** Branch/Revision error banner (`BranchSelector.tsx`, `App.css`, `App.tsx`), 2D mode segmented switcher dark/light contrast & roving keyboard focus (`App.css`, `App.tsx`), compound URL continuity (`workspaceRoute.ts`, `App.tsx`), chrome geometry (`verify_workspace_chrome_geometry.py`), and WCAG Label-in-Name alignment on `"Live"`.
- **Rejected Ideas:** Introducing separate floating toasts for revision resolution errors (rejected to keep error attribution anchored directly under the branch/revision control), overriding visible `"Live"` button text with a mismatched `aria-label` (rejected in favor of `title="Return to live working tree"` so accessible name matches visible text `"Live"`), and expanding unrelated C40 layout containers outside C41 scope.
- **Screenshots Inspected (regenerated 2026-12-30 00:39–00:42 against final binary):**
  - `test-results/campaign41-browser/01-historical-only-pinned-dark.png` (1280×800 dark: pinned `@141ab75 · WT: main`, `"Live"` pill, `Relationships` `#111113` on `#7c8aff`, historical-only file `src/legacy/historical_only.ts` rendered cleanly)
  - `test-results/campaign41-browser/02-narrow-1024-light.png` (1024×768 light `#fafbfe`: crisp 11px `var(--semantic-removed)` alert with `X` dismiss button, zero raw API path leak, zero horizontal overflow)
  - `test-results/campaign40-browser/01_settings_light.png` (Settings > Appearance light)
  - `test-results/campaign40-browser/06_narrow_820_dark.png` (narrow 820px with docked Ask PreBase)
  - `test-results/campaign19-browser/01-2d-hud-compact-gap-dark-1280.png` & `03-2d-hud-light-1280.png` (2D HUD dark `#111113`/`#7c8aff` and light `#ffffff`/`#4554b1`)
- **Rubric Verdict (`ui-ux-reviewer` + `code-reviewer-editor` post-final-edit):**
  1. Hierarchy: **Pass**
  2. Typography: **Pass** (`.branch-switch-error` 11px / line-height 1.4)
  3. Spacing / alignment: **Pass**
  4. Theme / contrast: **Pass** (`#111113` on `#7c8aff` ~5.75:1; `#ffffff` on `#4554b1` ~6.88:1; `var(--semantic-removed)` `#dc2626` on light)
  5. Responsive layout: **Pass (C41 scope)** — *Non-C41 pre-existing observation logged:* in `06_narrow_820_dark.png` with Ask PreBase docked side-by-side, `.primary-toolbar-left` / `.search-box-container` `min-width: 185px` clips ~19px on the `SlidersHorizontal` overflow button at ~434px center width (deferred to C42/C43).
  6. Interaction / continuity: **Pass**
  7. Accessibility: **Pass** (`onDismissBranchError`, `aria-activedescendant`, roving `tabIndex` + arrow focus transfer on `.network-2d-mode-bar`, `"Live"` Label-in-Name alignment; pre-existing `.network-mode-switcher` roving focus logged as non-C41 follow-up).
  8. Content fidelity / states: **Pass**
  9. Performance / simplicity: **Pass**
  10. Evidence: **Pass**

---

## 7. Final Verification Summary (Final Tree)

- **Static, Build & Unit Gate (`./scripts/check.sh && ./scripts/build.sh`):**
  - Strict CSP guard & shell syntax: **PASS**
  - Vitest (`frontend`): **87 / 87** files, **984 / 984** tests passed; `tsc --noEmit` & Vite production build (`1697` modules) passed.
  - `cargo fmt --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`: **PASS**
  - `cargo test --workspace --locked`: **39** test targets, **308** passed, **0** failed, **3** ignored (all 3 pre-existing interactive browser-fixture servers: `campaign07_ai_browser_fixture_server`, `campaign20_ai_grouping_browser_fixture_server`, `campaign35_ai_browser_fixture_server` in `prebase-server`).
  - Release Binary: `/Users/qunyingfan/prebase-cli/target/release/prebase` (`24,385,712` bytes, `prebase 0.1.0`, SHA-256 `2140f24f00be669abacc11b6d7381e46e37bc5460fad488443a1f69929dd0b1a`).
  - Packaged Tarball (`./scripts/package.sh`): `dist/prebase-v0.1.0-darwin-arm64.tar.gz` (`7.0M`, SHA-256 `7cc40d9549e640f8e61b5ab0f31e2d43a116784350e037d021f74b24f0a3172a`).
- **Full Native CI Suite Runner (`scripts/ci_suite_runner.py --os macos`):** **62 / 62 PASS** (`548.429s` cumulative, summary written to `test-results/ci-summary-macos-local.json`).
- **Isolated Install / Outside-Repo Smoke:** `scripts/install.sh --prefix <tmp> --skip-frontend`, unpacked tarball binary, and outside-repo binary copy all passed `smoke_test_release_binary.py` (`3/3`).
- **5× Sequential Stability Runs (8 suites × 5 runs = 40 executions):** **40 / 40 PASS** (`verify_campaign12_motion_browser.py`, `verify_campaign19_product_design_browser.py`, `verify_campaign29_horizontal_relationships_and_ui_browser.py`, `verify_behavioral_regression_browser.py`, `verify_watcher_feedback_loop.py`, `verify_orb_browser.py`, `verify_campaign40_release_readiness_and_continuity_browser.py`, `verify_campaign41_release_blocking_stabilization_browser.py`).
- **Benchmarks (`scripts/benchmark.sh`):** 100 (`modular_cycle`): 101n/101e, 11ms AST / 175ms wall; 100 (`deep_chain`): 101n/100e, 11ms AST / 169ms wall; 500 (`dense_hub`): 501n/1501e, 74ms AST / 170ms wall; 500 (`sparse_areas`): 499n/3e, 32ms AST / 162ms wall; 1000 (`modular_cycle`): 1001n/1001e, 84ms AST / 169ms wall.
- **Security Dependencies:** `npm --prefix frontend audit --json` reported `0` vulnerabilities (`total: 0`). `cargo-audit` is not installed in this local environment.

---

## 8. Deferred Follow-Up Items (Outside Campaign 41) & Next Steps

- **Deferred to Campaign 42 / 43:**
  - Actual public registry publishing (`npm`, Homebrew tap, WinGet submission) and non-draft release promotion after cross-platform green CI.
  - Native `x86_64` macOS runner/release binary validation (`macos-latest` observed locally as `arm64`), Linux distro baseline expansion, and version-aware background daemon auto-upgrade.
  - Minor pre-existing UI polish observations: `.primary-toolbar-left` / `.search-box-container` `min-width` adjustment at narrow 820px viewport with docked `Ask PreBase`, and roving `tabIndex` on `.network-mode-switcher`.
- **Owner Continuation Instructions (to close `G41.22`):**
  1. Review the uncommitted changes (`git status --short`, `git diff`) and commit manually on `main` (do not push a `v*` release tag yet).
  2. Push the commit to `origin main` to trigger `.github/workflows/ci.yml`.
  3. Confirm `Test & Lint (ubuntu-latest)`, `Test & Lint (macos-latest)`, `Test & Lint (windows-latest)`, and `CI Verification Gate` (`ci-gate`) all report `success` for that exact pushed SHA, inspect the uploaded `ci-summary-*.json` artifacts across all 3 platforms, and update the top status of this record (or record the verified remote run ID/URL) before starting Campaign 42.
