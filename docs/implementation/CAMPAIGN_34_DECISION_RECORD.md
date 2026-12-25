# Campaign 34 Decision Record — Canonical Graph Intelligence Foundation, Typed Edge Interaction, Windows CI Recovery & Distribution Readiness

- **Branch & Baseline Commit**: `main` at `139fd79aebff50faf5a402c984456b3f26c27727` (Campaign 33)
- **Live CI Baseline**: Continuous Integration `#83` (`https://github.com/Qtrick/prebase-cli/actions/runs/51649008147`, push on `139fd79`)
  - `macos-latest` (`159689901822`): **passed**
  - `ubuntu-latest` (`159689975814`): **passed**
  - `windows-latest` (`159689903872`): **failed** at Step 15 (`scripts/verify_campaign33_area_rearrangement_and_motion_browser.py:141` `git add .` exited 128 before browser startup)

---

## 1. Gate A — Windows CI #83 Recovery

- **Logged vs Confirmed Cause**: CI `#83` `windows-latest` failed at `build_c33_fixture` (`git add .` exit 128) with suppressed stderr. Source inspection showed `build_c33_fixture` wrote `src/delta/aux.ts` in both commits (`AUX` is a Windows-reserved DOS device basename).
- **Fixes Applied**:
  - `scripts/verify_campaign33_area_rearrangement_and_motion_browser.py`: Renamed `src/delta/aux.ts` -> `src/delta/delta_helper.ts` in both fixture commits; enhanced `git()` to capture bounded sanitized stdout/stderr and write `test-results/failure-artifacts/c33_fixture_git_failure.json` on pre-browser failures.
  - `scripts/browser_test_helpers.py`: Added `validate_portable_fixture_paths()` rejecting Windows-reserved stems (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, with/without extensions), trailing dots/spaces, disallowed characters, and case collisions.
  - `crates/prebase-core/src/safe_reader.rs`: Added Windows-reserved device basename rejection to `is_safe_relative_path()`.
- **Verification**: Verified locally on macOS arm64 (**5/5** consecutive `verify_campaign33_area_rearrangement_and_motion_browser.py` passes). Remote `windows-latest` CI remains **pending** until manual commit and push.

---

## 2. Gate B — Research Ledger & UI Audit Baseline

| Reference | URL | What Was Adopted | What Was Rejected |
|---|---|---|---|
| Graphify (`Graphify-Labs/graphify`) | `https://github.com/Graphify-Labs/graphify` | Explicit evidence-backed vs inferred edge distinction | LLM-generated edges, external Python/HTML runtime |
| SCIP & Sourcegraph | `https://github.com/scip-code/scip/blob/main/scip.proto` | Separating occurrence locations from semantic edge identity | Importing protobuf/external SCIP indexers in C34 |
| TypeScript Modules Reference | `https://www.typescriptlang.org/docs/handbook/modules/reference` | Inline `type` modifier semantics & `export type` distinction | Full `tsc` runtime invocation |
| WCAG 2.2 (1.4.1, 1.4.11, 2.4.7) | `https://www.w3.org/TR/WCAG22/` | Color + dash pattern + text label (never color alone); >= 3:1 edge contrast | Low-alpha indistinguishable grey strokes |
| GitHub Artifact Attestations & Homebrew | `https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations`, `https://docs.brew.sh/Formula-Cookbook` | Checksum + attestation verification plan & `on_macos`/`on_linux` formula DSL | Auto-publishing taps or curl-pipe-shell installers |
| Linear / Vercel Geist / Figma UI3 / Cytoscape.js | `https://linear.app/blog/how-we-redesigned-the-linear-ui`, `https://js.cytoscape.org/` | High-contrast hairline hierarchy, edge hover + endpoint emphasis | Heavy DOM overlays or elastic bounce |

---

## 3. Gate C — Canonical Relationship Model (`schema_version = "1.1.0"`)

- **Rust Authority (`crates/prebase-core/src/model.rs`, `graph.rs`, `index.rs`, `insights.rs`, `contracts/canonical-graph.schema.json`)**:
  - `CanonicalGraph.edges` keyed by collision-free `(String, String)` tuple instead of `"source->target"`. `DependencyEdge::make_edge_id` escapes `%` -> `%25` and `->` -> `%2D%3E` when either endpoint contains `->` or `%`.
  - Consolidated `add_edge` & `add_evidence_or_edge` into one canonical insertion path with deterministic `sort_and_dedup_evidence` and `DependencyEdge::derive_summary_kind`.
  - Added `ResolutionBasis` (`ExactFile`, `ModuleConvention`, `CrateFallback`, `LegacyUnknown` via `#[serde(default)]`) on `DependencyEvidence`, plus `DependencyEdge::is_type_only()`, `has_runtime_relevant()`, `distinct_kinds()`, and `is_mixed_kinds()`.
  - Added `total_external_references`, `total_unresolved_references`, `total_unsupported_files` (`#[serde(default)]`) to `AnalysisCoverage`.
  - Unified `GraphIndex::find_path` `Outgoing`/`Incoming` BFS loops and replaced 7 duplicated `is_type` expressions with `edge.is_type_only()`.
  - **Rejected Alternative**: Creating a parallel `CanonicalRelationshipGraph` or per-canvas topology. Extending `DependencyEdge` + `DependencyEvidence` keeps one authority and preserves backward compatibility with `1.0.0` snapshots.
- **Frontend Projection (`frontend/src/types/graph.ts`, `frontend/src/utils/graphPresentation.ts`)**:
  - Added `isTypeOnlyEdge` (fixing `Inspector.tsx` `[].every(...) === true` bug), `getEdgeDistinctKinds`, `getEdgeSemanticCategory`, and `summarizeEdgesSemantics`.
  - Updated `projectLinks` and `comparison2DLayout.ts` to group by `JSON.stringify([sourceId, targetId])` instead of winner-first `relationship_kind` or `split('->')`.

---

## 4. Gate D — Extractor & Resolver Accuracy Repairs

- **JS/TS (`crates/prebase-parser/src/ast.rs`, `resolver.rs`)**:
  - Fixed `import { type Foo } from './a'` vs mixed `import { Foo, type Bar } from './a'` and `export { type T } from './a'`.
  - Preserved `RelationshipKind::Export` + `is_type_only: true` for `export type` / `export { type T }` so re-exports are not conflated with `import type`.
  - Fixed `export default './target.ts'` false positive (removed `find_first_child_of_kind(node, "string")` fallback in `extract_export_statement`).
  - Restricted `require()`/`import()` call extraction to the **first** argument (`string` or no-substitution `template_string`).
  - Rejected `http://`, `https://`, `file://`, `data:`, `javascript:` specifiers as `Unsupported`; sanitized control chars and capped specifiers/issues at 512 bytes.
- **Rust (`ast.rs`, `resolver.rs`)**:
  - Fixed `#[path = "..."]` sibling bleed on `mod_item` by inspecting only immediately preceding attributes.
  - Removed false-positive `crate::` fallback to `lib.rs`/`main.rs` on `crate::missing::Item` (`Unresolved(MissingInternalTarget)`); retained `CrateFallback` basis for cross-crate workspace imports.
- **Python (`scanner.rs`, `resolver.rs`)**:
  - Aligned `.pyi` support across `scanner.rs`, `ast.rs`, `resolver.rs`, and `analyzer.rs` (`.py` precedence over `.pyi`; `.pyi` declarations marked `is_type_only = true`).
  - Expanded `is_python_stdlib` (`ctypes`, `concurrent`, `email`, `pdb`, `sysconfig`, `tomllib`, `venv`, `wsgiref`, `zoneinfo`).

---

## 5. Gate E & F — Coverage Explainability, Semantic Edge Colors & Hover

- **Inspector & PathExplorer (`Inspector.tsx`, `PathExplorer.tsx`)**:
  - Repository Overview displays `Analysis coverage · Static source references` explaining supported languages/kinds, unsupported files, unresolved references, external references, and that build/API/test/co-change links are not indexed yet.
  - Connection Inspector surfaces `resolution_status`, semantic category, and per-evidence `resolution_basis`.
  - Path Explorer explains `not_found` (including `includeTypes`, non-analyzed endpoints, and unindexed non-import links) and `missing_endpoint`.
- **Graph Presentation & Hover (`canvasTheme.ts`, `networkEdgeVisual.ts`, `Normal2DOverview.tsx`, `RelationshipCanvas.tsx`)**:
  - Semantic palette + dash patterns (`Import` sky solid, `Export` violet solid, `DynamicImport` amber `[6,3]`, `TypeOnly` blue `[4,4]`, `Mixed` teal solid) with WCAG 1.4.11 >= 3:1 contrast.
  - Hovering an edge highlights its stroke, dims unrelated edges, highlights both connected endpoints, shows a directional tooltip (`src -> tgt`, semantic category, pair/occurrence counts, `Click to inspect`), and provides a toggleable `Edge key` legend.
- **UI Audit Screenshots (`test-results/campaign34-browser/`)**:
  - `01-area-map-legend-dark.png`, `02-area-map-edge-hover-dark.png`, `03-connection-inspector-dark.png`, `04-narrow-light-1080.png` — inspected directly; initial `03` blank-reveal and `04` dark-theme/wrapping issues were fixed, rebuilt, and re-verified.

---

## 6. Gate G — Distribution Readiness

- Created `docs/implementation/PUBLIC_DISTRIBUTION_READINESS.md` (support matrix, GitHub Releases, Homebrew tap formula template, npm launcher/platform design, WinGet plan, manual owner release sequence).
- Hardened `scripts/package.sh` to fail closed if no SHA-256 tool is present.
- Verified `bash scripts/package.sh` + unpacked tarball smoke test (`prebase 0.1.0`, `22,551,856` bytes, `LICENSE` SHA-256 `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`, `smoke_test_release_binary.py` passed). **Nothing published or tagged.**

---

## 7. Gate H — Verification & Specialist Ledger (Post-Final-Edit on macOS arm64)

| Check / Suite | Result |
|---|---|
| `./scripts/check.sh` (CSP, shell, 84/84 Vitest `961/961`, `tsc`, `cargo fmt`, `cargo clippy`, `cargo test --workspace --locked`) | **PASS** (exit 0) |
| `./scripts/build.sh` (fresh production release binary `22,551,856` bytes) | **PASS** (exit 0) |
| `scripts/verify_campaign34_canonical_graph_browser.py` | **3/3 PASS** |
| `scripts/verify_campaign33_area_rearrangement_and_motion_browser.py` | **5/5 PASS** (`dense_detailed_frame_dt_p50`: `16.6–16.7ms`) |
| `scripts/real_product_cli_evaluation.py` | **PASS** (21/21 checks across Repo A, B, C, failures) |
| `scripts/verify_orb_browser.py`, `verify_campaign31`, `verify_campaign32`, `benchmark.sh`, `verify_license_compliance.py` | **PASS** (5/5 benchmark tiers, 101–1001 nodes) |
| Specialist Reviews (`code-reviewer-editor`, `security-reviewer`, `ui-ux-reviewer`, `test-writer`, `test-runner`) | All 5 invoked; all blocking/UI findings resolved and re-verified |
