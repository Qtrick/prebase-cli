# Campaign 26 Decision Record: Shared Area-Node Topology, Concise AI Intelligence, Actionable Diagnostics, and Release-Build Efficiency

**Baseline Commit:** `619f7a073dc8bb7edaddcf6d690391cb7171b315` (`main`)
**Owner:** David Fan (`Qtrick`)
**Platform Measured:** macOS (`Darwin 27.2.0`, `arm64`), `rustc 1.99.0`, `cargo 1.99.0`, `node v24.17.0`, `npm 12.2.0`, Playwright Chromium.

---

## 1. Live CI Audit & Baseline Reproduction (Gate A)

- **GitHub Actions Baseline:**
  - Run **#75** (`49980599517`) on `619f7a073dc8bb7edaddcf6d690391cb7171b315`: **Success** across `macos-latest`, `ubuntu-latest`, and `windows-latest`.
  - Run **#74** (`49748286590`) on `2b234f733a6ae3e0b037385a62d46841b5ea3b2a`: **Success**.
  - Historical failure diagnosis: Run **#73** (`49497813185`) failed on `windows-latest` (`verify_campaign21_history_search_and_chat_browser.py` timing/tab state) and `macos-latest` (`SIGINT Interrupt Lifecycle Handling` 8s timeout), both previously fixed in C24 and verified intact.
- **Baseline Visuals (`test-results/campaign26-baseline/`, `test-results/campaign25-browser/`):**
  - Comparison 2D rendered rectangular area boxes with grids of circles inside, cropped at `entryK >= 0.78`.
  - Normal 2D with no selection rendered an empty focus prompt instead of a repository overview.
  - AI summaries stacked bordered `.ai-claim-item` cards with noisy `CODE` pill badges and duplicate `Captured context` provenance.
  - Analysis page rendered flat non-expandable rows and reported 3 `SyntaxWarning`s on valid TypeScript `import('...').TypeName` expressions (`App.tsx:2947:26`, `AiTaskSession.tsx:226:71`, `api.ts:566:28`), which are a `tree-sitter-typescript 0.21` grammar limitation rather than compiler errors.

---

## 2. Fresh Research & UI Audit (`prebase-ui-audit`)

Accessed December 17, 2026:
1. **Cytoscape.js** (`https://js.cytoscape.org/`) — Model vs rendered coordinates; `cy.fit(eles, padding)` frames elements with screen-pixel padding without readability floor cropping. Adopted for native Canvas `fitBoundsToViewport`; rejected importing Cytoscape or compound boxes.
2. **D3 Zoom** (`https://d3js.org/d3-zoom`) & **MDN WheelEvent.deltaMode** (`https://developer.mozilla.org/en-US/docs/Web/API/WheelEvent/deltaMode`) — `deltaMode` normalization (pixel `0`, line `1`, page `2`) and pointer-anchored transforms. Adopted `computeNormalizedWheelZoom` with `exp(-clamped * 0.0007)` (~7% per 100px detent); rejected D3's default coefficients.
3. **NN/g Concise, Scannable Web Writing** (`https://www.nngroup.com/articles/concise-scannable-and-objective-how-to-write-for-the-web/`) — Front-loaded takeaways, flat scannable bullets, progressive disclosure. Adopted in `AiTaskPanel.tsx`; rejected truncating evidence provenance.
4. **GitHub PR & Dependency Review** (`https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/reviewing-proposed-changes-in-a-pull-request`) — Focused per-file evidence and collapsed details.
5. **VS Code Problems & Code Actions** (`https://code.visualstudio.com/docs/editing/editingevolved`, `https://code.visualstudio.com/docs/editing/copilot-smart-actions`) — Diagnostics navigate to evidence and offer context-bound actions. Adopted read-only `Suggest fixes with AI`; rejected auto-editing or shell execution.
6. **Cargo Timings & Fingerprints** (`https://doc.rust-lang.org/cargo/reference/timings.html`, `https://doc.rust-lang.org/cargo/faq.html`) — `cargo --timings` and `CARGO_LOG=cargo::core::compiler::fingerprint=info`.
7. **Linear UI Refresh / Zed / Sourcegraph / Primer / Geist** (`https://linear.app/changelog/2026-03-12-ui-refresh`, `https://zed.dev/blog/git`) — Quiet surfaces, semantic zoom, tight row alignment, restrained badges.

---

## 3. Build Efficiency Diagnosis & Optimization (Gate B)

- **Root Causes Identified:**
  1. `scripts/check.sh` ran `npm run build:bundle`, overwriting `crates/prebase-server/dist/` mtimes while leaving `target/.prebase-frontend-stamp` unchanged. The next `./scripts/build.sh` printed `Frontend assets: current (skipping rebuild)` yet recompiled `prebase-server` (`282/284`) because `dist/` mtimes were newer.
  2. `crates/prebase-server` (`12.08s` release codegen) owned `rust-embed` + `build.rs` watching `dist/`, so any frontend edit forced full LLVM codegen of the entire server crate (`14.51s` total, `53.76s` user CPU).
- **Implemented Solution:**
  - Created narrow leaf crate `crates/prebase-assets` owning `rust-embed` (`#[folder = "../prebase-server/dist/"]`) and `build.rs`.
  - Decoupled `prebase-server` via `StaticAssetProvider` trait + `DiskAssetProvider` fallback (`crates/prebase-server/src/static_assets.rs`, `state.rs`, `server.rs`), injected by `prebase-cli` (`start_server_with_assets`).
  - Added deterministic sorted SHA-256 directory manifest comparison (`compute_dir_manifest_hash`) in `scripts/build.sh`, `scripts/check.sh` (`--frontend-only`), and `scripts/build.ps1` (`Test-ValidDistDir` + `Get-DirManifestHash`) so identical bundles preserve `dist/` timestamps.
- **Measured Before / After (macOS arm64):**
  - Warm no-op `./scripts/build.sh` (3 runs): **0.184s – 0.476s** (median **0.188s**), `0` Rust units compiled.
  - Frontend-only `dist/` change (`cargo build --release --locked --bin prebase --timings`): **14.51s** (`53.76s` user CPU) -> **2.43s** (`10.29s` user CPU) (**6.0x faster**; `prebase-server` stays 100% fresh).
  - Full frontend+Rust `./scripts/build.sh` after frontend edit: **8.56s** (`1.04s` vite + `3.56s` Rust `prebase-assets` + `prebase-cli`).
  - Remaining work on Rust-only or initial builds: `prebase-server` codegen (`~12s`) + final binary link (`~2.3s`).

---

## 4. Shared Area-Node Topology & 2D Fit/Wheel Math (Gate C)

- **Shared Modules:**
  - `frontend/src/utils/viewport2DMath.ts`: `disambiguateAreaTitles`, strict-containment `fitBoundsToViewport` (no `entryK >= 0.78` crop), and `computeNormalizedWheelZoom` (`deltaMode` 0/1/2 normalization, `exp(-clamped * 0.0007)`).
  - `frontend/src/utils/areaHubTopology.ts`: `placeAreaHubs` (deterministic dependency-aware circular hub placement with precomputed max-extent collision bounds so `compact <-> detailed` world centers `(cx, cy)` are invariant) and `placeSatellitesAroundHub`.
- **Comparison 2D (`comparison2DLayout.ts`, `Comparison2DCanvas.tsx`):**
  - Removed `Comparison2DAreaBox` rectangles/headers/contours. Replaced with circular `Comparison2DAreaHub` nodes (`radius 24/28`), subordinate `membership` spokes (`hub -> file`, excluded from dependency counts and edge hit-testing), `+N` collapsed satellite indicators, and directed `area_aggregate` edges (curved for bidirectional pairs, preserving genuine cross-area connectivity even when edge status is `unchanged` between changed areas).
- **Normal 2D (`Normal2DOverview.tsx`, `RelationshipCanvas.tsx`):**
  - Switching to `2D Relationships` with no selection now opens `Normal2DOverview` using the exact same area-hub topology and `computeNormalizedWheelZoom`. Clicking an area hub focuses that area in `RelationshipCanvas`.

---

## 5. Concise AI Summaries & Actionable Analysis (Gates D & E)

- **Gate D (`AiTaskPanel.tsx`, `App.css`):**
  - Flattened `.ai-claim-item` from bordered cards to tight scannable rows; suppressed noisy `Code` pill on `observed_implementation` while retaining `Inferred`/`Doc`/`Limit` markers; deduplicated citations per claim; added progressive disclosure (`+ N more`, `Inspect next (N)`, `Limitations (N)`) for comparison/repo/area summaries; tucked provenance into a single `Sources, context & model details` footer.
- **Gate E (`AnalysisPage.tsx`, `App.tsx`, `crates/prebase-server/src/ai/`):**
  - Added compact coverage bar (`full`, `partial`, `unsupported`, `failed`, `discovered`) + `"What is analyzed?"` disclosure.
  - Replaced flat list with in-place expandable issue rows (`aria-expanded`, indexed `nodeByPath`, stable per-context keys), deterministic `What happened` / `Map impact` / `Location` / `Suggested check` details, explicit `"Show local source excerpt"` button (zero eager requests), and separate `Inspect file` button.
  - Added `AiTaskKind::AnalysisIssueAdvice` (`prebase.analysis_issue_advice.v1`) with server-side snapshot issue binding, committed vs working-tree strict isolation, secret/binary/oversized screening, `deny_unknown_fields`, bounded validation, and read-only `"Suggest fixes with AI"` trigger.

---

## 6. Visual Audit Rubric (`prebase-ui-audit`)

| Criterion | Status | Evidence |
|---|---|---|
| Hierarchy | Pass | Area hubs, spokes, and directed area edges replace box grids; Analysis leads with coverage bar and expandable rows. |
| Typography & Density | Pass | Concise disambiguated hub labels (`disambiguateAreaTitles`); flat AI claim rows without card walls. |
| Spacing & Alignment | Pass | `c26_normal_2d_overview_dark_1440.png`, `c26_comparison_2d_hubs_dark_1440.png`, `c26_analysis_expanded_dark_1440.png`. |
| Theme & Contrast | Pass | Verified dark (`c26_analysis_expanded_dark_1440.png`) and light (`c26_analysis_expanded_light_1440.png`). |
| Responsive Layout | Pass | Safe-rect `fitBoundsToViewport` adapts to docked/narrow panes; `Normal2DOverview` HUD segmented control styled cleanly. |
| Interaction & Continuity | Pass | Pointer-anchored normalized wheel zoom, reversible inverse, `Compact <-> Detailed` `(cx, cy)` invariance, in-place Analysis expand. |
| Accessibility | Pass | `aria-expanded`, `aria-controls`, non-nested `Inspect file` sibling button, Escape guard for inputs/previews. |
| Content Fidelity & States | Pass | Truthful `Parser warning` vs compiler error distinction; `AI suggestion, not verified` read-only label; zero eager AI calls. |
| Performance & Simplicity | Pass | Demand-driven Canvas draw; `0` idle frame drift; `6.0x` faster FE-dirty release build via `prebase-assets`. |
| Evidence | Pass | Real release binary + Playwright Chromium screenshots + Rust/Vitest/browser suites. |

---

## 7. Specialist Outcomes & Remaining Limitations

- **`security-reviewer`:** Inspected full diff; flagged 5 hardenings (`EmbeddedAssetProvider::get` debug guard, `deny_unknown_fields` + length/non-empty bounds on `AnalysisIssueAdviceResponse`, `build.ps1` directory junction check + cached-path validation + atomic swap). All 5 patched and re-verified.
- **`test-runner` / `code-reviewer-editor`:** Direct verification executed via `./scripts/check.sh`, `./scripts/build.sh`, `smoke_test_release_binary.py`, `benchmark.sh`, and Playwright suites.
- **Platform Limitation:** `windows-latest` PowerShell (`scripts/build.ps1`) was updated and reviewed for parity, but native Windows execution was not run on this macOS host (pending GitHub Actions matrix run after manual owner commit/push).
