# PreBase CLI — Campaign 43B Closure Record

- **Repository:** `Qtrick/prebase-cli` (`main`, `origin https://github.com/Qtrick/prebase-cli.git`)
- **Audited Failed Baseline SHA:** `4f5f05501731d7a6d09cf100771b1336ebf3690d` (CI #100 failed Windows Clippy + Ubuntu `campaign40`; Release #1 correctly blocked by exact-SHA source CI gate)
- **Planned First Public Version:** `0.1.0` (`v0.1.0`), npm only (`npm install -g @prebase/cli`)
- **Local Gate Status:** `LOCAL_GATE_PASSED_REMOTE_PENDING` (full local `./scripts/check.sh`, `./scripts/build.sh`, `./scripts/package.sh`, extracted smoke, 5/5 `campaign40`, Apple Silicon loopback npm rehearsal + `A -> B -> A` + `stage_lane_rehearsal_proof`, and `ci_suite_runner.py --os macos` **66/66 PASS** in `8m48s`)
- **Remote / Public Status:** `REMOTE_PENDING` / `OWNER_ACTION_REQUIRED` / `PUBLIC_PENDING` / `DESKTOP_PENDING` (zero commits, tags, GitHub Releases, npm publishes, or account/environment mutations performed)

---

## 1. Observed Baseline Failures & Live API Checks

| Run / Probe | URL / Route | Observed Result |
|---|---|---|
| CI #100 Windows (`164812675181`) | `https://github.com/Qtrick/prebase-cli/actions/runs/53221400354/job/164812675181` | **FAIL** before suite inventory: `error: unused import: HANDLE` at `crates/prebase-cli/src/commands/daemon.rs:1263:61` (`OwnedProcessHandle::open_verified`). |
| CI #100 Ubuntu (`164812675589`) | `https://github.com/Qtrick/prebase-cli/actions/runs/53221400354/job/164812675589` | **FAIL** 61/62 suites: `campaign40` (`scripts/verify_campaign40_release_readiness_and_continuity_browser.py:349`) `AssertionError: Timed out after 5.00s waiting for restore dark theme (last_value=False)`. Local Playwright probe reproduced occlusion at 50ms (`left-inspector-slot` width `0`, opacity `0`, `elementFromPoint` hit `INPUT.search-input` instead of `.theme-toggle-btn`). |
| CI #100 macOS (`164812675590`) | `https://github.com/Qtrick/prebase-cli/actions/runs/53221400354/job/164812675590` | **PASS** 62/62 at failed baseline. |
| CI #100 Aggregate (`164822186424`) | `https://github.com/Qtrick/prebase-cli/actions/runs/53221400354/job/164822186424` | **FAIL** (expected dependent consequence). |
| Release #1 (`53225237283`) | `https://github.com/Qtrick/prebase-cli/actions/runs/53225237283` | **FAIL** (expected exact-SHA gate rejection on `4f5f055`; no native/assembly/install/draft stages executed). |
| GitHub Artifacts API Probe | `GET repos/Qtrick/prebase-cli/actions/runs/53182210258/artifacts?per_page=10` | **HTTP 200** (documented route). |
| GitHub Artifacts API Probe | `GET repos/Qtrick/prebase-cli/actions/runs/53182210258/attempts/1/artifacts?per_page=10` | **HTTP 404 Not Found** (`F04` confirmed live). |
| `softprops/action-gh-release` v3.0.4 | `action.yml` at `8a0cd651e5b2365bd640854a3fa5dfc70e4875f3` | Confirmed `overwrite_files` (defaults `'true'`), `draft`, `fail_on_unmatched_files` supported. |

---

## 2. Finding Closure Ledger (`F01–F21`)

| ID | Priority | Evidence Type | Resolution | Status |
|---|---|---|---|---|
| F01 | P0 | CI #100 Windows log | Removed unused `HANDLE` import in `OwnedProcessHandle::open_verified` (`daemon.rs`); audited all `#[cfg(windows)]` branches. Native Windows compile/clippy remains `REMOTE_PENDING`. | Fixed locally / `REMOTE_PENDING` (Windows) |
| F02 | P0 | CI #100 Ubuntu log + local Playwright probe | Added semantic open/hit-target wait (`wait_theme_toggle_hittable` via `document.elementFromPoint` inside `poll_until`) before light and dark theme clicks; asserted exact `data-theme === 'dark'` and non-light `.agent-pane` background. Verified 5/5 sequential runs on rebuilt release binary. (`frontend/src/app/App.tsx` untouched; no redesign.) | Fixed locally / 5/5 PASS (Ubuntu `REMOTE_PENDING`) |
| F03 | P0 | Reproduced defect | Fixed dict-expansion overwrite in `publish_preflight.py::verify_tarball_dir_for_publish`: `tarball` stays canonical basename, `tarball_path` holds verified resolved regular-file path (checked from unrelated CWD with spaces); `publish.yml` invokes `tarball_path`. | Fixed & tested |
| F04 | P0 | Live HTTP 404 confirmed | Replaced invented `/attempts/{n}/artifacts` in `publish_preflight.py` and `verify-public-npm.yml` with paginated `GET /repos/{repo}/actions/runs/{run_id}/artifacts?per_page=100&page={p}` and attempt-aware names (`-a<attempt>`); mock `gh_json` fails hard on invented route. | Fixed & tested |
| F05 | P0 | Reproduced contract mismatch | Added `verify_release_artifacts.py::stage_lane_rehearsal_proof` (`--stage-lane-proof`) staging one flat dir per lane (`npm-rehearsal-<lane>.json` + 3 validated PNGs); `release.yml` uploads that single dir (`if-no-files-found: error`) and separate `*-diagnostics` on failure. | Fixed & tested (incl. real macOS rehearsal PNGs) |
| F06 | P1 | Source review + tests | Added `verify_release_assets_exact` checking all 11 exact filenames, no duplicates, sizes, and SHA-256 API `digest`s. Paginated `find_release_by_tag` propagates non-404 errors. Tag job emits bound `draft-release-receipt-a<attempt>`. Read-only preflight verifies symmetric `expected_draft_files` digests. | Fixed & tested |
| F07 | P1 | Source review + tests | Added shared `resolve_authority_manifest_artifact` (`--resolve-authority`) used by `verify-public-npm.yml` (allows published release post-promotion); binds `source_commit`, `expected_sha`, `run_id`, `run_attempt`, and `manifest_sha256`. | Fixed & tested |
| F08 | P1 | Source review + tests | Streamed bounded `default_gh_download_artifact` (`timeout=120`, 256 MiB ZIP cap, API digest check, `validate_and_extract_artifact_zip` checking duplicates, case collisions, symlinks, raw paths via `gd._validate_archive_member_path`, member/total caps). Bounded `default_gh_api_json` (`timeout=30`, 16 MiB) and `default_http_fetch` (128 MiB tarball / 16 MiB JSON / 64 KiB error). | Fixed & tested |
| F09 | P1 | Source review + tests | Added `_verify_packument_version_metadata` (name, version, license, repo, normalized `bin`, `optionalDependencies`, `engines`, `os`/`cpu`/`libc`, zero scripts/forbidden dep fields), `expect_candidate` tag check, and `build_publish_plan` (`allow_resume` skips only exact verified candidate packages; halts on collision, `latest` movement, or missing native before launcher). | Fixed & tested |
| F10 | P1 | Source review | Removed `npm audit signatures ... || true` from `publish.yml`. Runs `npm install --package-lock-only --ignore-scripts` + strict `npm audit signatures` in isolated temp dir; runs post-approval authority re-check; pins `npm@11.21.3` with `--ignore-scripts`; unsets `NODE_AUTH_TOKEN`/`NPM_TOKEN`. Documented `BOOTSTRAP_NO_OIDC_PROVENANCE` for MFA bootstrap. | Fixed locally / OIDC `OWNER_ACTION_REQUIRED` |
| F11 | P1 | Source review + tests | In `daemon.rs`: preserved `server.json` on malformed authenticated HTTP 200; Windows `ProcessLiveness::Indeterminate` + `ERROR_INVALID_PARAMETER` mapping + no `None => true` on stop; removed POSIX fallback `SIGTERM` TOCTOU kill-by-PID; `remove_session_if_owned` checks `(pid, port, session_token)`; sanitized ANSI/control chars in diagnostics + safe single-quoting; removed dead `is_prebase_process` / `terminate_process` helpers (`#[cfg(test)]` where test-only). | Fixed & tested (Windows `REMOTE_PENDING`) |
| F12 | P1 | Source review + tests | `verify_public_npm.py` reuses `rnd.build_clean_env(..., allow_official_registry=True)` (strips `SENSITIVE_ENV_KEYS`), verifies installed `bin/prebase.js` SHA-256 and inventory **before** executing `prebase`, verifies persisted `ai_settings.json` **values** across uninstall + reinstall + final uninstall, and records `source_commit`. | Fixed & tested (live public `PUBLIC_PENDING`) |
| F13 | P1 | Source review | Added `version-consistency`, `release-artifacts-self-test`, `publish-preflight-self-test`, and `csp-lint` to `scripts/ci_suite_runner.py` (`ALL_OS`, 66 Unix / 54 Windows suites; all 62 prior Unix / 50 prior Windows suites retained). | Fixed & tested |
| F14 | P1 | Source review | Tag push in `release.yml::verify` now requires `pp.verify_exact_sha_rehearsal(repo, sha, ...)` before building/drafting (non-circular for manual `rehearsal=true`). | Fixed locally / `REMOTE_PENDING` |
| F15 | P1 | Live/external scope | Host telemetry recorded honestly (`macos_minos 11.0`, tested macOS `27.2.1` arm64). Real Linux glibc max symbol, Windows 11 physical desktop check, npm scope ownership, and first publication remain pending external stages. | `REMOTE_PENDING` / `OWNER_ACTION_REQUIRED` / `PUBLIC_PENDING` / `DESKTOP_PENDING` |
| F16 | P1/P2 | Code reduction | Reused `gd.load_strict_json`, `rnd.build_clean_env`, `pp.resolve_authority_manifest_artifact`, `scripts/check_csp_lint.py`, and `_load_and_bind_draft_receipt`; removed dead POSIX TOCTOU helpers (`daemon.rs` net reduction). Zero new runtime dependencies. | Fixed |
| F17 | P1 | Reproduced defect | Strict JSON (`gd.load_strict_json`) rejecting duplicate keys/`NaN`/`Infinity`/oversize; exact non-bool int `== 0` for `page_errors`/`console_errors`; 40-hex commit SHAs (`source_commit`, `expected_sha`, `inspected_commit_sha`); 64-hex binary SHAs; PNG IHDR chunk/CRC/dimension validation; lane-specific upgrade fields (`old_process_exited_before_replace`, `old_process_exited_before_b_start`, `replacement_verified`, `live_mismatch_refused`, `windows_exe_unlock_verified`); `run_binding` enforcement. | Fixed & tested |
| F18 | P1 | Reproduced defect | `rehearse_npm_distribution.py::validate_tarballs_set` inspects **all** direct entries via `iterdir()`, rejecting unexpected dirs, symlinks, non-files, case aliases, and non-`.tgz` entries. | Fixed & tested |
| F19 | P1 | Reproduced defect | `packaging/npm/prebase-cli/bin/prebase.js::resolveNativeBinary` reads launcher `optionalDependencies[target.pkg]` and native `package.json`, enforces exact `name`, exact `version`, package-root containment, and `lstatSync(binPath).isFile()` before `spawn`. | Fixed & tested |
| F20 | P1/P2 | Source review | `ci.yml`: `persist-credentials: false`, dropped `~/.cargo/bin/` cache, keyed Cargo cache by OS+arch+`rust-1.99.0`+lockfile. Extracted portable `scripts/check_csp_lint.py` invoked by `check.sh` and `ci-suite-runner` on all OSes. Removed unchecked shell `sha256sum -c` loop in `release.yml::assemble-release`. | Fixed & tested |
| F21 | P1 | Operational review | 30-day retention on proof/draft artifacts; `overwrite_files: false` + `fail_on_unmatched_files: true` on `softprops/action-gh-release` v3.0.4; expiry/partial-draft recovery documented in `OWNER_RELEASE_RUNBOOK.md`. | Fixed |

---

## 3. Acceptance Gates (`G42.01–15` & `G43.01–18`)

| Gate | Status | Evidence / Remaining Requirement |
|---|---|---|
| G42.01 (Single installer channel, no Rust/Python prereq) | PASS (local) / `PUBLIC_PENDING` | 4 npm templates, 0 runtime JS deps, 0 install scripts. |
| G42.02 (Exact 3-target matrix & unsupported rejection) | PASS (local) | `test_npm_launcher.js` covers darwin-x64/Rosetta, linux-arm64, win32-arm64, musl, unknown glibc, Node 20. |
| G42.03 (Apache-2.0 legal parity & allowlists) | PASS | `verify_license_compliance.py`, `generate_distribution.py --self-test`. |
| G42.04 (Deterministic archive & npm pack validation) | PASS (local) / `REMOTE_PENDING` (Linux/Win) | Real POSIX `npm pack` + `dist/prebase-macos-aarch64.tar.gz` verified. |
| G42.05 (Exact-SHA source CI gate) | PASS (negative proven live on Release #1) / `REMOTE_PENDING` | Release #1 rejected `4f5f055`; needs 4/4 green source CI on new pushed SHA. |
| G42.06 (3 native builds & smoke in Release) | `REMOTE_PENDING` | Local macOS smoke PASS; manual `release.yml` rehearsal pending owner push. |
| G42.07 (Ubuntu assembly of 4 tarballs from exact native archives) | `REMOTE_PENDING` | Verified locally with macOS real binary + synthetic nonhost slots; remote Ubuntu assembly pending. |
| G42.08 (Loopback clean-machine install-by-name) | PASS (macOS local) / `REMOTE_PENDING` (3 OSes) | Local Apple Silicon rehearsal PASS (`8.716s`). |
| G42.09 (Installed Chromium Network/History/Analysis proof) | PASS (macOS local) / `REMOTE_PENDING` (3 OSes) | `page_errors=0`, `console_errors=0`, `network_files=2`, `analysis_cov_total='2 discovered'`, valid PNG IHDRs. |
| G42.10 (Negative `--omit=optional`, missing dep, `--ignore-scripts`) | PASS (macOS local) / `REMOTE_PENDING` (3 OSes) | Verified in local rehearsal receipt. |
| G42.11 (Repo & `ai_settings.json` retention across uninstall/reinstall) | PASS (macOS local) / `REMOTE_PENDING` (3 OSes) | Verified in local rehearsal receipt; public verifier checks exact JSON values. |
| G42.12 (Genuine compiled `A -> B -> A` upgrade & pinback) | PASS (macOS local) / `REMOTE_PENDING` (Linux/Windows) | `0.1.0` -> compiled `0.1.1` -> pin `0.1.0`; distinct SHAs verified. |
| G42.13 (Flat lane receipt & 3 PNG artifact contract) | PASS (local) / `REMOTE_PENDING` | `stage_lane_rehearsal_proof` verified on real rehearsal PNGs; negative nested test rejects old layout. |
| G42.14 (Strict aggregate gate & 11-asset draft staging) | PASS (local) / `REMOTE_PENDING` | `verify_release_artifacts.py --self-test` + `draft-release-receipt` digest check. |
| G42.15 (Full manual Release rehearsal 9/9 + draft skipped) | `REMOTE_PENDING` | Awaits owner push + 4/4 source CI + manual `release.yml` (`rehearsal=true`). |
| G43.01 (Authoritative daemon version & protocol identity) | PASS | `workspace_session_reuse.rs` + `daemon.rs` unit tests. |
| G43.02 (Fail-closed mismatch reuse & actionable remediation) | PASS | `daemon.rs` + local `A -> B -> A` live mismatch refusal verified. |
| G43.03 (Unreachable / malformed 200 preserves `server.json`) | PASS | `test_probe_preserves_session_on_authenticated_malformed_200_json` PASS. |
| G43.04 (Safe stop: POSIX HTTP-only, Windows `OwnedProcessHandle`) | PASS (macOS) / `REMOTE_PENDING` (Windows) | Removed POSIX fallback `SIGTERM` TOCTOU; Windows error mapping reviewed. |
| G43.05 (Coherent version bump tooling & repo parity) | PASS | `--check-versions` (`0.1.0`) and `--prepare-version 0.1.1 --dry-run` PASS. |
| G43.06 (Launcher exact optional version/name/regular-file check) | PASS | `test_npm_launcher.js` F19 regressions PASS. |
| G43.07 (Source-gated offline release & CSP contract tests) | PASS | `ci_suite_runner.py` 66 total suites (`66` Unix / `54` Windows). |
| G43.08 (4/4 exact-SHA Source CI green on pushed commit) | `REMOTE_PENDING` | Awaits owner commit/push. |
| G43.09 (Manual Release rehearsal green on same SHA) | `REMOTE_PENDING` | Awaits G43.08. |
| G43.10 (Tag push `v0.1.0` 10/10 + verified 11-asset Draft Release) | `OWNER_ACTION_REQUIRED` | Enforced prior rehearsal on tag push (F14) + `overwrite_files: false` + digest receipt (F06/F21). |
| G43.11 (npm scope `@prebase` ownership & `npm-release` env) | `OWNER_ACTION_REQUIRED` | 404 lookup does not prove claimability. |
| G43.12 (Publication preflight, real `tarball_path`, documented API) | PASS (offline) / `OWNER_ACTION_REQUIRED` | `test_publish_preflight.py` covers F03/F04/F06/F07/F08/F09. |
| G43.13 (Candidate publish native-first, launcher-last, resumable) | PASS (offline) / `PUBLIC_PENDING` | `build_publish_plan` + `publish.yml` post-approval check. |
| G43.14 (Public candidate 3-OS verification) | `PUBLIC_PENDING` | `verify-public-npm.yml` uses shared `--resolve-authority` (F07) + clean env + value retention (F12). |
| G43.15 (Physical macOS ARM64 & Windows 11 x64 desktop check) | `DESKTOP_PENDING` | Pending after candidate publication. |
| G43.16 (Manual `latest` promotion + unqualified 3-OS verify) | `PUBLIC_PENDING` | Documented in `OWNER_RELEASE_RUNBOOK.md`. |
| G43.17 (GitHub Release published + honest provenance recorded) | `OWNER_ACTION_REQUIRED` | `BOOTSTRAP_NO_OIDC_PROVENANCE` if initial MFA bootstrap used. |
| G43.18 (Subsequent public update via Trusted Publishing OIDC) | `DEFERRED_FUTURE_LIVE_UPDATE` | Path implemented & offline-tested (`publish.yml` isolated `npm audit signatures`); exercised on future `0.1.x`. |

---

## 4. Section 17 Behavior Coverage Map (`S / A / I / D / P`)

- **S01–S22 (Source gate, workflow permissions, reproducibility):** S01 (`daemon.rs` F01, Windows `REMOTE_PENDING`), S02–S03 (`verify_campaign40` 5/5 PASS), S04 (`ci_suite_runner.py` 66 suites), S05 (`check_csp_lint.py`), S06–S16 (`test_publish_preflight.py` + `release.yml`), S17–S22 (`publish.yml` + `ci.yml` `persist-credentials: false`, no `~/.cargo/bin/` cache, strict exit codes, `ruby -ryaml` OK).
- **A01–A38 (Archives, manifests, artifacts, receipts, drafts):** Covered by `generate_distribution.py --self-test`, `test_rehearse_manifest_binding.py`, `verify_release_artifacts.py --self-test` (F05/F17/F18 + PNG IHDR CRC + strict JSON + non-empty staging dir refusal), and `test_publish_preflight.py` (F03/F04/F06/F07/F08 + ZIP dup/case/symlink/digest + `HTTP 403` propagation).
- **I01–I18 / D01–D10 / P01–P10 (Launcher, clean install, daemon lifecycle, publication/public verify):** Covered by `test_npm_launcher.js` (F19), `daemon.rs` unit tests + `detached_lifecycle_test.rs` (F11), local Apple Silicon `rehearse_npm_distribution.py` (`8.716s`, browser + `A -> B -> A` + uninstall/reinstall), and `test_publish_preflight.py` (F03/F07/F09/F10/F12). Live remote/public/desktop items remain explicitly marked above.

---

## 5. Measured Local Artifacts & Environment

- **Host:** macOS `27.2.1` (`arm64`), `rustc 1.99.0`, `cargo 1.99.0`, `Node v24.17.0`, `npm 12.2.0`, `Python 3.13.13`, `git 2.54.0` (CI pins Node `22`, Python `3.11`, Rust `1.99.0`).
- **Binary (`target/release/prebase`):** `24,448,432` bytes, `sha256=8e37438dfffa1b3842d59179b2f47052999f9851e19f4e314b9ac7ff9dfe62f6`, Mach-O `LC_BUILD_VERSION minos 11.0`.
- **Archive (`dist/prebase-macos-aarch64.tar.gz`):** `7,324,167` bytes, `sha256=5794b636c67130c98e393c7d79baee50e3ff94d34c6231f1b201fc6bdd3084b7`.
- **Local npm pack measurements (real macOS host payload + synthetic nonhost stubs):**
  - `@prebase/cli`: `prebase-cli-0.1.0.tgz` (`10,004` bytes, `sha256=146aa0996d186db5e6615fbc0d04f696a06491cfdc3b774ef21ddeb3ddc6572a`)
  - `@prebase/cli-darwin-arm64`: `prebase-cli-darwin-arm64-0.1.0.tgz` (`7,543,927` bytes, `sha256=8be51e0b801240b568e908541178e91f9181220cc65c84bbc1e1a71db5d195b2`)
  - Linux/Windows native release archives & tarballs: `REMOTE_PENDING`.
- **Local rehearsal `0.1.1` B binary:** `sha256=fd9b94ce6998592a1821a2a62279951667c49e46b717846c1b2018ac33300093` (distinct from `0.1.0`).
- **Frontend prod audit:** `npm --prefix frontend audit --omit=dev` -> `found 0 vulnerabilities`.
- **`cargo audit`:** Not installed locally; not executed.
- **`actionlint`:** Not installed locally; workflow YAML validated via `ruby -ryaml`.
- **Reviews:** Independent `security-reviewer` (PASS, 0 P0/P1; both P2 notes applied and re-verified) and `code-reviewer-editor` (caught Unix `dead_code` on `is_prebase_process`, fixed and verified with `cargo clippy --workspace --all-targets --locked -- -D warnings` inside `./scripts/check.sh`).
