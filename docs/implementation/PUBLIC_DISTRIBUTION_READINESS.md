# PreBase CLI — Public Distribution Readiness & Release Plan

**Status:** Campaign 42 lean 3-target distribution engineering implemented in working tree. **No public npm packages, `@prebase` namespace ownership/reservations, `v*` tags, or GitHub Releases have been published.** Public publication, scope reservation, and daemon version-continuity lifecycle are explicitly reserved for Campaign 43 after owner review.

---

## 1. Architecture & User Prerequisites

PreBase CLI (`prebase-cli` v0.1.0, Apache-2.0) compiles to a **single native executable** with production React assets embedded at build time via `prebase-assets/build.rs`. Running `prebase` (or `prebase map`) starts an authenticated loopback HTTP server (`127.0.0.1`) and opens the local browser UI.

- **Single Installer Channel (npm):** Users will install via `npm install -g @prebase/cli` (requiring Node.js >= 22 LTS and npm), which resolves exactly one platform-native `optionalDependencies` package and exposes the `prebase` command.
- **No User Rust or Python Dependency:** End users installing via npm never compile Rust or install Python. `git` in `PATH` is required for Git-dependent features, and a contemporary browser is required for the graphical UI.
- **Authoritative Binary Source (GitHub Releases):** GitHub Releases hold the 3 canonical native archives + `.sha256` sidecars, the 4 manufactured `.tgz` tarballs, and `release-manifest.json` (not a separate Homebrew or WinGet channel).

---

## 2. Lean Launch Platform Matrix (3 Targets, 4 npm Packages)

| Platform | Rust Target Triple | Canonical Native Archive | Proposed npm Package | Runtime & Verification Floor |
|---|---|---|---|---|
| macOS Apple Silicon | `aarch64-apple-darwin` | `prebase-macos-aarch64.tar.gz` | `@prebase/cli-darwin-arm64` | Native ARM64 Node.js >= 22 LTS; tested on `macos-latest` CI & local Apple Silicon |
| Linux x86_64 glibc | `x86_64-unknown-linux-gnu` | `prebase-linux-x86_64.tar.gz` | `@prebase/cli-linux-x64-gnu` | Node.js >= 22 LTS; built/tested on `ubuntu-24.04` x64 glibc |
| Windows x64 | `x86_64-pc-windows-msvc` | `prebase-windows-x86_64.zip` | `@prebase/cli-win32-x64` | Node.js >= 22 LTS; Windows 11 x64 intended client baseline (CI verified on `windows-latest` hosted Windows Server x64; physical Windows 11 desktop confirmation tracked in C43) |
| **Wrapper** | — | — | `@prebase/cli` | Thin Node.js launcher (`bin/prebase.js`, `engines.node >= 22.0.0`), zero install scripts, zero network downloads |

### Explicitly Unsupported Targets (Fail Closed)
- Intel Macs (`x86_64-apple-darwin`) and Rosetta x64 Node processes on Apple Silicon (removed from active distribution; launcher instructs users on Apple Silicon to run native ARM64 Node.js).
- Linux musl / Alpine (`ld-musl-*` or unverifiable glibc runtime).
- Linux ARM64, Windows ARM64, 32-bit architectures, and EOL Node.js (< 22).
- Homebrew (`packaging/homebrew/`) and WinGet (`packaging/winget/`) channels were intentionally removed to keep initial launch surface lean.

---

## 3. Canonical Artifact Inventory & Provenance

Generated and strictly validated by [`scripts/generate_distribution.py`](../../scripts/generate_distribution.py):
- **3 Native Archives:** `prebase-macos-aarch64.tar.gz`, `prebase-linux-x86_64.tar.gz`, `prebase-windows-x86_64.zip` (each strictly containing `prebase` / `prebase.exe`, canonical Apache-2.0 `LICENSE`, and `NOTICE.md`).
- **3 Native Checksum Sidecars:** `*.sha256` matching exact archive hashes.
- **4 npm Tarballs:** `prebase-cli-0.1.0.tgz`, `prebase-cli-darwin-arm64-0.1.0.tgz`, `prebase-cli-linux-x64-gnu-0.1.0.tgz`, `prebase-cli-win32-x64-0.1.0.tgz` packed from isolated staging directories with verified byte-for-byte native binary payload hash parity.
- **1 Machine-Readable Manifest:** `release-manifest.json` (schema `2.0.0`) linking commit SHA, version, native archive hashes/sizes, native executable hashes/sizes, and npm tarball hashes/integrity/sizes.

---

## 4. Clean-Machine Rehearsal & Commands

[`scripts/rehearse_npm_distribution.py`](../../scripts/rehearse_npm_distribution.py) runs a disposable loopback-only (`127.0.0.1`) npm test registry (zero uplinks, full request log audit) and executes:
1. Authoritative verification of all 4 packed tarballs against `release-manifest.json`, expected commit SHA, templates, legal bytes, and executable headers prior to registry seeding.
2. Single command `npm install -g @prebase/cli` into an isolated clean prefix, cache, `HOME`, and `PATH`.
3. Verification that only `@prebase/cli` and the single host-matching platform package are physically installed (zero duplicates) with exact binary SHA-256 parity.
4. Full CLI + HTTP + embedded SPA + Playwright browser verification (deterministic commit selection, inspector SHA, Network metrics, Analysis coverage) through the installed `prebase` shim (`scripts/smoke_test_release_binary.py` + headless Chromium check).
5. Separate real `npm install @prebase/cli --omit=optional` omission test vs. induced missing-package test, `npm uninstall -g @prebase/cli` (preserving Git repository files, `.prebase/`, and persisted `ai_settings.json` preferences), `--ignore-scripts` clean reinstall, and genuine next-patch (`--upgrade-next-patch`) upgrade + version-pin rollback rehearsal.

**Note on running daemons during manual upgrade/uninstall:** Because `DaemonSession` compatibility checks do not yet enforce binary version matching (reserved for Campaign 43), always run `prebase stop` on active repositories before upgrading or uninstalling (especially on Windows where running `.exe` files are locked).

---

## 5. Owner Verification & Release Workflow (Campaign 42 vs. Campaign 43)

### Campaign 42 Verification Sequence (Non-Publishing)
1. Inspect uncommitted working tree (`git status`, `git diff`), then manually commit and push to `main`.
2. Confirm all 4 Continuous Integration checks (`ubuntu-latest`, `macos-latest`, `windows-latest`, `CI Aggregate Gate`) succeed on that exact `main` commit SHA.
3. Trigger **GitHub Actions -> Release -> Run workflow** on `main` (`rehearsal: true`; Python 3.11 + Node 22) to run read-only `verify`, 3 native builds, `assemble-release`, 3-OS clean-machine `verify-npm-install` (bound to `release-manifest.json` + exact SHA), and `release-gate` receipt validation without tagging or publishing. See [`docs/implementation/CAMPAIGN_42B_CLOSURE_RECORD.md`](./CAMPAIGN_42B_CLOSURE_RECORD.md) for current gate status and evidence.

### Deferred to Campaign 43 (Requires Separate Owner Authorization)
- Confirming/claiming npm `@prebase` scope ownership (or consistent rename if unavailable) and configuring npm Trusted Publishing (OIDC).
- Owner-authorized first `vX.Y.Z` tag creation, draft release inspection/publication, and public npm publish.
- Daemon version compatibility (`DaemonSession` binary/protocol version check, live upgrade/restart/rollback, Windows locked-binary upgrade UX).
- Physical Windows 11 desktop default-browser launch confirmation (`prebase map` without `--no-open`), dist-tag promotion/rollback runbook, and future platform expansion (Linux ARM64, Windows ARM64, etc.).
