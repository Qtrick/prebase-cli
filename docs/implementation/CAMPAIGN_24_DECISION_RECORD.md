# Campaign 24 Decision Record: Floating Comparison Graph, Readable 2D Dependency Diff, & Workspace Stability

**Baseline Commit:** `44c3fb3910908e21a35ef097662f2ef90405d11f` (`main`)

---

## 1. Live CI Audit & Root-Cause Recovery (Gate A)

1. **GitHub API Access in Sandbox:** `gh run list` failed with `x509: "api.github.com" certificate is not trusted`; never bypassed. CI failure analysis used the user-provided Run #73 logs and live reproduction in the local workspace.
2. **macOS Benchmark SIGINT Timeout (`scripts/benchmark.sh` + `scripts/test_benchmark_robustness.py`):**
   - **Root Cause:** On macOS, a terminated child process enters zombie (`Z`) state until `wait` is called, and `kill -0 "$pid"` still returns `0` on an un-reaped zombie. In `terminate_prebase_process`, the 2.0s grace loop forked `sleep 0.05` 40 times because `kill -0` never saw the zombie exit, pushing `test_benchmark_robustness.py` over its 8s `communicate` deadline.
   - **Fix:** Updated `terminate_prebase_process` in `scripts/benchmark.sh` to signal owned children (`pkill -TERM -P`), exit the grace loop immediately when `ps -o stat= -p "$pid"` reports `Z*` before `wait "$pid"`, and replace Python cleanup helpers with `awk`.
3. **Windows Campaign 21 History Search & Pair Selection (`frontend/src/graphs/temporal/TemporalCanvas.tsx` + `scripts/verify_campaign21_history_search_and_chat_browser.py`):**
   - **Root Cause:** `TemporalCanvas` re-applied `revealCommitRequest` on unrelated re-renders, and `Arrow`/`Home`/`End` navigation prematurely committed an endpoint during `isPairSelecting`. In `verify_campaign21_history_search_and_chat_browser.py`, a fixed `300ms` sleep after `Home` raced on slower Windows CI runners.
   - **Fix:** Guarded `revealCommitRequest` with `lastHandledRevealTsRef`, separated keyboard highlight/scroll from explicit `Enter`/`Space`/click pair commit, and replaced fixed sleeps in `verify_campaign21_history_search_and_chat_browser.py` with `poll_until` assertions.

---

## 2. Shared Comparison Session & Atomic Tab Ownership (Gate B)

- **State Machine (`frontend/src/utils/comparisonPresentation.ts`):**
  - Lifted comparison presentation into a deterministic state machine (`leftTab`, `rightTab`, `graphPlacement`, `graphMode`, `lastRightNonGraphTab`).
  - Non-graph comparison tabs (`files`, `similarity`, `architecture`, `summary`) use **atomic last-selection-wins** ownership across left and right sidebars: selecting a tab already owned by the opposite pane transfers ownership without ever duplicating tab bodies or `AiTaskPanel` instances.
  - `graph` belongs exclusively to the right History dock or the floating window (`graphPlacement: 'docked' | 'floating' | 'closed'`).
  - Pinned comparisons survive branch switches, working-tree returns, and destination switches within the same repository/session; `reconcilePresentationAiEnabled` immediately removes `summary` from both panes when AI is disabled.
- **Shared Component Extraction (`frontend/src/components/HistoryComparisonTabContent.tsx` + `HistoryComparisonDetail.tsx`):**
  - Extracted `HistoryComparisonTabContent` so both the left inspector and right History dock render the exact same canonical view for shared tabs.

---

## 3. Modeless Floating Comparison Window (Gate C)

- **Component (`frontend/src/components/ComparisonFloatingWindow.tsx`):**
  - Rendered as an accessible modeless portal (`role="dialog"`, `aria-modal="false"`), automatically applying `inert` when a foreground modal (`AiSettingsModal`, `AnalysisModal`) is active.
  - Supports pointer drag on `.comparison-floating-titlebar`, SE corner resize on `.comparison-floating-resize-handle`, keyboard `Arrow` nudge (`Shift` for 48px step), `Escape` to close, plus Center, Dock back to History, Maximize/Restore, and Close controls.
  - Closing (`X`) hides the floating window (`graphPlacement: 'closed'`) while keeping the comparison pair pinned and surfacing a persistent `Show comparison graph` button in the bottom status bar across all destinations.
- **Sanitized Persistence (`frontend/src/utils/chatController.ts`):**
  - Only `floatingCompareRect` geometry and `comparisonGraphMode` (`'2d' | '3d'`) are persisted in `prebase_workspace_layout_v1`, sanitized and viewport-clamped via `clampFloatingRect` and `readLayoutPrefs`.

---

## 4. Readable 2D Comparison Dependency Graph (Gate D)

- **Deterministic Area-Grouped Layout (`frontend/src/utils/comparison2DLayout.ts`):**
  - Groups files into repository areas (`getAreaIdForPath`), prioritizes changed/matching/selected nodes (`MAX_2D_COMPARISON_NODES = 160`, `MAX_2D_COMPARISON_EDGES = 320`), disambiguates duplicate basenames (`computeDisambiguatedLabels`), and resolves canonical architecture relationship deltas (`architectureData.delta.files` ID map -> `architectureData.delta.relationships`) without fabricating removed edges.
- **Demand-Driven 2D Canvas (`frontend/src/components/Comparison2DCanvas.tsx` + `HistoryEmbeddedNetworkGraph.tsx`):**
  - Defaults to `2d` mode with a `2D | 3D` toggle, unchanged-context toggle, node search filter, edge/node inspection cards, zoom/fit/reset controls, and isolated `window.__prebaseHistoryCompare2DDebug` verification hooks.
  - Uses `canvasFrameMetrics.ts` backing-store synchronization and redraws strictly on input/metric changes.

---

## 5. Workspace Loading Stability & Security Hardening (Gates E–F)

- **Warm Navigation (`frontend/src/app/App.tsx`):**
  - Avoids redundant `/api/v1/git/commits` fetches and foreground `.temporal-loading-overlay` flashes via `loadedHistoryKeyRef`, idle-preloads lazy chunks, and preserves scroll/pagination/comparison state across `Network <-> History <-> Analysis <-> Settings`.
- **AI-Off & Security Hardening:**
  - `handleExitCompare` clears `selectedEdge` and architecture comparison state.
  - Forwarded `surfaceActive` to `ComparisonInspector` (`App.tsx`) and `MultiBranchPanel` (`ComparisonInspector.tsx`) so hidden/obscured panels never trigger auto-summary dwell.
  - `Escape` handler in `App.tsx` ignores keydown events inside dialogs/modals.

---

## 6. Verification & Visual Audit Summary

- **UI Audit Screenshots (`test-results/campaign24-browser/`):**
  - Inspected `c24_dark_docked_2d.png`, `c24_dark_floating_2d.png`, `c24_light_floating_2d.png`, and `c24_narrow_floating_2d.png`.
  - Visual review caught `Architecture` tab clipping in the `300px` left compare strip and an orphaned CSS block in `App.css`; both were fixed and re-verified.
- **Specialist Reviews:**
  - Baseline `code-reviewer-editor`, `security-reviewer`, and `test-writer` audits completed prior to implementation; all concrete findings (`surfaceActive` forwarding, `selectedEdge` clearing, `Escape` dialog guard, `localStorage` geometry clamping) were implemented.
  - Final subagent re-invocation hit API quota (429); manual CSP/XSS grep and full automated checks (`./scripts/check.sh`, `./scripts/benchmark.sh`, Vitest, and Playwright E2E scripts) were executed post-edit.
