# PreBase CLI — Campaign 42 Decision Record

**Status:** `LOCAL_GATE_PASSED_REMOTE_PENDING`  
**Date:** 2027-01-01 (local EDT: 2026-12-31)  
**Verified Baseline:** `main` at `b4ebf6e1bdd0dde7239179516d6e9839dcc9ea03` (Campaign 41G; GitHub Actions run #97, ID `53057742846`, all 4 checks green: `ubuntu-latest`, `macos-latest`, `windows-latest`, `CI Aggregate Gate`).  
**Current Working Tree:** Uncommitted changes on `main` over `b4ebf6e1bdd0dde7239179516d6e9839dcc9ea03` (zero commits, tags, pushes, or public publications performed).

---

## 1. Local Toolchain & Host Environment Evidence

- **Local Host OS & Arch:** macOS `27.2.1` (`Darwin 27.2.0`, `RELEASE_ARM64_T6041`, Apple Silicon `arm64`)
- **Rust / Cargo:** `rustc 1.99.0 (b940084d7 2026-09-28)`, `cargo 1.99.0 (5f94df478 2026-08-27)`
- **Node.js / npm:** `v24.17.0` / `npm 12.2.0` (CI lanes configured for Node `22` LTS; local verified on Node `v24.17.0` LTS)
- **Python:** `Python 3.13.13` (CI lanes configured for Python `3.11`)
- **Binary Target Floor (`otool -l target/release/prebase`):** Mach-O 64-bit ARM64, `LC_BUILD_VERSION` `minos 11.0`, `sdk 27.0`

---

## 2. Authoritative Reference Research (Checked 2026-12-31 / 2027-01-01)

| Topic | Source Checked | Verified Finding & Implementation Implication |
|---|---|---|
| npm `package.json`, `bin`, `files`, `engines`, `os`/`cpu`/`libc`, `optionalDependencies` | `docs.npmjs.com` / Biome native launcher pattern (`@biomejs/biome`) | Thin JS launcher with exact-version `optionalDependencies` (`@prebase/cli-{darwin-arm64,linux-x64-gnu,win32-x64}`), `engines.node >= 22.0.0`, explicit `files` allowlist, zero install scripts |
| npm `pack` JSON output across npm majors | Verified live with local `npm 12.2.0` | `npm 12` returns a JSON dict keyed by package name whereas npm 10/11 returns a 1-element JSON array; `scripts/generate_distribution.py:_parse_npm_pack_json` supports both |
| Global npm install directory & `--omit=optional` semantics | Verified live with local `npm 12.2.0` | `npm install -g @prebase/cli` places optional platform packages inside `@prebase/cli/node_modules/@prebase/*` (and requires separate `userconfig`/`globalconfig` paths to avoid double-loading errors); `require.resolve` resolves it cleanly |
| Apple Silicon transition | WWDC26 Platforms State of the Union | Tahoe is final major Intel-supporting release; Intel Mac (`x86_64-apple-darwin`) removed from first-party distribution |
| Node.js & Python support schedules | `nodejs.org` & `devguide.python.org` | Node 18/20 EOL -> raised minimum to `>=22.0.0` (LTS 22/24/26); Python 3.10 EOL -> removed explicit 3.10 support claim (`>=3.11, <3.14`) |
| Gemini Developer API deprecations | `github.com/google-gemini/gemini-skills/blob/main/skills/gemini-api-dev/references/migration.md` & Google AI docs | `gemini-2.0-flash` shut down June 1, 2026 (removed from `PREFERRED_STABLE`, mapped to `gemini-3.8-flash`); `gemini-4-argon` deprecated / auto-routes to `gemini-4-carbon` effective Dec 15, 2026 (mapped to `gemini-4-carbon`) |

---

## 3. Work Package Summary

- **Work Package A (Launch Scope & Runtime Cleanup):**
  - Locked first-party launch matrix to 3 targets (`aarch64-apple-darwin`, `x86_64-unknown-linux-gnu`, `x86_64-pc-windows-msvc`) and 4 npm packages (`@prebase/cli`, `@prebase/cli-darwin-arm64`, `@prebase/cli-linux-x64-gnu`, `@prebase/cli-win32-x64`).
  - Deleted Intel Mac (`darwin-x64`), Homebrew (`packaging/homebrew/`), and WinGet (`packaging/winget/`) templates and generators.
  - Raised launcher `engines.node` to `>=22.0.0`; updated Python tooling requirement to `>=3.11, <3.14`.
  - Updated `crates/prebase-server/src/ai/credentials.rs` and `gemini.rs` to deprecate `gemini-4-argon` -> `gemini-4-carbon` and `gemini-2.0-flash` -> `gemini-3.8-flash`, removed `gemini-2.0-flash` from `PREFERRED_STABLE`, and added `test_campaign42_retired_gemini_models_excluded_and_migrated`.
- **Work Package B (Proof-Driven Cleanup & Dependency Reduction):**
  - Removed 6 confirmed unused direct Rust dependencies (`serde_json`, `tokio`, `chrono` in `prebase-git`; `thiserror` in `prebase-parser` and `prebase-server`; `tower-http` in `prebase-server`), moved test-only direct deps (`serde_json` in `prebase-core`, `tower` in `prebase-server`) to `[dev-dependencies]`, and removed unreferenced `tower-http` and `chrono` from root `[workspace.dependencies]`.
  - Replaced synthetic frontend test mirrors with real browser/production assertions prior to deleting `responsiveLayoutMath.ts`, `responsiveToolbar.test.ts`, `temporalScroll.ts`, `temporalTimelineBehavior.test.ts`, and `rankSearchResults`.
- **Work Package C (Strict Release Generator, Legal Notices & 4 npm Tarballs):**
  - Refactored `scripts/generate_distribution.py` to enforce the 3-target inventory, bounded member reads (`256 MiB` binary / `2 MiB` metadata caps), legal file byte-for-byte parity, Mach-O/ELF/PE header verification, and isolated `npm pack` manufacturing + verification of all 4 `.tgz` tarballs with binary SHA-256 parity.
  - Hardened `packaging/npm/prebase-cli/bin/prebase.js` with Node `>=22` checks, Rosetta/Intel Mac diagnostic, Linux glibc vs musl vs unknown-libc checks, `--omit=optional` diagnostic, synchronous `spawn` error handling, and async `spawn` + `SIGINT`/`SIGTERM`/`SIGHUP` forwarding (verified via `scripts/test_npm_launcher.js`).
  - Updated `NOTICE.md` with binary redistribution license/disclaimer texts (`ring` OpenSSL/SSLeay/BoringSSL, `foldhash` Zlib, `Unicode-3.0`, `BSD-3-Clause`, `ISC`, `CDLA-Permissive-2.0`).
- **Work Package D (Ephemeral Loopback Registry Rehearsal & Installed Product Proof):**
  - Created `scripts/rehearse_npm_distribution.py` featuring a disposable `127.0.0.1:0` HTTP npm registry with zero uplinks, full request-log verification, clean isolated `HOME`/`prefix`/`cache`/`PATH`, single `npm install -g @prebase/cli` install-by-name, `smoke_test_release_binary.py` execution against the installed shim, Playwright headless Chromium verification, `--omit=optional` negative test, `npm uninstall` data preservation, `--ignore-scripts` reinstall, and genuine `0.1.0 -> 0.1.1` upgrade + rollback pin rehearsal.
- **Work Package E & F (Release Workflow & Documentation):**
  - Updated `.github/workflows/release.yml` to enforce exact-SHA CI verification, read-only `workflow_dispatch` rehearsals, 3-OS native builds (`ubuntu-24.04`, `macos-latest`, `windows-latest`), 4-tarball assembly, 3-OS isolated npm install rehearsals (plus Linux A->B upgrade build), aggregate `release-gate`, and strictly tag-only `draft: true` `create-release`.
  - Updated `README.md`, `packaging/npm/prebase-cli/README.md`, and `docs/implementation/PUBLIC_DISTRIBUTION_READINESS.md`.

---

## 4. Removal & Coverage Replacement Ledger

### 4.1 Platform & Channel Removals
| Item Removed | Reason | Proof / Preserved Fallback |
|---|---|---|
| `packaging/npm/platform-packages/darwin-x64/package.json` | Owner rejected Intel Mac releases | `packaging/npm/prebase-cli/bin/prebase.js` rejects `darwin-x64` with native ARM64 Node.js guidance; `generate_distribution.py --self-test` asserts removal |
| `packaging/homebrew/Formula/prebase.rb` & `render_homebrew_formula` | Single initial launch channel (npm only) | Git history preserves prior template; `scripts/build.sh` retains `/opt/homebrew/bin` developer PATH discovery |
| `packaging/winget/*.yaml` & `render_winget_manifests` | Single initial launch channel (npm only) | Git history preserves prior manifests |
| `x86_64-apple-darwin` in `.github/workflows/release.yml` & `scripts/generate_distribution.py` | 3-target launch matrix only | Strict mode rejects stale `prebase-macos-x86_64.tar.gz` |

### 4.2 Direct Rust Dependency Graph Reduction
| File | Action | Verified Evidence |
|---|---|---|
| `crates/prebase-git/Cargo.toml` | Removed `serde_json`, `tokio`, `chrono` | `rg` + `cargo clippy --workspace --all-targets --locked -- -D warnings` + `cargo test` |
| `crates/prebase-parser/Cargo.toml` | Removed `thiserror` | Zero `thiserror` references in `prebase-parser` |
| `crates/prebase-server/Cargo.toml` | Removed `tower-http`, `thiserror`; moved `tower` to `[dev-dependencies]` | `tower::ServiceExt` only referenced in `#[cfg(test)]` and `tests/` |
| `crates/prebase-core/Cargo.toml` | Moved `serde_json` to `[dev-dependencies]` | `serde_json` only referenced in `tests/campaign34_canonical_graph_tests.rs` |
| `Cargo.toml` | Removed `tower-http`, `chrono` from `[workspace.dependencies]` | `Cargo.lock` diff `-124 / +1` lines; 10 unreachable nodes removed (`android_system_properties`, `chrono`, `iana-time-zone`, `iana-time-zone-haiku`, `tower-http 0.5.2`, `windows-core`, `windows-implement`, `windows-interface`, `windows-result`, `windows-strings`). Normal+build reachable graph: `358 -> 345`; all reachable graph: `363 -> 353` |
| Upstream lockfile target strings (e.g. `@esbuild/darwin-x64`, `windows_i686_*`) | **Retained intentionally** | Upstream npm/Cargo transitive lockfile resolution records, not PreBase release targets |

### 4.3 Frontend Mirror Code Deletion & Replacement Mapping
| Removed File / Symbol | Replacement Coverage & Proof |
|---|---|
| `frontend/src/app/responsiveLayoutMath.ts` + `frontend/src/app/__tests__/responsiveToolbar.test.ts` (7 tests) | Replaced with real DOM assertions in `scripts/verify_workspace_chrome_geometry.py` (`ALL_OS` required CI suite): verifies `.search-input` width `>= 160px`, containment inside `.primary-toolbar`, and workspace width reclamation (`>150px`) on left inspector collapse across `1024x768`, `1280x800`, `1440x900`, `1600x900`, `1920x1080` |
| `frontend/src/graphs/temporal/temporalScroll.ts` + `frontend/src/graphs/temporal/__tests__/temporalTimelineBehavior.test.ts` (14 tests) | Retained `temporalLayout.test.ts` (7 tests); replaced detached scroll/pagination/keyboard tests with real browser assertions in `scripts/verify_campaign21_history_search_and_chat_browser.py` (`ALL_OS` required CI suite): verifies native `mouse.wheel` scroll clamping + `k = 1` invariance, pagination anchor `viewportOffsetY` stability (`<= 2px` delta) across `Load older commits`, and `Home`/`ArrowDown`/`ArrowUp`/`End` navigation + auto-scroll into view |
| `rankSearchResults` in `frontend/src/search/SearchBox.tsx` | Ported callers in `workspaceChrome.test.tsx`, `SearchBox.test.tsx`, and `graphReadabilityAndSemantics.test.ts` directly to production `rankUnifiedSearch(..., { filter: 'file', maxFiles: 10 }).groups.files` |
| **Vitest Reconciliation** | `89 files / 993 tests` -> `87 files / 972 tests` (`-2` mirror test files, `-21` synthetic mirror assertions replaced by real Chromium browser assertions; browser suite count unchanged at `62` Unix / `50` Windows) |

---

## 5. Package Manifest & Local Size Measurements (macOS ARM64)

- **Native binary (`target/release/prebase`, `aarch64-apple-darwin`):** `24,386,848` bytes (`23.26 MiB`, SHA-256 `dc99072ee2146292c9dc2a4c03b58a5b963d64f2e6292fab0f70e6d544ea4b72`)
- **Native archive (`prebase-macos-aarch64.tar.gz`):** `7,258,073` bytes (`6.92 MiB`, includes embedded Vite production frontend + `LICENSE` + `NOTICE.md`)
- **`@prebase/cli-darwin-arm64` (`prebase-cli-darwin-arm64-0.1.0.tgz`):** `7,515,637` bytes compressed (`24,403,925` bytes unpacked)
- **`@prebase/cli` launcher (`prebase-cli-0.1.0.tgz`):** `9,204` bytes compressed (`25,592` bytes unpacked)
- **Linux x86_64 & Windows x64 real native sizes:** `NOT RUN locally` — pending remote GitHub Actions release rehearsal on `ubuntu-24.04` and `windows-latest`.

---

## 6. Verification Evidence Ledger (Post-Final-Edit)

| Check / Command | Host | Outcome & Exact Counts |
|---|---|---|
| `ruby -e "... YAML.safe_load(File.read('.github/workflows/release.yml')) ..."` | macOS arm64 | **PASS** |
| `python3 scripts/verify_license_compliance.py` | macOS arm64 | **PASS** (`LICENSE sha256=cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`) |
| `python3 scripts/generate_distribution.py --self-test` (includes `node scripts/test_npm_launcher.js`) | macOS arm64 | **PASS** |
| `python3 scripts/ci_suite_runner.py --validate-inventory` | macOS arm64 | **PASS** (62 suites) |
| `./scripts/check.sh` | macOS arm64 | **PASS** — CSP lint, bash syntax, Vitest `87 files / 972 tests`, `tsc --noEmit`, Vite bundle, `cargo fmt --check`, `cargo clippy -D warnings`, Cargo `312 passed; 0 failed; 3 ignored` |
| `./scripts/package.sh` | macOS arm64 | **PASS** (`dist/prebase-macos-aarch64.tar.gz` + `.sha256` + `release-manifest.local.json`) |
| Local `rehearse_npm_distribution.py --browser-check --upgrade-version 0.1.1` | macOS arm64 | **PASS** — single `npm install -g @prebase/cli` from `127.0.0.1` loopback registry, `smoke_test_release_binary.py`, Playwright browser check (`page_errors: 0`, `console_errors: 0`), `--omit=optional` error test, `npm uninstall` data preservation, `--ignore-scripts` reinstall, and `0.1.0 -> 0.1.1 -> 0.1.0` upgrade/pin cycle |
| `python3 scripts/ci_suite_runner.py --os macos --bin "$PWD/target/release/prebase"` | macOS arm64 | **PASS** — `62 / 62` suites passed (`dc99072ee2146292c9dc2a4c03b58a5b963d64f2e6292fab0f70e6d544ea4b72`) |
| Remote CI (`ubuntu-latest`, `macos-latest`, `windows-latest`, `CI Aggregate Gate`) on final commit | GitHub Actions | **NOT RUN** (owner manual commit/push required) |
| Remote Release Rehearsal (`workflow_dispatch`, `rehearsal: true`) on final SHA | GitHub Actions | **NOT RUN** (owner manual dispatch after CI passes) |

---

## 7. Limitations, Security Posture & Campaign 43 Boundary

- **Public availability:** Nothing has been published to npm or GitHub Releases, no `v*` tag was created, and `@prebase` npm scope ownership has not been verified/claimed.
- **Physical desktop browser / Windows 11 desktop check:** Hosted CI verifies headless Chromium in `windows-latest` / `ubuntu-24.04` / `macos-latest`; physical Windows 11 desktop default-browser launch without `--no-open` remains an owner manual verification item before public launch.
- **Daemon upgrade continuity (deferred to Campaign 43):** `DaemonSession` (`crates/prebase-cli/src/commands/daemon.rs`) and `is_session_compatible` do not yet verify binary version across upgrades; users must run `prebase stop` before manual upgrade/uninstall (especially on Windows due to file locks).
- **Campaign 43 backlog (do not start until Campaign 42 remote rehearsal passes and owner authorizes):** npm `@prebase` scope verification/claiming, npm Trusted Publishing (OIDC) configuration, `DaemonSession` version compatibility/live upgrade lifecycle, version bump/dist-tag promotion/rollback runbook, and authorized `v0.1.0` tag + draft/public release execution.
