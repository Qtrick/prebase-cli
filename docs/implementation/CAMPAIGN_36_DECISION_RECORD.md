# Campaign 36 Decision Record: Build, Configuration & Resource Intelligence; AI-Ready Fix Handoff; Green CI

**Date**: 2026-12-26  
**Baseline Commit**: `450319e2bc8e64992e50c44c30eaf145de7e54bb` (`main`, Continuous Integration `#85` run `51901104922`, green across `macos-latest`, `ubuntu-latest`, and `windows-latest`)  
**Status**: Completed locally and verified against the final `target/release/prebase` build (uncommitted in working tree per strict no-commit governance; remote CI for these uncommitted edits is pending owner push).

---

## 1. Research & Design Decisions
- **Cargo Manifests & Workspaces** (`doc.rust-lang.org/cargo/reference/specifying-dependencies.html`, `workspaces.html`, `build-scripts.html`): Modeled `[workspace.members]`/`exclude` as `WorkspaceMembership` (never dependency edges) and `[dependencies]`/`[dev-dependencies]`/`[build-dependencies]`/`[target.*]`/`[workspace.dependencies]`/`[lib]`/`[[bin]]`/`package.build` as `DeclaredEdge`s. Rejected invoking `cargo metadata` to keep analysis 100% static and offline.
- **npm & TypeScript Configs** (`docs.npmjs.com`, `typescriptlang.org/tsconfig/extends.html`, `project-references.html`): Supported explicit `file:`/`link:`/`workspace:` local specs, bounded `scripts` path tokens, `tsconfig` `extends` (single/array with cycle guard), `references`, and bounded `files`. Rejected guessing local packages by bare npm name when semver registry deps are used.
- **Python Packaging & Static Web Assets** (`packaging.python.org/en/latest/specifications/pyproject-toml/`, `vite.dev/guide/assets`): Supported `[tool.poetry.dependencies]` local `path`, `requirements*.txt` `-r`/`-c`/`-e`, HTML `<script src>`/`<link href>`/`<img src>`/`<source src>` (with Vite project-root `/` + `public/` resolution), CSS `@import`/`url(...)`, and Rust `include!`/`include_str!`/`include_bytes!`/`cargo:rerun-if-changed=`.
- **AI-Ready Agent Handoff** (`docs.github.com/en/copilot/tutorials/cloud-agent/get-the-best-results`, `ai.google.dev/gemini-api/docs/structured-output`, OWASP LLM Prompt Injection Cheat Sheet, Linear Copy-as-Markdown, Nx `DependencyType`, Zed Debugger, Raycast 2.0): Generated `agent_handoff` in tandem with `AnalysisIssueAdvice` inside a single authorized Gemini request, keeping verified snapshot facts separate from model hypotheses, using adaptive backtick fences, and defaulting source excerpts to `false` on copy.

---

## 2. Architecture & Data Flow
1. **Single Canonical Snapshot (`CURRENT_SCHEMA_VERSION = "1.2.0"`, additive & backward-compatible with `1.0.0`/`1.1.0`)**:
   - `crates/prebase-core/src/model.rs`, `graph.rs`, `index.rs`, and `contracts/canonical-graph.schema.json`: Added `RelationshipScope` (`source | declared | all`), `DeclaredRelationCategory` (`PackageDependency | ConfigReference | BuildInput | ResourceReference | ArtifactBridge`), `DeclaredEvidence`, `DeclaredEdge`, `WorkspaceMembership`, `DeclaredCoverageSummary`, and `ScopedDependencyPathResult`.
   - `snapshot.edges` and source degree counts remain 100% source-only by default.
2. **Single-Pass Extraction (`crates/prebase-parser/src/declared.rs`, `ast.rs`, `analyzer.rs`, `EXTRACTION_CACHE_VERSION = 3`)**:
   - Reuses parsed `Cargo.toml`, `package.json`, `tsconfig*.json`, `pyproject.toml`, `requirements*.txt`, HTML/CSS, and AST `resource_literals`/`artifact_signals` (`RustEmbed` `#[folder = "..."]` + `vite.config.*` `build.outDir`) without re-parsing or executing untrusted configs.
   - Enforces path traversal/UNC/drive/Windows reserved device checks (`resolve_dir_relative_literal`), UTF-8 boundary checks, and `depth <= 64` / bounded output caps.
3. **CLI, Server & UI Projection**:
   - CLI (`--relationship-scope source|declared|all` on `inspect` and `path`), Server (`/api/v1/dependency-path?scope=...` returning `400 Bad Request` on invalid scope; `revision.rs` memory accounting updated), and Frontend (`projectSnapshotForScope` in `frontend/src/utils/graphPresentation.ts`, `ProductSelect` scope switcher in `App.tsx`, `Declared Connections` `[data-testid="file-declared-facts"]` in `Inspector.tsx`, and scope radio in `PathExplorer.tsx`).
4. **AI Handoff & C35 Evidence Parity**:
   - `crates/prebase-server/src/ai/evidence.rs`: `prepare_file_overview_bundle` now reuses `GraphIndex::get_symbol_facts` (no redundant `SourceParser` on indexed files), and `prepare_analysis_issue_advice_bundle` includes bounded indexed symbol + declared context.
   - `types.rs`, `gemini.rs`, `service.rs`, `aiResponse.ts`, `agentHandoff.ts`, `AiTaskPanel.tsx`, `App.css`: Added `AgentHandoffPlan` validation with graceful degradation (`agent_handoff_warning`) if only the handoff section fails validation, preserved handoff-only `evidence_ids` in `collect_cited_ids`, fixed duplicate `.ai-verify-list` CSS dimness, and styled `.ai-action-btn` + responsive `.search-box-container`.

---

## 3. Real-Repository Evidence (PreBase Self-Analysis)
- **Cargo**: `10` internal `PackageDependency` pairs across `crates/*`, `6` workspace members.
- **HTML Entry (`frontend/index.html`)**: `4` `ResourceReference` targets (`frontend/src/main.tsx`, `frontend/public/favicon.svg`, `frontend/public/favicon-32x32.png`, `frontend/public/favicon.ico`).
- **Frontend → Server Build Bridge**: `crates/prebase-assets/src/lib.rs -> frontend/vite.config.ts` (`ArtifactBridge`, `#[folder = "../prebase-server/dist/"]` matched with `build.outDir`, witness `frontend/vite.config.ts:8#build.outDir`).

---

## 4. Verification, Benchmarks & Specialist Audits
- `./scripts/check.sh` (969/969 Vitest tests across 85 files, `tsc --noEmit`, Vite bundle, `cargo fmt --check`, `cargo clippy -- -D warnings`, all Rust workspace tests including `campaign36_declared_relationships_tests` 3/3 and `campaign36_ai_handoff_wire_tests` 3/3): **PASSED**.
- `./scripts/build.sh` (`target/release/prebase`): **PASSED**.
- `PREBASE_BIN="$PWD/target/release/prebase" python3 scripts/verify_campaign36_declared_relationships_and_agent_handoff_browser.py` (CI Unix + Windows registered in `.github/workflows/ci.yml`): **PASSED** (and 5/5 stress repeat passed prior to final CSS/test polish, re-run and passed after final edit).
- Release suite (`test-runner` on `target/release/prebase` prior to final CSS/Inspector.test fix): `benchmark.sh` 5/5 tiers (`100` modular_cycle 230ms, `100` deep_chain 246ms, `500` dense_hub 194ms, `500` sparse_areas 219ms, `1000` modular_cycle 241ms), `smoke_test_release_binary.py` 14/14, `verify_license_compliance.py`, `real_product_cli_evaluation.py` 21/21, `verify_cli_workflows.py` 44/44, `verify_campaign35_symbol_and_ai_browser.py` 3/3, `verify_campaign34_canonical_graph_browser.py` 3/3, `verify_campaign33_area_rearrangement_and_motion_browser.py` 3/3, `verify_area_exploration_browser.py`, `verify_ai_infrastructure_browser.py`, `verify_ai_lifecycle_browser.py`, `verify_orb_browser.py`, `verify_campaign26_area_hubs_analysis_and_compact_ai_browser.py`, `verify_campaign32_graph_identity_interaction_and_navigation_browser.py` all **PASSED**.
- **Specialist Audits**:
  - `security-reviewer`: **CLEAN PASS** across path normalization, bounds, scope validation, adaptive fencing, and clipboard consent.
  - `code-reviewer-editor`: **PASS** (0 warnings, single-authority Ponytail architecture verified).
  - `ui-ux-reviewer`: Audited `test-results/campaign36-browser/01..08.png` against `.agents/skills/prebase-ui-audit/SKILL.md`; identified narrow search-bar overlap, unstyled `.ai-action-btn`, duplicate `.ai-verify-list`, and missing `PathExplorer` screenshot — all 4 fixed, rebuilt, and re-captured.
- **Note**: AI provider wire & browser tests use `spawn_mock_gemini_server` / loopback mock; live hosted Gemini API was not invoked. Remote GitHub Actions CI is pending owner push.
