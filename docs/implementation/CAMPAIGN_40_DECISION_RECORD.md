# Campaign 40 Decision Record — Final Product Hardening, Workspace Continuity, CI #89 Recovery, and Public Distribution Readiness

**Campaign:** 40 (7 of 7 — Release Candidate Hardening)
**Baseline Commit:** `574cde8a3e55e79afcc685b1493276ec3e407eb1` (`main`), CI Run `#89` (`52379939631`)
**Platform Executed Locally:** macOS arm64 (`aarch64-apple-darwin`)

---

## 1. Live GitHub Actions Audit (`CI #89`, Run `52379939631`)

Audited failed jobs via `gh run view 52379939631 --log-failed`:

1. **`Test & Lint (windows-latest)` (`162026885785`)**:
   - **Failure:** `scripts/verify_behavioral_regression_browser.py:573` raised `ValueError: Unsupported signal: 2` on `server_proc.send_signal(signal.SIGINT)`. Python on Windows raises `ValueError` for `Popen.send_signal(signal.SIGINT)` outside a console-group `CTRL_C_EVENT`.
   - **Fix:** Added portable `stop_server_process`, `wait_for_bootstrap_url_from_pipe`, and `redact_bootstrap_url` in `scripts/browser_test_helpers.py`; replaced all `send_signal(SIGINT)` process cleanup calls across `verify_behavioral_regression_browser.py`, `verify_campaign39_historical_intelligence_evolution_and_freshness_browser.py`, `verify_navigation_browser.py`, `verify_revision_and_comparison_browser.py`, and `verify_unrestricted_rotation_and_zoom_browser.py`. Improved `.github/workflows/ci.yml` Windows step with `Invoke-Suite` per-script logging and fail-fast exit-code reporting.
2. **`Test & Lint (ubuntu-latest)` (`162026943286`)**:
   - **Failure:** `scripts/verify_campaign29_horizontal_relationships_and_ui_browser.py:91` asserted hardcoded `len(area-member) == 15` against `git archive HEAD` of `crates/prebase-git/src`, which increased to 17 files after Campaign 39 added `cochange.rs` and `evolution.rs`.
   - **Fix:** Replaced mutable self-repo indexing with a deterministic synthetic 15-member fixture (`build_c29_fixture`) inside `verify_campaign29_horizontal_relationships_and_ui_browser.py`.
3. **`Test & Lint (macos-latest)` (`162026882346`)**:
   - **Failure:** `scripts/verify_campaign19_product_design_browser.py:186` failed canvas parity (`{'cssW': 1280, 'cssH': 553, 'bmpW': 2523, 'bmpH': 1106}`) because `RelationshipCanvas.tsx` skipped `requestRender()` when rounded CSS dimensions matched during sidebar collapse and because the test polled after a fixed `400ms` sleep mid-transition.
   - **Fix:** Added uniform `maxSafeDpr` clamping to `MAX_BACKING_DIM` in `frontend/src/utils/canvasFrameMetrics.ts`, forced `requestRender()` on any fractional/DPR change + `transitionend`/`transitioncancel` handlers in `frontend/src/graphs/relationship/RelationshipCanvas.tsx`, and replaced the fixed sleep in `verify_campaign19` with semantic `poll_until` settle checks.

*(Local CI-recovery verification: 5/5 consecutive passes each on macOS arm64; remote CI on Windows & Ubuntu awaits manual push.)*

---

## 2. Architectural & Product Changes Implemented

### Gate B — Reload & Workspace State Continuity
- Created `frontend/src/app/workspaceRoute.ts` (`parseWorkspaceRoute`, `serializeWorkspaceRoute`) with strict relative path safety checks (`MAX_PARAM_LEN = 512`, no NUL/CR/LF/absolute paths/`..` segments) and Git revision safety (`isSafeRevParam`, max 128 chars, no leading `-` or whitespace).
- Wired `frontend/src/app/App.tsx`:
  - Preserves destination (`network`, `history`, `analysis`, `settings`), `lastCenter`, `networkViewMode`, `network2dView`, active `SettingsCategory`, `focus`, `area`, and committed `rev` across browser reloads while preserving `window.history.state`.
  - Defers URL sync until `sessionInitialized` so `?bootstrap=` tokens and initial `?focus=`/`?rev=` targets are never clobbered during startup auth.
  - Restores `?rev=` cleanly via `openCommittedRevision`, displays short commit hashes instead of 40-char SHAs (`Commit <short>`), and ensures History/Citation navigation updates `previousCenterViewRef` via `setActiveTab('network')`.
  - Leaves bottom-nav **Settings** preserving user's selected category (never forcing `'ai'` unless explicitly opening AI/Model settings).

### Gate C — Intentional Analysis Count & Single Freshness Indicator
- Updated `frontend/src/app/Workspace.css` `.nav-count` with semantic amber fill/border/text in both themes (`is-positive`, `is-zero`, `is-unknown`), `tabular-nums`, `'99+'` cap, `'—'` loading state, and `sr-only` `aria-describedby` issue summary in `App.tsx`.
- Removed redundant `.bottom-status-pill` beside **Ask PreBase** (`App.tsx`, `App.css`), extracted single `renderFreshnessAnchor(compact)` using the single `isFreshnessBubbleOpen` & `live-watcher-badge` / `#live-freshness-bubble` DOM node, rendering either in the open left sidebar footer or in `.bottom-nav-left` when collapsed, with truncation clamping at narrow viewports.

### Gate D — Ask PreBase Empty State & Optional Starters
- Redesigned `frontend/src/components/ChatPage.tsx` empty state (`What would you like to understand?`), replaced verbose card grid with compact wrapping `.chat-starter-chips` (`Explore architecture`, `Trace dependencies`, `Find relevant tests`, `Explain analysis gaps`, plus comparison starters when comparing), distinguished read-only `.chat-empty-context-pill`, kept a quiet context note + `'Ask about your codebase…'` placeholder, and auto-hid starters while typing or when `showChatSuggestions` is `false`.
- Added `showChatSuggestions: boolean` (default `true`) to `WorkspacePreferences` in `frontend/src/components/SettingsPage.tsx` under **Analysis & help** (`Show suggested chat questions`).

### Gate E & F — Co-Change Bounded Aggregation, Non-Blocking Handler, & Byte-Budgeted Cache
- Refactored `crates/prebase-git/src/cochange.rs` (`query_cochange` / `query_cochange_with_pair_budget`) into two-pass bounded aggregation:
  - Pass 1 counts compact `(usize, usize)` pairs capped at `MAX_INTERMEDIATE_PAIR_CONTRIBUTIONS` (`250_000`) with truthful `ResultCompleteness::PartialTruncated` reporting without allocating evidence items.
  - Pass 2 materializes bounded `CochangeEvidenceItem` vectors strictly for the top `<= limit` winning pairs.
- Hardened `crates/prebase-server/src/revision.rs`: rejected single cache entries exceeding `max_bytes` in `RevisionLruCache::insert_with_bytes` and added `MAX_COCHANGE_SAMPLE_CACHE_BYTES` (`32 MiB`).
- Updated `crates/prebase-server/src/state.rs` and `crates/prebase-server/src/routes.rs`: wired `cochange_sample_cache` with byte budgeting and moved both `sample_first_parent_history` and `query_cochange` inside `spawn_blocking` under `revision_semaphore`.

### Gate H — Public Distribution Staging & Draft-Only Release Pipeline
- Added `scripts/generate_distribution.py` (stdlib) for deterministic manifest generation, strict SHA-256 verification, archive allowlist/symlink/executable validation, `--update-packaging` gating (keeping checked-in templates unpolluted during local `package.sh` builds), and `--self-test` positive/negative checks.
- Staged unpublished templates in `packaging/npm/` (`@prebase/cli` CJS launcher with `shell: false`, zero `postinstall` scripts, explicit musl Linux rejection, and 4 platform `optionalDependencies` packages), `packaging/homebrew/Formula/prebase.rb`, and `packaging/winget/Qtrick.PreBase*.yaml`.
- Added `COPYFILE_DISABLE=1` in `scripts/package.sh` and `.github/workflows/release.yml` so macOS BSD `tar` does not inject `._*` AppleDouble files.
- Updated `.github/workflows/release.yml` with `workflow_dispatch` dry-run rehearsal, `actions: read` CI-gate verification on `github.sha`, multi-target manifest generation, and `draft: true` release staging only (zero auto-publishing).

---

## 3. UI Quality Audit Summary (`.agents/skills/prebase-ui-audit/SKILL.md`)

- **Fresh Design References Consulted (December 2026):**
  1. Vercel Geist Design System (`vercel.com`, Badges/Pills/Empty States) — semantic monochrome/amber badge restraint, clear separation between static status pills and interactive action pills.
  2. Linear UI Refresh & Navigation Updates (`linear.app`, Navigation/Sidebar Badges) — calmer dimmed chrome surfaces, configurable status/indicator density, unobtrusive counter pills.
  3. GitHub Primer (`primer.style`, `CounterLabel` Accessibility) — contextual `aria-describedby` screen-reader count description alongside compact counters and >= 4.5:1 AA contrast across dark & light sub-themes.
  4. Zed Assistant Panel & Themes (`zed.dev`) — opaque accessible foreground contrast across light/dark panel chrome.
- **Rejected Ideas:** Auto-persisting AI chat transcripts across reloads (rejected to preserve session-memory privacy); animated bouncing empty-state cards (rejected in favor of quiet static chips).
- **10-Dimension Post-Fix Audit Status (`test-results/campaign40-browser/*.png`):**
  - Hierarchy: **Pass** (`02_workspace_collapsed_ask_dark.png`, `03_workspace_collapsed_ask_light.png`)
  - Typography: **Pass** (`tabular-nums` counters, clean scales across `01`–`06`)
  - Spacing/alignment: **Pass** (`Inspector` + `Live (rev 1)` 26px baseline, 62px chip wrap)
  - Theme/contrast: **Pass** (`Dark 7.99:1`, `Light 6.37:1` on `.nav-count.is-positive`; settled `01`, `03`)
  - Responsive layout: **Pass** (fixed `.live-watcher-anchor.compact` min-width truncation; verified `820x720` `06_narrow_820_dark.png` `badgeRight 201.98 <= destLeft 209.98`, zero overflow at `1024x768`)
  - Interaction/continuity: **Pass** (reload continuity across all 4 destinations, `?rev=`, starter hide/show, toggle persistence)
  - Accessibility: **Pass** (`aria-describedby="analysis-count-desc"`, `role="group"`, `aria-current="page"`)
  - Content fidelity/states: **Pass** (`null` -> `—`, `0`, `>0`, `Commit <short>`, no jargon in empty state)
  - Performance/simplicity: **Pass** (removed dead duplicate `useLayoutEffect` cleanup in `RelationshipCanvas.tsx`)
  - Evidence: **Pass** (verified settled screenshots `01`–`06` including `05_collapsed_freshness_bubble_dark.png` `280x71`)

---

## 4. Specialist Reviews & Remediation Loop

- **Security Reviewer:** Verified path/rev sanitization, `RevisionLruCache` oversize rejection, bounded `cochange` pair cap, pinned CI actions, archive symlink/traversal rejection, and zero `postinstall` hooks. Flagged tracked `packaging/` overwrite during local `package.sh` and unredacted `bootstrap=` exceptions in legacy C37/C38 browser helpers — both fixed and hardened in `browser_test_helpers.py`.
- **UI/UX Reviewer:** Flagged unreachable duplicate `useLayoutEffect` cleanup in `RelationshipCanvas.tsx`, `.bottom-nav-left` compact badge flex-shrink overflow risk between 760px–940px, visual pill ambiguity on `.chat-empty-context-pill`, and missing `05`/`06` settled screenshots — all fixed and verified.
- **Code Reviewer:** Flagged History -> Network `onOpenRevision` not updating `previousCenterViewRef` (plus citation navigation), missing `actions: read` on `release.yml` `verify` job, and incomplete platform npm manifest checks in `generate_distribution.py --self-test` — all fixed and re-tested.

---

## 5. Verification Evidence (Post-Final-Edit Release Binary)

- `./scripts/check.sh`: **PASS** (CSP check, shell syntax, `typecheck`, `86/86` Vitest files / `977` tests, Vite build, `cargo fmt --check`, `cargo clippy -- -D warnings`, full Cargo workspace unit + integration suites).
- `./scripts/build.sh` & `./scripts/package.sh`: **PASS** (`prebase-v0.1.0-darwin-arm64.tar.gz` verified with strict 3-file allowlist, `shasum -a 256`, zero AppleDouble files, `dist/release-manifest.local.json`).
- Unpacked native tarball `smoke_test_release_binary.py` + offline `npm pack` isolated install/exec (`@prebase/cli` + `@prebase/cli-darwin-arm64`) + `ruby -c packaging/homebrew/Formula/prebase.rb` + `scripts/verify_license_compliance.py` + `scripts/generate_distribution.py --self-test`: **PASS**.
- Real-browser repeatability (5/5 runs each, `PREBASE_BIN=target/release/prebase`): `verify_behavioral_regression_browser.py`, `verify_campaign29_horizontal_relationships_and_ui_browser.py`, `verify_campaign19_product_design_browser.py`, `verify_watcher_feedback_loop.py`, `verify_orb_browser.py`: **25/25 PASS**.
- Full browser/CLI suite matrix: `verify_campaign40_release_readiness_and_continuity_browser.py`, `verify_ai_infrastructure_browser.py`, `verify_ai_lifecycle_browser.py`, `verify_cli_workflows.py`, `verify_installation_workflows.py`, `verify_campaign13` through `verify_campaign39` (`29/29` scripts), plus `./scripts/benchmark.sh` (`5/5` tiers): **PASS**.

## 6. Remaining Limitations & Platform Honesty

- Remote GitHub Actions runs on `windows-latest` and `ubuntu-latest` for Campaign 40 changes have **not** run yet (working tree remains uncommitted per governance).
- `x86_64-apple-darwin` Intel macOS binary has not been natively executed locally (`aarch64-apple-darwin` hardware only).
- `@prebase/*` npm scope, Homebrew tap, and WinGet package ID remain **unpublished/unreserved templates** until manual owner release execution.
