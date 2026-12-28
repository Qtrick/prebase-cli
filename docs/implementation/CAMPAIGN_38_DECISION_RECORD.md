# Campaign 38 Decision Record: Test & Workflow Operational Intelligence, Agent CLI, and CI Recovery

**Campaign:** 38 (Campaign 5 of 7)  
**Baseline:** `main` @ `3d70c0b7b7065eb509ea24def6b2138a35105d45` (CI Run #87 `52147920386`)  
**Scope:** CI #87 recovery (macOS/Ubuntu toolbar height wrap + Windows watcher binary resolution), C37 carryovers (`yaml-rust2` bounded YAML parser, freshness alert episode lifecycle, mixed-edge semantics, cache byte accounting), canonical `1.4.0` operational graph intelligence, `prebase checks` + `--relationship-scope operational` CLI/server APIs, and `Inspector` / `PathExplorer` UI integration.

---

## 1. Context & CI #87 Audit

Before implementation, live GitHub Actions Run #87 (`52147920386`) was audited:
- **`macos-latest` (`161251827170`) & `ubuntu-latest` (`161251827252`)**: Failed at `scripts/verify_campaign13_sidebar_browser.py:346` (`toolbarH jumped during left-pane open: baseline=50, observed=84/83`). At `1260x840` with the right pane open, `.main-content` crosses `580px` while the left pane animates open, triggering C37's `@container workspace (max-width: 580px)` `flex-wrap: wrap` rule on `.primary-toolbar`.
- **`windows-latest` (`161251826894`)**: Failed in `scripts/verify_watcher_feedback_loop.py` because it hardcoded `target/release/prebase` instead of resolving `PREBASE_BIN` / `target/release/prebase.exe`.

---

## 2. Decisions Made

### Gate A — CI #87 Recovery
- Removed the `@container workspace (max-width: 580px)` wrapping rule on `.primary-toolbar` in `frontend/src/app/App.css`, hiding `.mode-short-label` and `.search-kbd-hint` below `620px` instead so `.primary-toolbar` stays strictly single-row (`50px`) across all viewport/pane widths while keeping `.search-input >= 160px` at `1024x768`.
- Added shared `resolve_prebase_binary(ROOT_DIR)` in `scripts/browser_test_helpers.py` and adopted it across `verify_watcher_feedback_loop.py`, `verify_behavioral_regression_browser.py`, and `verify_campaign38_operational_intelligence_and_agent_cli_browser.py`.

### Gate B — C37 Carryovers & Freshness Lifecycle
- Added `yaml-rust2 = "0.13"` and `crates/prebase-parser/src/yaml_safe.rs` (`parse_yaml_safe`) enforcing strict bounds (`MAX_YAML_BYTES = 512 KiB`, `MAX_YAML_EVENTS = 8192`, `MAX_YAML_DEPTH = 48`, `MAX_YAML_SCALAR_BYTES = 16 KiB`, `MAX_YAML_COLLECTION_ITEMS = 512`) and rejecting aliases, duplicate keys, and multi-document streams while preserving YAML 1.2 unquoted `on` keys.
- Updated `crates/prebase-parser/src/api_contracts.rs` to use `parse_yaml_safe`, comment-free Vite proxy location tracking, route sanitization (`sanitize_route_display`), and JSON Pointer validation (`validate_json_pointer`).
- Updated `estimate_revision_bytes` (`crates/prebase-server/src/revision.rs`) and `ExtractionCache::insert` (`crates/prebase-parser/src/analyzer.rs`) to account for `interface_edges`, `operational_edges`, `workflow_jobs`, `inline_tests`, `service_orders`, and `package_scripts`.
- Added monotonic `observedRevision` tracking in `frontend/src/app/App.tsx` and continuous `stale:active` / `unknown:active` episode keys in `frontend/src/transport/statusInfo.ts` so `X` dismissal persists across revisions within a single stale incident and resets on `'live'`.

### Gate C & D — Canonical Operational Graph (`1.4.0`) & Extractors
- Bumped `GRAPH_SCHEMA_VERSION` to `"1.4.0"` in `crates/prebase-core/src/model.rs` and `contracts/canonical-graph.schema.json`, adding `OperationalEdge`, `OperationalRelationCategory` (`TestReference`, `CheckInvocation`, `LocalWorkflowReuse`, `ServiceDependency`), `OperationalEvidence`, `WorkflowJobFact`, `InlineTestFact`, `ServiceOrderFact`, `PackageScriptFact`, `OperationalCoverageSummary`, `RelationshipScope::Operational`, `ScopedHopLayer::Operational`, and `includes_operational`.
- Added single-pass AST `inline_tests` extraction (`EXTRACTION_CACHE_VERSION = 5`) in `crates/prebase-parser/src/ast.rs` for Rust `#[test]`/`#[cfg(test)]`, JS/TS `describe`/`it`/`test`, and Python `def test_*`.
- Added `crates/prebase-parser/src/operational.rs` for test references, GitHub Actions workflow jobs/`needs`/local `uses`/literal `run:` commands, local `.sh` script calls, `package.json` scripts, and Docker Compose `build`/`depends_on` edges using bounded literal path resolution (`resolve_repo_path`).

### Gate E & F — Agent CLI, Server Endpoints, & UI Integration
- Added `query_related_checks` in `crates/prebase-core/src/checks.rs` returning `RelatedChecksResponse` (`schema_version = "1.0.0"`) with `direct_references`, `possible_impact`, `check_invocations`, and `suggested_commands` (`executed: false`, `review_required: true`, validated against shell metacharacters).
- Added `prebase checks <FILE> [PATH]` (`crates/prebase-cli/src/commands/checks.rs`) and `--relationship-scope operational` on `inspect`/`path`/`deps`/`dependents`, plus `/api/v1/checks/*file_id`, `/api/v1/edges/*edge_id` operational fallback, and `/api/v1/dependency-path?scope=operational` on `crates/prebase-server`.
- Wired `Tests & workflows` scope in `App.tsx`, `Checks` scope in `PathExplorer.tsx`, `Tests & Workflows` + `Related Checks` panels in `Inspector.tsx` (with `Not run` badges and POSIX-quoted copy), and `prebase --json checks` hints in `agentHandoff.ts`.

---

## 3. Alternatives Considered & Rejected
- **Ad-hoc regex YAML scanning**: Rejected in favor of `yaml-rust2` with strict structural/event/alias limits (`yaml_safe.rs`).
- **Auto-executing suggested check commands**: Rejected on security and determinism grounds; commands remain strictly read-only metadata (`executed: false`, `review_required: true`).
- **Separate client-side check inference**: Rejected in favor of a single authoritative backend `query_related_checks` function shared by CLI `--json checks` and `/api/v1/checks/*file_id`.

---

## 4. Security & Safety Controls
- Zero command execution in `prebase-parser`, `prebase-core`, and `prebase-cli/src/commands/checks.rs`.
- Strict literal path containment (`resolve_repo_path` rejects `$`, `*`, URLs, root/prefix components, `..` underflow, and unindexed files).
- Shell metacharacter validation (`is_safe_command_token`, `is_safe_script_name`) in `checks.rs` and POSIX quoting (`shell_quote_arg`) in CLI and UI command copy.
- All `/api/v1/checks/*` endpoints sit behind `host_and_auth_middleware` and `security_headers_middleware` and clamp `depth` (`1..=6`) and `limit` (`1..=100`).

---

## 5. Verification Summary
- `cargo fmt --all && ./scripts/check.sh && ./scripts/build.sh && ./scripts/package.sh`: All frontend Vitest suites (85 files, 973 tests), TypeScript check, Clippy, Rust workspace unit/integration tests, release build, and tarball packaging passed.
- Release binary smoke test, Apache-2.0 license compliance, CLI workflow suite (including `prebase --json checks` and `prebase inspect --relationship-scope operational --json`), 5-tier performance benchmarks, and Campaign 22 resource efficiency passed.
- 5/5 browser repeatability loops passed for `verify_campaign13_sidebar_browser.py`, `verify_behavioral_regression_browser.py`, `verify_watcher_feedback_loop.py`, `verify_campaign37_api_contracts_and_freshness_browser.py`, and `verify_campaign38_operational_intelligence_and_agent_cli_browser.py`, plus `verify_campaign34`, `verify_campaign35`, and `verify_campaign36`.
- Specialist reviews (`security-reviewer`, `code-reviewer-editor`, `ui-ux-reviewer`) completed; all identified findings were remediated and re-verified.

---

## 6. Known Limitations & Non-Claims
- Local macOS `arm64` tests and 5x browser loops establish local readiness; remote GitHub Actions (`macos-latest`, `ubuntu-latest`, `windows-latest`) cannot be claimed green until pushed and executed on GitHub Actions.
- Static operational extraction intentionally ignores dynamic shell variables (`$VAR`, `${{ ... }}`), globs, and remote URLs; `RelatedChecksResponse` reports static relationships rather than runtime test pass/fail results.
- In accordance with repository governance, all changes remain uncommitted in the working tree for human review.
