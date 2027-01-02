# PreBase CLI

> **Local-first codebase intelligence application featuring interactive 3D/2D Network graphs, Git Temporal DAGs, branch comparison, and optional BYOK Gemini repository explanations, powered by a standalone Rust engine.**

[![Rust 1.99.0](https://img.shields.io/badge/rust-1.99.0-orange.svg)](https://www.rust-lang.org)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![CI](https://github.com/Qtrick/prebase-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/Qtrick/prebase-cli/actions/workflows/ci.yml)

---

## Overview

PreBase is a developer tool for understanding codebase architecture, dependency topologies, and Git branch evolution.

Launched from your terminal, PreBase discovers your repository, analyzes source relationships with a Rust-native Tree-sitter engine, extracts Git commit and branch lineage, and serves an interactive web interface on `127.0.0.1` in your default browser.

- **Standalone Runtime**: Single `prebase` binary with embedded frontend assets (zero Node.js, Electron, or IDE runtime required). Uses your system `git` CLI in `PATH` when inspecting Git repositories.
- **Local-First by Default**: Static indexing, 3D/2D graph exploration, search, path tracing, branch/commit comparison, and static Analysis run 100% locally with zero outbound network calls unless you explicitly enable optional AI features.
- **Workspace Layout**: A contextual left repository/selection inspector, central Network/History/Analysis/Settings workspace, viewport-centered bottom navigation bar, and (when AI is enabled) an independently collapsible, resizable **Ask PreBase** right pane with expanded reading mode, stable slot/surface transitions, and **Settings > Appearance > Disable transitional animations** (which also honors OS `prefers-reduced-motion`).
- **Optional BYOK Gemini Intelligence**: Disabled by default (`Enable AI features` in **Settings > AI & privacy**). When enabled with your own Google Gemini Developer API key, provides evidence-grounded explanations and interactive **Ask PreBase** repository chat with an integrated composer, per-thread model and reasoning-effort selector, repository file attachment, read-only local retrieval tools, and live streaming progress. Turning AI off hides all AI surfaces and blocks all outbound provider and model-catalog requests across running instances while keeping your stored key until you explicitly click **Remove Key** (requests already dispatched to Google cannot be recalled).

---

## Core Capabilities

### 1. Network Graph (3D Overview & 2D Relationship Explorer)
- **3D Architectural Overview**: Deterministic 3D layout with architectural group rings, collision-free area monograms, depth attenuation, unrestricted 360° rotation, cursor-anchored zoom, and live filesystem sync over authenticated SSE. Clicking a file node or architectural area drills smoothly into the unified 2D graph (`Alt+Click` inspects in 3D without leaving the orb).
- **Unified Adaptive 2D Relationship Explorer**: One 2D graph experience for both file and architectural area neighborhoods (`Compact | Detailed` presentation toggle at invariant world positions, critically damped interactive local physics with left-inspector `Balanced` / `Directional` / `Spread out` presets and `Reset layout` for normal neighborhoods, and automatic multi-lane `Dense layout` packing for high-density hubs), with 1-hop/2-hop depth, direction filters, and focus history.
- **Two-File Relationship Intelligence**: Inspect direct edges, indirect paths, shared dependencies/consumers, cycle membership, and optional AI explanations for both connected and unconnected file pairs.
- **Multi-Language Static Analysis**: Tree-sitter parsing across TypeScript/JavaScript (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts`), Rust and Python with `tsconfig.json` alias and extensionless resolution.

### 2. Git-Powered Temporal & Branch Intelligence
- **Revision-Aware Architecture**: Inspect committed Git revisions non-destructively without checking out branches or disturbing your working tree.
- **Commit Ancestry DAG & History Pair Comparison**: Viewport-virtualized topological lane allocation (`Commits | Evolution` linear-segment contraction, `HistoryActivityStrip` overview), anchor-based cursor pagination, merge first-parent diffs, rename-aware file lineage, server-authoritative membership highlighting (`POST /api/v1/git/compare/membership`), `Changes graph` (`POST /api/v1/git/compare/history-graph`) with opt-in `Match equivalent patches` (`git patch-id --stable`), arbitrary two-commit (`Base A -> Target B`) and multi-parent/root comparison inside **History**, round-trip **View in Network** / **Back to History** architectural drill-out, and optional default-off **AI commit grouping** (`Settings > AI & privacy`) that highlights inferred commit themes without mutating DAG order or history.
- **Structural comparison**: Inspect directed relationship changes, renamed file continuity, area membership and coupling shifts, and static cycle changes. Compare pinned branch endpoints or a commit against a selected parent; evidence stays tied to its source revision. Incomplete coverage remains explicit.
- **Branch Selectors & Multi-Branch Visual Comparison**: Keyboard-accessible custom revision pickers (`RevisionSelect`) that fold identical-commit tracking aliases (`= origin/<branch>`) while keeping diverged upstreams and distinct refs accessible, comparing branch tips or divergence from common ancestor with unified file/commit lanes, hotspot filters, inline diff inspection, deterministic multi-branch comparison (up to 4 candidate branches), and a **Snapshot Similarity** / **Spatial Branch Similarity Map** (`sim-v1`) projecting history, file-content, and lazy static-architecture Jaccard distances across up to 16 snapshots via 2D Classical MDS (with Reference-Radial fallback).

### 3. Workspace settings, analysis and navigation
- **Settings**: Open the gear or Settings navigation entry for AI/privacy, appearance, graph behavior, and optional indicators/help. Browser preferences never grant AI transmission permission.
- **Analysis**: Inspect static dependency analysis coverage (discovered, analyzed, partial, unsupported, unresolved imports) and filter parser/import issues separately from the repository overview, including Base/Target diagnostics during comparison.
- **AI results**: Requests retain captured revision provenance across live updates and inspector navigation. A captured explanation is not automatically current; refresh explicitly after source changes.

### Unified search
- **Unified Search (`/` or `⌘K`)**: Search files, folders, and architectural groups across active revisions with keyboard navigation.

---

## Optional AI (BYOK Google Gemini) & Privacy

AI features are **disabled by default** and **off unless you configure your own Gemini Developer API key**.

- **Zero Background Transmission**: No repository data leaves `127.0.0.1` unless you enable AI, supply an API key, and initiate an AI action.
- **Transmission Policy**:
  - **Review data before sending (default)**: Every AI action prepares a bounded local evidence preview (file paths, structural metadata, screened excerpts, and token estimate) that you review and confirm before transmission.
  - **Send on requested action (opt-in per repository)**: You may check *"Don't ask again for this repository"* in the preview or enable it in AI Settings so clicking an AI action sends the bounded payload directly for that repository without a second confirmation dialog. Other repositories still prompt unless explicitly opted in.
  - **Optional automatic summaries (default-off)**: Strictly gated behind explicit opt-in in **Settings > AI & privacy** (`auto_summaries_enabled` and separate per-repo approval), with a `320ms` active-tab dwell timer and zero background execution when inactive or when AI is disabled.
- **Model Availability, Chat Selection & Local Screening**:
  - **Settings vs Chat selection**: **Settings > Models** controls which verified compatible Gemini models are enabled for your workspace (server-enforced across chat, Automatic routing, and inspector explanations). Disabled models are excluded from all pickers and outbound calls. Inside **Ask PreBase**, clicking a named model selects it directly (defaulting to `Medium` thinking effort when supported, or the verified supported default otherwise), while the trailing chevron opens explicit concrete thinking-effort choices; `Automatic` remains available for task-aware model routing without mutating global Settings. Higher reasoning effort may consume additional billed tokens and time.
  - **Local screening**: `.env`, private keys/PEMs, token patterns, excluded directories, and exact-key canaries are screened out locally before preview or transmission.
- **Credential Storage**:
  - Keys can be stored in your OS native credential vault (macOS Keychain, Linux Secret Service, Windows Credential Manager) or kept in memory for the current session only.
  - Keys are write-only and never returned to the browser or written into any repository file.
- **Google Gemini Developer API Terms & Billing** *(reviewed December 1, 2026)*:
  - **Separate API Billing**: Google bills your Google Cloud / AI Studio project directly for Gemini Developer API usage; a consumer Gemini AI subscription does not include Developer API quota.
  - **Paid Tier**: Prompts and responses on paid-tier projects (with active Cloud Billing) are not used by Google to train models.
  - **Unpaid / Free Tier**: Outside the EEA, UK, and Switzerland, Google may use unpaid-tier API prompts and responses for product improvement and human review. Inside the EEA, UK, and Switzerland, unpaid-tier prompts/responses are not used for model training.
  - **Provider logging**: Google separately retains limited safety/abuse logs under its terms. Developer-owned API logging can also retain prompts and responses; it is enabled by default for Generate Content projects created on or after October 26, 2026, with configurable retention and optional dataset sharing. Review your project settings before sending confidential source.
  - Official Google references: [Gemini API Terms](https://ai.google.dev/gemini-api/terms), [Gemini API Data Logging & Privacy](https://ai.google.dev/gemini-api/docs/logs-policy), [Gemini API Pricing](https://ai.google.dev/gemini-api/docs/pricing).

---

### Quick Start (Current Source Build vs. Planned npm Channel)

> **Distribution status:** PreBase is currently installed from source (`./scripts/install.sh` / `.\scripts\install.ps1`). Proposed npm package `@prebase/cli` is **staged and verified in private loopback rehearsal only** — public npm scope ownership confirmation, publication, and `latest` promotion are pending explicit owner action.

#### Supported Launch Platforms (Prebuilt Binary & Planned npm Matrix)
- **macOS Apple Silicon (`aarch64-apple-darwin`)**: native ARM64 hardware and native ARM64 Node.js >= 22 LTS (`@prebase/cli-darwin-arm64`). Intel Macs (`x86_64-apple-darwin`) and Rosetta x64 Node are unsupported.
- **Linux x86_64 glibc (`x86_64-unknown-linux-gnu`)**: modern glibc Linux (built/tested on Ubuntu 24.04 x64 glibc) and Node.js >= 22 LTS (`@prebase/cli-linux-x64-gnu`). Alpine / musl libc and Linux ARM64 are unsupported.
- **Windows x64 (`x86_64-pc-windows-msvc`)**: Windows 11 x64 client baseline (`windows-latest` CI verified; physical Windows 11 desktop confirmation pending) and Node.js >= 22 LTS (`@prebase/cli-win32-x64`). Windows ARM64 is unsupported.
- **User prerequisites**: Supported maintained Node.js >= 22 LTS (`node --version`, `npm --version`) and Git (`git --version`) in `PATH`, plus a regular browser. No Rust, Cargo, Python, Playwright, or PreBase source checkout is required. AI is optional and disabled by default (no mandatory account or API key).

#### Planned Public npm Quick Start (Once Owner Promotes `latest`)
```bash
# 1. Install globally from a regular terminal (no sudo/admin needed; keep optional deps enabled)
npm install -g @prebase/cli

# 2. Verify installation and launch on a repository
prebase --version
cd /path/to/your/git/repository
prebase map
```
- Stop a foreground server with `Ctrl+C`, or stop a detached server (`prebase map --detach`) with `prebase stop` from your repository directory.
- Inspect active server status and running vs. installed versions with `prebase status` (or `prebase --json status`), and see all CLI flags with `prebase --help`.

#### Updates, Pinning/Rollback, and Uninstall (Stop Active Sessions First)
PreBase never auto-updates in the background. Before updating, pinning, or uninstalling, **stop all active PreBase sessions first** (`Ctrl+C` for foreground terminals; `prebase status` / `prebase stop` in each active repository for detached servers — required on Windows so `prebase.exe` is unlocked):
```bash
# Update explicitly to latest
prebase stop
npm install -g @prebase/cli@latest
prebase --version
prebase map

# Pin / roll back to a known-good version (e.g. 0.1.0)
prebase stop
npm install -g @prebase/cli@0.1.0
prebase --version
prebase map

# Uninstall (removes CLI and platform package; preserves your repo files, .prebase/, and saved AI settings)
prebase stop
npm uninstall -g @prebase/cli
```
Saved repository preferences (`ai_settings.json` in your OS user config directory) and repo-local `.prebase/` runtime files (`server.json`, `server.lock`, `server.log`) are preserved across updates and uninstalls. Only if you explicitly want to remove repo-local daemon state after stopping, remove the `.prebase/` folder inside that repository; `npm uninstall` never deletes your repository or saved credentials.

#### Troubleshooting
- **Unsupported Node.js or hardware (Intel Mac / Rosetta / musl / ARM64):** Upgrade to native Node.js >= 22 LTS. On Apple Silicon, confirm `node -p "process.arch"` prints `arm64` (not `x64` under Rosetta). Linux Alpine/musl is unsupported; use a glibc distribution compatible with Ubuntu 24.04 x64.
- **Missing optional native package (`@prebase/cli-*`):** Reinstall without `--omit=optional` (`npm install -g @prebase/cli`).
- **`prebase` command not found (`PATH` / global prefix mismatch):** Check `npm prefix -g`. Ensure `<prefix>/bin` (macOS/Linux) or `<prefix>` (Windows) is in `PATH`, and confirm with `command -v prebase` (Unix) or `Get-Command prebase` / `where.exe prebase` (Windows).
- **Windows locked executable on update/uninstall:** Stop every foreground (`Ctrl+C`) and detached (`prebase stop`) PreBase process, verify `prebase status` reports inactive, then retry `npm install` / `npm uninstall`.
- **Running server version mismatch (`prebase map` refuses reuse):** When you update while a detached daemon is still running on POSIX, `prebase map` refuses to reuse the mismatched daemon; run `prebase stop` then `prebase map`.
- **Port conflict or browser launch failure:** Pass `--port <PORT>` to pick another loopback port, or `--no-open` to print the authenticated `127.0.0.1` bootstrap URL and open it manually (do not share bootstrap URLs).
- **Git not found or global npm permission errors:** Ensure `git` is installed and in `PATH`. If your npm global prefix points to a system directory, configure a user-owned npm global prefix (`npm config set prefix ~/.npm-global`) rather than using `sudo`.
- **Proxy / offline / optional AI:** Offline or air-gapped npm requires an internal mirror/cache; PreBase itself needs zero outbound network calls for core indexing, graphs, history, and analysis.

#### Contributor Installation from Source (macOS, Linux & Windows)
```bash
# macOS & Linux: build & install to ~/.local/bin/prebase
./scripts/install.sh

# Or run from source in development mode
./scripts/dev.sh /path/to/your/repo
```

```powershell
# Windows x64: build & install to %LOCALAPPDATA%\PreBase\bin\prebase.exe
.\scripts\install.ps1

# Or run in development mode
.\scripts\dev.ps1 C:\path\to\your\repo
```

#### Release & Maintainer Runbook
- `.github/workflows/release.yml` builds the 3 canonical native archives, assembles the 4 `@prebase/*` npm tarballs + `release-manifest.json`, and runs clean-machine install + compiled upgrade verification across all 3 platforms.
- `.github/workflows/publish.yml` and `.github/workflows/verify-public-npm.yml` handle fail-closed candidate publication and public registry verification. See [docs/implementation/PUBLIC_DISTRIBUTION_READINESS.md](docs/implementation/PUBLIC_DISTRIBUTION_READINESS.md) and [docs/implementation/OWNER_RELEASE_RUNBOOK.md](docs/implementation/OWNER_RELEASE_RUNBOOK.md).

### Usage
```bash
# Map the current repository and open the web UI
prebase map

# Map a specific repository in 2D or Temporal History view
prebase map --view 2d /path/to/repo
prebase history /path/to/repo

# Query agent-friendly JSON dependency, check, co-change, and evolution views
prebase --json checks src/app.ts
prebase --json inspect src/app.ts --relationship-scope operational
prebase --json cochange src/app.ts --commits 200 --min-support 2
prebase --json evolution --base main~5 --target main --relationship-scope all

# Check or stop a detached server
prebase status
prebase stop
```

---

## Architecture & Development

PreBase is organized as a Rust workspace + React/TypeScript frontend:
- `crates/prebase-core`: Repository scanner, `safe_reader` containment, Tree-sitter AST/import extraction, and `GraphIndex`.
- `crates/prebase-parser`: Multi-language dependency parser.
- `crates/prebase-git`: Non-destructive Git revision/branch/diff/history extraction.
- `crates/prebase-server`: Axum HTTP + SSE server, revision cache, and BYOK Gemini AI subsystem.
- `crates/prebase-cli`: CLI entrypoint, daemon lifecycle, and embedded static frontend serving.
- `frontend/`: Vite + React + TypeScript canvas and inspector application.

Run the full local verification gate:
```bash
./scripts/check.sh
```

See [docs/ROADMAP.md](docs/ROADMAP.md) for the internal development roadmap and upcoming campaign plans.

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE.md](NOTICE.md) for project and third-party attributions.
