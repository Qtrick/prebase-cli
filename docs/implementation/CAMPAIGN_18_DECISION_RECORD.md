# Campaign 18 Decision Record — Graph Geometry, Reverse Spatial Transitions, Inspector Navigation & Three-Platform CI Recovery

**Baseline commit:** `cb8b8a6f63c004d6ddcc7460f0e7df62fbbffe69` (`main` on `Qtrick/prebase-cli`)
**Remote CI baseline:** Run `#67` (`48234073246`, Dec 9, 2026 UTC) — all 3 jobs failed (Windows, Ubuntu, macOS). Local `gh run list` was blocked by sandbox TLS trust (`x509: "api.github.com" certificate is not trusted`), so run #67 logs/steps from the verified baseline were used without bypassing TLS.

---

## 1. Three-Platform CI Recovery (Gate A)

1. **Windows (`crates/prebase-server/src/watcher.rs`, `tests/watcher_live_sync.rs`):**
   - *Cause:* `RecommendedWatcher` discarded `EventKind` (except `Access`) and forwarded raw `PathBuf`s. Creating `.DS_Store` / `scratch.tmp` on Windows `ReadDirectoryChangesW` emits parent-directory `Modify` / `Modify(Metadata)` events (including empty relative path `""` for the root directory), which fell through to `full_rescan_needed = true` and published unexpected `NetworkUpdated` revision 6.
   - *Fix:* Replaced raw `PathBuf` channel with typed `WatcherEvent` (`WatcherEventKind`: `Create`, `ModifyDataOrName`, `ModifyMetadata`, `Remove`, `Other`). Added `is_non_semantic_dir_or_metadata_event` to ignore `ModifyMetadata`, root-directory `""` notifications, and `ModifyDataOrName` on existing directories while preserving `Create`/`Remove` on subdirectories and all real file updates. Added a bounded 350ms quiescent settle window in `watcher_live_sync.rs` between Step 7a and Step 7b.
   - *Native Windows status:* **Pending / Blocked locally** (running on macOS `arm64`; native Windows execution required on CI runner).

2. **macOS (`scripts/verify_behavioral_regression_browser.py`):**
   - *Cause:* `page.mouse.move(..., steps=6)` over Playwright IPC frequently exceeded the 100ms dwell threshold on hosted runners (measured 95.4ms–95.5ms even locally), and prior hover state wasn't explicitly cleared before the sweep.
   - *Fix:* Explicitly clear hover outside the canvas (`(10, 10)`), execute a deterministic `<60ms` `PointerEvent` sweep with `performance.now()` timing assertion, and time the native `page.mouse.move` sweep so fast-sweep assertion only fires when actual host elapsed time `< 60ms`.

3. **Ubuntu (`frontend/src/components/ModelPicker.tsx`, `frontend/src/utils/motionPolicy.ts`, `scripts/verify_campaign17_unified_graph_and_model_picker_browser.py`):**
   - *Cause:* In narrow drill-in (`480x840`), one `Escape` exits drill-in back to the parent `.model-picker-popover` (which stays open), so the test's subsequent `.model-picker-trigger` click toggled the popover closed. Also `ModelPicker` read `isDocumentMotionEnabled()` once per render rather than subscribing live.
   - *Fix:* Added read-only `useDocumentMotionEnabled()` in `motionPolicy.ts` (combining `useSystemReducedMotion()` and a `MutationObserver` on `data-motion`), wired it into `ModelPicker.tsx` with cleanup of `focusTimerRef`, and updated the Campaign 17 browser test to assert first `Escape` closes drill-in while keeping parent open, second `Escape` closes parent, and reduced-motion `Escape` closes immediately.

---

## 2. Collision-Safe Shared 2D Geometry (Gates B/C)

- Created `frontend/src/graphs/relationship/relationshipGeometry.ts` as the single source of truth for Detailed card dimensions (`168x44` focus, `148x38` neighbor in `network`; `250x58` / `220x48` in `dense`), Compact radii (`22`/`12`/`10`), `RING_OUTLINE_PAD = 4`, `DETAILED_CLEARANCE_GAP = 14`, and deterministic AABB overlap resolution (`resolveRectangularOverlaps`, `measureMaxAabbOverlap`).
- Updated `focusedNetworkPhysics.ts` to:
  - Track `hasAreaAnchor` on `SimState` and include the area anchor as a pinned `area-anchor` collision body in both `computeTargetOffsets` and `stepFocusedNetworkSimulation`.
  - Compute initial ring/sector radii from `getReservedHalfExtents` + `DETAILED_CLEARANCE_GAP` and run `resolveRectangularOverlaps` on seed offsets so even a 1-member area (`docs` + `ROADMAP.md`) has zero overlap in Detailed mode while keeping exact identical node centers across `Compact | Detailed`.
  - Use rectangular AABB repulsion + bounded post-integration AABB projection in `stepFocusedNetworkSimulation` so springs never pull cards into overlap.
- Updated `RelationshipCanvas.tsx` `computeSimBounds` to include `hasAreaAnchor` and `getReservedHalfExtents`, and fixed singular `1 file · Area` label.

---

## 3. Viewport, Backing Store & Scheduler Stability (Gate D)

- Created `frontend/src/utils/canvasFrameMetrics.ts` (`measureCanvasFrameMetrics`, `syncCanvasBackingStore`, `subscribeDprChange`) supporting `devicePixelContentBoxSize` with `Math.round(css * dpr)` fallback, integer backing-store comparison, and `ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0)`.
- Fixed the root cause of 2D canvas resize distortion in `RelationshipCanvas.tsx`:
  - `ResizeObserver` previously failed to attach when `RelationshipCanvas` mounted in the hidden 2D layer with `focusKey === null` (`containerRef.current === null`). Added `hasActiveCanvas` to the `ResizeObserver` `useEffect` dependencies so it always attaches when the canvas mounts, and synchronously paints on resize so no 1-frame stretch occurs.
  - Replaced the stale `renderFrame()` closure in `requestAnimationFrame` with a stable `requestRender` (`renderFrameRef.current`), and preserved world center via `recenterViewportForResize` in both `network` and `dense` modes on pure resize.
- Updated `NetworkCanvas.tsx` to use `canvasFrameMetrics.ts` and always `requestRender()` on valid size changes even when `keepGraphCentered` is active.

---

## 4. Inspector & Reverse Spatial Transition (Gates E/F)

- Removed nested `inspectorCollapsed` / `isCollapsed` / `onToggleCollapse` / `#toggleInspector` from `App.tsx`, `Inspector.tsx`, `FolderInspector.tsx`, `CommitInspector.tsx`, and `ComparisonInspector.tsx`, keeping the outer `layoutPrefs.leftPaneOpen` sidebar toggle intact.
- Removed misleading selection-clearing `×` buttons from file, dependency edge, area, and folder inspector headers, and synchronized the `Overview` breadcrumb and `V` shortcut in 2D mode.
- Added the far-right `Exit 2D relationships` (`Return to 3D overview`) `X` button in `RelationshipCanvas.tsx` (HUD right group and empty/missing focus states) wired to `handleExit2DTo3DOverview` in `App.tsx`, which captures the live 2D painted frame (`captureFrameRef`), atomically clears all ephemeral graph selections/focus/history, switches to 3D, and runs a 420ms cubic ease-out `2d-to-3d` reverse morph into the unselected 3D overview (`captureOverviewRef`) — or commits immediately when reduced motion is active.

---

## 5. UI Quality Audit (`prebase-ui-audit`)

- **Fresh Research:**
  1. *Linear UI Refresh (2026-03-12)* — dimmer, calmer sidebar hierarchy with reduced redundant chrome and predictable action placement.
  2. *React Flow / XYFlow (2026-07-06 & 2026-11-16)* — separation of viewport transform from node layout, explicit controls placement, and cancellation of interrupted viewport animations.
  3. *FigJam / Figma Pan & Zoom* — uniform 1:1 canvas scaling independent of side panel resizing.
  4. *Zed / Raycast* — single unambiguous exit/focus dismissal without nested collapse traps.
- **Before/After Evidence:**
  - Baseline: `test-results/campaign18-baseline/01-app-detailed-baseline.png`, `02-collapsed-empty-inspector-baseline.png`, `03-stale-overview-with-2d-graph-baseline.png`.
  - After: `test-results/campaign18-browser/01-docs-detailed-no-overlap.png`, `02-left-closed-no-distortion.png`, `03-returned-3d-overview-dark.png`, `04-returned-3d-overview-light.png`.
- **Rubric:** Hierarchy (Pass), Typography (Pass), Spacing/Alignment (Pass), Theme/Contrast (Pass — Midnight Slate & Porcelain Indigo verified), Responsive Layout (Pass), Interaction/Continuity (Pass), Accessibility (Pass), Content Fidelity (Pass), Performance/Simplicity (Pass), Evidence (Pass).
