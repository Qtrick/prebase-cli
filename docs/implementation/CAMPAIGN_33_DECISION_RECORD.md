# Campaign 33 Decision Record — Continuity-Preserving Area-Collection Rearrangement, Apache-2.0 License Migration, and macOS CI Recovery

- **Branch & Baseline Commit**: `main` at `f8c0632e8a32697a9f37fd274034bcc59c53b8cf` (`fix(graph,ui,ci): unify graph identity, precise interactions, and recover history verification`)
- **Live CI Baseline**: Workflow `#82` (`https://github.com/Qtrick/prebase-cli/actions/runs/51395069078`, push on `f8c0632`)

---

## 1. Gate A — Live CI #82 Audit, Root Cause, & 3D Camera Settlement Recovery

| Platform Job | Remote Job ID (`#82`) | Baseline Result | Verified Local Status (After Fix) |
|---|---|---|---|
| `Continuous Integration / Test & Lint (macos-latest)` | `158812805501` | Failed (`scripts/verify_orb_browser.py:523`) | Passed **10 / 10** consecutive local runs (`verify_orb_browser.py`) |
| `Continuous Integration / Test & Lint (ubuntu-latest)` | `158812808371` | Passed at baseline | Not runnable locally on macOS arm64; must be verified on remote CI after manual push |
| `Continuous Integration / Test & Lint (windows-latest)` | `158812809537` | Passed at baseline | Not runnable locally on macOS arm64; must be verified on remote CI after manual push |

### Root Cause Confirmed
1. **Arbitrary post-drag sleep vs rotational inertia & slowed RAF**: In `NetworkCanvas.tsx`, `stepRotationalInertia` (`friction = 0.88`, `epsilon = 0.015`, clamped launch velocity `2.2`) can coast longer than `0.8s` under slowed macOS runner RAF scheduling (`deltaMs` clamped to `32ms`). Baseline `scripts/verify_orb_browser.py` slept blindly (`time.sleep(0.8)`) after Item 10's drag and then clicked a node using a non-atomic snapshot, failing at line 523 (`AssertionError: Camera yaw unchanged on click`).
2. **Stale `isGestureHeld` metadata in `getFrameSnapshot()` (Discovered & Fixed During Campaign 33)**: During Step 9 Shift+Drag panning when `hideGroupLabelsOnMovement` was `false`, `cleanUpPointerGesture` cleared `isGraphGestureHeldRef.current = false` without requesting a new render, leaving `frameSnapshotMetaRef.current.isGestureHeld = true` on `getFrameSnapshot()` even though `isCameraSettled` was `true`. Overriding `isGestureHeld: isGraphGestureHeldRef.current` inside `getFrameSnapshot()` eliminated the mismatch between frame-snapshot telemetry and live gesture state.
3. **Orb script flow & Playwright inertia spacing**: After clicking a frontmost node in Item 11 triggers spatial drill-down to 2D Relationships (`onDrillDownIntent`), Step 11b explicitly returns to `3D Overview`, uses frame-spaced flick movement (`dt > 0`) so inertia triggers reliably, and Alt-clicks during active coasting (`document` bubble listener after React delegation) to verify synchronous inertia cancellation with zero post-interruption camera drift.

### Repairs Applied
- `frontend/src/graphs/network/render/networkRenderMath.ts`: Added sign-invariant `areQuaternionsEquivalent` (`q` vs `-q`, zero-length guard) and `areCamerasEquivalent` (+ 2 unit tests in `networkUIMotionRegression.test.ts`).
- `frontend/src/graphs/network/NetworkCanvas.tsx`: Added live `committedCamera`, `isCameraAnimating`, `isCameraSettled`, and live `isGestureHeld` override on `getFrameSnapshot()`.
- `scripts/browser_test_helpers.py`: Added `cameras_equivalent_3d` and two-frame settled verification helper `wait_for_3d_camera_settled` (re-polling cleanly instead of single-frame fallback).
- `scripts/verify_orb_browser.py` & `scripts/verify_unrestricted_rotation_and_zoom_browser.py`: Replaced blind sleeps with `wait_for_3d_camera_settled`, added Step 11b click-during-inertia verification, and added sanitized failure screenshots + diagnostics JSON in `test-results/failure-artifacts/`.

---

## 2. Gate B — Research Ledger & Baseline UI Audit

### External Research & Transfer Decisions (6 Primary Sources across Products & Research)
1. **yFiles Incremental Layout** (`https://docs.yfiles.com/yfileshtml/dguide/layout-incremental_layout/`, accessed 2026-12-23) — *Finding*: Preserving placement continuity preserves users' mental map across related layouts. *Transfer*: Keep shared collections continuously trackable by canonical identity without importing proprietary layout code.
2. **Heer & Robertson (2007), "Animated Transitions in Statistical Data Graphics"** (`https://idl.uw.edu/papers/animated-transitions`, accessed 2026-12-23) — *Finding*: Staged trajectories separating exit, movement, and entry reduce change blindness compared to simultaneous cut/crossfade. *Transfer*: Dedicated staged ramp (exit -> shared move -> enter) in CSS pixels; avoided multi-phase delays >550ms that feel sluggish.
3. **D3 Data Joins (`d3-selection`)** (`https://d3js.org/d3-selection/joining`, accessed 2026-12-23) — *Finding*: Keyed enter/update/exit joining by immutable identity prevents index-based mark swapping. *Transfer*: Implemented keyed `hub:<areaId>`, file ID, and `(kind, id)` edge tracks in pure TypeScript with zero extra dependency.
4. **Cytoscape.js Documentation** (`https://js.cytoscape.org/`, accessed 2026-12-23) — *Finding*: Clear separation of logical model, element animation tracks, and interactive viewport camera prevents dual camera authority. *Transfer*: Ephemeral `PresentedAreaScene` for visuals alongside single `viewportRef` authority.
5. **Graphify (`Graphify-Labs/graphify`)** (`https://github.com/Graphify-Labs/graphify`, accessed 2026-12-23) — *Finding*: Codebase AST/community visualization highlights folder/module neighborhood structure; disambiguated from unrelated tools sharing the name. *Transfer*: Kept PreBase's existing Tree-sitter + Area Hub styling rather than adding external HTML exporters.
6. **Linear UI Redesign / Figma UI3 / Vercel Geist / Raycast Manual / WCAG 2.2 SC 2.3.3** (`https://linear.app/blog/how-we-redesigned-the-linear-ui`, `https://help.figma.com/hc/en-us/articles/23954856027159-Navigating-UI3-Figma-s-new-UI`, `https://vercel.com/geist`, accessed 2026-12-23) — *Finding*: Purposeful cubic motion without overshoot, immediate inspector selection response, subtle hairline hierarchy, and `prefers-reduced-motion` instant settlement. *Rejected*: Elastic bounce, canvas blur/crossfade filters, and extra HUD badges.

### Baseline Observations (`target/release/prebase` on `f8c0632`, `test-results/campaign33-baseline/`)
- Baseline captures (`01-baseline-all-areas-compact-dark-1440.png` through `06-baseline-returned-overview-dark-1440.png`, `baseline-metrics.json`) showed instant layout swaps when switching `frontend/src/app` -> `frontend/src/graphs`, transient `[0, 0, 0, 0]` empty area frames during transition, and a misleading area-map context caption (`29 areas · 196 files` / `29 areas · 195 files`) mixing total repo area count with focused-scope file counts.

---

## 3. Gate C & D — Keyed Area-Collection Rearrangement Architecture

- **Authoritative Helper (`frontend/src/graphs/relationship/areaFocusTransition.ts`)**:
  - Builds CSS-pixel `PresentedAreaScene` snapshots directly from settled `Normal2DOverviewModel` and `Comparison2DLayout` targets (`minHubScreenRadius = 11`, `minDotScreenRadius = 3.5` matching dense Detailed footprint guards in `verify_campaign28`).
  - Canonical keys: hubs by `hub:<areaId>`, Detailed files by canonical `id`, and edges by `${kind}:${id}` (opposite directions kept distinct).
  - **Mark classes (`markTracks`)**:
    - `shared`: interpolates `sx, sy` and footprint (`moveT`: `[0.05..0.92]` easeInOutCubic), restores any partial exit alpha (`restoreAlphaT`), remains immediately pickable (or `alpha >= 0.5`).
    - `exiting`: frozen strictly at last actually painted CSS coordinates & shape (`phase = 'exiting'`), `pickable: false`, monotonic fade out (`exitAlphaT`: `[0..0.62]`).
    - `entering`: frozen at target CSS coordinates & shape, monotonic fade in (`enterAlphaT`: `[0.25..1.0]`), `pickable` gated at `PICKABLE_ENTERING_ALPHA_THRESHOLD = 0.5`.
  - **Edge classes (`EdgeTransitionClass`, all 9 source/target pairs handled explicitly)**:
    - `shared`: re-attaches both endpoints to live painted mark boundaries (`intersectShapeBoundary`) along curved quadratic Bézier control offsets (`min 7px` CSS arrowhead guard via `MIN_ARROW_LENGTH_CSS_PX`).
    - `retract_to_source`, `retract_to_target`, `retract_both_exiting`: retracts monotonically (`retractT`: `[0..0.55]`) toward the surviving glyph boundary via exact quadratic Bézier de Casteljau trimming (`trimQuadraticBezierSubArc`), preserving tangent arrowheads until `< 7px`; never pickable once removed.
    - `extend_from_source`, `extend_from_target`, `extend_both_entering`: grows smoothly (`extendT`: `[0.25..1.0]`) from surviving source/target toward destination.
    - `fade_out_stationary`, `fade_tracking`: fades out stationary or tracks moving shared endpoints when an inter-area edge leaves scope (`alpha` ramps cleanly to 0; non-pickable).
  - **Timing & Single-Camera Policy (`GRAPH_MOTION_TIMINGS.areaRearrangeMs = 520` in `motionPolicy.ts`)**:
    - Transition starts from `lastPaintedSceneRef.current` (never a memoized prior target), reprojects live `viewportRef` pan/zoom without a competing camera, rebases smoothly on rapid `A -> B -> C` or `A -> B -> A` clicks, cancels on repository revision change (`revisionKey`), clears stale per-revision `viewportByScopeRef` / label placement caches, preserves Campaign 31's immediate all-mark fit flight on appearance-only `Compact <-> Detailed` toggles, and honors `prefers-reduced-motion`, hidden tabs (`visibilitychange`), and component unmount.
- **Comparison 2D Parity (`Comparison2DCanvas.tsx` + `HistoryEmbeddedNetworkGraph.tsx`)**:
  - Wired shared `areaFocusTransition.ts` helper on focused-area switches across comparison layouts, preserving diff colors/status styles, `revisionKey={pairKey}` invalidation on commit/branch switches, lazy debug projection, and `__prebaseHistoryCompare2DDebug.getPresentedFrame()`.
- **App Navigation & Scope Copy (`App.tsx`, `Normal2DOverview.tsx`)**:
  - Unified `selectAreaInActiveView` and `handleSwitchNetworkMode` so Inspector (`Back to all areas`, Area pills), FolderInspector, and SearchBox area picks update `areaMapFocusedAreaId` coherently without trapping local X or switching to 3D.
  - Updated Area map context caption to truthful `${overview.hubs.length} of ${overview.totalAreaCount} areas · ${overview.eligibleFileCount} files in scope`.
  - Fixed Detailed vs Overview `individual + aggregate` ledger reporting in `Normal2DOverview.tsx` (`targetVisibleEdges.filter(kind === 'file' / 'area_aggregate').length`).

---

## 4. Visual Evidence, Geometry Metrics, UI Audit Rubric & Reviews

### Observed Intermediate & Settled Browser Evidence
- **Real Repository (`frontend/src/app` -> `frontend/src/graphs` -> `frontend/src/app`)**:
  - `test-results/campaign33-browser/07-real-repo-app-before.png`: Focused `frontend/src/app` (`9 of 29 areas · 196 files in scope`).
  - `test-results/campaign33-browser/08-real-repo-app-to-graphs-midpoint.png`: Mid-flight transition (`8 of 29 areas · 195 files in scope`); exiting `src` fading stationary in place on the left while shared collections (`components`, `graphs`, `app`, `inspector`, `utils`, `transport`, `search`, `types`) glide smoothly across the canvas with arrowheads trimmed cleanly outside glyph boundaries.
  - `test-results/campaign33-browser/09-real-repo-graphs-after.png` & `10-real-repo-app-returned.png`: Settled `frontend/src/graphs` and round-trip back to `frontend/src/app` (`32–33` and `32` animated frames recorded across 5 verification runs; dense Detailed `frame_dt_p50`: `16.55–16.75ms`).
- **Deterministic Fixture & Comparison (`test-results/campaign33-browser/01..06*.png`)**:
  - Verified stationary exit (`<= 0.75px`), stationary entry (`<= 0.75px`), non-pickable exiting ghosts, `alpha >= 0.5` entering pick gate, boundary attachment (`<= 1.5px`), `dense` 52-node Detailed dark `1440x900` (`04-fixture-detailed-beta-dense-dark-1440.png`) and light `1080x760` (`05-fixture-detailed-beta-light-1080.png`), `A -> B -> C` & `A -> B -> A` interruption, reduced motion immediate settlement, live revision ghost clearing, comparison 2D focus continuity (`06-comparison-2d-area-focus.png`), and RAF quiescence (`0` idle draws after settlement).

### UI Quality Gate Rubric (`.agents/skills/prebase-ui-audit/SKILL.md`)

| Dimension | Rating | Concrete Observed Evidence |
|---|---|---|
| Visual hierarchy & calm density | Pass | Focus ring tracks selected collection immediately; no HUD badges added; exiting edges clear early |
| Typography & captions | Pass | Captions report exact scoped counts (`9 of 29 areas · 196 files in scope`); fitTextMiddle avoids label clipping |
| Spacing & overlap prevention | Pass | Screen-space label & satellite collision checks pass across dark/light `1440x900` and `1080x760` (`verify_campaign28`, `verify_campaign33`) |
| Contrast & theme parity | Pass | Inspected `04` dark `1440x900`, `05` light `1080x760`, `06` comparison dark, `08`/`09` real repo dark |
| Responsive layout | Pass | Verified `1440x900` wide and `1080x760` narrow viewports (`05`, `C30`, `C32`, `verify_behavioral_regression_browser.py` `1024..1920`) |
| Interaction & motion continuity | Pass | Continuous shared glide, stationary exit/entry, midpoint picking/hover cursor gating, synchronous interruptibility (`C33` + `Orb` 11b) |
| Accessibility & reduced motion | Pass | `isDocumentMotionEnabled()` / `prefers-reduced-motion` settles in 0 animating frames (`verify_campaign33` Case 8); keyboard & roving navigation preserved |
| Data fidelity & edge states | Pass | Truthful `individual + aggregate === edges.length` ledger, zero cross-revision ghost leakage (`verify_campaign28`, `verify_campaign33`) |
| Performance & quiescence | Pass | `frame_dt_p50 ~16.7ms` on dense Detailed fixture; zero idle RAFs (`verify_campaign22`, `verify_campaign33`) |
| Real screenshot & diff evidence | Pass | Baseline `01..06` and final `01..10` inspected directly via image viewer alongside `metrics.json` |

### Independent Specialist Review Outcomes & Fixes Applied
1. **Security & License Reviewer** (`f36b9e36-d94c-4ed7-8edb-70c40ef64034`): Verified Apache-2.0 text, Cargo/npm metadata, archive packaging, CSP/XSS safety, and sanitized failure logs; flagged a critical Python `IndentationError` in `verify_orb_browser.py` and minor log-handle/credential-masking hygiene items — **all fixed and verified**.
2. **Code Reviewer** (`1bca8c20-8923-4209-b7ac-883d5d0d8be8`): Flagged mid-transition non-scope prop drops at `rawP >= 1` (`Normal2DOverview.tsx`, `Comparison2DCanvas.tsx`), missing `visibilitychange` + hidden-tab hover guard in `Normal2DOverview.tsx`, stale `viewportByScopeRef` across live revisions, exiting hub label placement pops, live-zoom shape floor, eager unused `projectComparisonPaint` per frame + `zoomIn/OutTrigger` remount guards in `Comparison2DCanvas.tsx`, and one-shot fallback in `wait_for_3d_camera_settled` — **all fixed and verified**.

---

## 5. Gate E — Apache License 2.0 Migration & Provenance Ledger

- **Canonical Source**: Retrieved official plain-text Apache License 2.0 template including complete Appendix from `https://www.apache.org/licenses/LICENSE-2.0.txt` (202 lines, LF line endings via `.gitattributes`, SHA-256 `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`).
- **Repository Changes**:
  - Created root `LICENSE` (exact official canonical text) and deleted dual `LICENSE-MIT` and incomplete `LICENSE-APACHE`.
  - Updated `Cargo.toml` (`license = "Apache-2.0"` — inherited by all 6 workspace crates, verified via `cargo metadata --no-deps --format-version 1`).
  - Updated `frontend/package.json` & `frontend/package-lock.json` root package metadata (`"license": "Apache-2.0"`, zero dependency or version churn).
  - Updated `README.md` license badge & section and `NOTICE.md` (`Copyright 2026 PreBase`; clarified Apache-2.0 exclusive license for current distributions while preserving all 7 upstream dependency attributions).
  - Annotated historical records (`docs/implementation/MVP_FINAL_REPORT.md:25` and `:124`) as superseded without rewriting git history; prior MIT grants on earlier commits remain in history.
  - Updated `scripts/package.sh` and `.github/workflows/release.yml` (Unix `tar.gz` + Windows `zip`) to stage and verify exact sorted member list (`LICENSE`, `NOTICE.md`, `prebase`/`prebase.exe`) and verify `verify_license_compliance.py` offline.
  - Added offline validator `scripts/verify_license_compliance.py` and registered both it and `verify_campaign33_area_rearrangement_and_motion_browser.py` in Unix and Windows CI matrices (`.github/workflows/ci.yml`).
- **Packaging Proof**: Extracted generated `dist/prebase-v0.1.0-darwin-arm64.tar.gz`, verified exact entries (`LICENSE`, `NOTICE.md`, `prebase` mode `0755`), ran `--version` (`prebase 0.1.0`) and `scripts/smoke_test_release_binary.py` cleanly against the unpacked binary, then removed temporary staging/dist directories.

---

## 6. Verification Command Matrix (macOS arm64 Local Hardware)

| Check / Suite | Command | Runs / Result |
|---|---|---|
| Static, TS, 84 Vitest files (`960/960`), Cargo fmt/clippy/tests | `./scripts/check.sh` | Passed (exit `0`) |
| Production build (Frontend + Rust release) | `./scripts/build.sh` | Passed (exit `0`) |
| Apache-2.0 offline compliance | `python3 scripts/verify_license_compliance.py` | Passed (exit `0`, SHA-256 verified) |
| Packaging tarball & unpacked binary smoke | `./scripts/package.sh` + tar extract + `smoke_test_release_binary.py` | Passed (exit `0`) |
| Smoke, dev workflow, install, resource efficiency | `smoke_test_release_binary.py`, `verify_dev_workflow.py` (15/15), `verify_installation_workflows.py`, `verify_campaign22_resource_efficiency.py` | Passed (exit `0`) |
| 3D Orb CI recovery stress | `python3 scripts/verify_orb_browser.py` | **10 / 10** consecutive passes (exit `0`) |
| Campaign 33 area rearrangement stress | `python3 scripts/verify_campaign33_area_rearrangement_and_motion_browser.py` | **5 / 5** consecutive passes (exit `0`, `p50 ~16.7ms`) |
| Campaign 30 / 31 / 32 stress | `verify_campaign30...`, `verify_campaign31...`, `verify_campaign32...` | **3 / 3** each (exit `0`) |
| Remaining browser & regression suites | `verify_area_exploration`, `verify_area_labels`, `verify_campaign12`, `16`, `18`, `19`, `23`, `25`, `26b`, `28`, `29`, `29_transitions`, `unrestricted_rotation_and_zoom`, `behavioral_regression` | All Passed (exit `0`) |

### Platform Limitations & Manual Remote CI Verification
- Ubuntu (`ubuntu-latest`) and Windows (`windows-latest`) runners cannot be executed directly on this macOS arm64 host; Windows PowerShell zip packaging and CI matrix commands were reviewed statically only.
- **No unauthorized git mutations performed**: working tree remains uncommitted and unstaged. After manually reviewing, committing, and pushing, verify all 3 CI matrix platforms and release workflow on GitHub Actions (`gh run list --repo Qtrick/prebase-cli --limit 10` / `gh run view <run_id>`).
