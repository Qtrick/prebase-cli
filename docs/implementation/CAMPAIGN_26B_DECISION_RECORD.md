# Campaign 26B Decision Record — Dual 2D Graph Modes (`Area map | Relationships`) and Area-Graph Parity

**Date:** 2026-12-17  
**Baseline Commit:** `619f7a0` (GitHub Actions Run #75 green across `macos-latest`, `ubuntu-latest`, `windows-latest`)  
**Status:** Implemented & verified locally (macOS); native Windows/Linux CI pending push by user.

---

## 1. Context & Reference Archive Provenance

In Campaign 26, `Network -> 2D` replaced the contextual 2D relationship explorer with a repository-wide `Normal2DOverview` canvas, which had two side effects:
1. Users lost direct interactive access to the contextual 2D dependency explorer (`RelationshipCanvas`: 1/2-hop neighborhood, `All | Dependents | Dependencies` direction filter, `Balanced | Directional | Spread` presets, drag physics, automatic dense fallback, and the no-focus contextual launcher with high-degree entry-point suggestions).
2. `Normal2DOverview` only rendered top-level area hubs and aggregate inter-area edges without area focus drill-down (`All areas / <area>` breadcrumb + `Escape`), within-area file-to-file edges, external neighbor hubs, or edge selection parity with `Comparison2DCanvas`.

The prior contextual 2D relationship explorer was cross-checked against the provided reference archive `prebase-cli-main_5.41.48_PM.zip` (`frontend/src/graphs/relationship/*` and `frontend/src/app/App.tsx`). `RelationshipCanvas.tsx` in the active tree already retained the complete 1/2-hop, layout preset, dense fallback, and launcher logic; the missing pieces were the explicit dual-mode switcher (`Network2DView = 'areas' | 'relationships'`), state transfer on mode/drill-down transitions, and `Normal2DOverview` feature parity with `Comparison2DCanvas`.

---

## 2. Architecture & State Transfer Rules

### Dual 2D Mode Selector (`Network2DView`)
- **Type & Persistence:** `Network2DView = 'areas' | 'relationships'` defined in `frontend/src/components/SettingsPage.tsx`. `network2dView?: Network2DView` is stored on `WorkspacePreferences` (`prebase_workspace_preferences_v1`), validated on read (`'areas'` or `'relationships'` only; invalid values discarded), and omitted from `defaults` when unset so legacy strict-equality preference tests remain valid.
- **Default:** `Network -> 2D` defaults to `'areas'` (**Area map**), except when an explicit deep link (`?view=2d&layout=relationships`, or `?view=2d&focus=<path>` without `layout=areas`), 3D->2D file spatial drill-down (`intent.target.kind === 'file'`), or Inspector `Explore Relationships in 2D` targets a specific file's dependency neighborhood.
- **Segmented Control:** Exposed in `.network-2d-mode-bar` as `[role="radiogroup"][aria-label="2D graph view"]` with `Area map` and `Relationships` buttons supporting `ArrowLeft`/`ArrowRight` roving keyboard navigation. Positioned at `top: 48px; left: 12px` beneath the single-row top-left HUD so it never collides with `[1 Hop | 2 Hops | ... | Compact | Detailed]`, `[All areas / <area>]`, top-right layout actions, or narrow viewports.
- **History -> Comparison -> Graph:** Unchanged from Campaign 26 (remains `Comparison2DCanvas` without a mode toggle). Main 3D Overview (`Network -> 3D`) is preserved.

### Mode & Focus State Transfer (`handleSelectNetwork2DView`)
- **`areas -> relationships`:**
  - If a file node is selected (`selectedNode`), `relationshipFocus` becomes `{ kind: 'file', nodeId: selectedNode.id }`.
  - Else if an area is selected or focused (`selectedAreaId ?? areaMapFocusedAreaId`), `relationshipFocus` becomes `{ kind: 'area', areaId }`.
  - Else `relationshipFocus` is `null`, displaying the restored no-focus contextual launcher (search box, up to 8 high-degree file suggestions, and a `"Browse repository Area map"` button).
- **`relationships -> areas`:**
  - If `relationshipFocus?.kind === 'area'`, transfers `relationshipFocus.areaId` into `areaMapFocusedAreaId` so the Area map opens focused on that area.
- **Comparison Boundary Isolation:**
  - `RelationshipCanvas` receives `repoStructure={comparison ? null : repoStructure}` and `backTargetName` resolved from the active 2D snapshot (`comparisonSideSnapshot ?? comparisonCanonical.target` when comparing).
  - `handleOpenCompare` and `handleExitCompare` clear `relationshipFocus`, `areaMapFocusedAreaId`, and `focusHistory`.

---

## 3. Area Map Parity (`Normal2DOverview.tsx`)

Upgraded `Normal2DOverview.tsx` to match `Comparison2DCanvas.tsx` visual clarity and interaction model:
- **Area Focus & Breadcrumb:** Clicking an area hub or `All areas / <title>` focuses that area, showing within-area file-to-file edges, external neighbor area hubs, and `All areas` / `Escape` back navigation.
- **Edge Selection:** Supports selecting both `area_aggregate` and within-area `file` edges with hover/selection highlights.
- **Contrast & Camera Stability:** Crisp indigo hub rings (`#4f46e5` / `#6366f1`) and directional edges; per-scope camera memory (`viewportByScopeRef`); strict containment `fitBoundsToViewport`; `deltaMode`-normalized wheel zoom (`computeNormalizedWheelZoom`); and `Compact | Detailed` center invariance.
- **Render/RAF Hygiene:** `RelationshipCanvas` gates `hasActiveCanvas` on `network2DView === 'relationships'` so switching from `Area map` to `Relationships` reliably attaches `ResizeObserver` and starts rendering; `Normal2DOverview` resets `rafIdRef.current = null` on observer cleanup and gates fit/reset/zoom effects on monotonic trigger counter deltas.

---

## 4. UI Audit & Visual Evidence (`prebase-ui-audit`)

### Research References
- **Linear (`linear.app/features`):** Compact segmented mode pills with clear active contrast and non-overlapping HUD rows.
- **Raycast (`raycast.com`):** Focused contextual launcher with ranked quick-start items and keyboard navigation.
- **Observable Plot / Canvas Graph Explorers:** Subtle directional edge hierarchy, uncluttered node spacing, and unambiguous focus breadcrumbs.

### Audit Rubric & Remediation
1. **HUD Non-Overlap (Fixed):** Initial inspection of `c26b_relationships_focused_dark_1440.png` and `c26b_dual_mode_narrow_dark_1080.png` showed `.network-2d-mode-bar` centered at `top: 12px; left: 50%` overlapping the `Detailed` button in focused `Relationships` mode. Relocated `.network-2d-mode-bar` to `top: 48px; left: 12px` and verified zero overlap across `1440x900` and `1080x760`.
2. **Screenshots:**
   - `test-results/campaign26b-browser/c26b_area_map_dark_1440.png` — Default Network 2D `Area map` overview (20 hubs fitted).
   - `test-results/campaign26b-browser/c26b_relationships_launcher_dark_1440.png` — `Relationships` mode no-focus contextual launcher.
   - `test-results/campaign26b-browser/c26b_relationships_focused_dark_1440.png` — Focused `Relationships` neighborhood with non-overlapping `Area map | Relationships` bar.
   - `test-results/campaign26b-browser/c26b_dual_mode_narrow_dark_1080.png` — Focused area in `Area map` at narrow 1080px width with clean HUD separation.
   - `test-results/campaign26b-browser/c26b_comparison_light_1440.png` — Comparison 2D graph in light theme.

---

## 5. Verification & Specialist Review Summary

- **Frontend & Rust Suite (`./scripts/check.sh`):** CSP check, shell syntax, `vitest` (74 files, 910 tests including new URL/preference dual-mode tests in `viewport2DMathAndAreaHubs.test.ts`), `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test` (including `test_campaign26_analysis_issue_advice_binding_and_security`).
- **Release Build & Binary Smoke (`./scripts/build.sh` & `scripts/smoke_test_release_binary.py`):** Release binary built and verified end-to-end.
- **Browser Regression Suites:**
  - `verify_orb_browser.py`, `verify_area_exploration_browser.py`, `verify_campaign16_relationship_layouts_browser.py`, `verify_campaign17_unified_graph_and_model_picker_browser.py`, `verify_campaign19_product_design_browser.py`.
  - **3x Consecutive Repeats** of `verify_campaign25_comparison_graph_and_design_browser.py`, `verify_campaign26_area_hubs_analysis_and_compact_ai_browser.py`, and `verify_campaign26b_dual_2d_views_browser.py` (9/9 runs passed).
- **Specialist Reviews:**
  - `code-reviewer-editor`: Identified and patched `rafIdRef.current = null` cleanup and monotonic fit/reset/zoom trigger guards in `Normal2DOverview.tsx`.
  - `security-reviewer`: Confirmed zero security or strict-CSP defects; two low-severity comparison state-isolation findings (`handleOpenCompare`/`handleExitCompare` focus reset and `backTargetName` snapshot source) were patched in `App.tsx`.
- **Platform Limitation:** All local builds and Playwright runs were executed on macOS (`arm64`); `ubuntu-latest` and `windows-latest` matrix runs in `.github/workflows/ci.yml` await GitHub Actions execution after user review/push.
