# @prebase/cli

Thin npm wrapper for the [PreBase CLI](https://github.com/Qtrick/prebase-cli) standalone Rust executable (Apache-2.0).

**Pre-release template notice:** This package manifest is staged in-repo for release verification. Check https://github.com/Qtrick/prebase-cli/releases for published status before running `npm install`.

## Supported Platforms
- macOS arm64 (`@prebase/cli-darwin-arm64`)
- macOS x86_64 (`@prebase/cli-darwin-x64`)
- Linux x86_64 glibc (`@prebase/cli-linux-x64-gnu`)
- Windows x86_64 (`@prebase/cli-win32-x64`)

Zero `postinstall` scripts and zero install-time downloaders are used; native executables are distributed purely via npm `optionalDependencies`.
