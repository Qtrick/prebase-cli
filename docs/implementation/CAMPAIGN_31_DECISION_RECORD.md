# Campaign 31 Decision Record — Explicit Relationships Appearance, Atomic 2D Transitions, Screen-Space Footprint Correctness, Bottom Dock Redesign, and Three-Platform CI Recovery

- **Baseline commit**: `88c3a6fedb7b1453b03db296ef5de7509dc59390` (`fix(graph,ui,ci): enforce explicit 2d detail, layered routing, and ubuntu header fit`)
- **Live CI Baseline**: Workflow `#80` (`https://github.com/Qtrick/prebase-cli/actions/runs/51048252907`) — failed on all 3 platforms in `verify_campaign28_adaptive_graph_readability_browser.py:109` (`after-02-real-area-map-detailed-1440`):
  - `ubuntu-latest` (`157613490546`): `line 37` card-card collision (`crates/prebase-cli/src/commands/server.rs`, `55.41 x 13.85`, `fontSize=4.76`).
  - `macos-latest` (`157613490943`): `line 38` card-label collision (`crates/prebase-cli/src/commands/path.rs`, `7x7` dot).
  - `windows-latest` (`157613490989`): `line 38` card-label collision (`crates/prebase-cli/src/commands/path.rs`, `7x7` dot).

---

## 1. Research & Design Tradeoffs

- **D3 `d3.interpolateZoom` / van Wijk & Nuij** (`https://d3js.org/d3-interpolate/zoom`): Hyperbolic/log-scale + world-center interpolation preserves spatial context during zoom+pan flights instead of linear pixel-offset interpolation. Implemented in `interpolateViewport2D` (`motionPolicy.ts`) without adding an external D3 dependency.
- **React `useLayoutEffect` & RAF Scheduling** (`https://react.dev/reference/react/useLayoutEffect`, MDN `requestAnimationFrame`): Separating `ResizeObserver` registration from `fitToView` dependencies prevents teardown/re-run from painting a new model with a stale camera before the transition effect executes.
- **ELK Layered & Graphviz** (`https://eclipse.dev/elk/blog/posts/2025/25-08-21-layered.html`): Explicit appearance partitioning (`groupRelationshipLayout(layout, appearance)`) keeps `Detailed` 1:1 literal and `Compact` folder+role grouped regardless of zoom or stage dimensions.
- **Linear UI, VS Code Workbench, Vercel Geist, WAI-ARIA APG Disclosure, WCAG 2.2** (`https://linear.app/changelog/2026-03-12-ui-refresh`, `https://code.visualstudio.com/docs/editing/getting-started/userinterface`, `https://vercel.com/geist/input`, `https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/`): Guided the docked bottom `Files & connections` secondary workspace (`[ Files (N) | Connections (M) ]` tabs, `30px` scoped search input with leading icon + clear button, tabular counts, and structured rows).

---

## 2. Gate B — Explicit Relationships Appearance & `Links: Auto`

- **`relationshipPresentation.ts`**: `groupRelationshipLayout(layout, appearance)` now partitions exclusively by explicit `appearance` (`'detailed'` -> 1:1 literal file identities; `'compact'` -> folder+role groups with singletons preserved as singletons), removing the `layout.nodes.length <= 40 && fit >= 0.65` heuristic.
- **`RelationshipCanvas.tsx`**:
  - Removed `chooseDetailLevel(zoom)` and `linkVisibility !== 'all'` from render-branch selection; `nodeAppearanceRef.current === 'compact'` selects grouped rendering and `'detailed'` selects literal rendering.
  - `fitToGraph` and `fitToReadableFocus` match the active appearance (`fitGroupedLayoutToViewport` for `Compact`, `fitViewportToBounds(layout.bounds)` for `Detailed`).
  - `lastAutoFitRef` tracks `appearance` and refits when `Compact <-> Detailed` toggles.
- **`graphPresentation.ts` (`limitLiteralLinks`)**: Added `priorityNodeIds` scoring (`selectedEdgeId` > `priorityNodeIds` > deterministic ID) so `Detailed + Links: Auto` on area/area-edge focus displays real prioritized connections instead of `0 individual, 240 deferred`.

---

## 3. Gate C — Atomic 2D Scene Transitions & Motion Policy

- **`motionPolicy.ts`**: Added `GRAPH_MOTION_TIMINGS` (`fitMs = 400`, `modeTransitionMs = 480`), `buildSafeTransitionStartViewport` (`0.88 * target.k` centered on target's world center), and `interpolateViewport2D` (ease-in-out cubic + log-scale + world-center interpolation).
- **`Normal2DOverview.tsx` & `Comparison2DCanvas.tsx`**:
  - Decoupled `ResizeObserver` `useLayoutEffect` from `fitToView` / `computeTargetViewport` dependencies via refs so model/appearance changes never paint a new model with an old camera.
  - Structural `appearance` / `scope` changes start from `buildSafeTransitionStartViewport` (or commit immediately when reduced motion is active via `isDocumentMotionEnabled()`), guaranteeing frame 1 is contained and unclipped.
  - Added `transitionPhase: 'animating' | 'settled'` to `PresentationFrame` (`graphPresentation.ts`).

---

## 4. Gate D — Satellite Footprints, Card/Dot Threshold, & CI #80 Recovery

- **`areaHubTopology.ts`**:
  - `placeSatellitesAroundHub` now enforces `140x44` world-space AABB collision checks across concentric rings and reserves the bottom hub-label cone (`sy > hubCy` for `ringIdx <= 1`, and `|sx - hubCx| < 300 && sy > hubCy && sy < hubCy + 260` across outer rings).
  - `placeAreaHubs` derives `outerOrbitRadius` directly from `placeSatellitesAroundHub`, eliminating the Ubuntu `server.rs` card-card collision.
- **`Normal2DOverview.tsx` & `Comparison2DCanvas.tsx`**:
  - Raised card-vs-dot threshold to `vp.k >= 0.62` (`< 0.62` renders crisp `3.5px`-radius dot marks instead of `55x14` cards with `4.76px` font).
  - Added screen-space collision-free hub label placement in `Normal2DOverview.tsx` (testing below, above, and vertical nudge candidates against `nodeScreenRects` and `paintedLabels`), eliminating the macOS/Windows `path.rs` / `files.rs` dot-label collisions.

---

## 5. Gate E — Bottom Relationships Dock Redesign & UI Audit

- **`RelationshipCanvas.tsx` & `RelationshipCanvas.css`**: Replaced the bare `<details>` + unstyled `<input>` with a controlled `Files & connections` dock (`#relationship-dock-panel`) featuring `[ Files (N) | Connections (M) ]` tabs, `.graph-dock-search` (`Search` icon, `30px` height, clear button), `Show all` reset for group/link drill-in, structured two-line rows with relation-kind badges, and removed `"Zoom in for file cards."`.
- **`App.css`**: Fixed `.area-summary-card` (`--bg-surface-elevated` instead of undefined `--bg-elevated`) and `.pair-endpoints` / `.pair-endpoint-btn` (`flex-wrap: wrap` + ellipsis truncation for long filenames in `Inspector.tsx`).
- **`Normal2DOverview.tsx`**: Clarified scope label (`${overview.nodes.length} files in scope`).
- **`docs/design/UI_UX_SYSTEM.md` & `.agents/skills/prebase-ui-audit/SKILL.md`**: Documented explicit `Compact`/`Detailed` Relationships rules, `GRAPH_MOTION_TIMINGS`, bottom dock layout, and mandatory expanded-dock / intermediate-frame audit gates.

---

## 6. Verification & Specialist Reviews

### Specialist Reviews
- **`code-reviewer-editor`**: Reviewed Campaign 31 diff across Gates B–F; patched spurious initial-mount `prevScopeKeyRef` animation in `Normal2DOverview.tsx`, raised ring cap + added deterministic outer-ring fallback in `placeSatellitesAroundHub`, and hoisted `nodeScreenRects` out of the hub render loop.
- **`security-reviewer`**: Verified strict CSP (`crates/prebase-server/src/auth.rs`), zero secret/token leakage in `PresentationFrame` (`transitionPhase`, `cards`, `labels`, `edges`), safe JSX escaping in the redesigned bottom dock, and fail-fast exit-code propagation in `.github/workflows/ci.yml`.
- **`test-writer`**: Added `graphMotionPolicy.test.ts` (6 tests) and 3 explicit-mode / priority-link tests in `relationshipPresentation.test.ts`.

### Post-Final-Edit Verification Ledger (`macOS arm64`)
- `./scripts/build.sh`: **PASS** (`target/release/prebase`).
- `./scripts/check.sh`: **PASS** (strict-CSP check, shell syntax, `82` Vitest files / `948` tests, `tsc --noEmit`, `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test --workspace --locked`: `264` passed, `0` failed, `2` ignored).
- `python3 scripts/verify_campaign29_horizontal_relationships_and_ui_browser.py`: **PASS**.
- `python3 scripts/verify_campaign28_adaptive_graph_readability_browser.py`: **PASS (3/3 consecutive post-final-edit; 10/10 prior to final `RelationshipCanvas.tsx` polish)**.
- `python3 scripts/verify_campaign30_explicit_detail_routing_and_ui_browser.py`: **PASS (3/3 consecutive)**.
- `python3 scripts/verify_campaign31_explicit_relationships_and_graph_motion_browser.py`: **PASS (3/3 consecutive post-final-edit; 10/10 prior to final `RelationshipCanvas.tsx` polish)**.
- `git diff --check`: **PASS** (0 whitespace/conflict issues).

### Remaining Unverified Paths
- Remote `ubuntu-latest` and `windows-latest` GitHub Actions runners are unverified locally and remain pending manual commit and push.
