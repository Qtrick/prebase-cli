# PreBase CLI — Development Roadmap

This document tracks PreBase's internal development roadmap and campaign handoffs.

## Completed Foundation
- **Campaign 01**: Repository Navigation, Unified Search, Folder Exploration, Architectural Group Discovery, and Git Branch Navigation Infrastructure.
- **Campaign 02**: Non-Destructive Git Branch Exploration, Revision-Aware Repository Architecture, Two-Branch Visual Comparison, Divergent Commit Exploration, and CI Recovery.
- **Campaign 03**: Secure Google Gemini BYOK AI Infrastructure, OS Vault Credential Storage, Evidence Screening, and Explicit Consent Flows.
- **Campaign 04**: Repository, Architectural Area, Branch Comparison, and Commit Comparison Intelligence.
- **Campaign 05**: Single-File Intelligence, Product-Level Change Impact, and Extensible Model Capability Filtering.
- **Campaign 06**: Adaptive AI Model/Budget Routing, Per-Repo Optional Confirmation Policy, Two-Dimensional Relationship Intelligence (`RelationshipOverview`), Native Windows x86_64 Support, and Public README Rewrite.

## Upcoming Campaigns
- **Campaign 07 — Workspace reliability and architectural comparison (implemented, verification tracked separately)**:
  - Bounded AI operation lifetime, captured revision results, cancellation and response validation.
  - Dedicated Settings and canonical Analysis destinations, authored path/comparison controls, optional navigation help.
  - Directed relationships/evidence, validated rename continuity, area membership/coupling and per-side SCC deltas. Contract: `GET /api/v1/git/compare/architecture`, pinned SHA pair or selected commit/parent; `canonical-static-v1` includes side coverage/uncertainty and canonical edge references. Source retrieval always uses that side's exact commit and edge/file identity.
  - Frontend extension points: `ArchitectureComparison`, `architectureQuery`, `architectureMatchesPair`, `canonicalComparisonSnapshots`, and display-only `buildArchitecturePresentation`; synthetic graph IDs are never canonical evidence.
  - Native Windows runtime and live Gemini verification remain separate acceptance gates. See [Campaign 07 evidence](implementation/CAMPAIGN_07.md).
- **Campaign 08 — Branch Intelligence, AI Reliability, and Product Polish**:
  - 3-platform CI recovery, `maxItems` schema alignment & bounded overflow condensation, stage latency instrumentation, durable per-repo `"Don't ask again for this repository"` approvals, preview/pending/status/analysis/identical-comparison UI polish, canonical structural evidence in branch/commit AI, deterministic multi-branch analysis (up to 4 candidate branches), and optional `prebase.multi_branch_overview.v1` AI synthesis.

## Post-Campaign-08 Future Plan Reminder

Revisit the multi-branch divergence and similarity graph requested by the user. Visualize all or selected branches spatially, with nearer branches representing greater measured similarity and farther branches representing greater measured divergence. Research ancestry, source-content and architectural similarity separately, including rebases/cherry-picks and layout distortion, before choosing metrics and implementation.
