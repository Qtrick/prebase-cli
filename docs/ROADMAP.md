# PreBase CLI — Development Roadmap

This document tracks PreBase's internal development roadmap and campaign handoffs.

## Completed Foundation
- **Campaign 01**: Repository Navigation, Unified Search, Folder Exploration, Architectural Group Discovery, and Git Branch Navigation Infrastructure.
- **Campaign 02**: Non-Destructive Git Branch Exploration, Revision-Aware Repository Architecture, Two-Branch Visual Comparison, Divergent Commit Exploration, and CI Recovery.
- **Campaign 03**: Secure Google Gemini BYOK AI Infrastructure, OS Vault Credential Storage, Evidence Screening, and Explicit Consent Flows.
- **Campaign 04**: Repository, Architectural Area, Branch Comparison, and Commit Comparison Intelligence.
- **Campaign 05**: Single-File Intelligence, Product-Level Change Impact, and Extensible Model Capability Filtering.
- **Campaign 06**: Adaptive AI Model/Budget Routing, Per-Repo Optional Confirmation Policy, Two-Dimensional Relationship Intelligence (`RelationshipOverview`), Native Windows x86_64 Support, and Public README Rewrite.

- **Campaign 07 — Workspace reliability and architectural comparison**:
  - Bounded AI operation lifetime, captured revision results, cancellation and response validation.
  - Dedicated Settings and canonical Analysis destinations, authored path/comparison controls, optional navigation help.
  - Directed relationships/evidence, validated rename continuity, area membership/coupling and per-side SCC deltas. Contract: `GET /api/v1/git/compare/architecture`, pinned SHA pair or selected commit/parent; `canonical-static-v1` includes side coverage/uncertainty and canonical edge references.
- **Campaign 08 — Branch Intelligence, AI Reliability, and Product Polish**:
  - 3-platform CI recovery, `maxItems` schema alignment & bounded overflow condensation, stage latency instrumentation, durable per-repo transmission approvals, preview/pending/status/analysis/identical-comparison UI polish, canonical structural evidence in branch/commit AI, deterministic multi-branch analysis (up to 4 candidate branches), and optional `prebase.multi_branch_overview.v1` AI synthesis.
- **Campaign 09 — Repository Agent, Similarity Map, and AI Experience**:
  - CI recovery (Windows Clippy `daemon.rs`, Ubuntu/macOS Playwright reliability).
  - AI panel CSS cascade & citation label polish (`formatCitationLabel` with basename disambiguation and Base/Target side), ordered workflow steps, and `Open in chat` / `Ask about this` handoffs.
  - Gemini `:streamGenerateContent?alt=sse` streaming (`SseGenerateAssembler`) and `POST /api/v1/ai/execute/stream` NDJSON/SSE activity timeline.
  - **Ask PreBase** (`AiTaskKind::RepositoryChat`, `prebase.repo_chat.v1`): question-conditioned `GraphIndex` retrieval, bounded read-only tool loop (`search_repository`, `inspect_file`, `read_source_excerpt`, `trace_dependency`, `inspect_impact`, `get_analysis_coverage`) with `thoughtSignature` preservation, and dedicated `ChatPage` left-nav workspace.
  - **Spatial Branch Similarity Map** (`POST /api/v1/git/compare/similarity`, `sim-v1`): symmetric cohort-independent Jaccard distances across History, File content, and Static architecture lenses, rendered via client-side 2D Classical MDS + Kruskal stress / Reference-Radial fallback. See [Campaign 09 Decision Record](implementation/CAMPAIGN_09_DECISION_RECORD.md).
- **Campaign 10 — Integrated Graph + Agent Workspace, True AI-Off Mode, Shared Design System & Windows Recovery**:
  - Windows CI recovery (`crates/prebase-cli/src/commands/daemon.rs` unused `mut` fix).
  - Server-enforced AI-off master switch (`sync_preferences_from_disk` + `sync_and_require_enabled` across `get_settings`, `prepare_task`, `execute`, `test_connection_and_refresh_models`, `ensure_eligible_catalog`, `resolve_active_key`, and tool-loop rounds), consent distinction (`consent_confirmed: false` on auto-send), and bounded-await terminal stream delivery (`AiEventEmitter`).
  - Shared design system (`color-scheme`, `accent-color`, `:where(...)` form baseline, `.ai-target-link`, unified `.ai-citation-chip`, composer focus & disabled contrast).
  - Integrated workspace shell: contextual left inspector, central Network/History/Analysis/Settings workspace, compact bottom navigation bar, keyboard/pointer-resizable splitters, and docked/expanded **Ask PreBase** right pane backed by lifted `useChatController` ownership. See [Campaign 10 Decision Record](implementation/CAMPAIGN_10_DECISION_RECORD.md).
- **Campaign 11 — Composer, Model Controls, Settings Typography, Workspace Motion & Three-Platform Recovery**:
  - Recovered Ubuntu/macOS `verify_ai_infrastructure_browser.py` isolated-HOME async toggle failure and Windows `open_windows_state_handle` `READ_CONTROL` ACL error (`SetSecurityInfo` code 5).
  - Server-enforced `AiPreferences` v4 `disabled_models` allow/deny policy with `.ai_settings.lock` cross-daemon RMW, `policy_generation` invalidation, deprecation migration (`gemini-2.5-flash` -> `gemini-3.5-flash-lite`, `gemini-2.5-pro` -> `gemini-3.8-flash`), capability-driven reasoning effort (`thinkingLevel` vs `thinkingBudget` exclusivity), and per-request `ExecutionOptions` + `payload_digest`/`AiCacheKey` binding.
  - Viewport-centered `.bottom-nav` CSS Grid, Settings `.ai-help-text` typography & **Models** availability toggles, unified Antigravity-inspired **Ask PreBase** composer at `300px` minimum width with `+` repository attachment & themed keyboard-accessible `ModelPicker`, and reduced-motion-aware pane/view presence transitions. See [Campaign 11 Decision Record](implementation/CAMPAIGN_11_DECISION_RECORD.md).
