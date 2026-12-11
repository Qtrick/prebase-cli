# Campaign 19 Decision Record — Product Design Maturation, Workspace Craft, Visual Consistency & Three-Platform CI Recovery

**Baseline commit:** `e47b80b36f5e9de04688bde983dcc85a49e52590` (`main` on `Qtrick/prebase-cli`)
**Remote CI baseline:** Run `#68` (`48482610647`, Dec 10, 2026 UTC) — `windows-latest` **PASSED** (7m); `macos-latest` (`148933648795`) & `ubuntu-latest` (`148933648826`) failed at Step 24 (`scripts/verify_orb_browser.py:639`, `button[aria-label='Collapse inspector']`).

---

## 1. Gate A — CI Recovery & Legacy Selector Reconciliation

- **`scripts/verify_orb_browser.py` (Step 16):** Migrated from removed nested `button[aria-label='Collapse inspector']` / `.inspector-panel.collapsed` / `.inspector-reopen-btn` to the actual outer left sidebar controls (`Collapse repository inspector` and `Show repository inspector`), verifying `.left-inspector-slot` collapses to `0px`, graph width expands, and inspector content restores on reopen.
- **`scripts/verify_workspace_chrome_geometry.py` (State E):** Converted optional `if collapse_btn.is_visible()` on `Collapse inspector` into mandatory outer left sidebar collapse/reopen geometry assertions.
- **`scripts/capture_workspace_chrome_gallery.py`:** Migrated to outer sidebar collapse/reopen with explicit `slot_w == 0` assertion before capturing `chrome_03_inspector_collapsed.png`.
- **`frontend/src/app/App.css` & `networkOcclusionAndWorkspacePolish.test.tsx`:** Removed dead `.inspector-panel.collapsed` and `.inspector-reopen-btn` CSS rules and updated Section 5 test to verify obsolete nested collapse CSS is absent while `.left-pane-collapse-btn` and `.bottom-utility-btn` remain present.

---

## 2. Gate D — 2D HUD Gap, Safe Viewport Framing & Badge Semantics

- **HUD placement (`RelationshipCanvas.css`):** Changed `.relationship-hud` `top: 72px` to `top: var(--space-12, 12px)` (`12px` below `.workspace-chrome`), aligned `left/right: var(--space-16, 16px)` (`12px` at `<=720px`), and standardized `.hud-btn`, `.hud-icon-btn`, `.hud-segmented-group`, `.hud-info-badge`, and `.hud-omission-badge` to `height: var(--control-h-md, 30px)`.
- **Badge semantics (`RelationshipCanvas.tsx`, `RelationshipCanvas.css`):** Separated `Dense layout` into a neutral `.hud-info-badge` (`var(--bg-surface)`, `var(--text-secondary)`), keeping amber `.hud-omission-badge` strictly for actual graph omissions.
- **Safe viewport framing (`relationshipViewport.ts`, `RelationshipCanvas.tsx`, `spatialTransition.ts`):** Added `HUD_SAFE_TOP_INSET = 48` and optional `topInset` parameter to `fitViewportToBounds` and `frameFocusReadable` so initial entry and explicit Fit frame dense headers and top nodes below the HUD.

---

## 3. Gates E–G — Design System Tokens & Surface Polish

- Added `--space-2..32`, `--control-h-sm/md/lg`, and `--font-xs/sm/base/md/lg` tokens to `:root` in `frontend/src/app/App.css`.
- Refined `.stat-card`, `.stat-label`, `.stat-value` (`tabular-nums`), `.overview-metric-label` (`10.5px` for improved legibility), and `.live-watcher-badge` (restrained subtle border/surface) across Midnight Slate (dark) and Porcelain Indigo (light).

---

## 4. UI Quality Audit (`prebase-ui-audit`)

- **Fresh Research:**
  1. *Linear UI Refresh (2026-03-12)* — calm hierarchy, subordinated inactive controls, deliberate vertical padding.
  2. *Figma UI3 Redesign & Reversals* — canvas-primary workspace, predictable docked panels over floating panel friction.
  3. *The New Raycast (2026-05-14)* — dense developer utility ergonomics, tactile layered borders, keyboard-first affordances.
  4. *Adobe Spectrum & Atlassian Spacing / Vercel Geist / IBM Carbon / Apple HIG / WCAG 2.2* — 4/8px subgrid, tabular numerals, consistent 30px desktop toolbar controls, AA contrast and >=24px targets.
- **Before/After Artifacts:**
  - Baseline: `test-results/campaign19-baseline/01-overview-3d-dark-1280.png`, `02-2d-hud-gap-dark-1280.png`, `03-settings-dark-1280.png`.
  - After: `test-results/campaign19-browser/01-2d-hud-compact-gap-dark-1280.png`, `02-2d-hud-narrow-dark-1020.png`, `03-2d-hud-light-1280.png`, `04-settings-light-1280.png`, `05-analysis-light-1280.png`.
- **Rubric:** Hierarchy (Pass), Typography (Pass), Spacing/Alignment (Pass), Theme/Contrast (Pass), Responsive Geometry (Pass), Interaction/Continuity (Pass), Accessibility (Pass), Content Fidelity (Pass), Performance/Simplicity (Pass), Evidence (Pass).
