# Campaign 13 Decision Record — Sidebar Motion Parity, Toolbar Stability, Card Refinement & CI Recovery

## 1. Live CI Audit & P0 Recovery
- **Baseline commit**: `70de7991d2c3755fd029fc91e407bf445c180f9e` (`main`)
- **Remote CI run #62**: [`47451823838`](https://github.com/Qtrick/prebase-cli/actions/runs/47451823838)
  - `ubuntu-latest` (`145455265363`): **success**
  - `windows-latest` (`145455265329`): **failure** at `Run Clippy Lints` (`cargo clippy --workspace --all-targets --locked -- -D warnings`):
    - `dead_code`: `ensure_prebase_dir` unused on non-test Windows bin (`crates/prebase-cli/src/commands/daemon.rs:105`)
    - `clippy::needless_return`: `return Ok(prebase_dir);` on Windows branch (`daemon.rs:111`)
  - `macos-latest` (`145455264970`): **failure** at `Run Campaign 12 Motion, Geometry & Reduced-Motion Browser Verification` (`scripts/verify_campaign12_motion_browser.py:314`: `assert page.evaluate('document.documentElement.dataset.motion') == 'enabled'`).
- **P0 Fixes**:
  - **Windows (`crates/prebase-cli/src/commands/daemon.rs`)**: Scoped `ensure_prebase_dir` to `#[cfg(not(windows))]` with tail expression `Ok(prebase_dir)` (removing the unused Windows path-only wrapper without lint suppressions), and migrated `windows_junction_state_directory_is_rejected_without_touching_target` to call `ensure_prebase_dir_pinned(&root)` directly. Preserves `FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES` directory pinning (no `FILE_SHARE_DELETE`), handle-bound `SetSecurityInfo`, and reparse rejection. *(Native Windows runtime and MSVC Clippy remain pending post-push CI on Windows.)*
  - **macOS (`motionPolicy.ts` & `scripts/verify_campaign12_motion_browser.py`)**: Updated `useMotionPolicy` to sync `document.documentElement.dataset.motion` via `useIsomorphicLayoutEffect` (synchronous on React commit before paint), initialized `verify_campaign12_motion_browser.py` with explicit `reduced_motion='no-preference'`, and replaced immediate `page.evaluate` / `50ms` sleeps with auto-retrying `expect(root).to_have_attribute('data-motion', ..., timeout=3000)`.

## 2. Independent Research & Architecture Decisions
- **MDN CSS Transitions / `@starting-style` / CSS Transitions Level 2**: Newly inserted DOM elements do not reliably commit a before-change style prior to entering transitions across Chromium and Firefox/Zen. Keeping `.left-inspector-slot` (and `.agent-pane-slot` when `aiEnabled`) mounted at `width: 0; opacity: 0; inert = true` when closed guarantees a committed starting style without `@starting-style` fallback fragility or per-frame forced layout.
- **VS Code `layout.ts` / `LAYOUT.md` & web.dev Rendering Performance**: Separating slot occupancy (`width` + `opacity`) from fixed-width inner content prevents descendant text reflow, while coupling `.pane-splitter` (`0 <-> 6px`) eliminates discrete `6px` jumps.
- **Central Toolbar Shiver Root Cause**: `@container workspace (max-width: 820px / 620px)` toggled Zoom buttons, `Filters` label, and `.primary-toolbar` padding mid-animation while `usePresence.isTransitioning` cleared when `phase` became `'open'` (starting the 300ms CSS transition). Extending `usePresence.isTransitioning` across the full open transition (`finishEnter` on `transitionend` / bounded fallback), adding `data-toolbar-lock` on `<main className="main-content">` during active pane motion, and keeping `.primary-toolbar` single-row `min-height: 50px` (`flex-wrap: nowrap`) eliminated mid-motion height and control oscillation.
- **Right Pane Ghosting**: Added opaque `background: var(--bg-secondary)` to `.agent-pane-slot` so the dark graph never bleeds through behind Ask PreBase text during exit.

## 3. Card Layout Refinements (P3)
- **Repository Identity Card (`App.css`)**: `.repo-meta { flex: 1; min-width: 0; }`, `.branch-trigger-row` stretches full width with `.repo-branch-pill.interactive { flex: 1 1 0; height: 30px; }` (chevron pushed right via `margin-left: auto`) and `.branch-compare-trigger-btn { height: 30px; }` (auto-stacks cleanly below `240px`).
- **AI Action Card (`Workspace.css`)**: Scoped `.ai-task-panel > .ai-task-bar` (`flex-direction: column; align-items: stretch; gap: 6px;`) so both primary trigger and secondary `Ask about this` span `100%` card width at `min-height: 32px` without affecting `.ai-preview-actions` or `.ai-result-head-actions`.

## 4. Browser Evidence & Artifacts
- Captured in `test-results/campaign13-sidebar/` (`01-settled-dark-cards.png`, `02-settled-light-cards.png`) and `test-results/campaign12-motion/`.
- Tested on Playwright Chromium (`1260x840` Zen-like viewport + `1440x900`); Firefox/Zen native engine was not installed in this CI test environment.
