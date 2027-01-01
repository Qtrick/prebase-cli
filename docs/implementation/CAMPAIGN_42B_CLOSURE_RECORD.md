# PreBase CLI — Campaign 42B Closure & Verification Record

**Campaign:** Campaign 42B (Launch Prompt 2 Closeout)  
**Repository:** `Qtrick/prebase-cli`  
**Audited Baseline Commit (`main`):** `98bafd58c64eec924705adc454f912ea9fca67d9`  
**Status:** **`LOCAL_GATE_PASSED_REMOTE_PENDING`** (all local Apple Silicon gates, specialist reviews, and cross-platform regression tests pass on uncommitted working tree; native `windows-latest` / `ubuntu-24.04` CI verification and `workflow_dispatch` `rehearsal=true` Release verification remain pending manual owner commit/push).  
**UI Quality Gate Applicability:** Not triggered (`.agents/rules/ui-quality-gate.md`) because Campaign 42B made zero changes to frontend product UI, styling, typography, themes, layout, canvas rendering, motion, or interaction flows.

---

## 1. Audited Baseline CI #98 Failures & Root-Cause Diagnosis

Baseline live evidence inspected from GitHub Actions run `#98` ([`53094228743`](https://github.com/Qtrick/prebase-cli/actions/runs/53094228743)) on commit `98bafd58c64eec924705adc454f912ea9fca67d9`:

| Job | Job ID | Conclusion | Scheduled Suites | Notes |
|---|---:|---|---|---|
| `Test & Lint (macos-latest)` | `164412493391` | `success` | `62/62` PASS | Full green lane |
| `Test & Lint (ubuntu-latest)` | `164412493701` | `success` | `62/62` PASS | Full green lane |
| `Test & Lint (windows-latest)` | `164412493630` | `failure` | `48/50` PASS | 2 failures: `distribution-self-test`, `release-binary-smoke` |
| `CI Aggregate Gate` | `164420694792` | `failure` | Gate check | Dependent failure reflecting `Test & Lint (windows-latest)` failure |

(Note: Nested runner fixture outputs such as `s-fail`, `s-hang`, and synthetic `BLOCKED` inside `ci-runner-self-test` passed cleanly and were not real failed CI suites.)

### Failure 1 (`distribution-self-test`)
- **Log excerpt (`164412493630`, lines 4986-5001):**
  ```text
  === [SUITE START] distribution-self-test (scripts/generate_distribution.py) ===
      raise ValueError(f"Missing executable permission on {clean} in {tarball_path}")
  ValueError: Missing executable permission on package/bin/prebase in C:\Users\RUNNER~1\AppData\Local\Temp\prebase-dist-selftest-c34jt3zx\out\npm\prebase-cli-darwin-arm64-0.1.0.tgz
  === [SUITE END] distribution-self-test status=FAIL exit=1 duration=5.0s ===
  ```
- **Root cause:** Windows NTFS does not record POSIX execute bits (`os.chmod(..., 0o755)` affects only the DOS read-only flag per Python docs), so running `npm pack` on Windows to manufacture macOS/Linux tarballs (`@prebase/cli-darwin-arm64`, `@prebase/cli-linux-x64-gnu`, `@prebase/cli`) cannot set POSIX `0755` mode on packaged binary entries.

### Failure 2 (`release-binary-smoke`)
- **Log excerpt (`164412493630`, lines 5074-5096, 5847):**
  ```text
  === [SUITE START] release-binary-smoke (scripts/smoke_test_release_binary.py) ===
  [PASS] Foreground server shut down cleanly with exit code 0 and released port immediately
  === [SUITE END] release-binary-smoke status=TIMEOUT exit=-1 duration=120.047s ===
  ...
  Terminate orphan process: pid (836) (prebase)
  ```
- **Root cause:** After all foreground CLI/HTTP/API checks passed cleanly, `smoke_test_release_binary.py` Step 12 ran `subprocess.run([command_path, "--no-open", "--port", str(detach_port), "map", "--detach", str(test_dir)], capture_output=True, timeout=20)`. On Windows, `std::process::Command::spawn()` inside `crates/prebase-cli/src/commands/server.rs::run_detached_server` invokes `CreateProcessW` with `bInheritHandles = TRUE` while the parent process's `STD_INPUT_HANDLE`, `STD_OUTPUT_HANDLE`, and `STD_ERROR_HANDLE` still hold `HANDLE_FLAG_INHERIT` from Python's `capture_output=True` pipes. Even with `cmd.stdin(Stdio::null())` and redirected log files, the spawned detached `prebase.exe` (PID 836) inherited the parent's pipe write handle, keeping Python's pipe open until the 20s timeout expired and Python's internal `_communicate()` cleanup blocked indefinitely until the 120s suite timeout killed `smoke_test_release_binary.py`. Meanwhile the detached daemon (PID 836) stayed running until runner cleanup terminated it.

---

## 2. Research Decisions & Per-Finding Patch / Coverage Ledger

### Research References Applied
- Python `os.chmod` Windows behavior: <https://docs.python.org/3/library/os.html#os.chmod> — confirmed Windows only conveys read-only state via `os.chmod`, so cross-platform manufacturing of POSIX `+x` tarballs must run on Ubuntu (`ubuntu-24.04`), while Windows CI tests real Windows `npm pack` + deterministic `TarInfo` POSIX fixtures.
- Python `subprocess` Windows pipe/wait semantics: <https://docs.python.org/3/library/subprocess.html> — redirected `map --detach` in `smoke_test_release_binary.py` to owned temp files (`Popen` + `wait(timeout=20)`) with unconditional `finally:` `prebase stop` cleanup and reap.
- Win32 handle inheritance & Rust `CommandExt`: <https://learn.microsoft.com/en-us/windows/win32/procthread/inheritance> and <https://doc.rust-lang.org/std/os/windows/process/trait.CommandExt.html> — added scoped RAII `WindowsStdHandleInheritGuard` clearing `HANDLE_FLAG_INHERIT` on `STD_INPUT_HANDLE`/`STD_OUTPUT_HANDLE`/`STD_ERROR_HANDLE` around `cmd.spawn()`.
- npm `install --omit=optional` & `package.json`: <https://docs.npmjs.com/cli/commands/npm-install/#omit> and <https://docs.npmjs.com/cli/configuring-npm/package-json/> — separated genuine `npm install --omit=optional` verification (zero tarball fetch / zero platform install, no manual deletion) from induced missing-package corruption testing.

### Remediation Ledger

| ID | Files Changed | Fix Implemented | Regression / Negative Coverage | Verification Boundary |
|---|---|---|---|---|
| **A** | `scripts/generate_distribution.py` | Cleanly separated POSIX 4-tarball manufacturing (`manufacture_npm_packages` refuses Windows with actionable error) from Windows `run_self_test()`, which packs real Windows `@prebase/cli-win32-x64` & `@prebase/cli` metadata via `npm pack` AND exercises all strict POSIX `0755`/`0644` checks & C2 negatives via deterministic `TarInfo` `.tgz` fixtures. Isolated `npm_config_*` / `NODE_OPTIONS` and 60s pack timeouts. | `distribution-self-test`: `[REAL-NPM-PACK]` + `[TEST-FIXTURE]` assertions including `0o644` mode rejection on Unix binaries and `bin/prebase.js`. | Locally verified on macOS arm64; native Windows execution pending CI run on pushed commit. |
| **B** | `crates/prebase-cli/Cargo.toml`, `crates/prebase-cli/src/commands/server.rs`, `crates/prebase-cli/tests/detached_lifecycle_test.rs`, `scripts/smoke_test_release_binary.py` | Added `Win32_System_Console` feature (`windows-sys` already in `Cargo.lock`) and RAII `WindowsStdHandleInheritGuard` clearing `HANDLE_FLAG_INHERIT` around `cmd.spawn()` (with 10s readiness wait). Hardened `smoke_test_release_binary.py` Step 12 with owned temp files (no pipe deadlock), stage timings, PID/`/api/v1/health`/port checks, `detach_proc` cleanup, and unconditional `prebase stop` in `finally:`. | New Rust integration test `test_detached_server_closes_parent_piped_stdio_and_survives_parent_exit` verifies piped stdout/stderr EOF while daemon remains live until `stop` and frees port. | Compiled & passed on macOS arm64; Win32 handle guard path compiled cleanly via feature check (`--locked`), native Windows runtime execution pending CI run. |
| **C1** | `scripts/generate_distribution.py` | Rejected duplicate filenames (including identical sibling/nested `.sha256` sidecars), required exact `recorded_name == found_path.name` in strict mode, rejected canonical+alias ambiguity in partial mode, removed unused CLI `--no-verify-exec-format`, prohibited `strict_all=True` with `verify_exec_format=False`, and barred `status == "complete"` without verified exec headers & legal bytes. | Negative tests for duplicate nested `.sha256`, path-prefixed checksum name, canonical+alias ambiguity, `strict_all=True, verify_exec_format=False`, partial manifest status, and CLI rejection of `--no-verify-exec-format`. | Locally verified (`distribution-self-test` PASS). |
| **C2** | `scripts/generate_distribution.py` | Added shared `_validate_package_json_policy()` comparing semantic `package.json` template parity (`name`, `version`, `license`, `files`, `bin`, `engines >=22.0.0`, `optionalDependencies`, `os`/`cpu`/`libc`, template `description`/`homepage`/`repository`), rejecting non-empty `scripts` and all `FORBIDDEN_DEP_FIELDS`, forbidding `bin`/`optionalDependencies` on leaf packages, and checking exact `bin/prebase.js`, `README.md`, `LICENSE`, `NOTICE.md`, and native ELF/Mach-O/PE headers inside `verify_npm_tarball`. | Deterministic `.tgz` negative fixtures for altered `bin`, injected `dependencies`, custom `scripts`, downgraded `engines`, modified `optionalDependencies`, modified `bin/prebase.js` & `README.md` bytes, leaf `bin` injection, bad ELF header, and `0o644` modes. | Locally verified on macOS arm64 (`distribution-self-test` PASS). |
| **C3 / C4** | `scripts/rehearse_npm_distribution.py`, `scripts/test_rehearse_manifest_binding.py`, `scripts/generate_distribution.py` | Added `--manifest`, `--expected-sha`, `--expected-lane`, `--upgrade-next-patch` (`derive_next_patch_version`), `validate_tarballs_set` verifying complete `release-manifest.json` schema, source commit SHA, cross-record `binary_sha256`, and all 4 `.tgz` hashes/headers before registry seeding, plus `collect_host_telemetry` (macOS `minos`, Linux `readelf` max numeric `GLIBC_*`, Windows runner note) and unconditional sanitized receipt writing on failure too. | `test_rehearse_manifest_binding.py` (invoked directly and inside `distribution-self-test`) covers wrong SHA, partial manifest, unverified header flag, cross-record mismatch, non-host (`win32-x64`) & launcher (`@prebase/cli`) tampering, wrong version, junk file, `--expected-lane` mismatch, invalid semver rejection, and failure receipt generation. | Locally verified (`generate_distribution.py --self-test` and standalone run PASS). |
| **D1** | `scripts/rehearse_npm_distribution.py` | Isolated Git/npm env (`GIT_CONFIG_*`, empty `core.hooksPath`, `commit.gpgsign=false`, stripped `npm_config_*`/`NODE_OPTIONS`/`PREBASE_BIN`), strict pre-existing `prebase` guard on cleaned PATH, physical non-deduped package inventory (`discover_installed_prebase_packages_raw`) rejecting duplicate physical installs, and cleanly separated real `npm install @prebase/cli --omit=optional` test from separate induced missing-package test. | Local Apple Silicon rehearsal (`npm-rehearsal-local-macos-arm64.json`) confirmed `@prebase/cli` only installed under `--omit=optional` with zero native tarball fetch, separate `induced_missing_dep` failure, `ignore_scripts_reinstall` parity, and duplicate-install unit failure test. | Locally verified on macOS (`node v24.17.0` / `npm 12.2.0`); Linux & Windows CI node 22 lanes pending remote run. |
| **D2** | `scripts/rehearse_npm_distribution.py` | Replaced optional `if pos0:` check with `poll_until(page, ...)` requiring numeric commit screen position, clicking commit `0` on `canvas.temporal-canvas`, asserting `.inspector-panel .sha-text` shows expected commit SHA, verifying `.overview-metric-strip` file count (`>= 2`), verifying `.analysis-cov-total` (`"2 discovered"`), and saving failure screenshots on error. | Headless Chromium rehearsal on Apple Silicon (`browser_check: passed=true, page_errors=0, console_errors=0, network_files=2, inspected_commit_sha=e2f40e77..., analysis_cov_total="2 discovered"`). | Locally verified on macOS; Linux & Windows browser lanes pending remote run. |
| **D3 / D4** | `scripts/rehearse_npm_distribution.py` | Replaced sentinel-only test with one persistent disposable Git repo (`workspace repo café`, tracked file hashes + clean `HEAD`) and real persisted user preference written via `/api/v1/ai/settings` (`enabled=false`, `input_token_budget=12345`, `output_token_budget=2345`, `cache_enabled=false`, stored in isolated `ai_settings.json`), stopped cleanly before each uninstall/upgrade/pin, dynamic `derive_next_patch_version`, lockfile invariant checking all 6 workspace crates (`prebase-cli`, `prebase-server`, `prebase-parser`, `prebase-assets`, `prebase-core`, `prebase-git`), full package+digest+usability check on pin-back `A`, and shim removal check on uninstall. Updated stale `--upgrade-from-source` docstring. | Local Apple Silicon rehearsal proved full `0.1.0 -> uninstall -> reinstall (--ignore-scripts) -> compiled 0.1.1 -> pin back 0.1.0 -> final uninstall` lifecycle with `ai_settings.json` and Git repo intact. | Locally verified on macOS; Linux `ubuntu-24.04` upgrade lane & Windows uninstall/retention lane pending remote run. |
| **E / F** | `.github/workflows/release.yml`, `scripts/package.sh`, `README.md`, `packaging/npm/prebase-cli/README.md`, `docs/implementation/PUBLIC_DISTRIBUTION_READINESS.md`, `docs/implementation/CAMPAIGN_42B_CLOSURE_RECORD.md` | Pinned Python `3.11` in `verify` & `assemble-release`, ran `ci_suite_runner.py --validate-inventory` + `test_ci_suite_runner.py` in `verify`, enforced `github.ref == 'refs/heads/main'` on manual rehearsal, passed `--manifest`, `--expected-sha`, `--expected-lane`, `--upgrade-next-patch` in `verify-npm-install`, verified all 3 lane receipts against `manifest_sha256` inside `release-gate`, isolated `package.sh` validation staging so stale gitignored `dist/` files do not cause false ambiguity, and updated docs for accuracy & C43 boundary. | Workflow YAML / bash syntax validated; `package.sh` locally verified; unused dead constant `FORBIDDEN_INSTALL_SCRIPTS` removed cleanly (`generate_distribution.py`). | `release.yml` execution requires owner manual `workflow_dispatch` (`rehearsal: true`) after green source CI. |

### Removed Dead Code & Preserved Source-Only Weight
- **Removed:** `--no-verify-exec-format` unused CLI switch & strict bypass path (`scripts/generate_distribution.py`), unused `FORBIDDEN_INSTALL_SCRIPTS` constant (`scripts/generate_distribution.py`), stale `--upgrade-from-source` docstring flag (`scripts/rehearse_npm_distribution.py`), and manual deletion fallback inside `--omit=optional` (`scripts/rehearse_npm_distribution.py`). Zero new Rust/npm/Python dependencies were introduced (`Cargo.lock` unchanged; `Win32_System_Console` was already present in `windows-sys v0.59.0`).
- **Preserved source-only material:** Historical `docs/`, campaign screenshots, Vitest/Playwright fixtures, and transitive lockfile platform records remain strictly outside built native archives (`prebase`, `LICENSE`, `NOTICE.md`) and npm tarballs (`package.json`, `bin/...`, `LICENSE`, `NOTICE.md`, plus `README.md` for launcher). Exact `CI` suite inventory remains **62 Unix / 50 Windows** (with the 12 documented Unix-specific exclusions unchanged).

---

## 3. Local Gate Verification Evidence (`macOS arm64` Apple Silicon)

**Host Toolchain Measured:** Darwin `27.2.0` (`macOS 27.2.1`, `arm64`), `rustc 1.99.0 (b940084d7 2026-09-28)`, `cargo 1.99.0 (5f94df478 2026-08-27)`, `Node v24.17.0` / `npm 12.2.0` (supplementary newer LTS vs CI Node 22), `Python 3.13.13` (supported 3.11-3.13 maintainer range vs CI Python 3.11).

| Command | Result | Exact Measured Output |
|---|---|---|
| `./scripts/check.sh` | **PASS** (exit 0) | Strict-CSP OK; bash syntax OK; Frontend Vitest **87 files / 972 passed (0 failed)**; `tsc --noEmit` & `vite build` OK; `cargo fmt` & `clippy --workspace --all-targets --locked -D warnings` OK; Cargo tests: **40 test binary runs, 313 passed, 0 failed, 3 pre-existing ignored** (plus new `detached_lifecycle_test` 1 passed). |
| `./scripts/build.sh` | **PASS** (exit 0) | `target/release/prebase`: `24,386,848` bytes, `sha256=84f5e07f5e1ea54c0de12ac1a996918b59a57b381ce729bab6a4fcff921663f5`. |
| `./scripts/package.sh` | **PASS** (exit 0) | `dist/prebase-macos-aarch64.tar.gz`: `7,298,286` bytes, `sha256=2f90d1bb9239744af6c318c76fced9895ca274a165769225caa60bec8b55fd03` (`LICENSE` `cfc7749b...` & `NOTICE.md` verified; `dist/release-manifest.local.json` `partial_local`). |
| `python3 scripts/verify_license_compliance.py` | **PASS** (exit 0) | Apache-2.0 `LICENSE` `sha256=cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`. |
| `node scripts/test_npm_launcher.js` | **PASS** (exit 0) | `[PASS] npm launcher unit, diagnostic, argument forwarding & signal cleanup tests verified`. |
| `python3 scripts/generate_distribution.py --self-test` | **PASS** (exit 0) | Real POSIX `npm pack` 4-tarball manufacturing + C1/C2 negative fixtures + `test_npm_launcher.js` + `test_rehearse_manifest_binding.py`. |
| `python3 scripts/ci_suite_runner.py --validate-inventory` | **PASS** (exit 0) | `62` suites validated (`62` Unix / `50` Windows / `12` Windows exclusions). |
| `python3 scripts/test_ci_suite_runner.py` | **PASS** (exit 0) | Nested runner self-tests PASS. |
| `python3 scripts/smoke_test_release_binary.py --command "$PWD/target/release/prebase" --expected-version 0.1.0` | **PASS** (exit 0) | Foreground lifecycle PASS; `detach-spawn` `0.12s`, `detach-status` (`pid=61506`) `0.01s`, `detach-stop` `0.12s` PASS. |
| Local Apple Silicon Manifest-Bound Rehearsal (`rehearse_npm_distribution.py --browser-check --upgrade-next-patch`) | **PASS** (exit 0, local synthetic non-host stubs) | Real macOS `@prebase/cli-darwin-arm64` (`7,515,640` bytes, `binary_sha256=84f5e07f...`) + `@prebase/cli` (`9,301` bytes, `sha256=1f8ca78b...`); Playwright Chromium `browser_check` PASS (`2` files, `0` page/console errors, commit SHA `e2f40e77...`, `2 discovered`); genuine `--omit=optional` PASS; induced missing dep PASS; `--ignore-scripts` PASS; real `0.1.0 -> 0.1.1` (`binary_sha256=6ad7d748...`) -> pin `0.1.0` -> final uninstall PASS with `ai_settings.json` (`12345`/`2345`) & Git repo preserved. (Note: Linux & Windows non-host `.tgz` slots in this local run used synthetic test stubs.) |
| `python3 scripts/ci_suite_runner.py --os macos --bin "$PWD/target/release/prebase"` | **PASS** (exit 0) | Full **`62/62`** scheduled suites PASSED (`duration ~8m45s`, `0` failed, `0` skipped/timeout). |
| `git diff --check` | **PASS** (exit 0) | Zero whitespace errors; working tree changes left uncommitted per owner governance. |

### Specialist Reviews Conducted on Working Tree
- **`test-writer` / `test-runner` subagent (`2f9062a4`)**: Verified regression fidelity across C1/C2/C3/D1–D3 & `detached_lifecycle_test.rs`; caught missing `prebase-core`/`prebase-git` in `build_ephemeral_upgrade_tarballs` workspace crate exclusion set and silent `if is_file()` guards — both fixed and re-tested.
- **`security-reviewer` subagent (`6bda19b1`)**: Confirmed no blocking security defects across C1–C4 trust boundaries, sandbox isolation, read-only permissions, and credential/log redaction; caught `poll_until` call mismatch & two low hardening items (unmanifested duplicate pkg guard + standalone `smoke_test_release_binary.py` env stripping) — all fixed.
- **`code-reviewer-editor` subagent (`5bf74936` initial, `e39da448` post-fix signoff)**: Caught `poll_until` blocker initially, minor `detach_proc` cleanup, and unmanifested pkg check; post-fix signoff returned **PASS** with zero remaining blockers.

---

## 4. Artifact & Verification Matrix (Local vs `REMOTE_PENDING`)

| Target / Package | Host Baseline | Local Build Size & SHA-256 (Working Tree) | Remote CI & Release Rehearsal Status |
|---|---|---|---|
| `aarch64-apple-darwin` / `prebase-macos-aarch64.tar.gz` & `@prebase/cli-darwin-arm64` | macOS Apple Silicon (`macos_minos=11.0`, `macos_sdk=27.0`) | Binary `24,386,848` B (`84f5e07f...`); Archive `7,298,286` B (`2f90d1bb...`); `.tgz` `7,515,640` B (`30320176...`) | **`REMOTE_PENDING`** (requires owner push -> CI `macos-latest` + `release.yml` rehearsal receipt) |
| `x86_64-unknown-linux-gnu` / `prebase-linux-x86_64.tar.gz` & `@prebase/cli-linux-x64-gnu` | Ubuntu 24.04 x64 glibc | Native Linux build unavailable on macOS host (synthetic stub in local self-test/rehearsal only) | **`REMOTE_PENDING`** (requires CI `ubuntu-24.04` + `release.yml` `linux-x64` build/install + genuine `A -> B -> A` receipt) |
| `x86_64-pc-windows-msvc` / `prebase-windows-x86_64.zip` & `@prebase/cli-win32-x64` | Hosted `windows-latest` Server x64 (Windows 11 physical client check in C43) | Native Windows build unavailable on macOS host (synthetic stub in local self-test/rehearsal only) | **`REMOTE_PENDING`** (requires CI `windows-latest` 50/50 recovery proof + `release.yml` `windows-x64` build/install receipt) |
| `@prebase/cli` (`prebase-cli-0.1.0.tgz`) | Node.js `>=22.0.0` wrapper | `9,301` B (`1f8ca78b...`) verified locally on Apple Silicon POSIX `npm pack` | **`REMOTE_PENDING`** (authoritative Ubuntu assembly + 3-OS install proof) |

---

## 5. Acceptance Contract Status (`G42.01`–`G42.15`)

| Requirement | Status | Evidence Summary |
|---|---|---|
| `G42.01` | **PASS** | Baseline SHA `98bafd58...` and CI `#98` logs independently verified; zero unauthorized Git mutations, tags, releases, or registry calls performed. |
| `G42.02` | **IMPLEMENTED_LOCAL_PASS** | Exact 3-target / 4-package policy preserved; Intel/Homebrew/WinGet absent; strict member/package allowlists verified locally. |
| `G42.03` | **IMPLEMENTED_LOCAL_PASS (Remote Node 22 / Python 3.11 Pending)** | `engines.node >= 22.0.0` enforced; `release.yml` pins Node `22` & Python `3.11`; macOS telemetry recorded (`minos 11.0`); local tested on Node `v24.17.0` & Python `3.13.13`. |
| `G42.04` | **PASS** | C42 dependency & test reductions preserved; zero new dependencies added (`Win32_System_Console` reused existing `windows-sys`); unused `--no-verify-exec-format` & `FORBIDDEN_INSTALL_SCRIPTS` removed. |
| `G42.05` | **REMOTE_PENDING** | Local Apple Silicon binary (`24,386,848` B) & `.tar.gz` (`7,298,286` B) verified; genuine Linux & Windows archives require remote CI builds. |
| `G42.06` | **IMPLEMENTED_LOCAL_PASS** | C1/C2 strict checks (duplicate nested `.sha256`, path-prefix checksums, launcher bytes, zero scripts/deps, exec headers, portable Windows fixtures) pass local tests; Windows CI confirmation pending. |
| `G42.07` | **IMPLEMENTED_LOCAL_PASS (Assembly Remote Pending)** | Local POSIX 4-tarball manufacturing & `verify_npm_tarball` pass; authoritative Ubuntu assembly of real 3-OS payloads pending remote `assemble-release`. |
| `G42.08` | **IMPLEMENTED_LOCAL_PASS (Windows CI Pending)** | `WindowsStdHandleInheritGuard`, `detached_lifecycle_test.rs`, and hardened `smoke_test_release_binary.py` pass on macOS; native Windows verification pending `windows-latest` CI. |
| `G42.09` | **IMPLEMENTED_LOCAL_PASS (Linux/Windows Lanes Remote Pending)** | Clean loopback install-by-name bound to manifest + SHA passed on Apple Silicon; Linux & Windows clean-machine lanes pending remote release rehearsal. |
| `G42.10` | **IMPLEMENTED_LOCAL_PASS (Linux/Windows Lanes Remote Pending)** | Installed Apple Silicon CLI + Playwright deterministic commit click / SHA inspector / Analysis passed with 0 console/page errors; Linux & Windows pending. |
| `G42.11` | **IMPLEMENTED_LOCAL_PASS (Linux/Windows Lanes Remote Pending)** | Genuine `0.1.0 -> 0.1.1 -> 0.1.0 -> uninstall` with persistent Git repo + `ai_settings.json` (`12345`/`2345`), separated `--omit=optional`, and `--ignore-scripts` passed on Apple Silicon. |
| `G42.12` | **IMPLEMENTED_LOCAL_PASS (Linux/Windows CI Pending)** | Local `check.sh` (87/972 Vitest, 40 Cargo binaries/313 tests) & `ci_suite_runner.py --os macos` **62/62** PASS; remote CI on new commit SHA pending. |
| `G42.13` | **REMOTE_PENDING** | Hardened `release.yml` (Python 3.11, `--manifest`, `--expected-sha`, `--upgrade-next-patch`, `release-gate` receipt checks); awaits manual `rehearsal: true` dispatch after green source CI. |
| `G42.14` | **PASS** | Docs (`README.md`, `packaging/npm/prebase-cli/README.md`, `PUBLIC_DISTRIBUTION_READINESS.md`, this closure record) updated accurately with C43 boundary; `git diff --check` clean. |
| `G42.15` | **REMOTE_PENDING** | Campaign 42 cannot close until owner commits/pushes, all 4 source CI jobs pass (incl. `windows-latest` 50/50), and manual `rehearsal=true` Release workflow succeeds with 3 valid lane receipts. |

---

## 6. Campaign 43 Handoff Boundary & Remaining Owner Actions

Campaign 43 remains unauthorized here (npm `@prebase` scope claim/OIDC Trusted Publishing, `v*` tag / draft release / npm publish, active-daemon binary-version upgrade UX, physical Windows 11 desktop default-browser verification, and rollback runbooks).

**Required Owner Sequence After Reviewing Working Tree:**
1. Manually inspect `git status --short`, `git diff`, and this closure record, then stage, commit, and push to `main`.
2. Verify all 4 jobs succeed in `Continuous Integration` (`ubuntu-latest` 62/62, `macos-latest` 62/62, `windows-latest` 50/50, `CI Aggregate Gate`).
3. On that verified `main` commit SHA, manually run **Actions -> Release -> Run workflow** with `rehearsal: true` (verify `create-release` is skipped and `Release Readiness Aggregate Gate` validates all 3 lane receipts and downloadable artifacts).
