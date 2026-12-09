# Campaign 17 Decision Record — Unified Adaptive 2D Graph, Spatial Drill-Down, Model Picker & Three-Platform CI Recovery

**Date:** 2026-12-08  
**Baseline Commit:** `0825d2c0e1e94c43069ea5a4d92180df010c6bc6` (`main`, Run #66 `48130381559`)  
**Scope:** Windows `revision_compare_tests` recovery + unconditional raw `parse_ls_tree_output` regression, macOS/Ubuntu `verify_campaign12_motion_browser.py` reload persistence fix, unified 2D graph (`Compact | Detailed`, automatic `network | dense` arrangement with hysteresis, real area focus), 3D-to-2D spatial drill-down morph, direct `ModelPicker` selection (`Medium` default when supported, no visible `Automatic` effort, animated presence), and mandatory `prebase-ui-audit`.

---

## 1. Live GitHub Actions & CI Recovery Audit (Gate A)

- **Remote:** `https://github.com/Qtrick/prebase-cli.git` (`main` at `0825d2c0e1e94c43069ea5a4d92180df010c6bc6`).
- **Live `gh` CLI check:** `gh run list --repo Qtrick/prebase-cli --limit 10` failed in this sandbox with `tls: failed to verify certificate: x509: "api.github.com" certificate is not trusted`. Reconciled against exact Run #66 (`48130381559`) logs supplied in campaign brief.
- **Historical Run #66 Failures & Root Causes:**
  1. **Windows (`147704655076`, `Run Workspace Tests`):** `test_list_tree_entries_classification_whitespace_and_read_blobs_batch` in `crates/prebase-git/tests/revision_compare_tests.rs:178-186` failed because Git for Windows rejects `git update-index --add --cacheinfo 100644,<oid>,has\ttab.txt` (`Invalid path 'has\ttab.txt'`).
     - **Fix:** Gated only the `has\ttab.txt` `update-index` creation with `#[cfg(not(windows))]` while keeping all regular, spaced, symlink, gitlink, and batch-read assertions active on Windows, and added an unconditional cross-platform `test_parse_ls_tree_output_filters_unsafe_and_malformed_records` directly exercising `parse_ls_tree_output` against raw NUL-delimited bytes (`\t`, `\x07`, missing TAB, `../`, `a//b.txt`, `/abs.txt`, `\win_abs.txt`, invalid UTF-8, `040000 tree`, invalid OID).
     - **Native Windows Status:** Cross-platform Rust parser tests verified on macOS (`7/7` in `revision_compare_tests`); native `windows-latest` execution remains pending remote CI push (strict no-commit governance).
  2. **macOS (`147704655618`) & Ubuntu (`147704655670`, `verify_campaign12_motion_browser.py:302`):** Reproduced locally before edits: `localStorage.getItem('prebase_workspace_preferences_v1')` persisted `disableTransitionalAnimations: true` across `page.reload()`, **but** `RelationshipCanvas.tsx:159` called `useMotionPolicy(false)` on mount, overwriting `document.documentElement.dataset.motion = 'enabled'`.
     - **Fix:** Replaced `useMotionPolicy(false)` in `RelationshipCanvas.tsx` with read-only `useSystemReducedMotion()`, made `updateWorkspacePreferences` in `App.tsx` pure outside React state updaters (via `workspacePreferencesRef`), fixed `onDismissNavigationTips` to use functional patching, and updated `SettingsPage.tsx` copy to include 3D/2D graph transitions and menus.
- **CI Registration (`.github/workflows/ci.yml`):** Registered `scripts/verify_campaign17_unified_graph_and_model_picker_browser.py` in both Unix/macOS and Windows jobs with `$LASTEXITCODE` propagation.

---

## 2. Research-Led UI Audit & Baseline Comparison (Gate B)

- **Skill Invocation:** Executed `.agents/skills/prebase-ui-audit/SKILL.md` and `.agents/rules/ui-quality-gate.md` directly before implementation, after visual fixes, and at final integration.
- **Research Sources (Accessed 2026-12-08):**
  1. **Heer & Robertson — Animated Transitions in Statistical Data Graphics** (`vis.stanford.edu/papers/animated-transitions.html`): Identity-preserving interpolation and early fade of unmatched context. **Adopted:** Matched-ID Canvas morph (`SpatialSourceFrame` -> `buildSpatialMorphPlan`) keeping focus mark opaque.
  2. **React Flow 12** (`xyflow.com/blog/react-flow-12-release`, `reactflow.dev/learn/customization/custom-nodes`): Separating node identity/position from node rendering. **Adopted:** `Compact | Detailed` presentation toggle at invariant `(x, y)` world centers. **Rejected:** DOM node renderer.
  3. **Obsidian Local Graph** (`obsidian.md/help/Plugins/Graph+view`, `obsidian.md/changelog/2020-08-10-desktop-v0.8.3/`): Ego-centric local neighborhood with presets. **Adopted:** Unified local 2D entry on node/area selection with left-inspector presets.
  4. **tldraw Camera & Zoom Architecture** (`tldraw.dev`): Dual screen/page coordinate mapping and smooth camera transitions. **Adopted:** Consistent stage CSS pixel mapping across 3D and 2D canvases during morph.
  5. **Radix Dropdown Menu & Animation Guide** (`radix-ui.com/primitives/docs/components/dropdown-menu`, `radix-ui.com/primitives/docs/guides/animation`) & **WAI-ARIA Menu Button** (`w3.org/WAI/ARIA/apg/patterns/menu-button/`): Presence lifecycle (`entering`/`open`/`closing`), side-aware transform origins, and `inert` retirement. **Adopted:** `usePresence` + sibling split row (`main-btn` + `chevron-btn`) without nested buttons. **Rejected:** Adding `@radix-ui` dependency.
  6. **Linear Design Refresh** (`linear.app/now/behind-the-latest-design-refresh`), **Zed Editor** (`zed.dev`), **Gemini API Thinking** (`ai.google.dev/gemini-api/docs/thinking`): Direct model selection with concrete thinking levels (`MEDIUM` balanced default).
- **Baseline (`test-results/campaign17-baseline/01..07`) vs Final (`test-results/campaign17-browser/01..07`):**
  - Baseline exposed `Layered | Network` toggle in 2D HUD, required manual mode switching, and clicking a model row opened a submenu containing `Automatic` effort instead of committing directly.
  - Visual inspection of first Campaign 17 build caught card overlap in `Detailed` `Balanced` network mode (`184/2 + 156/2 > 150px`) and floating edge gaps in `Compact` `Dense` mode; fixed by increasing `Balanced`/`Directional` ring spacing (`196px`/`204px`, `NET_CARD_FOCUS_W=168`, `NET_CARD_NEIGHBOR_W=148`) and intersecting circle boundaries in compact dense mode.

---

## 3. Architecture Decisions (Gates C–E)

- **Unified 2D Focus & Area Graph (`relationshipTypes.ts`, `deriveRelationshipGraph.ts`, `relationshipLayout.ts`, `focusedNetworkPhysics.ts`):**
  - `RelationshipFocus = { kind: 'file'; nodeId: string } | { kind: 'area'; areaId: string } | null`.
  - `deriveAreaRelationshipGraph` validates `areaId` against `repoStructure.areaMap`, prioritizes real member files (`role: 'area-member'`), reserves 1 render slot for the visual area anchor (`__area_focus__:${area.id}`), and draws subtle dashed `Contains` guides without inventing synthetic `DependencyEdge`s.
  - `selectEffectiveArrangement` chooses `'network' | 'dense'` from neighborhood counts/caps/viewport capacity with hysteresis (`dense` entry: `isCapped || directCount > 40 || totalVisible > 50 || (tightViewport && totalVisible > 28 && directCount >= 25)`; exit: `!isCapped && directCount <= 28 && totalVisible <= 36`), completely independent of `nodeAppearance` (`'compact' | 'detailed'`).
- **3D-to-2D Spatial Drill-Down (`spatialTransition.ts`, `NetworkCanvas.tsx`, `App.tsx`):**
  - Primary 3D click captures `SpatialSourceFrame` from the last completed painted frame and emits `SpatialActivationIntent` (`Alt+Click` or comparison overlay preserves 3D inspection).
  - Generation-guarded 420ms ease-out Canvas morph (`spatial-morph-canvas`) interpolates matched IDs from 3D screen coordinates to deterministic 2D target screen coordinates; reduced motion performs an atomic `0ms` switch.
- **Direct Model Selection & Animated Menus (`modelSelection.ts`, `ModelPicker.tsx`, `App.css`):**
  - `getDefaultExplicitEffortForModel` selects `'medium'` when supported, falling back to verified `default_effort` or conservative order (`low -> minimal -> high -> xhigh`), and `'automatic'` only for `wire_mode === 'none'`.
  - `getSupportedEffortsForModel` filters out `'automatic'` and deduplicates; `Automatic` is removed from all visible Thinking Effort submenus/drill-ins while `Automatic` (`Task-aware routing`) remains at the top of `MODEL`.

---

## 4. Audit Rubric & Specialist Ledger

| Dimension | Status | Evidence |
| --- | --- | --- |
| Visual hierarchy | **Pass** | Verified in `01..07` screenshots; `Compact | Detailed` and `Dense layout` hint clear, no `Layered | Network` clutter. |
| Typography & readability | **Pass** | Zero card overlap after `Balanced` ring fix (`02`, `05`); `zoom >= 0.72` in 72-dep `Dense layout` (`03`, `04`). |
| Spacing & alignment | **Pass** | 38px+ card clearance in `Detailed` network; `.meta-tags` wraps cleanly; `ModelPicker` anchored above composer. |
| Theme & contrast | **Pass** | Verified Dark (`Midnight Slate`) and Light (`Porcelain Indigo`) in `02` and `05`. |
| Responsive layout | **Pass** | Verified `1440x900`, `1280x800`, `1260x840`, and `480x840` narrow drill-in (`07`). |
| Interaction & continuity | **Pass** | 3D-to-2D morph frames recorded (`__prebaseSpatialTransitionDebug.frames.length >= 2`); `Alt+Click` stays in 3D; camera restored on 3D return. |
| Accessibility | **Pass** | `inert` + `aria-hidden` on closing menus & inactive canvas layers; `handleMenuKeyDown` skips `[inert]`; sibling buttons without nesting. |
| Content fidelity & states | **Pass** | Area focus uses real `RepositoryArea.nodeIds` and `DependencyEdge`s; no synthetic dependency edges. |
| Performance & simplicity | **Pass** | Zero new runtime dependencies; idle rAF stops on `simSettled`; bundle `384.30 kB` (`index.js`). |
| Verification | **Pass (macOS)** | Unit, Rust workspace, Clippy, fmt, smoke, and Playwright browser suites executed after final edits; native Windows runtime pending CI. |

- **Specialists:** `test-writer` (added 12 unit tests across `campaign17UnifiedGraphAndModel.test.ts` and `modelSelection.test.ts`), `code-reviewer-editor` (patched test type mismatches and `[inert]` keyboard filter in `ModelPicker.tsx`), `security-reviewer` (verified Git path safety, area membership, CSP, disabled model policy, and localStorage scope).
