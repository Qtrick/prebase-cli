# @prebase/cli

Thin npm launcher for the [PreBase CLI](https://github.com/Qtrick/prebase-cli) standalone Rust executable (Apache-2.0).

**Pre-release notice:** `@prebase/cli` is staged in-repo and tested only in isolated local rehearsals. Public npm publication and scope ownership have not yet been authorized or completed. Check [GitHub Releases](https://github.com/Qtrick/prebase-cli/releases) and the project README before running `npm install -g @prebase/cli`.

## Supported Launch Platforms

- macOS Apple Silicon arm64 (`@prebase/cli-darwin-arm64`) with native ARM64 Node.js >= 22
- Linux x86_64 glibc (`@prebase/cli-linux-x64-gnu`) with Node.js >= 22 (tested against Ubuntu 24.04 x64 glibc; Alpine/musl is unsupported)
- Windows x64 (`@prebase/cli-win32-x64`) with Node.js >= 22 (Windows 11 x64 baseline)

Unsupported platforms (rejected cleanly at runtime without fallback): Intel Macs (`darwin-x64` / Rosetta), Linux musl/Alpine, Linux ARM64, Windows ARM64, 32-bit architectures, and EOL Node.js (< 22).

## Security & Installation Model

- Zero `postinstall` or `install` lifecycle scripts.
- Zero install-time or runtime network downloaders.
- Native binaries are distributed exclusively via exact-version `optionalDependencies` (`npm install -g @prebase/cli` without `--omit=optional`).
- Stop running repository servers (`prebase status` / `prebase stop <repo>`) before manually updating (`npm install -g @prebase/cli@latest`), pinning (`npm install -g @prebase/cli@<version>`), or uninstalling (`npm uninstall -g @prebase/cli`). Uninstalling removes the CLI and platform package while preserving your repository files, `.prebase/` directory, and saved workspace settings (`ai_settings.json`).
