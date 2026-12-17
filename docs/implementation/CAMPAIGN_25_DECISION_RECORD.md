# Campaign 25 Decision Record: Readable 2D Comparison Workspace, Deliberate Product Design, Removal of Failed UI Experiments, & Fast Build/Launch Paths

**Baseline Commit:** `2b234f733a6ae3e0b037385a62d46841b5ea3b2a` (`main`)

---

## 1. Live CI Audit & Baseline Reproduction (Gate A0)

- **GitHub Actions Baseline:** Run **#74** (`49748286590`) on `2b234f733a6ae3e0b037385a62d46841b5ea3b2a` succeeded across all 3 platforms:
  - `Test & Lint (macos-latest)`: job `153253149567` (Success)
  - `Test & Lint (ubuntu-latest)`: job `153253150046` (Success)
  - `Test & Lint (windows-latest)`: job `153253149959` (Success)
- **Baseline Fixture Reproduction (`test-results/campaign25-baseline/`):**
  - 390-file / 30-area / 78-commit / 120-changed-file fixture reproduced all owner-reported defects:
    - Overview world scale `k = 0.313` -> `effectiveFontPx = 3.44px` (unreadable microtext).
    - Left compare tab strip `scrollWidth = 303` vs `clientWidth = 279` -> `Architecture` tab clipped (`archTabClipped: true`).
    - `Fold history` placed at `x = 1377.77` (`foldOutsideTimeline: true`, outside `.history-timeline-pane` `x: 306..1014`).
    - `3D` mode toggle present in History comparison Graph (`has3DToggle: true`).

---

## 2. Deletion Ledger — Floating Window & Comparison-Only 3D (Gate A)

- **Deleted files:** `frontend/src/components/ComparisonFloatingWindow.tsx`.
- **Removed types/reducers/props/styles:**
  - `comparisonPresentation.ts`: removed `GraphPlacement`, `ComparisonGraphMode`, `detachGraphToFloating`, `dockFloatingGraph`, `closeFloatingGraph`, `reopenFloatingGraph`, `setComparisonGraphMode`.
  - `chatController.ts`: removed `FloatingCompareRect`, `clampFloatingRect`, `floatingCompareRect`, `comparisonGraphMode`; `readLayoutPrefs()` now explicitly picks supported keys and strips legacy keys on next write while rejecting arrays/corrupt payloads.
  - `HistoryEmbeddedNetworkGraph.tsx`: removed `NetworkCanvas` import, embedded 3D branch, `graphMode` toggle, `onDetachToFloating`, `isFloating`, and `debugKey="__prebaseHistoryCompareNetworkDebug"`. Fixed `archFetchedKeyRef` abort lock on cancelled architecture fetches.
  - `HistoryComparisonDetail.tsx`, `App.tsx`, `App.css`: removed floating portal, `floatingFocusNonce`, bottom-nav `Show comparison graph` button, detach action button, and `.comparison-floating-*` CSS rules.
  - `NetworkCanvas.tsx`: removed `'__prebaseHistoryCompareNetworkDebug'` from `debugKey` union. Main Network 3D orb, 2D Relationships view, and branch-comparison workflows remain intact.

---

## 3. Area-Exploratory 2D Comparison Graph & Line Annotations (Gate B)

- **Layout & Progressive Disclosure (`frontend/src/utils/comparison2DLayout.ts`):**
  - Full-scope per-area indexing (`allAreas`) computed before display caps (`MAX_2D_COMPARISON_NODES = 160`, `MAX_2D_COMPARISON_EDGES = 320`).
  - **Compact | Detailed (`Comparison2DAppearance`):** Defaults to `compact` circular file nodes (`radius = 13`) with shared world centers `(cx, cy)` preserved across `compact <-> detailed` toggles.
  - **Area Focus & Breadcrumb:** Clicking an area contour/header or area chip zooms smoothly (`240ms` ease-out, immediate under `prefers-reduced-motion` / `data-motion="reduced"`) into that area's member files with `All areas / <area>` breadcrumb and scoped `Escape` return.
  - **Line Changes (`showLineChanges`):** Native checkbox (`Line changes`, default off) renders real `ComparisonFileEntry.additions` / `deletions` (`+N` green / `−N` red) above file nodes, distinguishing `0` from `null`/`—` and `Binary` via `formatLineStatsLabel()`, with zero extra network requests.
  - **Edges & Hit Testing:** `intersectShapeBoundary()` terminates arrows at exact circle/rect boundaries; `hitTestComparison2D()` separates disjoint node, area, and edge hit targets; overview aggregates cross-area edges by ordered `(sourceAreaId, targetAreaId, status)` pairs.
- **Resource Efficiency:** Added `.history-2d-canvas-wrap` / `.history-2d-canvas` sizing rules so `ResizeObserver` never loops; verified `0` idle frame drift (`f1 === f2` after settle) and `0` refetch on appearance/annotation toggles.

---

## 4. Control Proximity, Horizontal Tabs, & UI Audit (Gate C)

- **Research & PreBase UI Audit (`prebase-ui-audit`):**
  - Applied NN/g proximity (`https://www.nngroup.com/articles/gestalt-proximity/`), Linear UI refresh (`https://linear.app/changelog/2026-03-12-ui-refresh`), Zed Git (`https://zed.dev/blog/git`), VS Code view/sidebar guidelines, Carbon tabs, WAI APG manual-activation tabs, and Shneiderman overview/zoom/filter/details-on-demand.
  - **Concrete Fixes Beyond Tokens:**
    1. Moved `Fold history` from `.history-workspace-actions` into `.history-timeline-toolbar` inside `.history-timeline-pane`.
    2. Shortened left compare tab labels to `Inspect | Files | Similar | Arch | Summary` with full `aria-label` / `title` tooltips and valid `#left-tabpanel-inspector` panel ID.
    3. Added `useHorizontalTabDrag` (`frontend/src/utils/useHorizontalTabDrag.ts`) for mouse drag-scrolling (6px click-vs-drag threshold), conditional overflow scroll chevrons, and roving keyboard `ArrowLeft`/`ArrowRight`/`Home`/`End` navigation on both left and right compare tab strips.
    4. Replaced tiny 3.4px overview cards with `Compact` circular nodes + readable entry scale (`k >= 0.78`) and area focus.
    5. Fixed `.history-graph-breadcrumb .comparison-action-btn` sizing (`width: auto; padding: 0 8px`) caught during pixel inspection of `c25_focused_compact_lines_dark_1500.png`.

---

## 5. Build Ergonomics & Packaging (Gate D)

- **Measured Timings (macOS arm64):**
  - No-change `./scripts/build.sh`: **0.97s -> 0.36s** real (batching `compute_frontend_hash()` via `find -print0 | sort -z | xargs -0 shasum -a 256` instead of per-file subprocesses).
  - Frontend-changed release `./scripts/build.sh`: ~16–18s real (`vite build` ~0.9s, `index-*.js` 421.54 kB < 500 kB; Rust `prebase-server` + `prebase-cli` optimized LLVM codegen + link ~12.5–13.9s due to `rust-embed`).
  - Standalone `prebase --version` / `--help`: `0.53s` cold / `0.00s` warm (~8 MB RSS).
- **Security & Packaging:** Replaced predictable `$$` temp paths in `scripts/build.sh` with `mktemp -d` / `mktemp`. Verified standalone binary via `scripts/smoke_test_release_binary.py`. Updated `README.md` to reflect green `windows-latest` CI and clarify prebuilt release vs source vs `--dev` paths.

---

## 6. Specialist & Test Ledger (Gates E–G)

- **Specialists Invoked:** `test-runner` (baseline & final), `security-reviewer` (baseline & final — PASS across CSP, `localStorage`, XSS, AI master-disable/consent, `build.sh`), `code-reviewer-editor` (final — patched `Comparison2DCanvas` non-primary `onPointerUp` / `onPointerLeave`).
- **Migrated & New Tests:** Updated `comparisonPresentation.test.ts`, `comparison2DLayout.test.ts`, `verify_campaign23_history_comparison_workbench_browser.py`, `verify_campaign24_floating_comparison_workspace_browser.py`; added `verify_campaign25_comparison_graph_and_design_browser.py` and registered it in `.github/workflows/ci.yml` for both Unix and Windows.
- **Pending Remote Confirmation:** New Campaign 25 edits are uncommitted in the working tree; remote GitHub Actions results for Campaign 25 are pending manual owner commit and push.
