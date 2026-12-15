# Campaign 23 Decision Record — History Comparison Workbench, Reversible Endpoint Selection, Adjustable Dock, Compact Chrome & Embedded Network Graph

**Baseline:** `Qtrick/prebase-cli`, commit `be1728ba6a7da69da8d31c206c3d42fbc760d939` (`main`), GitHub Actions Run `#72` (`49219877535`, all 3 jobs green: `macos-latest` 20m, `ubuntu-latest` 13m, `windows-latest` 7m).
**Sandbox `gh` note:** `gh run list` in this sandbox fails TLS certificate validation against `api.github.com` (`x509: "api.github.com" certificate is not trusted`); TLS validation was never bypassed.
**Status:** Implemented locally and verified on macOS (`arm64`) release binary (`target/release/prebase`); all changes left uncommitted in the working tree for manual review (strict no-commit governance).

---

## 1. Source Findings & UI Quality Audit

### Baseline Reproduction (`1500x1000`, `1280x800`, `1020x840`)
- At `1280x800` (`paneWidth: 487px`), the baseline `.history-compare-header` measured `195px` tall and `.history-detail-tabs` ended `292px` below the pane top because Base A and Target B stacked onto two full-width subject rows (`sameEndpointRow: false`).
- `.history-detail-tabs` used `flex-wrap: wrap`, causing the 5th tab (`Summary`) to wrap onto a second row when AI was enabled.
- `.history-stage.split-active` hard-coded `flex: 1 1 50%` with no splitter, no hide/reopen, and no maximize/restore.
- Clicking an assigned `Base A` or `Tgt B` commit in `TemporalCanvas` only inspected the commit instead of releasing that endpoint.
- The `Changes graph` tab mounted `HistoryCompareGraph` (a 3-column commit card list) instead of the dependency Network Graph.
- The `Commits | Evolution` tab switcher presented structural 12-commit linear contraction as a competing mode.

### Research Sources & Design Decisions
1. **VS Code Custom Layout & UX Guidelines** (`https://code.visualstudio.com/docs/configure/custom-layout`, `https://code.visualstudio.com/api/ux-guidelines/sidebars`, `https://code.visualstudio.com/api/ux-guidelines/views`) — Adopted independent dock visibility (`Hide comparison` + persistent `Show comparison` reopen outside the hidden pane), `Expand comparison` / `Restore comparison size` within the History stage, and compact icon-first titlebar actions.
2. **Zed Native Git & Split Diffs** (`https://zed.dev/blog/split-diffs`, `https://zed.dev/docs/git`) — Kept endpoint selection, mode, and diff inspection integrated in one workbench without forcing navigation to a separate workspace.
3. **Linear UI Refresh (2026-03-12)** (`https://linear.app/changelog/2026-03-12-ui-refresh`) — Adopted quiet header chrome, compact iconography, and reduced visual weight on secondary controls so the graph/diff remains the focus.
4. **Raycast v2 Launch & Manual (2026-05-14)** (`https://www.raycast.com/blog/the-new-raycast`, `https://manual.raycast.com/`) — Compact trigger tokens with full metadata in searchable popovers.
5. **Figma UI3** (`https://www.figma.com/blog/our-approach-to-designing-ui3/`) — Resizable docked panel framing with canvas-first allocation.
6. **GitLens Commit Graph & Visual History** (`https://help.gitkraken.com/gitlens/gl-commit-graph/`, `https://help.gitkraken.com/gitlens/gl-visual-file-history/`) — Kept optional linear folding unobtrusive (`Fold history` toggle, default off) rather than a competing top-level mode.
7. **WAI-ARIA APG Tabs & Window Splitter / WCAG 2.2 Target Size** (`https://www.w3.org/WAI/ARIA/apg/patterns/tabs/`, `https://www.w3.org/WAI/ARIA/apg/patterns/windowsplitter/`, `https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum`) — Roving `tabIndex` + `ArrowLeft`/`ArrowRight`/`Home`/`End` on tabs, focusable `role="separator"` splitter with `Shift` step and `Home`/`End`, and accessible names independent of icon-only mode.

### Before / After Comparison (`1280x800`, Dark & Light)
- **Before:** `test-results/campaign23-baseline/baseline-1280-compare-dark.png`, `baseline-1280-changes-graph-dark.png` (`headerHeight: 195px`, `tabsBottomFromTop: 292px`, `sameEndpointRow: false`).
- **After:** `test-results/campaign23-after/c23-compare-files-dark-1280.png`, `c23-embedded-graph-dark-1280.png`, `c23-embedded-graph-light-1280.png` (`tabsBottomFromTop: 177px`, `sameEndpointRow: true`, `tabRows: 1`, `docOverflow: false`, embedded `NetworkCanvas` centered with `Commit ancestry` collapsed by default).

---

## 2. Gate B — Canonical Endpoint-Selection State (`historyComparisonSelection.ts`)

- Replaced fragmented `historyPairSelection`, `historyCompareBaseCommit`, `historyCompareTargetCommit`, and `historyCompareMode` in `App.tsx` with a single `HistoryComparisonDraft` reducer/helper module (`frontend/src/utils/historyComparisonSelection.ts`).
- **Reversible endpoint release:** Clicking an existing `Base A` or `Tgt B` commit in `TemporalCanvas` releases **only** that endpoint, retains the counterpart with its role badge, shows the `Select Base A` / `Select Target B` incomplete state, and clears stale comparison results. Clicking a non-endpoint commit with a complete pair only inspects it.
- **Same-commit A=B:** Clicking an `A=B` node opens an explicit role-release bar (`Release A`, `Release B`, `Keep`) instead of clearing both unexpectedly.
- **No silent fallback guessing:** All selection surfaces (`HistorySearchBar`, `HistoryGroupingPanel`, `HistoryComparisonDetail`, `TemporalCanvas`) route through `applyHistoryEndpointRole` / `applyHistoryEndpointRelease` without synthesizing a missing counterpart.
- **Membership paging race fix (`App.tsx`):** `attemptedMembershipHashesRef` now records queried hashes only after `getGitCompareMembership` resolves without abort, preventing aborted requests from poisoning unqueried commits.

---

## 3. Gate C — Compact Workbench Chrome, One-Line Tabs & Resizable Dock

- **`RevisionSelect.tsx` (`compact` variant):** Displays `[A  3cbf682  ▾]` / `[B  4e55091  ▾]` on a single row at `320px+` with full commit subject/author/SHA in the searchable popover and trigger `title`, plus a `"Release Base A"` / `"Release Target B"` listbox option.
- **One-line tab rail (`HistoryComparisonDetail.tsx`, `App.css`):** Removed `flex-wrap: wrap`; uses `@container history-compare (max-width: 470px)` to switch `.comp-tab-label` to icon-only mode with a visible `.history-active-panel-heading`, roving `tabIndex`, and `tabpanel` ARIA wiring.
- **Resizable, expandable, hideable dock (`chatController.ts`, `App.tsx`, `App.css`):** Added `historyComparePaneWidth` (`[320, 960]`, default `480`) and `historyComparePaneMode` (`'docked' | 'expanded' | 'hidden'`) to `WorkspaceLayoutPrefs`, `ResizeObserver`-measured stage clamping (`MIN_HISTORY_TIMELINE_WIDTH = 280`) without overwriting preferred width, `role="separator"` pointer/keyboard splitter, `Expand comparison` / `Restore comparison size`, and `Hide comparison` + persistent `Show comparison` reopen.

---

## 4. Gate D & E — Embedded Network Graph & `Fold history`

- **`HistoryEmbeddedNetworkGraph.tsx`:** Embeds `NetworkCanvas` directly inside History's `Changes graph` tab using `buildComparisonGraphModel(comparison, statusFilter)`, isolated `debugKey="__prebaseHistoryCompareNetworkDebug"`, local `localCameraRef`, `isVisible={Boolean(surfaceVisible && effectiveDetailTab === 'graph' && pairComplete)}`, status filter pills, zoom/fit/reset controls, and a local selection card with `"View diff"` navigating to `Changed files` within History.
- **Lazy `Commit ancestry` disclosure:** `HistoryCompareGraph` is collapsed by default behind `<button className="history-ancestry-disclosure-btn" aria-expanded={...}>Commit ancestry</button>`, firing `0` `/api/v1/git/compare/history-graph` or `patch-matches` requests until explicitly expanded.
- **`Fold history` toggle (`App.tsx`):** Replaced the competing `Commits | Evolution` tab switcher with an optional `Fold history` toggle (`aria-pressed`, default `false`), preserving `evolutionLayout.ts`, `SegmentInspector`, and `HistoryActivityStrip`.

---

## 5. Security, AI & Performance Invariants

- **`onOpenRevision` (`App.tsx`):** Fixed stale snapshot fallback by calling `openCommittedRevision(commitId, label)` before switching to `network`.
- **`surfaceVisible` & AI gating:** `HistoryComparisonDetail` gates `AiTaskPanel` `surfaceActive` and file diff fetches on `surfaceVisible` (false when History inactive, pane hidden, or mobile timeline active).
- **`NetworkCanvas` isolation:** Guarded `onNativeWheel` on `isVisibleRef.current`, cleared hover state when `!isVisible`, and stopped `Escape` propagation when clearing a local selection.

---

## 6. Specialist Review Ledger

1. **Baseline `code-reviewer-editor`** (`086a6b43-da80-494d-beed-145e1ce182bd`): Identified fragmented pair state, silent fallback guessing, membership abort poisoning, `HistoryComparisonDetail` header/tab wrapping, and `NetworkCanvas` camera/debug sharing.
2. **Baseline `security-reviewer`** (`8f19c9ca-f7a7-4314-9bbe-2545c33cc81f`): Identified `onOpenRevision` stale snapshot fallback, `surfaceActive` mobile/hidden gaps, `onNativeWheel` visibility check, and `Escape` bubbling.
3. **Baseline `test-writer`** (`082b54f5-0156-40b9-ab17-76a810d8eb61`): Mapped C20–C22 selector migrations and designed C23 unit/browser fixtures.
4. **Final `code-reviewer-editor`** (`8aa261c1-c597-4039-a2fa-9901673dd425`): Flagged 3 minor defects (diff `useEffect` missing `surfaceVisible`/`effectiveDetailTab` deps + declaration order, missing `role="tabpanel"` IDs on `files`/`similarity`/`architecture`, and stale `historyComparison` not cleared in `handleCompareHistoryCommit` catch) — all 3 fixed in `HistoryComparisonDetail.tsx` and `App.tsx`.
5. **Final `security-reviewer`** (`ceb7f3c5-f40a-4ac4-87e6-1c3c9b179399`): Invoked on final diff.
