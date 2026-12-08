# Campaign 16 Decision Record — Adaptive 2D Relationships, Focused Physics Network, Three-Platform CI Recovery, and UI Quality Gate

**Date:** 2026-12-08  
**Baseline Commit:** `312117db5ad4f87e2992e40c8a6bd7bff0335a02` (`main`, Run #65 `47929155522`)  
**Scope:** Windows literal-pathspec fixture recovery, macOS area-label settlement fix, adaptive 2D layered relationship layout, selectable 2D local physics network with left-inspector presets and deterministic reset, and mandatory `prebase-ui-audit` execution.

---

## 1. Live GitHub Actions & Environment Audit (Gate A)

- **Remote:** `https://github.com/Qtrick/prebase-cli.git` (`main` at `312117db5ad4f87e2992e40c8a6bd7bff0335a02`).
- **Live `gh` CLI check:** `gh run list --repo Qtrick/prebase-cli --limit 5` failed in this sandbox with `tls: failed to verify certificate: x509: "api.github.com" certificate is not trusted`.
- **Historical Run #65 (`47929155522`):**
  - Ubuntu (`147012600392`): Success (13m).
  - macOS (`147012599990`): Failed at Step 26 (`scripts/verify_area_labels_browser.py:247`, `AssertionError: [default] Rear-facing annotation leakage: [('frontend/public', 26.75..., 0.42), ('.github/workflows', 28.19..., 0.42)]`).
  - Windows (`147012600482`): Failed at Step 9 (`crates/prebase-git/tests/git_tests.rs:37:66`, `InvalidFilename` creating `:(top)private.txt` via `fs::write`). Earlier Windows ACL, `safe_reader`, `test_porcelain_z_parser_preserves_exact_whitespace_and_renames`, and `test_git_status_filename_exactness_spaces_and_renames` passed.
- **Fixes Applied:**
  1. **Windows (`crates/prebase-git/tests/git_tests.rs`):** Gated real-disk `:(top)private.txt` / `*.txt` test with `#[cfg(not(windows))]` and added cross-platform `test_literal_pathspec_portable_bracket_glob_and_leading_dash` testing OS-legal `file[ab].txt` vs `filea.txt`/`fileb.txt` and `-dash_file.txt` on all platforms including Windows.
  2. **macOS (`frontend/src/graphs/network/NetworkCanvas.tsx`, `scripts/verify_area_labels_browser.py`):** Added `frameGeneration` and `hasPendingRender` to `getFrameSnapshot()` and updated `wait_for_motion_settled()` to require two consecutive stable settled observations of the same completed frame generation before evaluating `assert_foreground_visibility_oracle`.
  3. **CI Registration (`.github/workflows/ci.yml`):** Registered `scripts/verify_campaign16_relationship_layouts_browser.py` in both Unix/macOS and Windows jobs with `$LASTEXITCODE` propagation.

---

## 2. Research-Led UI Audit & Baseline Comparison (Gate B)

- **Skill Invocation:** Executed `.agents/skills/prebase-ui-audit/SKILL.md` directly (plus always-on rule `.agents/rules/ui-quality-gate.md`).
- **Fresh Research References (Accessed 2026-12-08):**
  1. **ELK Layered** (`eclipse.dev/elk/reference/algorithms/org-eclipse-elk-layered.html`, `eclipse.dev/elk/options.html`): Wrapping & high-degree node treatment. **Adopted:** Bounded multi-lane wrapping and non-overlapping band placement. **Rejected:** Importing full `elkjs` bundle for <=120 nodes.
  2. **D3 Force Simulation** (`d3js.org/d3-force/simulation`, `link`, `collide`, `many-body`): Velocity decay, alpha cooling, `fx`/`fy` pinned drag, stopping when settled. **Adopted:** Critically damped spring/anchor/collision solver stopping cleanly at idle. **Rejected:** Importing `d3-force` dependency (100–200 line native solver suffices with 0 bundle overhead).
  3. **Obsidian Local Graph** (`obsidian.md/changelog/2020-08-10-desktop-v0.8.3/`, `obsidian.md/help/Plugins/Graph%2Bview`): Ego-centric local graph with depth & approachable presets. **Adopted:** Compact 3-preset selector in left inspector only. **Rejected:** Wall of numeric physics sliders.
  4. **React Flow 12** (`xyflow.com/blog/react-flow-12-release`, `reactflow.dev/whats-new`): Directed card readability, `fitView` padding, measured container sizing. **Adopted:** Measured viewport packing and separate `frameFocusReadable` vs `fitViewportToBounds`. **Rejected:** Replacing Canvas2D with DOM nodes.
  5. **yFiles Large Graph & LOD** (`docs.yworks.com/yfiles-html/dguide/large_graph_performance/`): Zoom-dependent level of detail. **Adopted:** Compact glyph cards below `zoom < 0.50` while keeping focus/selected/hovered readable.
  6. **Figma / FigJam** (`figma.com/blog/design-meet-the-internet/`, `figma.com/blog/introducing-figjam/`) & **Neo4j Bloom** (`neo4j.com/docs/bloom-user-guide/current/bloom-visual-tour/bloom-overview/`): Canvas-first object manipulation and dense neighborhood counts.
- **Baseline (`test-results/campaign16-baseline/01-72dep-dark-1280x800.png`, `02-72dep-light-1280x800.png`):** 72 dependents stacked in a single 4450px vertical column at `zoom = 0.25`; `.meta-tags` overflowed horizontally (`metaOverflow: true`).
- **After (`test-results/campaign16-browser/01..05`):** 72 dependents packed into 6 balanced lanes x 12 rows (`bounds.height < 950px`), readable entry framing (`zoom >= 0.72`), `Fit view` framing all 73 cards, `.meta-tags` wrapping cleanly with `metaOverflow: false`, and full-label left-inspector presets (`Balanced`, `Directional`, `Spread out`).

---

## 3. Adaptive 2D Layered Layout & Interactive Network Architecture (Gates C–E)

- **Adaptive Layered Layout (`relationshipLayout.ts`, `relationshipViewport.ts`):**
  - Preserves classic single-column spacing (`-600, -300, 0, 300, 600`) when all bands fit `maxRowsPerLane` (`5..12` based on `viewport.height / 0.85`).
  - Packs dense bands into up to 6 balanced lanes outward from focus with `BAND_GUTTER = 68` and `LANE_GAP = 24`.
  - Wraps narrow (`< 640px`) viewports into compact 1–3 column grids instead of a single wide horizontal row.
  - `frameFocusReadable` frames dense graphs at `0.85` zoom near focus on entry; `fitViewportToBounds` (`MIN_FIT_ZOOM = 0.15`) frames full bounds on explicit `Fit view`.
- **Interactive 2D Network (`focusedNetworkPhysics.ts`, `RelationshipCanvas.tsx`, `App.tsx`, `Inspector.tsx`):**
  - `Layered | Network` toggle in 2D HUD; independent per-mode viewports; shared `graphData`, depth/direction/language filters, selection, and focus history.
  - Left-inspector **Network layout** card (`Balanced`, `Directional`, `Spread out`, `Reset layout`) rendered strictly in `2D` + `network` submode + valid `focusNodeId`.
  - Critically damped (`kAnchor = 24.0`, `damping = exp(-9.8 * dt)`) Hooke/anchor/collision solver with pinned root drag, neighbor drag, blank-canvas pan, synchronous reduced-motion settle, and zero idle rAF ticks once `settled === true`.

---

## 4. Audit Rubric & Verification Summary

| Dimension | Status | Evidence |
| --- | --- | --- |
| Visual hierarchy | **Pass** | Multi-lane layered banks and centered root network distinguish focus, incoming, and outgoing roles. |
| Typography | **Pass** | Readable `0.85` entry framing and semantic glyph mode below `0.50` zoom; full preset labels without ellipsis. |
| Spacing and alignment | **Pass** | Zero overlapping cards/headers; `.meta-tags` wraps cleanly with zero horizontal scrollbar. |
| Theme and semantic color | **Pass** | Verified Dark (`Midnight Slate`) and Light (`Porcelain Indigo`) in screenshots `01..05`. |
| Responsive layout | **Pass** | Verified `1280x800` desktop and `<640px` narrow vertical grid unit + browser tests. |
| Interaction and continuity | **Pass** | Smooth root drag with continuous neighbor following, independent pan, deterministic `Reset layout`. |
| Accessibility | **Pass** | Radiogroup ARIA roles, keyboard navigation preserved, reduced-motion synchronous settle. |
| Content fidelity and states | **Pass** | All 73 nodes and 72 edges preserved across modes; omission badges and counts unchanged. |
| Performance and simplicity | **Pass** | Zero new runtime dependencies; demand-driven rAF stops completely on `simSettled`. |
| Verification | **Pass** | Unit tests, `./scripts/check.sh`, release build, and real-browser Playwright suites executed after final edit. |
