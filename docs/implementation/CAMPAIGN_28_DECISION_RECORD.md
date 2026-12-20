# Campaign 28 Decision Record — Adaptive 2D Graph Readability, Progressive Disclosure, and CI Recovery

- **Baseline commit**: `b8fc5ad7a5cb8124c9f45330454b77d970832df5` (`fix(graph,ci): restore historical relationship layouts and recover cross-platform checks`)
- **Reference inputs**: `prebase-cli-main(20261219-050255).zip`, `PreBase_Campaign_28_Graph_Readability_Reference_Pack.zip` (rejected 29-area / 404-file Detailed Area map and rejected 104-file 2-Hop Detailed Relationships weave), and historical C16/C17/C25/C27 screenshots.

---

## 1. Gate A — Live GitHub Actions Audit and macOS C16 Drag Recovery

### Live CI Failure Ledger
- **Workflow run**: `#77` (`50446514575`, `https://github.com/Qtrick/prebase-cli/actions/runs/50446514575`)
- **Commit SHA**: `b8fc5ad`
- **Platform matrix**:
  - `ubuntu-latest` (`155654694796`): **Success**
  - `windows-latest` (`155654694907`): **Success**
  - `macos-latest` (`155654694586`): **Failure** in `Run Campaign 16 Adaptive 2D Relationships & Interactive Network Verification` (`python3 scripts/verify_campaign16_relationship_layouts_browser.py`)
- **Failed step & error**:
  - `scripts/verify_campaign16_relationship_layouts_browser.py:212` -> `poll_until` at line 114: `AssertionError: Timed out polling condition after 5.0s` during the post-drag settle check.

### Root Cause Diagnosis
1. **Stale/unsynchronized gesture & frame readiness**: `verify_campaign16_relationship_layouts_browser.py` read `window.__prebaseRelationshipDebug` once, waited a fixed 40 ms / 30 ms between pointer events, and polled an aggregate post-drag predicate without verifying that `canvas.getBoundingClientRect()` matched the painted frame, that `pointerdown` actually hit and captured the root node (`activePointerIdRef`, `setPointerCapture`), or that each pointer move produced the expected world-space delta (`dx / zoom`).
2. **Non-primary pointer interference & missing failure diagnostics**: Unrelated non-primary pointer events needed explicit isolation, and on timeout no screenshot or sanitized debug JSON was saved into `test-results/failure-artifacts/campaign16-browser/`.

### Fix Implemented
- **Instrumentation (`RelationshipCanvas.tsx`)**: Added bounded `gesture` debug state (`phase`, `hitId`, `pointerId`, `captured`) and `cssRect` from the same painted frame as `dimensions` and `viewport`.
- **Phase-gated browser verification (`scripts/verify_campaign16_relationship_layouts_browser.py`)**:
  - Verifies painted `cssRect` matches `dimensions` and `simSettled === true` before starting the drag.
  - Verifies `pointerdown` hits `root_init.id`, enters `phase === 'started'`, and acquires pointer capture.
  - Dispatches non-primary pointer events (`pointerId: 9001`, `isPrimary: False`) mid-drag to confirm capture isolation.
  - Verifies each pointer-move step updates `simNodes` focus `x` by `24 * step / zoom`.
  - Verifies `pointerup` releases capture (`phase === 'released'`, `pointerId === null`) and settles with root displacement `> 60` and neighbor `x` increase `> 40`.
  - Saves sanitized `failure-debug.json` and `failure.png` to `test-results/failure-artifacts/campaign16-browser/` on any timeout.
- **Verification**: Passed **10/10 consecutive runs** locally on macOS after final edits. Remote `ubuntu-latest` and `windows-latest` runners were not re-executed locally and remain pending remote CI after user push.

---

## 2. Gate B & C — Root-Cause Rendering Audit & Research Synthesis

### Primary Research & Design Decisions
1. **Ben Shneiderman (1996), *The Eyes Have It*** (`10.1109/VL.1996.545307`): Overview first, zoom/filter, then details on demand. Rendering 142×36 Detailed cards on a 29-area / 404-file repository fit shrinks text to ~3.85 CSS px and occludes hub titles; overview must present legible area hubs and counts, disclosing file cards on zoom/focus.
2. **Helen C. Purchase (1997)** (`10.1007/3-540-63938-1_67`) & **Ghoniem, Fekete, Castagliola (2004)** (`10.1109/INFVIS.2004.1`): Edge crossings dominate comprehension loss in dense node-link graphs; reducing opacity alone does not remove crossings. Adaptive aggregation + bounded barycentric lane ordering (`laneOrdering.ts`) + exact inspector/disclosure lists address dense 104-file views without adding a third top-level mode.
3. **Danny Holten (2006)** (`10.1109/TVCG.2006.147`) & **ELK Layered**: Separate directional layering, crossing minimization, and canonical group aggregation (`groupRelationshipLayout`) rather than decorative bundling that obscures contributor provenance.
4. **yFiles / Cytoscape.js / React Flow LOD**: Screen-space semantic zoom with hysteresis (`chooseDetailLevel`: enter detail at `>= 1.12`, exit below `1.0`) independent of DPR, combined with viewport culling and demand-driven RAF.
5. **Linear / Raycast / Geist compact HUDs**: Single-purpose compact controls, zero decorative pills/badges, and progressive disclosure (`Inspect files and exact relations` / `All files (N)`).

### Why Opacity or Force Physics Alone Failed
- Lowering edge alpha leaves all 240+ strokes and 4,958 crossings on screen while hiding directionality.
- Force physics cannot untangle 104 files across 6 lanes into readable cards at fit; fixed 88-radius orbits in `Normal2DOverview.tsx` mathematically overlap 5× 142×36 cards by 38×36 world units regardless of color or font.

---

## 3. Gate D–H — Architecture, Semantic Zoom, and Controls

### Shared Presentation Pipeline (`graphPresentation.ts`)
- **Pure draw projection (`projectLinks`, `limitLiteralLinks`, `chooseDetailLevel`)**: Keeps canonical `DependencyEdge` / `AreaEdge` truth untouched. Changing `Compact | Detailed`, `Links` (`Auto | Focused | All links`), or zoom never triggers `/api/graph`, `/api/snapshot`, `/api/network`, or `/compare` fetches.
- **Exact Link Ledger**: Every frame reports `eligible`, `individual`, `aggregate`, `represented`, `deferred`, and `omitted`, maintaining the invariant `represented + deferred + omitted === eligible` and `individual + aggregate === drawnEdges.length`.
- **Hysteresis & Hit-Testing**: `chooseDetailLevel(scale, prev)` enters `detail` at `>= 1.12` CSS scale and exits below `1.0`. Hit-testing operates strictly on the latest painted `PresentationFrame` / `paintedLayoutRef` so suppressed or offscreen marks never intercept pointer events.

### Mode-Specific Behavior
- **Area map (`Normal2DOverview.tsx`)**: Repository fit renders legible area hubs (>= 11–12 CSS px titles, member counts) with directional aggregated edges; zooming/focusing reveals collision-free Detailed cards (`assert_frame` verifies zero card-card and label-label overlaps) plus an accessible `All files (N)` searchable disclosure.
- **Relationships (`RelationshipCanvas.tsx`, `relationshipPresentation.ts`, `laneOrdering.ts`)**:
  - Sparse/small scopes preserve historical balanced/directional/spread-out physics, cards, dashed containment, and all eligible links.
  - Dense scopes (e.g. `frontend/src/graphs` 2 Hops, 104 files) use `orderLaneSlots` (bounded 4-sweep barycentric ordering) and `groupRelationshipLayout` (real folder/traversal-role hubs) at overview zoom under `Links: Auto`, revealing literal file cards on zoom and exact contributor pairs in `Inspect files and exact relations`.
  - **HUD & Search fixes**: Added `44px` flex row-gap on `.relationship-hud` so wrapped narrow toolbars (1280px, 1080px) never collide with `.network-2d-mode-bar` while preserving C19's `top: 12px` HUD placement; updated `HUD_SAFE_TOP_INSET` to `96` and `denseFitBounds` to include grouped hub/header extents; synced `SearchBox` `onSelectArea` with `relationshipFocus` when in 2D Relationships mode.
- **Comparison 2D (`Comparison2DCanvas.tsx`, `comparison2DLayout.ts`)**: Added `projectComparisonPaint` and curved bidirectional edge hit-testing, and fixed `fitViewTrigger` / `resetViewTrigger` ref guards so toggling `Compact | Detailed` preserves camera zoom and node centers.

---

## 4. Before / After Evidence (Real 404-File Repository, 1440×900)

Measured via `test-results/campaign28-browser/before-after-metrics.json` on `frontend/src/graphs`, `2 Hops`, `All`, `Detailed`:

| Metric | Before (`b8fc5ad`) | After (C28 `Auto`) | Delta |
|---|---|---|---|
| Drawn edge paths (`pathCount`) | 240 | 10 | **-95.8%** |
| Path-pair crossings (`pathPairCrossings`) | 4,958 | 6 | **-99.9%** |
| Minimum painted text CSS size | 3.85 px | 12.00 px | **+211%** (>= 11 px target met) |
| Unrelated edge-card intersections | 858 | 1 | **-99.9%** |
| Card-card / label-label overlaps | Present (38×36 orbit overlap) | 0 | **0 overlaps** |

Key captured screenshots in `test-results/campaign28-browser/`:
- `before-02-real-area-map-detailed-1440.png` -> `after-02-real-area-map-detailed-1440.png`
- `before-08-real-graphs-2hop-detailed-1440.png` -> `after-08-real-graphs-2hop-auto-1440.png`
- `after-03-real-graphs-area-zoom-detail.png`, `after-04-real-graphs-area-detailed-1440.png`
- `after-05-real-sparse-file-detailed-1440.png`, `after-06-real-docs-area-detailed-1440.png`, `after-07-real-parser-1hop-detailed-1440.png`
- `after-09-real-selected-relationship-canvas.png`, `after-10-real-graphs-2hop-all-1440.png`, `after-10-real-graphs-2hop-focused-1440.png`
- `after-12-real-graphs-narrow-1080.png`, `after-12-real-graphs-narrow-1280.png`, `after-12-real-graphs-light-1280.png`

---

## 5. UI Audit Summary (`.agents/skills/prebase-ui-audit/SKILL.md`)

- **Hierarchy / Typography / Contrast**: Pass — primary area/role titles >= 12 CSS px, subdued secondary metadata, single accent for selected/focus.
- **Responsive Layout**: Pass — verified 1440×900, 1280×800 (dark & light), and 1080×760 with `assert_no_hud_overlap`.
- **Interaction / Continuity / Accessibility**: Pass — camera preserved across `Compact | Detailed` and `Links` toggles; `radiogroup` / `radio` / `aria-pressed` / searchable disclosure lists intact; zero idle RAF drift over 30 frames.
- **Remaining Limitation**: At 1080×760 narrow width when `.relationship-hud` wraps to a third row, `Dense layout` + fit/reset controls sit close to the top role header (`External dependents`) on `crates/prebase-parser` 1-Hop fit; no overlap occurs (`assert_no_hud_overlap` and `assert_frame` pass).

---

## 6. Verification Ledger

All checks below ran locally on macOS (`arm64`) after final code edits:
- `./scripts/check.sh`: **PASS** (strict-CSP check, shell syntax, `77` Vitest files / `925` tests, `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test --workspace --locked`).
- `./scripts/build.sh`: **PASS** (frontend Vite build ~1.0–1.1s, Rust release build ~3.3–3.5s).
- `python3 scripts/smoke_test_release_binary.py`: **PASS**.
- `python3 scripts/verify_dev_workflow.py`: **PASS** (15/15 checks A–O).
- `python3 scripts/verify_campaign16_relationship_layouts_browser.py`: **PASS (10/10 consecutive runs)**.
- `python3 scripts/verify_campaign28_adaptive_graph_readability_browser.py`: **PASS (3/3 consecutive runs)**.
- `verify_campaign17`, `verify_campaign18`, `verify_campaign19`, `verify_campaign25`, `verify_campaign26`, `verify_campaign26b`, `verify_campaign27`: **PASS**.
- **Unverified locally**: `ubuntu-latest` and `windows-latest` CI runners (will execute when the user commits and pushes).
