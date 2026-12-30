# PreBase CLI — Public Distribution Readiness & Release Plan

**Status:** Release-readiness & packaging artifacts staged cleanly in-repo (Campaign 40). **No public packages, `v*` tags, GitHub Releases, Homebrew taps, npm packages, or WinGet manifests have been published or reserved yet.**

---

## 1. Architecture & Why No SaaS Backend Is Needed

PreBase CLI (`prebase-cli` v0.1.0, Apache-2.0) compiles to a **single native executable** with production React assets embedded at build time via `prebase-assets/build.rs`. Running `prebase map` starts a local loopback HTTP server (`127.0.0.1`) and opens the browser locally. Public distribution ships verified native executables via GitHub Releases alongside thin package-manager wrappers — no central backend, cloud telemetry, or repository hosting is required.

## 2. Target Support Matrix

| Target Triple | CI & Release Asset (`.github/workflows/release.yml`) | Runtime Verification Status | Public Channel Status |
|---|---|---|---|
| `aarch64-apple-darwin` (macOS arm64) | `prebase-macos-aarch64.tar.gz` | **Tested natively** on macOS arm64 (`package.sh`, local smoke & CI `macos-latest`) | Staged template only; public release pending Campaign 42/43 gates |
| `x86_64-apple-darwin` (macOS x86_64) | `prebase-macos-x86_64.tar.gz` | Cross-compiled in release workflow; **not natively executed** on Intel hardware | Staged template only; Intel runtime verification deferred to Campaign 42 |
| `x86_64-unknown-linux-gnu` (Linux x64 glibc) | `prebase-linux-x86_64.tar.gz` | Executed on `ubuntu-latest` CI when matrix passes | Staged template only; public release pending Campaign 42/43 gates |
| `x86_64-pc-windows-msvc` (Windows x64) | `prebase-windows-x86_64.zip` | Executed on `windows-latest` CI when matrix passes | Staged template only; public release pending Campaign 42/43 gates |
| Linux ARM64 / musl (Alpine), Windows ARM64 | Not built | Explicitly unsupported | Launcher rejects with clear message; never falls back to x64 |

**Remote Release Status:** Baseline `main` has **0 published releases and 0 `v*` tags** (`https://github.com/Qtrick/prebase-cli`).

## 3. Staged Distribution Channels (Unpublished Templates in Repo)

All manifests and formulas below are generated/validated deterministically by [`scripts/generate_distribution.py`](../../scripts/generate_distribution.py) (`--self-test` verifies valid SHA-256 verification and rejects tampered archives or un-allowlisted archive members):

1. **GitHub Releases (Authoritative Binary Source):**
   - `.github/workflows/release.yml` supports non-publishing `workflow_dispatch` rehearsals (`rehearsal: true`) and tag-triggered (`v*`) builds gated on a passing CI run for the exact `github.sha`.
   - Each archive contains strictly `prebase` (or `prebase.exe`), canonical `LICENSE` (Apache-2.0, SHA-256 `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`), and `NOTICE.md`, paired with `.sha256` and `release-manifest.json`.
   - Creates GitHub Releases as **`draft: true`** only on tag pushes so the owner can inspect assets and publish manually.

2. **Homebrew Tap Template (`packaging/homebrew/Formula/prebase.rb`):**
   - Generated with version-aligned archive URLs, per-target SHA-256 digests (`PENDING_SHA256_*` until full multi-arch release assets exist), `LICENSE` + `NOTICE.md` installation to `pkgshare`, and `prebase --version` smoke test.
   - Proposed owner tap after publishing: `Qtrick/homebrew-tap` (`brew install qtrick/tap/prebase`).

3. **npm Thin Wrapper (`packaging/npm/prebase-cli/` + `packaging/npm/platform-packages/`):**
   - Launcher `@prebase/cli` (`bin/prebase.js`, Node >= 18) with version-locked `optionalDependencies` (`@prebase/cli-darwin-arm64`, `@prebase/cli-darwin-x64`, `@prebase/cli-linux-x64-gnu`, `@prebase/cli-win32-x64`).
   - Zero `postinstall` scripts and zero install-time network downloaders; uses `spawnSync(..., { shell: false })` and fails explicitly on musl Linux (`ld-musl-*`) or unsupported architectures.
   - *Registry status:* Scope `@prebase` has not yet been reserved or published on npmjs.org.

4. **WinGet Portable Manifest (`packaging/winget/Qtrick.PreBase*.yaml`):**
   - Multi-file Manifest 1.6.0 (`version`, `installer`, `locale.en-US`) targeting portable `prebase.exe` on `x64`. Submit to `microsoft/winget-pkgs` only after the tag release assets are finalized.

5. **Source Build:** `./scripts/install.sh` / `./scripts/install.ps1` remain supported for contributors.

## 4. Manual Owner Release Sequence

1. Inspect local diff (`git status`, `git diff`), manually commit, and push to `main`.
2. Confirm all CI matrix jobs (`ubuntu-latest`, `macos-latest`, `windows-latest`) pass on that exact commit SHA.
3. Optionally trigger `Release` via `workflow_dispatch` (`rehearsal: true`) to test full multi-OS asset & manifest generation without publishing anything.
4. Manually create and push signed/annotated tag `vX.Y.Z` (matching `Cargo.toml`, `frontend/package.json`, and `packaging/npm/*/package.json` version).
5. `.github/workflows/release.yml` verifies CI passed for `github.sha`, builds all 4 targets, validates archive members/SHA-256s, generates `release-manifest.json`, `prebase.rb`, and WinGet YAMLs, and creates a **draft** GitHub Release.
6. Verify downloaded archives cleanly, publish the draft GitHub Release, then test and publish the Homebrew tap, `@prebase/*` npm packages (via OIDC), and WinGet PR manually.
