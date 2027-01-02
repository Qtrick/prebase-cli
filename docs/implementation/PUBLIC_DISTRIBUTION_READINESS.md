# PreBase CLI — Public Distribution Readiness & Release Plan

**Status:** Campaign 43 / 43B launch engineering implemented in working tree. **No public npm packages, `@prebase` namespace ownership confirmation, `v*` tags, or GitHub Releases have been published yet.** Owner commit/push, exact-SHA CI (66 Unix / 54 Windows suites), manual `rehearsal=true` Release workflow, tag verification, account ownership confirmation, and explicitly authorized publication remain gated checkpoints.

---

## 1. Architecture & User Prerequisites

PreBase CLI (`prebase-cli` v0.1.0, Apache-2.0) compiles to a **single native executable** with production React assets embedded at build time via `prebase-assets/build.rs`. Running `prebase` (or `prebase map`) starts an authenticated loopback HTTP server (`127.0.0.1`) and opens the local browser UI.

- **Single Installer Channel (npm):** Users install via `npm install -g @prebase/cli` (requiring Node.js >= 22 LTS and npm), which resolves exactly one platform-native `optionalDependencies` package and exposes the `prebase` command.
- **No User Rust or Python Dependency:** End users installing via npm never compile Rust or install Python. `git` in `PATH` is required for Git-dependent features, and a contemporary browser is required for the graphical UI. AI is strictly optional and disabled by default (no mandatory account or API key).
- **Authoritative Binary Mirror (GitHub Releases):** GitHub Releases hold the 3 canonical native archives + `.sha256` sidecars, the 4 manufactured `.tgz` tarballs, and `release-manifest.json` as an integrity/support mirror (not a second marketed installer).

---

## 2. Lean Launch Platform Matrix (3 Targets, 4 npm Packages)

| Platform | Rust Target Triple | Canonical Native Archive | Proposed npm Package | Runtime & Verification Floor |
|---|---|---|---|---|
| macOS Apple Silicon | `aarch64-apple-darwin` | `prebase-macos-aarch64.tar.gz` | `@prebase/cli-darwin-arm64` | Native ARM64 Node.js >= 22 LTS; tested on `macos-latest` CI & local Apple Silicon |
| Linux x86_64 glibc | `x86_64-unknown-linux-gnu` | `prebase-linux-x86_64.tar.gz` | `@prebase/cli-linux-x64-gnu` | Node.js >= 22 LTS; built/tested on `ubuntu-24.04` x64 glibc |
| Windows x64 | `x86_64-pc-windows-msvc` | `prebase-windows-x86_64.zip` | `@prebase/cli-win32-x64` | Node.js >= 22 LTS; Windows 11 x64 client baseline (`windows-latest` CI + physical Windows 11 desktop check required before `latest`) |
| **Wrapper** | — | — | `@prebase/cli` | Thin Node.js launcher (`bin/prebase.js`, `engines.node >= 22.0.0`), zero install scripts, zero runtime JS dependencies, zero network downloads |

### Explicitly Unsupported Targets (Fail Closed)
- Intel Macs (`x86_64-apple-darwin`) and Rosetta x64 Node processes on Apple Silicon (launcher instructs Apple Silicon users to install native ARM64 Node.js).
- Linux musl / Alpine (`ld-musl-*` or unverifiable glibc runtime).
- Linux ARM64, Windows ARM64, 32-bit architectures, and EOL Node.js (< 22).

---

## 3. Daemon Version Continuity & Safe Stop Lifecycle

- **Authoritative Running Identity:** `GET /api/v1/server/identity` returns the running binary's workspace Cargo `version` and `DAEMON_PROTOCOL_VERSION`. `DaemonSession` (`server.json`) stores backward-compatible `binary_version` / `protocol_version` metadata, and the CLI **always** treats the live authenticated HTTP response as authoritative.
- **Fail-Closed Reuse & Actionable Mismatch:** `map` / `map --detach` only reuses an authenticated owned daemon whose live version and protocol match the installed CLI (plus port and `--no-watch` options). Version/protocol mismatches exit nonzero with running vs. installed versions and `prebase stop` -> `prebase map` remediation without opening stale UI or leaking tokens. `prebase status` remains `active: true` with additive `compatible`, `client_version`, and `server_version` fields.
- **Safe Owned Stop & Unreachable Protection:** Temporary HTTP timeouts and malformed HTTP 200 identity responses preserve `server.json` and return a bounded unreachable state rather than treating the daemon as dead or spawning a duplicate. On Windows, `prebase stop` holds an audited `OwnedProcessHandle` (`PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE`) verified via `QueryFullProcessImageNameW` and awaits `WaitForSingleObject` before returning so `prebase.exe` is unlocked for upgrades/uninstalls (only `ERROR_INVALID_PARAMETER` and `WAIT_OBJECT_0` count as dead; `ERROR_ACCESS_DENIED` and unexpected errors stay fail-closed). On POSIX, `prebase stop` uses authenticated HTTP `/api/v1/server/shutdown` only (no TOCTOU fallback `SIGTERM` kill-by-PID) and verifies process exit. `remove_session_if_owned` checks `(pid, port, session_token)` under startup lock.

---

## 4. Authoritative Artifact, Rehearsal & Publication Pipeline

- **Metadata & Version Parity:** All 4 npm `package.json` templates declare identical Apache-2.0 license and exact `repository: { type: "git", url: "https://github.com/Qtrick/prebase-cli.git" }`. `scripts/generate_distribution.py --check-versions` / `--prepare-version` keeps `Cargo.toml`, all 6 `Cargo.lock` workspace crates, `frontend/package.json`, `frontend/package-lock.json`, and all 4 npm manifests synchronized.
- **Non-Publishing Release Rehearsal (`.github/workflows/release.yml`):** Manual `workflow_dispatch` on `main` (`rehearsal: true`) runs read-only exact-SHA CI verification, 3 native builds, authoritative Ubuntu 4-tarball assembly, 3 clean-machine loopback npm install + Chromium browser checks (including compiled `A -> B -> A` upgrade + stop-first replacement on both `linux-x64` and `windows-x64`), and strict receipt verification via `scripts/verify_release_artifacts.py`.
- **Tag Draft & Reusable Candidate Publication (`.github/workflows/publish.yml`, `.github/workflows/verify-public-npm.yml`):**
  - Tag push `vX.Y.Z` runs full verification + stages strictly the 11 validated files into a Draft GitHub Release.
  - `publish.yml` performs read-only `preflight` (no OIDC) via `scripts/publish_preflight.py`, then publishes the 3 native packages first and `@prebase/cli` last under `--tag candidate` (with OIDC `id-token: write` inside environment `npm-release`, or owner MFA bootstrap for initial `0.1.0`).
  - `verify-public-npm.yml` verifies public `https://registry.npmjs.org/` installs (`candidate` pinned and `latest` unqualified) across all 3 hosted lanes before and after manual `latest` promotion.
- **Canonical Owner Runbook:** See [`docs/implementation/OWNER_RELEASE_RUNBOOK.md`](./OWNER_RELEASE_RUNBOOK.md) for the exact step-by-step release, bootstrap, promotion, and rollback procedures.
