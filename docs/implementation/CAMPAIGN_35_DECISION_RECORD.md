# Campaign 35 Decision Record: Language & Symbol Intelligence, AI Pipeline Recovery, and CI Parity

**Date**: 2026-12-25  
**Baseline Commit**: `894b95b` (`main`, CI run `51815137550` / `#84`)  
**Status**: Completed (uncommitted in working tree per no-commit governance)

---

## 1. Root Causes & Architectural Decisions

### Gate A — CI #84 Recovery
- **`scripts/verify_area_exploration_browser.py`**: Updated lines 234–240 from the stale `.beginner-card-text` selector (removed in Campaign 26) to `[data-testid='coverage-explanation-box']` and `.overview-metric-strip` assertions matching the current Repository Overview card.
- **`scripts/verify_ai_infrastructure_browser.py`**: Updated lines 251–254 from `'No dependency path found'` to `'No directed source dependency path found'` and `'does not rule out'` matching `PathExplorer.tsx`.

### Gate B, C & D — Exhaustive AI Validation, Streaming, 12-Tool Audit & Model Selection
- **`frontend/src/transport/aiResponse.ts`**:
  - Added `case 'analysis_issue_advice':` validating `likely_cause`, `insufficient_evidence`, `how_to_verify`, `suggestions` (`title`, `rationale`, `evidence_ids`), and `limitations`, plus empty-`suggestions` rejection when `insufficient_evidence` is `false`.
  - Tightened `case 'repository_chat':` against `CHAT_BLOCK_KINDS`, `CLAIM_TYPES`, and `citations(item.evidence_ids)`.
  - Added exhaustive `const _exhaustive: never = taskKind;` check across all 11 `AiTaskKind` variants (`Diagnostic`, `RepositoryOverview`, `ArchitecturalAreaOverview`, `BranchComparisonSummary`, `CommitComparisonSummary`, `FileOverview`, `RelationshipOverview`, `MultiBranchOverview`, `RepositoryChat`, `CommitGrouping`, `AnalysisIssueAdvice`).
- **`frontend/src/transport/api.ts`**: Validated `ev.result = validateAiResult(ev.result)` in the SSE `processFrame` `complete` branch before calling `onEvent(ev)`.
- **`crates/prebase-server/src/ai/tools.rs`**:
  - Fixed `ResolvedChatContext::Multi` tool declarations (`get_comparison_summary`, `inspect_commit`, `search_history`, `read_source_excerpt`, `inspect_file`) via extracted `search_history_declaration()`, and removed `.unwrap()` in `comparison_tool_declarations()`.
  - Updated `resolve_side_snapshot` in `Multi` mode to accept `side == "target"` and enforce `side.len() >= 4` on candidate commit SHA prefixes.
- **`crates/prebase-server/src/ai/service.rs`**: Removed the forced `(_, AiTaskKind::RepositoryChat) => (ModelSelection::Automatic, false)` override so `RepositoryChat` respects the user's saved `prefs.model_selection`.
- **Wire & Frontend Tests**:
  - `frontend/src/transport/__tests__/aiResponse.test.ts`: 14/14 tests covering all 11 `AiTaskKind`s + negative cases.
  - `crates/prebase-server/tests/campaign35_ai_wire_tests.rs`: 11/11 raw HTTP wire tests (`spawn_mock_gemini_server` + `ReqwestGeminiTransport::with_base_url`) + 1 `#[ignore]` interactive browser fixture (`campaign35_ai_browser_fixture_server`).

### Gate E, F & G — Bounded Symbol Intelligence & Rust Re-export Resolution
- **`crates/prebase-core/src/model.rs` & `index.rs`**: Added `SymbolReferenceRole`, `SymbolDefinition`, `SymbolBinding`, `SymbolOccurrence`, and `FileSymbolFacts`; integrated `symbol_facts_by_file` into `GraphIndex` and `FileInspection.symbol_facts`.
- **`crates/prebase-parser/src/resolver.rs`**: Added `pub(crate) fn find_enclosing_crate` and submodule-relative `use foo::Bar;` lookup inside `lib.rs` / `main.rs` / `mod.rs` (Step 4b), eliminating the 3 false `UnresolvedInternalTarget` warnings on `crates/prebase-core/src/architecture.rs:7:13`, `:7:37`, and `:7:52`.
- **`crates/prebase-parser/src/ast.rs` & `analyzer.rs`**:
  - Implemented single-parse `parse_file_facts` (`ParsedNamedBinding`, `ParsedReference`, `ParsedFileFacts`) with lexical shadow scoping, qualified-reference shadow guards, and hard bounds (`depth <= 64`, `definitions <= 256`, `bindings <= 512`, `references <= 512`).
  - Implemented Phase 2 symbol resolution (`resolve_exported_symbol` bounded at `depth <= 8` with cycle `visited` set and ambiguous glob rejection; `resolve_rust_symbol_specifier` for `crate::` re-exports and aliases) and bumped `EXTRACTION_CACHE_VERSION` to `2`.
  - Created `crates/prebase-parser/tests/campaign35_symbol_corpus_tests.rs` (3/3 passing across Rust, JS/TS/JSX/TSX, and Python/.pyi).
- **`crates/prebase-cli/src/commands/inspect.rs`**, **`frontend/src/types/graph.ts`**, **`frontend/src/inspector/Inspector.tsx`**, **`frontend/src/app/App.css`**:
  - Exposed `symbol_facts` in `prebase --json inspect`.
  - Rendered `[data-testid="file-symbol-facts"]` in `Inspector.tsx` using dedicated `.symbol-item-row` (non-interactive defs), `.symbol-item-btn` (clickable outgoing/incoming cross-file symbol navigation), `.type-badge.small`, `aria-hidden="true"` on icons, and `aria-label` on each list.

---

## 2. Verification & Audit Summary
- **Full Check & Release Build**: `./scripts/check.sh` (964/964 frontend Vitest tests across 84 files, `tsc --noEmit`, Vite bundle, `cargo fmt --check`, `cargo clippy -- -D warnings`, all workspace Rust tests) and `./scripts/build.sh` -> **PASSED**.
- **Release Evaluation & Compliance**:
  - `scripts/smoke_test_release_binary.py`: **14/14 PASSED**.
  - `scripts/verify_license_compliance.py`: **PASSED**.
  - `scripts/real_product_cli_evaluation.py`: **PASSED** (Repo A, Repo B, Repo C, failure modes).
  - `scripts/benchmark.sh`: **5/5 tiers PASSED** (`100` modular_cycle 480ms, `100` deep_chain 162ms, `500` dense_hub 161ms, `500` sparse_areas 165ms, `1000` modular_cycle 169ms).
- **Browser E2E & Stress Suites**:
  - `scripts/verify_campaign35_symbol_and_ai_browser.py` (registered in `.github/workflows/ci.yml` for Unix & Windows): **PASSED** (5/5 pre-polish + post-polish release run).
  - `scripts/verify_area_exploration_browser.py` (5/5), `scripts/verify_ai_infrastructure_browser.py` (5/5), `scripts/verify_campaign34_canonical_graph_browser.py` (3/3), `scripts/verify_campaign33_area_rearrangement_and_motion_browser.py` (3/3), `scripts/verify_orb_browser.py`, `scripts/verify_ai_lifecycle_browser.py`, `scripts/verify_campaign26_area_hubs_analysis_and_compact_ai_browser.py`, `scripts/verify_campaign32_graph_identity_interaction_and_navigation_browser.py`: **PASSED**.
- **Specialist Audits**:
  - `security-reviewer`: Verified AI trust boundaries, path traversal guards, strict CSP/loopback test isolation, and bounded AST recursion (`depth <= 64`, `bindings <= 512`).
  - `code-reviewer-editor`: Verified clean Ponytail structure, qualified shadow guards, and 0 compiler/clippy warnings.
  - `ui-ux-reviewer`: Audited `test-results/campaign35-browser/` (`01-inspector-symbols-dark.png`, `02-inspector-symbols-light.png`, `03-inspector-symbols-narrow.png`, `04-analysis-ai-advice-dark.png`) against `.agents/skills/prebase-ui-audit/SKILL.md`.
