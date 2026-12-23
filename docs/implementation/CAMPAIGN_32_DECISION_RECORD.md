# Campaign 32 Decision Record: Graph Identity, Precision Picking, Intelligible Relationships, Scoped Navigation, and CI Recovery

**Baseline commit:** `25b06c02a0df294338109d11e436d0237f730843` (Campaign 31)
**Target branch:** `main` (`Qtrick/prebase-cli`)
**Governance:** Working-tree only; zero unauthorized git mutations (`git status` / `git diff` only).

---

## 1. Live CI #81 Diagnosis and Recovery (Gate A)

- **Run:** [51202626725 / Continuous Integration #81](https://github.com/Qtrick/prebase-cli/actions/runs/51202626725)
- **Jobs:**
  - `Test & Lint (ubuntu-latest)` — **failed** at step 60 (`Run Campaign 30 Explicit Detail, Routing, and UI Verification`)
  - `Test & Lint (windows-latest)` — **failed** at step 14 (`Verify Native Windows Workspace and Architecture UI`, executing the same C30 script)
  - `Test & Lint (macos-latest)` — **cancelled** (`conclusion: cancelled`, job steps/logs unavailable via API: `404 BlobNotFound`; status remains **UNKNOWN**—never inferred as pass or fail)
- **Exact failure:** `scripts/verify_campaign30_explicit_detail_routing_and_ui_browser.py:187` via `scripts/browser_test_helpers.py:54`:
  `AssertionError: Timed out after 10.00s waiting for temporal commit nodes ready (last_value=False)`
- **Root cause:** `.github/workflows/ci.yml` uses `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1` without `fetch-depth`, which defaults to `fetch-depth: 1`. C30 cloned `ROOT` locally (`git clone --depth=10`), which ignores `--depth` on local paths and produced a 1-commit shallow repository (`is_shallow=true`, `commit_count=1`), making `nodes.length >= 2` unsatisfiable.
- **Reproduction:** Reproduced locally against a `depth=1` shallow clone (`test-results/campaign32-browser/shallow-ci-reproduction.json`, `exit_code: 1`, `14.49s`, exact same `AssertionError` at `10.01s`).
- **Fix:** Split C30's History comparison stage into an isolated, deterministic 2-commit, 6-area fixture (`build_c30_history_fixture` with `commit_count >= 2` preflight assertion) using `__prebaseTemporalDebug.getScreenPosition(0/1)` + canvas bounding box and explicit commit SHA verification. Re-verified passing on a `depth=1` shallow clone.
- **Remote CI status:** Local fixes are uncommitted in the working tree; remote CI cannot be claimed green until the user reviews, commits, and pushes.

---

## 2. Research Gate & UI Audit Pre-Design Synthesis

| Source | Date | Observed Pattern | Decision / Rejected Idea |
|---|---|---|---|
| [Graphify](https://github.com/Graphify-Labs/graphify) & [Launch](https://graphiffy.com/blog/introducing-graphify) | 2026-07-01 | Subsystem color grouping, clickable nodes, search-to-node traceability | Adopted canonical area color cues and inspectable hover/selection; rejected concept-node ontology and force-only layout |
| [Obsidian Graph View](https://obsidian.md/help/plugins/graph) | Current docs | Hover-local connection emphasis without cluttering the canvas with permanent text | Adopted transient hover identity + incident edge emphasis; rejected uncontrolled force layout in horizontal Relationships |
| [Sigma.js Interactivity](https://www.sigmajs.org/how-to/interactivity/hover-search/) | Current docs | `enterNode`/`leaveNode` subgraph dimming and label-on-hover | Adopted neighborhood dimming + hover-only full identity; rejected adding Sigma/WebGL dependency |
| [Neo4j Bloom Scene Interactions](https://neo4j.com/docs/bloom-user-guide/current/bloom-visual-tour/bloom-scene-interactions/) | Current docs | Explicit node selection, direction-aware neighbor exploration | Adopted preserving all Detailed marks while emphasizing active neighborhood; rejected hiding nodes |
| [Figma UI3 Launch](https://help.figma.com/hc/en-us/articles/23954856027159-Navigating-UI3-Figma-s-new-UI) | 2024-06 | Modular collapsible panels, unified canvas chrome | Adopted consistent token-based floating HUDs and tooltips; rejected changing PreBase's core 3-pane layout |
| [Linear UI Redesign](https://linear.app/blog/how-we-redesigned-the-linear-ui) | 2024-03-28 | Consistent density, restrained palette, elevation hierarchy | Adopted `GraphHoverTooltip` using `--bg-surface-elevated` and `--border-active`; rejected ad-hoc canvas-only tooltip boxes |
| [Eclipse ELK Layered](https://eclipse.dev/elk/blog/posts/2025/25-08-21-layered.html) | 2025-08-21 | Directional ranks, ports, crossing minimization | Retained PreBase barycentric column ordering + port-attached dot/card geometry |

---

## 3. Architecture Decisions (Gates B–H)

1. **Canonical Semantic Color (Gate B):** Replaced `getFileTypeInfo(item.node.language)` (which returned `#71717a` gray because language names lack a `.` extension) with `getAreaColor(areaId, theme)` across `Normal2DOverview.tsx`, `RelationshipCanvas.tsx`, and `Comparison2DCanvas.tsx`. Removed permanent count digits inside hubs and monogram tags in 2D.
2. **Transient DOM Hover Tooltip & Highlight (Gate B):** Added `GraphHoverTooltip.tsx` + `.graph-hover-tooltip` in `RelationshipCanvas.css`, anchored in canvas-relative CSS coordinates, viewport-clamped away from HUD bars, wrapping long/Unicode filenames (`overflow-wrap: anywhere`), and cleared immediately on `pointerleave`, drag, or view/scope changes. Added subtle ~130ms/90ms hover halo animation in `Normal2DOverview.tsx` (immediate under reduced motion).
3. **Unified Picking & Cursor (Gate C):** Added `graphPicking.ts` (`pickGlyphAtScreenPoint`, `pickEdgeAtScreenPoint`) where exact body hits beat bounded `+6 CSS px` slop, resolving dense neighbors by nearest boundary distance without viewport-equality races. Applied `cursor` (`grabbing` / `pointer` / `grab`) directly on `<canvas>` in all 2D views.
4. **Calm Area Map, Attached Dot Endpoints, & Path Explorer (Gate D):**
   - Removed the 160-node cliff and focused-area all-edges flood in `Normal2DOverview.tsx`; focused `Auto` admits area architecture aggregates + up to 32 direct boundary edges, while hovering or clicking any file reveals all its exact incident edges.
   - Fixed `RelationshipCanvas.tsx` so `drawDot` (`!isDetailed || zoom < 0.62`) attaches edge endpoints to actual circle radii (`18px` focus / `11px` neighbor) and sizes `paintedW`/`paintedH` to `36`/`22` to match.
   - Fixed `RelationshipCanvas.tsx` column header sizing at `zoom < 0.7` and `headerCenterX` alignment so `FILES THIS FILE USES` / `FILES THAT USE THIS FILE` never clip or overlap cards in narrow viewports.
   - Wired `highlightedNodeIds`/`highlightedEdgeIds` into `RelationshipCanvas` and `Normal2DOverview`, and added `pathOutOfScopeIn2D` + `Reveal in 2D` in `PathExplorer.tsx` / `Inspector.tsx` / `App.tsx`.
5. **3D Selection Clarity (Gate E):** In `NetworkCanvas.tsx`, subdued non-selected area anchor badges (`alpha * 0.16`) during `scope === 'file'`, raised direct neighbor `minProminence` to `0.72`, and expanded selected/hovered label width to `280px`.
6. **Scoped Local X Navigation (Gate F):** Split `handleReturnTo2DOverview` from `handleExit2DTo3DOverview` in `App.tsx`. Local `X` (`Return to 2D overview`, hidden when already at all-areas with no exploration selection) returns to the overall 2D Area map while preserving `activeDependencyPath`, `nodeAppearance`, and filters. Explicit top-level `3D Overview` retains `handleExit2DTo3DOverview` and the `2d-to-3d` reverse morph.

---

## 4. Before / After Metrics (`1440x900`, Dark Theme, Real Repo)

| Scene | Metric | Before (`before-metrics.json`) | After (`after-metrics.json`) |
|---|---|---|---|
| All-area Detailed | Cards / Edges | 428 cards / 43 edges | 428 cards / 43 edges |
| Focused `crates/prebase-server` (Auto) | Cards / Edges | 76 cards / 207 edges (hairball) | 76 cards / 37 edges (calm) |
| Relationships `graph.ts` (1-Hop Detailed) | Cards / Edges | 89 cards / 48 edges (detached) | 89 cards / 48 edges (attached) |

---

## 5. UI Audit Rubric

| Dimension | Status | Evidence |
|---|---|---|
| Hierarchy | Pass | Area color + subdued membership spokes + clear hub titles in `after-01-areas-detailed.png` |
| Typography | Pass | `12px` hub labels, `12.5px`/`11px` tooltip, unclipped `FILES THIS FILE USES` in `after-03` & `after-08` |
| Spacing / Alignment | Pass | `headerCenterX` alignment verified at `1080x760` narrow light theme (`after-08-light-narrow.png`) |
| Theme / Contrast | Pass | Dark & light palettes verified (`after-01..07` dark, `after-08` light) |
| Responsive Layout | Pass | Verified at `1440x900` and `1080x760` |
| Interaction / Continuity | Pass | `pointer` cursor over nodes, `grab` on background, 2px jitter click selects, `X` returns to 2D overview |
| Accessibility | Pass | 0 native `<select>` elements; `Return to 2D overview` aria-labels; keyboard & reduced-motion preserved |
| Semantic Fidelity | Pass | Exact 428/76/89/14 file counts preserved; Path Explorer `Reveal in 2D` when out of scope |
| Performance / Simplicity | Pass | Native Canvas2D + small shared `graphPicking.ts` & `GraphHoverTooltip.tsx`, zero new dependencies |
| Evidence | Pass | `before-metrics.json`, `after-metrics.json`, `shallow-ci-reproduction.json`, and 8 after PNGs |

---

## 6. Security Review & Working-Tree Compliance

- **Security:** Tooltip content renders as React text nodes (no `dangerouslySetInnerHTML`, no untrusted HTML/URL injection). All test fixtures use isolated `tempfile.TemporaryDirectory` instances. Strict CSP and release asset bundling (`./scripts/build.sh`) verified.
- **Git Governance:** Zero git commits, staging, pushes, or branch mutations performed.
