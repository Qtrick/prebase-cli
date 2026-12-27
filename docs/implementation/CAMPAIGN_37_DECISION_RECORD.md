# Campaign 37 Decision Record: Cross-Language API & Contract Intelligence, Live Freshness Alerting, and CI #86 Recovery

- **Baseline Commit**: `b2b395412fde8c2e66abc116f7c40a2b30b3a150` (`main`, CI #86 run `52048847962`)
- **Scope**: Gate A (CI #86 1024x768 narrow search-input recovery + Windows CI parity), Gate B (remove C36 `declaredEdgeToDependencyEdge` semantic leakage and establish canonical `1.3.0` `InterfaceEdge` authority), Gate C & D (Rust Axum 0.7, JS/TS `fetch`/`EventSource`/wrappers, Python FastAPI + `requests`/`httpx`, Vite `/api` proxy `ServiceBridge`, local JSON Schema `$ref` & OpenAPI 3.0/3.1), Gate E (CLI/Server/UI/AI parity + deterministic `agentHandoff` diagnostic fallback), Gate F (Live Graph Freshness Alert Bubble), Gate G & H (Benchmarks, Security/Code/UI-UX Audits, Full CI Verification).

## 1. Gate A: CI #86 Recovery (1024x768 Responsive Toolbar)
- **Root Cause**: Adding `.toolbar-scope-anchor` (`#relationship-scope-select` `ProductSelect`) to `.primary-toolbar-right` squeezed `.search-box-container` (`min-width: 150px` minus `69px` inner chrome = `81.0px` `.search-input` width) at `1024x768` with sidebar & inspector open, failing `scripts/verify_behavioral_regression_browser.py:263` (`< 160px`) on macOS & Ubuntu. Windows CI passed because `verify_behavioral_regression_browser.py` was missing from the Windows job in `.github/workflows/ci.yml`.
- **Fix**:
  - `frontend/src/app/App.css`: Hide `.toolbar-scope-anchor` at `@container workspace (max-width: 820px)` and `data-toolbar-lock="820"|"620"|"480"`, set `.primary-toolbar-left` / `.search-box-container` `min-width: 185px`, wrap `.primary-toolbar` at `max-width: 580px`, and hide `.search-kbd-hint` at `max-width: 480px`.
  - `frontend/src/app/App.tsx`: Expose `Relationship Scope` (`Source`, `Declared`, `API & contracts`, `All indexed`) inside the `Filters` menu (`menuitemradio`) bound to the single `relationshipScope` state, and surface `.active-filter-dot` when `relationshipScope !== 'source'`.
  - `scripts/verify_behavioral_regression_browser.py` & `.github/workflows/ci.yml`: Honor `PREBASE_BIN` / `.exe` on Windows and add `verify_watcher_feedback_loop.py`, `verify_behavioral_regression_browser.py`, and `verify_campaign37_api_contracts_and_freshness_browser.py` to the Windows CI job.
- **Measured Result**: At `1024x768` with sidebar & inspector open, `.search-input` measures `190.1px` (`verify_behavioral_regression_browser.py`) and `208.1px` (`verify_campaign37_api_contracts_and_freshness_browser.py`), well above the `160px` threshold.

## 2. Gate B: Canonical Typed Graph Authority (`1.3.0`)
- Removed `declaredEdgeToDependencyEdge` from `frontend/src/utils/graphPresentation.ts` (which had coerced `DeclaredEdge` into `relationship_kind: 'Import'`, `resolution_basis: 'ExactFile'`, `line: 0`, `column: 0`).
- Bumped `CURRENT_SCHEMA_VERSION = "1.3.0"` in `crates/prebase-core/src/model.rs` and `contracts/canonical-graph.schema.json` (backward-compatible via `#[serde(default)]` with `1.0.0`/`1.1.0`/`1.2.0`), adding `InterfaceEdge`, `InterfaceEvidence`, `InterfaceRelationCategory` (`api_call`, `endpoint_declaration`, `contract_reference`, `service_bridge`), `RelationshipScope::Api`, `ScopedHopLayer::Api`, `ScopedDependencyPath::includes_api`, and `InterfaceCoverageSummary`.
- Added `projectDeclaredEdge` (`relationship_kind: 'Declared'`) and `projectInterfaceEdge` (`relationship_kind: 'ApiContract'`) in `frontend/src/utils/graphPresentation.ts`, preserving true typed facets and distinct visual styles in `networkEdgeVisual.ts`.

## 3. Gate C & D: Bounded Cross-Language API & Contract Extraction
- **Primary Sources Referenced**: Axum `0.7` `Router::route`/`nest`/`merge` docs (`docs.rs/axum`), FastAPI `APIRouter`/`include_router` docs (`fastapi.tiangolo.com`), OpenAPI `3.1.1` Specification (`spec.openapis.org`).
- **Single-Pass AST Extraction (`crates/prebase-parser/src/ast.rs`, `EXTRACTION_CACHE_VERSION = 4`)**:
  - Rust Axum 0.7: `Router::new()`, `.route(path, method_chain)`, `.nest`/`.nest_service`/`.merge`, handler symbol resolution (including glob `use crate::routes::*;`), ignoring `.layer`/`.fallback`.
  - JS/TS: Lexical-scope-aware unshadowed `fetch(...)`, `new EventSource(...)`, and bounded wrappers (`request`, `aiRequest`), template `${expr}` -> `{param}`, query stripping.
  - Python secondary adapter: FastAPI `@router.<method>`, `APIRouter(prefix=...)`, `.include_router(..., prefix=...)`, and `requests`/`httpx` calls.
- **Contracts & Negative Guards (`crates/prebase-parser/src/api_contracts.rs`)**:
  - `vite.config.*` `/api` proxy `ServiceBridge` (only when backend service is unambiguous).
  - Local JSON Schema `$ref` and OpenAPI 3.0/3.1 JSON/YAML operations (including `- $ref:` YAML list items), bounded to `512 KB`, `depth <= 32`, rejecting `..` root escape, external URLs/refs, dynamic-only URLs, and multi-service ambiguity (`ambiguous_interface_links += 1` with zero guessed edges).

## 4. Gate E & F: CLI/Server/UI/AI Parity & Live Graph Freshness Bubble
- Extended `--relationship-scope api` in `crates/prebase-cli` (`main.rs`, `commands/inspect.rs`, `commands/path.rs`), `/api/v1/dependency-path?scope=api` & `/api/v1/edges/*edge_id` in `crates/prebase-server/src/routes.rs`, `PathExplorer.tsx` `API` scope, `Inspector.tsx` typed `Declared`/`Interface` evidence & `API & Contract Connections`, and `agentHandoff.ts` deterministic `fallbackIssue` preservation.
- Built `resolveFreshnessAlertState` in `frontend/src/transport/statusInfo.ts` and the anchored `#live-freshness-bubble` disclosure popover in `App.tsx` / `App.css` with `.freshness-bubble-divet`, per-episode close `X` dismissal (resetting on return to `'live'`), click-to-reopen, explicit `Refresh graph` retry, `aria-live="polite"`, and reduced-motion support.
- **UX References**: WAI-ARIA Disclosure & Live Region patterns (`w3.org/WAI/ARIA/apg`), Carbon Design System Popover & Notification (`carbondesignsystem.com`), VS Code Status Bar & Linear/Raycast compact status indicators (`code.visualstudio.com`, `linear.app`, `raycast.com`).

## 5. Benchmarks & Audit Summary
- **Performance (`./scripts/benchmark.sh`)**: 5/5 passed — 100 files modular_cycle (`21 ms` AST / `182 ms` total), 100 files deep_chain (`11 ms` / `169 ms`), 500 files dense_hub (`69 ms` / `156 ms`), 500 files sparse_areas (`38 ms` / `168 ms`), 1000 files modular_cycle (`85 ms` / `175 ms`).
- **Audits**: Independent `security-reviewer` (PASS), `code-reviewer-editor` (4 findings fixed: TS shadow scoping, YAML `- $ref:`, merged `'all'` semantics, `dismissedFreshnessEpisode` reset), `ui-ux-reviewer` (`.agents/skills/prebase-ui-audit/SKILL.md` 10-dimension rubric: added `Inspector.tsx` `API & Contract Connections` section and verified dark/light/narrow screenshots in `test-results/campaign37-browser/` with `#live-freshness-bubble` + divet visibly rendered).
