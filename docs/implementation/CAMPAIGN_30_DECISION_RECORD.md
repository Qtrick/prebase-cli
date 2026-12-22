# Campaign 30 Decision Record — Explicit Graph Detail, Complete Node Visibility, Readable Horizontal Relationships, Product-Wide Visual Consistency, and Ubuntu CI Recovery

- **Baseline commit**: `a5b40afb9c80fb7196c2224ab6dcd8491512f92e` (`fix(ui,graph,ci): restore horizontal relationships and stabilize graph navigation`)
- **Live CI Baseline**: Workflow `#79` (`https://github.com/Qtrick/prebase-cli/actions/runs/50732438912`) — `macos-latest` and `windows-latest` passed; `ubuntu-latest` (`156549217565`) failed in `verify_campaign28_adaptive_graph_readability_browser.py:45` (`after-08-real-graphs-2hop-auto-1440`) because `role:dependency-2` (`x=881.91`, `width=239.91`, right edge `1121.81`) exceeded `safeBounds` right edge (`1118`) by `3.81` CSS px under wider Linux system font metrics.

---

## 1. Gate A — Ubuntu Role-Heading Containment & Unified Fit Contract

### Root Cause
`RelationshipCanvas.tsx` derived `denseFitBounds` from a fixed `±130` world margin around group centers, while grouped cards (`screenW = clamp(80, 218, 218*zoom)`) and role headers (`maxWidth = 240 CSS px`, measured in screen space) were CSS-clamped. On Ubuntu, wider system sans-serif metrics pushed `role:dependency-2` (`239.9px`) past `safeBounds.x + safeBounds.width` (`1118px`).

### Fix
- Added `computeGroupedHeaderMetrics` and `fitGroupedLayoutToViewport` in `frontend/src/graphs/relationship/relationshipViewport.ts` as the single screen-space geometry/measurement contract shared by fit, paint, and debug output.
- Replaced fixed world padding for grouped fit with a 24-step bounded binary search over `[MIN_FIT_ZOOM, MAX_FIT_ZOOM]` that evaluates actual CSS-clamped card widths/heights and measured role header widths (`maxHeaderW = min(240, max(72, (canvasWidth - 32) / activeCols - 12))`) and centers the resulting screen bounding box inside `safeBounds`.
- Added CI #79 wide-Linux-font regression test in `frontend/src/graphs/relationship/__tests__/relationshipViewport.test.ts`.

---

## 2. Gate B — Explicit Compact vs Detailed Node Visibility (Area Map & Comparison 2D)

### Mode Truth Table
| Mode / Scope | `Compact` | `Detailed` |
|---|---|---|
| **Network 2D Area map (All areas)** | Area hubs + `area_aggregate` edges only (`0` file marks). Zooming or clicking an area never switches to Detailed. | All eligible file marks across all areas (`419` files in PreBase), membership spokes, and real `file` edges. |
| **Network 2D Area map (Focused area)** | Focused area hub + direct neighbor hubs + `area_aggregate` edges (`0` file marks). | All eligible files of focused area + all displayed neighbor hubs, membership spokes, and real `file` edges. |
| **History Comparison 2D Graph** | Area hubs + `area_aggregate` edges (`0` file marks). Empty-state check inspects `areas.length === 0 && nodes.length === 0`. | All eligible changed files (plus unchanged context when `Context` is on) in active scope, no 5/160/320 caps. |
| **Zoom / Semantic Adaptation** | Adapts hub count/title scale only. | Adapts label visibility/collision and dot-mark rendering (`vp.k < 0.36`); **never** omits eligible in-viewport file marks. |

### Architectural Changes
- Extracted pure model builder `buildNormal2DOverviewModel` and `computeAreaMapLedger` in `frontend/src/graphs/relationship/normal2DOverviewModel.ts`, removing `MAX_OVERVIEW_SATELLITES_PER_AREA = 5`, `MAX_OVERVIEW_TOTAL_SATELLITES = 160`, `MAX_FOCUSED_FILES = 160`, and `MAX_FOCUSED_EDGES = 320`.
- Updated `Normal2DOverview.tsx` to remove `chooseDetailLevel` / `occupied` node-dropping, key `viewportByScopeRef` by `${scope}:${nodeAppearance}` so Compact and Detailed cameras do not clobber each other, and replace `"Zoom to explore files"` with mode-accurate counts.
- Updated `areaHubTopology.ts` (`placeAreaHubs` & `placeSatellitesAroundHub`) to keep the bottom hub-label cone clear and scale concentric rings cleanly for 419+ files.
- Updated `comparison2DLayout.ts`, `Comparison2DCanvas.tsx`, and `HistoryEmbeddedNetworkGraph.tsx`: removed 5/160/320 caps, removed `occupied` node-dropping in `projectComparisonPaint`, removed `.slice(0, 12)` on area chips, fixed Compact empty-state check, and refit camera on `appearance` toggle.

---

## 3. Gate C — Horizontal Relationships: Readable Blocks & Layered Port/Channel Routing

### Research Takeaways
- **ELK Layered (`org.eclipse.elk.layered`) & Sugiyama**: Separating rank assignment, group-level crossing minimization, port assignment, and channel/bypass routing prevents crossing spaghetti without discarding cycles or reciprocal edges.
- **WCAG 2.2 Non-Text Contrast (1.4.11)**: Active/selected edges use full-contrast indigo (`#4f46e5` light / `#a5b4fc` dark) over muted non-selected edges (`globalAlpha = 0.35` when a selection is active).

### Implementation
- Created `frontend/src/graphs/relationship/relationshipRouting.ts`:
  - `orderGroupedLanePositions`: runs bounded barycentric sweeps (`orderLaneSlots`) on grouped visual nodes.
  - `routeLayeredEdges`: assigns sorted west/east ports per card, routes adjacent-column edges via smooth cubic S-curves in inter-column gutters, routes skip-column edges through dedicated top/bottom bypass corridors with staggered tracks, routes same-column edges through side gutters, and routes self-loops above the top-right corner.
  - `doesPathIntersectBox`: Liang-Barsky segment-rect interior check for zero unrelated card intersections.
- Updated `relationshipPresentation.ts` & `RelationshipCanvas.tsx`:
  - Concise folder titles (`splitFolderTitle`), disambiguated duplicate group titles, subdued parent `subtitle`, and concise role headings (`2-hop dependents`, `Dependents`, `Dependencies`, `2-hop dependencies`).
  - Visually distinct stacked folder/group cards with teal accent bar and always-visible member count pill (`N`), versus single-file cards with sky/indigo accent bar.
  - Fixed contradictory top-right/bottom omission counts (`files` vs `relations omitted by traversal limit`).

---

## 4. Gate D — Inspector Styling & Product-Wide UI Audit

### Inspector Fix
- Added `.area-summary-card`, `.area-path-mono`, and `.area-summary-desc` base rules in `frontend/src/app/App.css` using `--bg-elevated`, `--border-subtle`, `--radius-md`, `--accent-teal` (`#0f766e` light), and `--text-secondary` (`12.5px / 1.5` body, `11.5px` wrapping monospace path).
- Updated `frontend/src/inspector/Inspector.tsx` area summary to concise structured metadata (`N files · N analyzed`) with `title` full-path hover access, eliminating unstyled 16px prose.
- Documented explicit `Compact | Detailed` semantics and inspector typography tokens in `docs/design/UI_UX_SYSTEM.md`.

### UI Audit Matrix
| Surface | Baseline Defect | Fix & Verification |
|---|---|---|
| Area map (`Normal2DOverview`) | `Detailed` showed 0 file marks; `"Zoom to explore files"` hint | Explicit `Compact` (0 files) vs `Detailed` (all 419 files), mode-accurate hint (`after-01`..`after-04`) |
| Horizontal Relationships | Indistinguishable truncated group cards, crossing curves, contradictory counts, Ubuntu heading overflow | Stacked group cards with count pills, `routeLayeredEdges`, concise headers, screen-space fit (`after-05`, `after-06`) |
| Inspector (Area & Area-Edge) | Missing `.area-summary-card` / `.area-summary-desc` CSS rendered unstyled ~16px prose | Styled via shared tokens (`12.5px` body, `11.5px` mono path) verified in dark & light themes |
| History & Comparison 2D | 5/160/320 caps, `occupied` node dropping, `.slice(0, 12)` chip limit, Compact treated as empty, `"Zoom for file detail"` | Full Detailed coverage, all area chips scrollable, mode-accurate footer (`after-07`, `after-08`) |
| Native Controls (`<select>`, `<details>`) | Audited `frontend/src` excluding `__tests__` | 0 raw `<select>` elements; `ProductSelect` + styled `details > summary` preserved |

---

## 5. Verification & Specialist Reviews

### Specialist Reviews
- **`code-reviewer-editor`**: Reviewed integrated diff across Gates A–D; patched dead constant `EDGE_PLACEHOLDER_UNUSED`, added `nodeAppearance` to `Normal2DOverview` `useLayoutEffect` deps, and updated `[data-theme="light"] .area-path-mono` to `#0f766e` (WCAG AA ~5.44:1).
- **`security-reviewer`**: Verified strict CSP (`crates/prebase-server/src/auth.rs`), zero secret/token leakage in `__prebaseGraphPresentation` / debug objects, safe JSX text interpolation in `Inspector.tsx`, and fail-fast exit-code propagation in `.github/workflows/ci.yml`.
- **`test-writer`**: Added `normal2DOverviewModel.test.ts` (4 tests covering 419/1000-node scale, >320 edges, focused scope, unsupported/isolated files, duplicate basenames) and `relationshipRouting.test.ts` (4 tests covering port/channel routing, obstacle rejection, crossing reduction, and determinism).

### Post-Final-Edit Verification Ledger (`macOS arm64`)
- `./scripts/build.sh`: **PASS** (release binary `target/release/prebase`).
- `./scripts/check.sh`: **PASS** (strict-CSP check, shell syntax, `81` Vitest files / `939` tests, `tsc --noEmit`, `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test --workspace --locked`: `264` passed, `0` failed, `2` ignored).
- `python3 scripts/smoke_test_release_binary.py`: **PASS**.
- `python3 scripts/verify_dev_workflow.py`: **PASS** (15/15 checks A–O).
- `python3 scripts/verify_campaign23_history_comparison_workbench_browser.py`: **PASS**.
- `python3 scripts/verify_campaign25_comparison_graph_and_design_browser.py`: **PASS**.
- `python3 scripts/verify_campaign26b_dual_2d_views_browser.py`: **PASS**.
- `python3 scripts/verify_campaign28_adaptive_graph_readability_browser.py`: **PASS (3/3 consecutive runs)**.
- `python3 scripts/verify_campaign30_explicit_detail_routing_and_ui_browser.py`: **PASS (3/3 consecutive runs)**.
- `python3 scripts/verify_campaign29_horizontal_relationships_and_ui_browser.py`: **PASS**.
- `python3 scripts/verify_campaign29_transitions_browser.py`: **PASS**.
- `git diff --check`: **PASS** (0 whitespace/conflict issues).

### Remaining Unverified Paths
- Remote `ubuntu-latest` and `windows-latest` GitHub Actions runners are unverified locally and remain pending manual commit and push (local `macOS` verification is not a substitute for remote Linux/Windows CI).
