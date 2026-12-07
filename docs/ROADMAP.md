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
- **Campaign 12 — Workspace Motion Engineering, Stable Sidebar Geometry, Destination Transitions & Native Windows CI Recovery**:
  - Split Windows directory pinning (`FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES` without `FILE_SHARE_DELETE`) from ACL hardening (`open_windows_acl_handle` + handle-bound `restrict_handle_to_current_user_acl`), closed `ensure_prebase_dir_pinned` / `remove_session_if_owned` TOCTOU gaps, and fixed `.github/workflows/ci.yml` Windows exit propagation. *(Native Windows runtime pending CI.)*
  - Separated outer clipping slots (`.left-inspector-slot`, `.agent-pane-slot`) from fixed-width inner content surfaces so opening/closing never triggers continuous text reflow; coordinated docked <-> expanded transitions and `inert` retirement; preserved 3D orb camera across destination unmounts (`persistedNetworkCameraRef`).
  - Added `WorkspacePreferences.disableTransitionalAnimations` under **Settings > Appearance** and unified live `motionPolicy.ts` (`data-motion="disabled"` + `prefers-reduced-motion`) across CSS transitions, `usePresence`, portals, and programmatic smooth scrolling. See [Campaign 12 Decision Record](implementation/CAMPAIGN_12_DECISION_RECORD.md).
- **Campaign 13 — Symmetric Sidebar Motion, Toolbar Shiver Elimination, Card Refinements & CI Recovery**:
  - Removed unused Windows `ensure_prebase_dir` wrapper (`#[cfg(not(windows))]`) and migrated the Windows junction test to `ensure_prebase_dir_pinned`; synchronized `useMotionPolicy` via `useIsomorphicLayoutEffect` and Playwright `expect(root).to_have_attribute('data-motion', ...)`. *(Native Windows execution pending CI.)*
  - Kept outer pane slots mounted at `width: 0; inert` when closed + coupled splitters (`0 <-> 6px`) for symmetric left/right reveal parity; added `finishEnter` + `data-toolbar-lock` + single-row `.primary-toolbar` (`50px`) to eliminate mid-motion toolbar shiver.
  - Refined Repository identity (`main` + `Compare`) and AI action (`Understand repository` / `Ask about this`) cards to fill card width with matched heights and added `scripts/verify_campaign13_sidebar_browser.py` across all CI jobs. See [Campaign 13 Decision Record](implementation/CAMPAIGN_13_DECISION_RECORD.md).
- **Campaign 14 — Visual Identity, Graph-Aware Ask PreBase & CI Recovery**:
  - Recovered strict-CSP `EvalError` in `scripts/verify_campaign13_sidebar_browser.py` via CSP-safe `page.evaluate(...)` polling and aligned Windows `safe_reader.rs` directory rejection (`NotARegularFile`) without weakening reparse/containment guards. *(Native Windows runtime pending CI.)*
  - Refined Dark (`Midnight Slate` `#0d111a` / `#7c8aff`) and Light (`Porcelain Indigo` `#f1f4fa` / `#4554b1`) themes, centered AI action card controls, and scoped `Ask about this` strictly to selected graph items (hiding generic `Ask about this` on Repository Overview).
  - Implemented typed `GraphContextReference` across File, Dependency Edge, Area, Folder, Area Connection, Area Set, and File Pair selections, fixed active-thread attachment & immutable sent-turn snapshots in `useChatController` / `ChatPage`, and bound validated graph references into backend `evidence.rs`, `payload_digest`, `AiCacheKey`, and `repo_chat.v2`. See [Campaign 14 Decision Record](implementation/CAMPAIGN_14_DECISION_RECORD.md).
