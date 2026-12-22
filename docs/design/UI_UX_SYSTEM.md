# PreBase UI/UX Design System Specification

## 1. Principles & Design Philosophy
PreBase is an analytical developer visualization tool. Its aesthetic is:
**Minimal, precise, dimensional, calm, responsive, and information-rich.**

Visual complexity is concentrated within the interactive graphs (3D Network Orb, 2D Relationship Explorer, Temporal Ancestry DAG), while the surrounding application chrome remains quiet, tactile, and supportive.

### Core Tenets
1. **The Graph Is The Centerpiece**: Workspace panels, headers, and toolbars exist to frame and interpret graph data without consuming valuable visualization space.
2. **Intentional Color & Personality**: Uses an Obsidian Navy base (`#080b12`) with Electric Indigo brand accents (`#6366f1` / `#818cf8`) and semantic color accents (amber entrypoints, sky hubs, emerald status) rather than monochromatic dullness or generic dashboard templates.
3. **Information Density with Breathability**: High-density developer metadata is organized through clear typographic hierarchy, consistent 4px/8px grid spacing, tabular metric numbers, and progressive disclosure rather than monolithic blocks of text.
4. **Zero-Lag Tactility & Unrestricted 3D Navigation**: Every button press, drag gesture, and tab switch responds synchronously. Continuous 360-degree quaternion rotation operates smoothly across poles with zero pitch lock or orientation flipping.
5. **Non-Passive Native Wheel Zoom**: Wheel events are intercepted directly on the canvas with `{ passive: false }`, preventing trackpad pinch and mouse wheel from accidentally zooming the entire browser page.

---

## 2. Design Tokens & Palette

### 2.1 Surfaces & Neutrals
| Token | Dark Mode (Obsidian Navy) | Light Mode (Crisp Slate) | Purpose |
|---|---|---|---|
| `--bg-primary` | `#080b12` | `#f8fafc` | Deepest canvas background |
| `--bg-secondary` | `#0d121f` | `#ffffff` | Sidebar, Inspector, Dropdowns |
| `--bg-surface` | `#141b2d` | `#f1f5f9` | Cards, input fields, badges |
| `--bg-surface-elevated` | `#1b243b` | `#e2e8f0` | Modals, floating HUDs, tooltips |
| `--bg-hover` | `#232f4a` | `#e2e8f0` | Hover states on interactive items |
| `--border-subtle` | `rgba(255, 255, 255, 0.08)` | `rgba(0, 0, 0, 0.08)` | Dividers, card borders |
| `--border-active` | `rgba(99, 102, 241, 0.45)` | `rgba(79, 70, 229, 0.5)` | Focus borders, active states |

### 2.2 Typography & Text
| Token | Dark Mode | Light Mode | Purpose |
|---|---|---|---|
| `--text-primary` | `#f8fafc` | `#0f172a` | High-contrast headers, active labels |
| `--text-secondary` | `#94a3b8` | `#475569` | Body text, metadata, secondary titles |
| `--text-muted` | `#64748b` | `#94a3b8` | Placeholders, hotkey hints, paths |
| `--font-sans` | `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif` | Interface text |
| `--font-mono` | `ui-monospace, "JetBrains Mono", Menlo, Consolas, monospace` | Paths, hashes, line numbers |

### 2.3 Semantic Brand & Accents
| Token | Dark Mode | Light Mode | Role |
|---|---|---|---|
| `--accent-brand` | `#6366f1` | `#4f46e5` | Electric Indigo brand accent, active navigation glow |
| `--accent-brand-bright` | `#818cf8` | `#6366f1` | Bright indigo hover and focus highlights |
| `--accent-teal` | `#2dd4bf` | `#0d9488` | Selection halo, 3D orbit target focus, outgoing dependencies |
| `--accent-sky` | `#38bdf8` | `#0284c7` | Information, direct dependencies, area hub badge |
| `--accent-amber` | `#f59e0b` | `#d97706` | Warnings, git dirty state, entry point candidates |
| `--accent-rose` | `#f43f5e` | `#e11d48` | Errors, cycle alerts, broken connections |
| `--accent-emerald` | `#10b981` | `#059669` | Index ready, additions, clean state |
| `--accent-violet` | `#a78bfa` | `#7c3aed` | Incoming dependents (callers) in file inspection |

### 2.4 Architectural Area Palette & Visual Semantics
The 3D Network Graph maps architectural areas to 12 deterministic, accessible color tokens providing distinct chroma and luminance in both dark and light themes:
- `Indigo` (`#6366f1` / `#4f46e5`), `Cyan` (`#06b6d4` / `#0891b2`), `Amber` (`#f59e0b` / `#d97706`), `Emerald` (`#10b981` / `#059669`)
- `Rose` (`#f43f5e` / `#e11d48`), `Sky` (`#0ea5e9` / `#0284c7`), `Violet` (`#8b5cf6` / `#7c3aed`), `Orange` (`#f97316` / `#ea580c`)
- `Teal` (`#14b8a6` / `#0d9488`), `Pink` (`#ec4899` / `#db2777`), `Lime` (`#84cc16` / `#65a30d`), `Purple` (`#a855f7` / `#9333ea`)

**Directional Dependency Visual Semantics**:
- **Outgoing Dependencies (Imports / Callees)**: Rendered in Electric Cyan/Teal (`#2dd4bf` dark / `#0d9488` light) with forward-pointing arrowheads.
- **Incoming Dependents (Importers / Callers)**: Rendered in Soft Violet (`#a78bfa` dark / `#7c3aed` light) with backward-pointing arrows.
- **Dynamic Imports**: Rendered with dashed stroke geometry (`[4, 4]`).
- **Inter-Area Aggregated Edges**: Bundled edges between architectural areas scale logarithmically by connection count:
  $$\text{width} = 1.5 + 1.8 \cdot \ln(1 + N)$$
  with gradient shading from source area color to target area color and animated flow indicators.

---

## 3. Layout Architecture & Progressive Disclosure

### 3.1 Three-Level Progressive Disclosure Model
To prevent visual hairballs and information overload, PreBase employs a strict 3-tier progressive disclosure state machine:
1. **Overview Scope (Level 1)**:
   - Visualizes the macro-architecture of the repository.
   - Files are clustered into compact spherical geodesic caps around golden-ratio Fibonacci area anchors.
   - Displays prominent Area Anchor Badges with monograms, glow rings, and collision-avoiding labels (`LabelCollisionGrid`).
   - Suppresses individual file-to-file edges and raw file labels. Only high-level aggregated inter-area dependency bundles are rendered with directional flow arrows.
   - Small repository fallback: Repositories with $\le 12$ files or $\le 1$ area directly render all files and edges.
2. **Area Scope (Level 2)**:
   - Activated by clicking an Area Anchor badge or area card in the Inspector.
   - The selected area's member files illuminate at full brightness with local internal edges and cross-area boundary edges.
   - Non-member areas smoothly dim to background depth alpha (`0.12`).
   - Interactive breadcrumb (`Overview > Area: <name>`) allows 1-click return to Overview.
3. **File Scope (Level 3)**:
   - Activated by clicking a file node or selecting from Search/Inspector.
   - Immediately isolates the 1-hop neighborhood: outgoing dependencies illuminate in Cyan, incoming dependents illuminate in Violet.
   - Irrelevant edges and nodes fade out, providing instant architectural context for the selected module.
   - Breadcrumb displays full ancestry: `Overview > Area: <name> > <filename> [x]`.

### 3.2 Workspace Layout
- **Sidebar (224px Compact Width)**:
  - **Brand Header**: Minimal PreBase brand logo with version badge and theme toggle (`Dark`/`Light`).
  - **Unified Repository Identity Card (`.repo-identity-card`)**: Integrates repository folder icon, repository name, relative directory path, and a nested branch pill (`.repo-branch-pill`) displaying active branch and commit hash cleanly.
  - **Navigation List**: Clean vertical navigation items (`Network`, `History`) with Electric Indigo active indicator and subtle glow.
  - **Live Synchronization Health**: Compact footer status pill displaying real-time indexing status and sync health.
- **Workspace Canvas**:
  - Maximum available viewport area.
  - Floating top toolbar with view switcher (`3D Overview` / `2D Relationships`), instant search, and filters.
  - Interactive breadcrumbs at top-left with scope badges and clear buttons.
  - Floating glassmorphic HUD toolbar (`.view-controls`) providing quick access to Zoom In (`#zoomIn`), Zoom Out (`#zoomOut`), Fit View (`#fitView`), Reset Camera (`#resetCam`), and Center-Lock toggle (`#centerLock`).
- **Inspector Panel (340px Width)**:
  - Collapsible toggle (`Ctrl+B` / `Cmd+B` / button) to instantly expand canvas width to full screen.
  - **Overview Metric Strip**: 4-column horizontal stat strip displaying `FILES`, `ANALYZED`, `CONNECTIONS`, and `AREAS` in tabular numbers with micro labels.
  - **Entry Recommendations ("Start here")**: Compact rows featuring semantic badges (`Crate Root` in amber, `Core Dependency` in indigo, `Area Hub` in sky).
  - **Architectural Areas**: High-density interactive cards displaying file counts, internal connections, and outgoing relationships.
  - **Inter-Area Connection Detail**: Dedicated drill-down view listing contributing file pairs with direct file inspection triggers and return-to-area navigation.

---

## 4. Typography Scale & Hierarchy
- **Brand Title**: 15px / 700 / letter-spacing -0.02em
- **Section Headers**: 11px / 700 / uppercase / letter-spacing 0.06em
- **Node Primary**: 13px / 600 / sans-serif
- **Code / Path / Hash**: 11px / 500 / monospace
- **Badge / Micro Tag**: 10px / 600 / uppercase
- **Metric Numbers**: 16px / 700 / tabular-nums
- **Inspector Summary Body (`.area-summary-desc`)**: 12.5px / 400 / line-height 1.5 / `--text-secondary` inside `.area-summary-card` (`10px 12px` padding, `--bg-elevated`, `--border-subtle`)
- **Inspector Path (`.area-path-mono`)**: 11.5px / 400 / monospace / `--accent-teal` (`#0f766e` light) with `overflow-wrap: anywhere`

### 4.1 Explicit 2D Appearance Mode Semantics (`Compact` vs `Detailed`)
- **`Compact`**:
  - **Area map & Comparison 2D**: Models area hubs and aggregate area-to-area edges only (0 individual file marks).
  - **Relationships**: Models real folder+role groups (singletons stay singletons) and aggregated links with exact contributor lists.
  - Zooming, panning, resizing, or clicking an area never silently switches `Compact` to `Detailed` or `Detailed` to `Compact`.
- **`Detailed`**:
  - **Area map & Comparison 2D**: Models and renders every eligible file mark in the active scope (all areas or focused area + directly connected neighbor hubs).
  - **Relationships**: Models individual eligible traversed files in real direction/hop/role lanes—never substituting folder groups regardless of zoom or stage size.
  - Semantic zoom adapts annotation density (label visibility, dot vs card mark at low scale) without ever changing node membership.

### 4.2 Graph Camera Motion & Bottom Dock
- **Motion Policy (`GRAPH_MOTION_TIMINGS`)**: `fitMs = 400ms`, `modeTransitionMs = 480ms` using van-Wijk-inspired log-scale + world-center interpolation (`interpolateViewport2D`). Structural appearance/scope transitions start from a safe contained target-world pose (`buildSafeTransitionStartViewport`) so frame 1 is never clipped or drawn with an unrelated prior camera. Reduced motion (`prefers-reduced-motion` / `data-motion="disabled"`) commits in 1 frame.
- **Bottom Relationships Dock**: Compact status bar (`N files · M available relations`) with a controlled `Files & connections` toggle opening a tabbed `[ Files | Connections ]` panel with scoped search (`Search files…` / `Search connections…`).

---

## 5. Interaction Invariants

### 5.1 Unrestricted 3D Continuous Rotation
- Uses screen-relative quaternion orientation (`NetworkCamera.orientation: Quaternion`).
- Continuous 360-degree rotation across the vertical poles and inverted orientations without pitch locks, singularities, or flips.
- Smooth rotational inertia on pointer drag release, with automatic velocity cancellation on stationary holds.

### 5.2 Native Non-Passive Graph Zoom
- Direct `{ passive: false }` wheel event listener attached directly to `<canvas>`.
- Synchronously invokes `e.preventDefault()`, intercepting mouse wheel and trackpad pinch (`ctrlKey: true`) to zoom the graph within `[0.15, 4.0]` while strictly locking browser visual viewport scale to `1.0`.

### 5.3 Keyboard Accessibility
- Arrow keys rotate in 3D and navigate nodes in 2D.
- `+`/`-`/`0` zoom in/out/reset.
- `F` fits view; `R` resets camera; `L` toggles center-lock.
- `V` toggles between 3D Overview and 2D Relationships.
- `Escape` dismisses modals and clears selection.
- All global shortcuts ignore active editable elements (`input`, `textarea`, `[contenteditable]`) and IME composition (`keyCode 229`).

### Shared option controls and disclosures

Use `ProductSelect` for product option choices: provide `ariaLabel`, canonical
`value`, text `options`, and `onChange`. It reuses the revision picker's styled
portal/listbox, keyboard navigation, typeahead, focus restoration, and disabled
states. Use `searchable` for long path/model lists. Action menus remain separate
from option selection. Never add a native `<select>` or a hidden compatibility
select; browser verification opens the real listbox and clicks its option.

Use product-styled disclosure summaries with explicit chevrons, visible keyboard
focus, spacing, and expanded state. Native `details` may retain toggle ownership
when its browser marker is removed and its presentation follows shared tokens.
Avoid controlled `open` plus native toggle races. Member and contributor lists
belong in the contextual inspector or bounded existing pane, with basename,
secondary path, selected state and a useful empty-search message.

Labels and paths render as React text, never injected HTML. Portal listeners must
be removed on close/unmount; Escape dismisses the picker before graph shortcuts.
Keep nonmodal pickers free of focus traps. Test both themes, edge-of-viewport
placement, keyboard selection, disabled options, touch dismissal and restoration.
The `productControls` source guard prevents native select regressions; browser
checks remain necessary to prove actual geometry, focus, and downstream selection.
