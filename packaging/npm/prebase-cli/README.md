# @prebase/cli

Thin npm launcher for the [PreBase CLI](https://github.com/Qtrick/prebase-cli) standalone Rust executable (Apache-2.0).

**Pre-release notice:** `@prebase/cli` is staged in-repo and tested in isolated local/CI rehearsals; public npm publication requires explicit owner authorization. Check [GitHub Releases](https://github.com/Qtrick/prebase-cli/releases) and the [project README](https://github.com/Qtrick/prebase-cli#readme) before running `npm install -g @prebase/cli`.

## Supported Launch Platforms

- **macOS Apple Silicon (`aarch64-apple-darwin`)**: `@prebase/cli-darwin-arm64` with native ARM64 Node.js >= 22 LTS
- **Linux x64 glibc (`x86_64-unknown-linux-gnu`)**: `@prebase/cli-linux-x64-gnu` with Node.js >= 22 LTS (Ubuntu 24.04 x64 glibc baseline; Alpine/musl is unsupported)
- **Windows x64 (`x86_64-pc-windows-msvc`)**: `@prebase/cli-win32-x64` with Node.js >= 22 LTS (Windows 11 x64 baseline)

Unsupported platforms (rejected cleanly at runtime without fallback): Intel Macs (`darwin-x64` / Rosetta), Linux musl/Alpine, Linux ARM64, Windows ARM64, 32-bit architectures, and EOL Node.js (< 22).

## Quick Start & Lifecycle

```bash
npm install -g @prebase/cli
prebase --version
cd /path/to/your/git/repo
prebase map
```

- Stop a foreground session with `Ctrl+C`, or stop a detached session with `prebase stop` from the repository directory.
- Before updating (`npm install -g @prebase/cli@latest`), pinning (`npm install -g @prebase/cli@<version>`), or uninstalling (`npm uninstall -g @prebase/cli`), always run `prebase status` and `prebase stop` on active repositories (mandatory on Windows, where running `.exe` files are locked).
- Uninstalling removes the CLI and platform package while preserving your repository files, `.prebase/` directory, and saved preferences (`ai_settings.json`).

## Security Model

- Zero `postinstall` or `install` lifecycle scripts.
- Zero runtime JavaScript dependencies and zero install-time or runtime binary downloaders.
- Native binaries are distributed exclusively via exact-version `optionalDependencies` (`npm install -g @prebase/cli` without `--omit=optional`).
- Core repository analysis runs 100% locally on `127.0.0.1` with zero telemetry; optional BYOK Gemini AI is disabled by default.
