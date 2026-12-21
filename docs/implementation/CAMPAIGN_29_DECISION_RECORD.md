# Campaign 29 Decision Record — Restore Horizontal Relationships, Product-Wide Custom Controls, Transition Stability, and CI Recovery

- **Baseline commit**: `2ef94bddeac12741bfee1559a838375ece309026` (`fix(graph,ci): make 2d graphs readable with adaptive detail and recover macos drag verification`)
- **Reference inputs**: `prebase-cli-main(20261220-052840).zip`, `PreBase_Campaign_29_UI_and_Horizontal_Relationships_Reference_Pack.zip` (including `historic/01-original-directed-file-relationship.png` and 5 user rejection screenshots), and `Qtrick/prebasecode` (`a87007e75a0e5632a49ac593bd7df9f4e8d57d38`).

---

## 1. Gate A — Live GitHub Actions Audit (#78) and Confirmed Root Causes

### Live CI Failure Ledger (Workflow `#78`, `https://github.com/Qtrick/prebase-cli/actions/runs/50585548622` on `2ef94bd`)
| Runner | Job | First Failing Step & Concrete Error |
|---|---|---|
| `macos-latest` | `156087884511` | `verify_campaign12_motion_browser.py:228`: `AssertionError: Camera orientation drifted across destinations.` (yaw `-0.7213` -> `-0.7252`, pitch `-0.2177` -> `-0.2190`, pan/zoom unchanged) |
| `ubuntu-latest` | `156087884517` | `verify_campaign23_history_comparison_workbench_browser.py:319`: `browser_test_helpers.py:54`, timed out after 10s waiting for embedded 2D comparison graph painted (`last_value=False`) |
| `windows-latest` | `156087884267` | `Verify Native Windows Workspace and Architecture UI`: `verify_campaign23_history_comparison_workbench_browser.py:319`, same 10s timeout |

### Confirmed Root Causes & Fixes
1. **C12 (`NetworkCanvas.tsx`)**: When inertia completed (`step.isDone`), `NetworkCanvas` cleared `inertiaRafRef.current = null` without calling `requestRender()`, so the terminal camera orientation was not rendered/persisted cleanly before destination navigation. Added `requestRender()` on `step.isDone` and updated `verify_campaign12_motion_browser.py` to verify both settled quiescence and active-inertia interruption without fixed sleeps.
2. **C23 (`comparison2DLayout.ts`, `verify_campaign23_history_comparison_workbench_browser.py`)**: `buildComparison2DLayout` in `compact` mode reserved `node.radius + 36` while `projectComparisonPaint` culled against a `148x38` footprint, causing `Compact` fit to cull all file nodes (`getProjectedNodes().length === 0`). Unified `buildComparison2DLayout` to reserve the shared `148x38` footprint for both appearances, and updated C23 Gate D to verify completed overview + readable file detail without relying on stale overview-only assumptions.

---

## 2. Gate B & C — Horizontal Relationships Restoration

### Root Cause of Radial Fallback
In `relationshipLayout.ts`, `selectEffectiveArrangement` previously chose `network` (radial/force-directed) whenever `directCount <= 40` or the mixed area condition (`totalDirectDependents >= 3 && totalDirectDependencies >= 3`) was false. One-sided areas such as `crates/prebase-cli` (15 members, 19 external dependencies, 0 external dependents) therefore fell back to a radial constellation in both 1-Hop and 2-Hop views.

### Architectural Changes
- **Horizontal-by-default (`relationshipLayout.ts`, `RelationshipCanvas.tsx`)**: Relationships now defaults to the horizontal left-to-right directed lane layout (`Dependents -> Focus/Area -> Dependencies`, extending outward at 2 Hops) across all normal widths and densities. The force-directed network layout is retained strictly as an explicit opt-in layout option (`Horizontal | Network`), never an automatic fallback.
- **Adaptive Grouping Without Losing File Context (`relationshipPresentation.ts`, `RelationshipCanvas.tsx`)**: Small/medium scopes (including `crates/prebase-cli` 1 Hop) display individual file cards with exact directional edges entering/leaving card boundaries; dense 2-Hop scopes group by real folder/traversal role at overview zoom (`Links: Auto`) while keeping `Compact | Detailed` centers aligned and revealing exact contributors in `Inspect files and exact relations`.
- **Dynamic HUD & Disclosure Polish (`RelationshipCanvas.css`, `App.css`)**: Replaced fragile fixed `44px` HUD row-gap workarounds with normal-flow flex layout (`.canvas-view-layer:has(> .network-2d-mode-bar)`), docked `.graph-disclosure` cleanly below the canvas, and added `flex-shrink: 0` on `.graph-disclosure-list button` so long relation lists scroll cleanly without vertical squashing.

---

## 3. Gate D — Product-Wide Custom Control Consistency & UI Inventory

### Research & Design Policy (`docs/design/UI_UX_SYSTEM.md`)
- Followed W3C APG Combobox/Listbox (`RevisionSelect` / `ProductSelect`) and Disclosure patterns, React `useLayoutEffect` pre-paint positioning, and ELK/Sugiyama layered graph principles.
- **Zero raw `<select>` elements** remain in `frontend/src` (excluding `__tests__`).

### Audited Control Inventory
| Component / Surface | Previous Control | Resolution |
|---|---|---|
| `RelationshipCanvas.tsx` (Link visibility, Layout mode) | Native `<select>` | Replaced with `ProductSelect` (`aria-label="Link visibility"`, `aria-label="Relationship layout"`) |
| `Normal2DOverview.tsx` (Area map links, All files) | Native `<select>` & raw floating `<details>` | Replaced with `ProductSelect` (`aria-label="Area map links"`) and styled docked disclosure + `product-search-input` |
| `HistorySearchBar.tsx` (3 selects) | Native `<select>` | Migrated to `ProductSelect` |
| `AiSettingsModal.tsx` (3 selects) | Native `<select>` | Migrated to `ProductSelect` |
| `HistoryGroupingPanel.tsx` (1 select, ungrouped details) | Native `<select>` | Migrated to `ProductSelect` + styled `details > summary` |
| `AnalysisPage.tsx` (1 select, "What is analyzed?") | Native `<select>` | Migrated to `ProductSelect` + styled `details > summary` |
| `SnapshotSimilarityLens.tsx` (1 select) | Native `<select>` | Migrated to `ProductSelect` |
| `ArchitectureComparison.tsx`, `BranchSimilarityMap.tsx`, `AiTaskPanel.tsx` | `<details>` / `<summary>` | Globally styled `details > summary` with custom CSS chevron (`::before`) and hidden native `::marker` |

---

## 4. Gate E — Eliminating Wrong-Graph Transition Flicker

- **Single Presentation Owner (`App.tsx`, `App.css`)**: Removed competing CSS `.canvas-view-layer` transform/opacity crossfades so canvas/route state owns presentation atomically.
- **Monotonic Navigation Generation & Pure State Transitions**: Route/mode switches (`Area map <-> Relationships`, `2D <-> 3D`, search, inspector, history/settings/analysis) resolve target focus against the active snapshot before committing and cancel stale animations/timers on new user intent.
- **Frame-level Verification (`verify_campaign29_transitions_browser.py`)**: Sampled 40 rapid switches across modes and destinations; verified zero third-graph flashes, zero blank intermediate frames, and correct active `inert`/`aria-hidden` isolation.

---

## 5. Before / After Visual & Functional Evidence

- **C29 Screenshots (`test-results/campaign29-browser/`)**:
  - `before-prebase-cli-1Hop-detailed-1440.png` -> `after-prebase-cli-1hop-detailed-1440.png` (radial constellation replaced by left-to-right `prebase-cli` -> `External dependencies` cards)
  - `before-prebase-cli-2Hops-detailed-1440.png` -> `after-prebase-cli-2hops-detailed-1440.png` (3 clean horizontal ranks: `prebase-cli` -> `External dependencies` -> `Files used by external dependencies`)
  - `after-prebase-cli-2hops-dark-1080.png`, `after-prebase-cli-2hops-dark-1280.png`, `after-prebase-cli-2hops-light-1440.png`, `links-open-dark.png`, `links-open-light.png`
- **C28 Screenshots (`test-results/campaign28-browser/`)**:
  - `after-09-real-selected-relationship-canvas.png` verified clean scrollable `.graph-disclosure-list` rows with zero vertical squashing.

---

## 6. Verification Ledger (macOS `arm64`, post-final-edit)

- `./scripts/check.sh`: **PASS** (strict-CSP check, shell syntax, `79` Vitest files, `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test --workspace --locked`).
- `./scripts/build.sh`: **PASS** (fresh release binary `target/release/prebase`).
- `python3 scripts/smoke_test_release_binary.py`: **PASS**.
- `python3 scripts/verify_dev_workflow.py`: **PASS** (15/15 checks A–O).
- `python3 scripts/verify_campaign12_motion_browser.py`: **PASS (10/10 consecutive runs)**.
- `python3 scripts/verify_campaign23_history_comparison_workbench_browser.py`: **PASS (10/10 consecutive runs)**.
- `python3 scripts/verify_campaign16_relationship_layouts_browser.py`: **PASS (10/10 consecutive runs)**.
- `python3 scripts/verify_campaign28_adaptive_graph_readability_browser.py`: **PASS (3/3 consecutive runs)**.
- `python3 scripts/verify_campaign29_horizontal_relationships_and_ui_browser.py`: **PASS (3/3 consecutive runs)**.
- `python3 scripts/verify_campaign29_transitions_browser.py`: **PASS (3/3 consecutive runs, 40 rapid switches per run)**.
- `verify_ai_infrastructure_browser.py`, `verify_area_labels_browser.py`, `verify_behavioral_regression_browser.py`, `verify_orb_browser.py`, `verify_temporal_lifecycle_browser.py`, `verify_campaign14`, `verify_campaign17`, `verify_campaign18`, `verify_campaign19`, `verify_campaign22_performance`, `verify_campaign25`, `verify_campaign26`, `verify_campaign26b`, `verify_campaign27`: **PASS**.
- **Unverified locally**: `ubuntu-latest` and `windows-latest` GitHub Actions runners (pending manual commit and push).
