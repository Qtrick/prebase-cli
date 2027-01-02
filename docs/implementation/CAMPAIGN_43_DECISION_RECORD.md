# PreBase CLI — Campaign 43 Decision & Verification Record

**Campaign:** Campaign 43 (Launch Prompt 3 of 3 — Public npm Launch, Verified Release Engineering, Safe Upgrades & First-User Acceptance)  
**Repository:** `Qtrick/prebase-cli` (`https://github.com/Qtrick/prebase-cli.git`)  
**Audited Baseline Commit (`main`):** `2b14fe2e28639a35194801dff27264ad0e09d33b`  
**Status:** **`LOCAL_GATE_PASSED_REMOTE_PENDING`** (all Phase 1 implementation, local Apple Silicon gates, specialist reviews, and cross-platform regression unit/self-tests pass on uncommitted working tree; exact-SHA remote CI, manual `rehearsal=true` Release workflow, tag draft, npm `@prebase` ownership confirmation, candidate publication, public 3-OS verification, physical Windows 11 & Mac desktop first-user proof, and `latest` promotion remain pending owner action).  
**UI Quality Gate Applicability:** Not triggered (`.agents/rules/ui-quality-gate.md`) because Campaign 43 made zero changes to frontend product UI, styling, typography, themes, layout, canvas rendering, motion, or interaction flows.

---

## 1. Phase 0 Live GitHub & Registry Baseline Audit

Inspected read-only prior to editing:

- **Git checkout:** `main` at `2b14fe2e28639a35194801dff27264ad0e09d33b` (`fix(release,ci,win): recover Windows CI checks and harden npm release rehearsal`).
- **Continuous Integration Run `#99` (`53182210258`, attempt `1`, `push` on `main`, `2b14fe2e28639a35194801dff27264ad0e09d33b`):**
  - `Test & Lint (ubuntu-latest)` (`164688292650`): `success` — `62/62` suites (`ci-summary-ubuntu-latest`, artifact `18419782824`, `sha256:22f6c142...`)
  - `Test & Lint (macos-latest)` (`164688292659`): `success` — `62/62` suites (`ci-summary-macos-latest`, artifact `18419812352`, `sha256:4ead6c2e...`)
  - `Test & Lint (windows-latest)` (`164688292390`): `success` — `50/50` suites (`ci-summary-windows-latest`, artifact `18418894829`, `sha256:839d1bd6...`)
  - `CI Aggregate Gate` (`164700925987`): `success` (`174/174` scheduled suites)
- **Release Workflow (`.github/workflows/release.yml`):** `gh run list --repo Qtrick/prebase-cli --workflow release.yml --limit 30` returned `no runs found`.
- **GitHub Repository & Environments:** Public user-owned repository (`private: false`, `visibility: public`, `owner_type: User`); `environments` count `0` (`npm-release` must be created by owner before OIDC workflow publishing).
- **Read-only Public npm Registry Lookup (`https://registry.npmjs.org/`):** `@prebase/cli`, `@prebase/cli-darwin-arm64`, `@prebase/cli-linux-x64-gnu`, and `@prebase/cli-win32-x64` all returned HTTP `404` (`{"error":"Not found"}`). Public `404` does **not** prove scope ownership or claimability; owner verification in npm UI is required (`G43.10`).

---

## 2. Official Research Decisions (Verified 2027-01-01)

- **npm Trusted Publishing (OIDC) & Provenance:** Requires npm CLI `>= 11.5.1` (and `>= 11.21.0` / `12.2.0` if OIDC `dist-tag` is enabled) and Node `>= 22.14.0` on hosted GitHub runners with `id-token: write`, exact-case `repository.url` parity, and matching workflow filename + environment (`npm-release`). `publish.yml` pins `node-version: '22'` (asserting `>= 22.14.0`) and `npm@11.21.3` (`engines.node: ^20.17.0 || >=22.9.0`) while keeping consumer launcher `engines.node >= 22.0.0`. `Allow npm dist-tag` remains disabled in OIDC trust policy; `latest` promotion uses owner MFA CLI.
- **Trusted Publisher Activation Window & Bootstrap:** New npm Trusted Publisher configurations expire if unused within ~2 days. First `0.1.0` candidate publication defaults to owner interactive `npm login` + MFA bootstrap from the verified tag-run `.tgz` files if npm requires existing packages before configuring OIDC; Trusted Publishers are configured immediately prior to the next OIDC release.
- **Windows Kernel Process Synchronization:** `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, pid)` + `QueryFullProcessImageNameW` + `WaitForSingleObject` holds a least-privilege kernel handle across authenticated shutdown and prevents PID-recycling races while ensuring `prebase.exe` is unlocked at exit.
- **GitHub REST API Draft Release Visibility:** `GET /repos/{owner}/{repo}/releases/tags/{tag}` only returns published releases (returning HTTP `404` for drafts). `release.yml` (`create-release`) and `publish_preflight.py` (`find_release_by_tag`) query `releases?per_page=100` to detect existing drafts, refuse silent overwrites, and verify uploaded draft assets.

---

## 3. Confirmed Audit Findings & Implemented Resolutions

| Finding | Root Cause & Affected Files | Resolution Implemented | Verification |
|---|---|---|---|
| **A. Missing daemon version & protocol authority** | `DaemonSession` (`daemon.rs`), `ServerIdentityResponse` (`routes.rs`), and `is_session_compatible` (`server.rs`) carried no version or protocol check; installed B could silently reuse live A. | Added `DAEMON_PROTOCOL_VERSION = 1` (`crates/prebase-server/src/lib.rs`), `version` (`CARGO_PKG_VERSION`) & `protocol_version` to `ServerIdentityResponse`, backward-lenient `binary_version`/`protocol_version` decoding in `DaemonSession` & `ServerIdentityResult`, `SessionProbe` (`Active`/`Unreachable`/`None`), strict `check_version_compatibility` across all reuse call sites (including detached child-exit race recovery), additive `status --json` fields (`compatible`, `compatibility_reason`, `client_version`, `server_version`), and nonzero `map` mismatch exit with `prebase stop`/`prebase map` remediation and zero token leakage. | Rust unit tests (`daemon.rs`), `workspace_session_reuse.rs` (5/5), `detached_lifecycle_test.rs` (2/2), and Apple Silicon live `0.1.0` vs `0.1.1` rehearsal (`live_mismatch_refused: true`). |
| **B. Unsafe stop fallback, HTTP timeout & Windows exe unlock** | Unix `is_prebase_process` used `comm.contains("prebase")` substring; Windows `run_stop` inferred exit from HTTP disappearance rather than kernel process handle wait and rejected live daemons from different paths; HTTP timeouts deleted `server.json`. | Replaced substring matching with exact `prebase` / `prebase.exe` / `current_exe` image matching (`is_prebase_comm`, `is_prebase_image_path`); preserved `server.json` as `SessionProbe::Unreachable` on HTTP timeouts/`EPERM`; added RAII `OwnedProcessHandle::open_verified` + `WaitForSingleObject` on Windows; required matching `(uid == geteuid(), lstart, comm)` before any POSIX fallback `SIGTERM` (and only after authenticated `/api/v1/server/shutdown`). | Verified locally in `daemon.rs` unit tests + `detached_lifecycle_test.rs`; Windows `#[cfg(windows)]` compile & runtime verification pending remote Windows CI. |
| **C. Native packages lacked `repository` metadata & strict version sync** | `packaging/npm/platform-packages/*/package.json` omitted `repository`; no unified dry-run/drift tool checked `Cargo.toml`, `Cargo.lock`, `frontend/package-lock.json`, and all 4 npm manifests. | Added exact `repository: { type: "git", url: "https://github.com/Qtrick/prebase-cli.git" }` to all 3 native templates; enforced case-exact repo parity (accepting `git+https://...` normalization) and strict JSON key allowlists in `generate_distribution.py`; added `--check-versions` & `--prepare-version [--dry-run]`, reused by `rehearse_npm_distribution.py`. | `generate_distribution.py --check-versions --expected-tag v0.1.0` and `--self-test` PASS. |
| **D. Incomplete release gate, Windows upgrade lane & publish pipeline** | `release.yml` skipped compiled `A -> B -> A` on `windows-x64`, `download-artifact` without `name`/`pattern` mixed assets into `gate-audit`, `create-release` used broad `release-assets/**/*` glob, and no `publish.yml` / `verify-public-npm.yml` existed. | Enabled compiled `A -> B -> A` + locked-exe & stop-first verification on `windows-x64` (`release.yml` + `rehearse_npm_distribution.py`); added `scripts/verify_release_artifacts.py` (`--verify-gate`, `--stage-draft`, `--self-test`); added `scripts/publish_preflight.py` + `scripts/test_publish_preflight.py` + `.github/workflows/publish.yml` (`preflight` read-only vs OIDC `publish` in `npm-release` with `npm@11.21.3`); added `scripts/verify_public_npm.py` + `.github/workflows/verify-public-npm.yml` (`candidate` & `latest`). | `verify_release_artifacts.py --self-test`, `test_publish_preflight.py`, `test_rehearse_manifest_binding.py`, Ruby YAML + bash syntax checks PASS. |
| **E. Owner release/rollback & user troubleshooting docs** | No canonical single-source owner publish/promotion/rollback runbook existed; user upgrade stop-first & troubleshooting needed completion. | Created `docs/implementation/OWNER_RELEASE_RUNBOOK.md`, updated `docs/implementation/PUBLIC_DISTRIBUTION_READINESS.md`, `README.md`, and `packaging/npm/prebase-cli/README.md` (strictly distinguishing prelaunch status from public availability). | Verified against actual `prebase --help` CLI syntax; `git diff --check` PASS. |
| **F. Real desktop Windows 11 & independent user proof** | Hosted `windows-latest` is headless Windows Server x64, not an interactive desktop default-browser check. | Documented mandatory pre-promotion desktop checklist in `OWNER_RELEASE_RUNBOOK.md` and `G43.15` (`DESKTOP_PENDING`). | Pending owner & external tester execution after candidate publication. |

---

## 4. Local Verification Evidence (`macOS arm64` Apple Silicon)

**Host Toolchain Measured:** Darwin `27.2.0` (`macOS 27.2.1`, `arm64`), `rustc 1.99.0`, `cargo 1.99.0`, `Node v24.17.0` / `npm 12.2.0` (supplementary newer LTS vs CI Node `22`), `Python 3.13.13` (within 3.11–3.13 range; CI pins `3.11`).

| Command | Result | Exact Measured Output |
|---|---|---|
| `python3 scripts/verify_license_compliance.py` | **PASS** (exit 0) | Apache-2.0 `LICENSE` `sha256=cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`. |
| `python3 scripts/generate_distribution.py --check-versions --expected-tag v0.1.0` | **PASS** (exit 0) | All 6 crates (`Cargo.toml`, `Cargo.lock`, `cargo metadata`), `frontend/package.json`, `frontend/package-lock.json`, and 4 npm manifests aligned at `0.1.0` / `v0.1.0`. |
| `python3 scripts/generate_distribution.py --self-test` | **PASS** (exit 0) | Real POSIX `npm pack` 4-tarball manufacturing + repository/field/drift/tamper negative checks + `test_npm_launcher.js` + `test_rehearse_manifest_binding.py`. |
| `python3 scripts/test_rehearse_manifest_binding.py` | **PASS** (exit 0) | Authoritative manifest binding, semver, clean env, registry 200/404, duplicate install, and failure receipt tests PASS. |
| `python3 scripts/verify_release_artifacts.py --self-test` | **PASS** (exit 0) | Release gate positive + negative mutations (missing/reused/false receipt, wrong SHA/version/target/manifest/binary, bad `elapsed_seconds`, missing/corrupt PNG, wrong upgrade, incomplete manifest, extra artifact) and 11-file draft staging PASS. |
| `python3 scripts/test_publish_preflight.py` | **PASS** (exit 0) | Mock GitHub API & loopback registry tests for `publish_preflight.py` + `verify_public_npm.py` (annotated/lightweight tags, main reachability, CI/rehearsal/tag-run/attempt checks, draft lookup via `releases?per_page=100`, candidate vs `latest` tag enforcement, foreign collision rejection) PASS. |
| `node scripts/test_npm_launcher.js` | **PASS** (exit 0) | Launcher unit, diagnostics, argument forwarding, and signal cleanup PASS. |
| `python3 scripts/ci_suite_runner.py --validate-inventory && python3 scripts/test_ci_suite_runner.py` | **PASS** (exit 0) | `62` suites validated (`62` Unix / `50` Windows / `12` exclusions); runner self-tests PASS. |
| `./scripts/check.sh` | **PASS** (exit 0) | Strict-CSP OK; bash syntax OK; Frontend Vitest **87 files / 972 passed (0 failed)**; `tsc` & Vite build OK; `cargo fmt` & `clippy --workspace --all-targets --locked -D warnings` OK; Cargo tests: **40 test binaries, 323 passed, 0 failed, 3 pre-existing ignored**. |
| `./scripts/build.sh` | **PASS** (exit 0) | `target/release/prebase`: `24,447,536` bytes (`23 MiB`), `sha256=f09b5d29fdf1936f46e6843006f0b3993c23fdde1f7ef4174b3ea970900a6488`, Mach-O `minos 11.0`. |
| `./scripts/package.sh` + extracted `smoke_test_release_binary.py` | **PASS** (exit 0) | `dist/prebase-macos-aarch64.tar.gz`: `7,325,001` bytes, `sha256=5405c76e5f6885247f449de3c79099e987fc6cc7c1d78198f89a616789f8bc6d` (`prebase`, `LICENSE`, `NOTICE.md`); extracted binary smoke PASS (`detach-spawn` `0.13s`, `detach-status` `0.01s`, `detach-stop` `0.13s`). |
| Local Apple Silicon Loopback Rehearsal (`rehearse_npm_distribution.py --expected-lane macos-arm64 --browser-check --upgrade-next-patch`) | **PASS** (exit 0; non-host Linux/Windows archive slots synthetic) | `@prebase/cli-darwin-arm64` `.tgz`: `7,545,434` B (`unpacked_size_bytes: 24,464,710`, `sha256=47e72474...`, `binary_sha256=f09b5d29...`); `@prebase/cli` `.tgz`: `9,545` B (`unpacked_size_bytes: 26,388`, `sha256=bc574e46...`); Playwright Chromium `browser_check` PASS (`2` files, `0` page/console errors, SHA `64747cd0...`, `2 discovered`); `--omit=optional`, induced missing dep, `--ignore-scripts`, live `0.1.0` vs `0.1.1` mismatch refusal, `B stop A`, compiled `0.1.1` (`binary_sha256=73dac88b...`), pin `0.1.0`, `ai_settings.json` retention, and clean uninstall PASS (`elapsed_seconds: 8.499`). |
| `python3 scripts/ci_suite_runner.py --os macos --bin "$PWD/target/release/prebase"` | **PASS** (exit 0) | Full **`62/62`** scheduled suites PASSED (`8m47s`, `0` failed, `0` skipped/timeout). |
| Workflow YAML & Bash Syntax Validation | **PASS** (exit 0) | All 4 `.github/workflows/*.yml` files parsed via Ruby YAML and validated via `bash -n`. |

### Specialist Reviews Executed
- **`security-reviewer` (`da85d193`)**: Audited daemon trust boundaries, token redaction, POSIX/Windows process identity, npm metadata/tarball/origin locking, and workflow least-privilege/OIDC isolation. Caught `[P0]` Windows `open_for_verified` typo and `[P1]` GitHub draft release `/releases/tags/{tag}` 404 bug (plus P2 CRLF/files-type hardening) — all resolved and re-tested.
- **`code-reviewer-editor` (`97030350`)**: Reviewed full diff; caught and fixed `open_for_verified` -> `open_verified`, `release-gate` `download-artifact` scoping (`release-distribution-manifests` + `npm-rehearsal-*`), `find_release_by_tag` via `releases?per_page=100`, PowerShell quoting in `verify-public-npm.yml`, `multi_thread` test runtime in `detached_lifecycle_test.rs`, and `cargo fmt`.
- **`test-writer` (`97838dab`)**: Added behavioral/negative coverage in `daemon.rs`, `server.rs`, `detached_lifecycle_test.rs`, `workspace_session_reuse.rs`, `test_publish_preflight.py` (including `verify_public_npm.py` mock-registry tests), `test_rehearse_manifest_binding.py`, and `verify_release_artifacts.py`.

---

## 5. Finite Cleanup Ledger ("Kept Intentionally" vs. "Removed")

- **Kept intentionally (source-only or required policy):**
  - `scripts/install.sh` & `scripts/install.ps1` (contributor source-install path & `installation-workflows` / `session-reuse-browser` CI suites; never bundled into npm/release archives).
  - Historical `docs/implementation/CAMPAIGN_*` records, Vitest/Playwright fixtures, deprecated Gemini migration code/tests, reject-path `darwin-x64` diagnostics in `bin/prebase.js`, and transitive `Cargo.lock` / `package-lock.json` entries (never shipped in binary archives or `.tgz` tarballs).
  - Zero new Rust, npm, or Python dependencies added (`Cargo.lock`, `frontend/package.json`, `requirements-test.txt` dependency sets unchanged).
- **Removed / consolidated:**
  - Duplicated scratch version-editing logic in `scripts/rehearse_npm_distribution.py` (`build_ephemeral_upgrade_tarballs` now calls `gd.prepare_version`).
  - Inline JSON gate snippet in `.github/workflows/release.yml` replaced by tested `scripts/verify_release_artifacts.py --verify-gate` + `--stage-draft` (and broad `release-assets/**/*` upload glob replaced with exact 11-file manifest staging).
  - Unsafe Unix `comm.contains("prebase")` fallback identity check and Windows unverified `stop` HTTP-disappearance polling in `crates/prebase-cli/src/commands/daemon.rs`.
- **Measured macOS payload footprint (working tree):** Binary `24,447,536` B; `.tar.gz` `7,325,001` B; `@prebase/cli-darwin-arm64` `.tgz` `7,545,434` B (`24,464,710` B unpacked: `package.json`, `bin/prebase`, `LICENSE`, `NOTICE.md`); `@prebase/cli` `.tgz` `9,545` B (`26,388` B unpacked: `package.json`, `bin/prebase.js`, `README.md`, `LICENSE`, `NOTICE.md`). Genuine Linux and Windows payload sizes remain `REMOTE_PENDING` until `release.yml` runs on `ubuntu-24.04` and `windows-latest`.

---

## 6. Carried C42 Obligations (`G42.01`–`G42.15`) & Campaign 43 Acceptance Contract (`G43.01`–`G43.18`)

### Carried C42 Ledger

| ID | Status | Evidence Summary |
|---|---|---|
| `G42.01`, `G42.04`, `G42.14` | **PASS** | Baseline `#99` (`2b14fe2e...`) audited; zero new runtime deps; docs & records updated accurately. |
| `G42.02`, `G42.03`, `G42.06`, `G42.08` | **IMPLEMENTED_LOCAL_PASS (Remote Pending)** | 3-target / 4-package layout, Node `22` / Python `3.11` pins, negative tamper fixtures, and safe stop/handle checks verified locally; remote CI/Windows execution pending push. |
| `G42.05`, `G42.07`, `G42.09`, `G42.10`, `G42.11`, `G42.12`, `G42.13`, `G42.15` | **REMOTE_PENDING** | Local Apple Silicon `62/62`, smoke, and manifest-bound npm rehearsal PASS; genuine Linux & Windows archives, Ubuntu authoritative 4-tarball assembly, 3-OS release rehearsal receipts (incl. Windows & Linux `A -> B -> A`), and final-SHA 4/4 CI pending owner push and `release.yml` (`rehearsal=true`). |

### Campaign 43 Gate Ledger

| Gate | Status | Evidence Summary |
|---|---|---|
| `G43.01` Baseline | **PASS** | CI `#99` (`53182210258`) 4/4 jobs & `62/62/50` summaries verified; zero `release.yml` runs; working tree left uncommitted. |
| `G43.02` Scope | **PASS (Local)** | Strictly 3 targets / 4 npm packages; zero install scripts or runtime JS deps; Apache-2.0 `LICENSE` & `NOTICE.md` verified. |
| `G43.03` Version authority | **IMPLEMENTED_LOCAL_PASS** | Authoritative `/api/v1/server/identity` `version` + `protocol_version`, backward-lenient `DaemonSession`, mismatch refusal, and additive `status` verified locally. |
| `G43.04` Lifecycle | **IMPLEMENTED_LOCAL_PASS (Windows Remote Pending)** | Safe `OwnedProcessHandle` / `(uid, lstart, comm)` stop identity, `Unreachable` preservation, and `detached_lifecycle_test` pass locally on macOS; native Windows compile/run pending CI. |
| `G43.05` Upgrade | **IMPLEMENTED_LOCAL_PASS (Linux/Windows Remote Pending)** | Genuine compiled `0.1.0 -> 0.1.1 -> 0.1.0` with live mismatch refusal, `B stop A`, and `ai_settings.json` + Git retention passed on macOS; Linux & Windows `release.yml` lanes pending. |
| `G43.06` Metadata | **PASS** | `repository` parity added to all 3 native manifests; `--check-versions` & `--prepare-version` + negative tests PASS. |
| `G43.07` Local quality | **PASS** | `./scripts/check.sh` (87/972 Vitest, 40/323 Cargo), `./scripts/build.sh`, `./scripts/package.sh`, extracted smoke, self-tests, `ci_suite_runner --os macos` (`62/62`), and specialist reviews all PASS after final edits. |
| `G43.08` Source remote | **REMOTE_PENDING** | Requires owner commit/push of final SHA -> 4/4 `Continuous Integration` jobs green. |
| `G43.09` Release rehearsal | **REMOTE_PENDING** | Requires manual `release.yml` (`main`, `rehearsal: true`) on same final SHA closing `G42.15`. |
| `G43.10` Ownership | **OWNER_ACTION_REQUIRED** | Registry lookup returned 404 for all 4 `@prebase/*` names; owner must verify `@prebase` org/account ownership, public access, and 2FA on npmjs.com. |
| `G43.11` Tag integrity | **OWNER_ACTION_REQUIRED / REMOTE_PENDING** | Requires manual annotated `v0.1.0` tag on verified final SHA -> green tag-run & verified 11-file draft release. |
| `G43.12` Publish preflight | **IMPLEMENTED_LOCAL_PASS (Remote/OIDC Pending)** | `publish_preflight.py`, `test_publish_preflight.py`, and `.github/workflows/publish.yml` verified locally against mock endpoints; live OIDC bootstrap/exercise pending `npm-release` env & initial package creation. |
| `G43.13` Candidate publication | **PUBLIC_PENDING** | Requires separate owner authorization after `G43.08`–`G43.12` (`--access public --tag candidate`, 3 native first, launcher last). |
| `G43.14` Public candidate | **PUBLIC_PENDING** | `verify-public-npm.yml` (`mode: candidate`) ready; awaits candidate publication. |
| `G43.15` Desktop | **DESKTOP_PENDING** | Physical Windows 11 x64 default-browser test, Apple Silicon default-browser test, and independent second-device first-user check await candidate publication. |
| `G43.16` Stable launch | **PUBLIC_PENDING** | Owner `latest` promotion (native first, launcher last), `verify-public-npm.yml` (`mode: latest`), and manual GitHub Release draft publication await `G43.13`–`G43.15`. |
| `G43.17` Operational continuity | **IMPLEMENTED_LOCAL_PASS (Future Public Update Pending)** | User docs, `--prepare-version`, `OWNER_RELEASE_RUNBOOK.md`, rollback playbook, and private `A -> B -> A` proven; live public OIDC & subsequent real `0.1.1` update remain pending until a real next release. |
| `G43.18` Closeout | **REMOTE_PENDING / OWNER_ACTION_REQUIRED** | Local engineering complete; release gates `G43.08`–`G43.16` remain open until executed. |

---

## 7. Next Exact Owner Checkpoint

1. Review `git status --short`, `git diff`, and this decision record; manually stage, commit, and push to `main`.
2. Verify all 4 jobs in **Continuous Integration** pass on that exact pushed `HEAD` SHA.
3. Run **Actions -> Release -> Run workflow** on `main` with `rehearsal: true` and inspect the downloaded `release-manifest.json` + 3 lane receipts (`linux-x64`, `macos-arm64`, `windows-x64`) before proceeding to ownership confirmation (`G43.10`) and tag creation (`G43.11`).
