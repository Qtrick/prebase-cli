# PreBase CLI — Public Distribution Readiness & Release Plan

**Status:** Release-readiness preparation only (Campaign 34). **No public packages, tags, Homebrew taps, npm packages, or WinGet manifests have been published or reserved.**

---

## 1. Architecture & Why No SaaS Backend Is Needed

PreBase CLI (`prebase-cli` v0.1.0, Apache-2.0) compiles to a **single native executable** with production React assets embedded at build time via `prebase-assets/build.rs`. Running `prebase map` starts a local loopback HTTP server and opens the browser locally. Public distribution therefore means shipping verified native executables via GitHub Releases and thin package-manager wrappers — no central backend, cloud compute, or repository hosting is required.

## 2. Target Support Matrix

| Target Triple | CI Build (`.github/workflows/release.yml`) | Native Smoke Status | Public Channel Readiness |
|---|---|---|---|
| `aarch64-apple-darwin` (macOS arm64) | Yes (`prebase-macos-aarch64.tar.gz`) | **Tested natively** on macOS arm64 | Ready for GitHub Release & Homebrew tap after tag |
| `x86_64-apple-darwin` (macOS x86_64) | Yes (`prebase-macos-x86_64.tar.gz`) | Built in CI; not natively smoked on Intel hardware | Disclose Rosetta/Intel caveat until smoked |
| `x86_64-unknown-linux-gnu` (Linux x64) | Yes (`prebase-linux-x86_64.tar.gz`) | Smoked in CI (`ubuntu-latest`); glibc floor matches runner | Ready for GitHub Release & Homebrew Linux |
| `x86_64-pc-windows-msvc` (Windows x64) | Yes (`prebase-windows-x86_64.zip`) | Smoke passed in `release.yml`; CI `#83` `verify_campaign33` fixed in C34 (pending push) | Pending green remote Windows CI |
| Linux ARM64 / musl, Windows ARM64 | No | Unsupported | Explicitly unsupported; do not fallback to x64 |

**Remote Release Status (as of baseline `139fd79`):** No `v*` tags or GitHub Releases published yet (`https://github.com/Qtrick/prebase-cli`).

## 3. Proposed Install Channels (Not Yet Live)

1. **GitHub Releases (Authoritative Source):**
   - Tag-triggered (`v*`) via `.github/workflows/release.yml` with pinned action SHAs and `contents: write` scoped strictly to `create-release`.
   - Each archive contains **only** `prebase` (or `prebase.exe`), `LICENSE` (Apache-2.0, SHA-256 `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`), and `NOTICE.md`, plus a `.sha256` file.
   - Artifact URL template: `https://github.com/Qtrick/prebase-cli/releases/download/<RELEASE_TAG>/prebase-<TARGET>.<EXT>`

2. **Homebrew Tap (Proposed `Qtrick/homebrew-tap`):**
   - Proposed command once live: `brew install qtrick/tap/prebase`
   - Minimal `Formula/prebase.rb` template (keep out of live tap until `<RELEASE_TAG>` is published):
     ```ruby
     class Prebase < Formula
       desc "Local-first codebase intelligence and interactive architecture graphs"
       homepage "https://github.com/Qtrick/prebase-cli"
       version "<RELEASE_VERSION>"
       license "Apache-2.0"

       on_macos do
         on_arm do
           url "https://github.com/Qtrick/prebase-cli/releases/download/<RELEASE_TAG>/prebase-macos-aarch64.tar.gz"
           sha256 "<SHA256_MACOS_AARCH64>"
         end
         on_intel do
           url "https://github.com/Qtrick/prebase-cli/releases/download/<RELEASE_TAG>/prebase-macos-x86_64.tar.gz"
           sha256 "<SHA256_MACOS_X86_64>"
         end
       end

       on_linux do
         on_intel do
           url "https://github.com/Qtrick/prebase-cli/releases/download/<RELEASE_TAG>/prebase-linux-x86_64.tar.gz"
           sha256 "<SHA256_LINUX_X86_64>"
         end
       end

       def install
         bin.install "prebase"
         pkgshare.install "LICENSE", "NOTICE.md"
       end

       test do
         assert_match version.to_s, shell_output("#{bin}/prebase --version")
       end
     end
     ```

3. **npm / npx Wrapper (Proposed `@prebase/cli`, Owner Namespace Verification Required):**
   - Launcher package (`bin: { "prebase": "bin/prebase.js" }`) with version-pinned `optionalDependencies` (`@prebase/cli-darwin-arm64`, `@prebase/cli-darwin-x64`, `@prebase/cli-linux-x64-gnu`, `@prebase/cli-win32-x64`) carrying `os`, `cpu`, and `libc` (`glibc`) fields.
   - Launcher spawns the matching native binary directly via `spawnSync(binPath, process.argv.slice(2), { stdio: 'inherit' })` — **no shell interpolation**, **no postinstall network downloader**, **no Rust compilation on install**, and explicit error guidance on unsupported musl/ARM64 Linux.
   - Use npm Trusted Publishing (OIDC) after owner reserves scope.

4. **WinGet (Windows x64 Portable Zip):**
   - Submit portable manifest (`NestedInstallerType: portable`, `Architecture: x64`, `CommandAlias: prebase.exe`) to `microsoft/winget-pkgs` only after Windows CI passes and the release ZIP hash is verified.

5. **Source Build (Contributors):** `scripts/install.sh` / `scripts/install.ps1` remain for local builds. `cargo install` from crates.io is deferred because workspace crates currently use path dependencies and require pre-built frontend assets.

## 4. Manual Owner Release Sequence

1. Review working tree changes, manually commit, and push to `main`.
2. Verify all 3 CI matrix jobs (`macos-latest`, `ubuntu-latest`, `windows-latest`) pass on the exact commit SHA.
3. Confirm `Cargo.toml` and `frontend/package.json` version matches intended tag `vX.Y.Z`.
4. Manually create and push tag `vX.Y.Z` to trigger `.github/workflows/release.yml`.
5. Inspect the 4 release archives, verify `.sha256` checksums and `LICENSE` / `NOTICE.md` contents, and optionally enable GitHub Artifact Attestations (`actions/attest-build-provenance`).
6. Publish the GitHub Release, then update and test the Homebrew tap, npm packages (platform packages first, then launcher), and WinGet manifest on clean machines.
