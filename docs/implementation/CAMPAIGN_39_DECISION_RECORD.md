# Campaign 39 Decision Record: Historical Relationship Intelligence, Architectural Evolution, Freshness Alert Design, and Three-Platform CI Recovery

**Campaign:** 39 (Campaign 6 of 7)  
**Baseline:** `main` @ `a85935b18630cc2ab4d783f677be43875398fa2a` (CI Run #88 `52360338136`)  
**Scope:** Live CI #88 recovery across `windows-latest`, `ubuntu-latest`, and `macos-latest`; bounded first-parent Git co-change authority, CLI (`prebase cochange`), and `/api/v1/cochange`; scope-aware exact architectural evolution (`compare_architecture_with_scope`, `prebase evolution`, `/api/v1/git/compare/architecture?scope=...`); semantic freshness alert salience & state alignment; opt-in 2D co-change overlay & Inspector `Changed together`; and targeted C38 carryover precision/safety fixes.

---

## 1. CI #88 Audit & Recovery Table

Live GitHub Actions Run #88 (`52360338136`) failed on all three runners:

| Runner | Failing Step & Assertion | Root Cause Diagnosed | Fix Applied | Local Verification | Remote Status |
|---|---|---|---|---|---|
| `windows-latest` (`161950364970`) | `verify_watcher_feedback_loop.py:154` (`Revision climbed 1 -> 11`, expected delta <= 1) | `get_fd_path` in `crates/prebase-server/src/state.rs` returned `None` outside macOS/Linux, so redirected `stdout` (`server.log`) inside the watched repo triggered reanalysis storms | Added target-scoped `windows-sys` (`Win32_Foundation`, `Win32_Storage_FileSystem`, `Win32_System_Console`) and `#[cfg(windows)] get_fd_path` using borrowed `GetStdHandle`, `GetFileType(FILE_TYPE_DISK)`, `GetFinalPathNameByHandleW`, `OsString::from_wide`, and `strip_windows_verbatim_prefix` | 5/5 `verify_watcher_feedback_loop.py` passed locally on macOS `arm64`; Windows handle code compiled via `cargo check` target review (native Windows runtime pending remote CI) | Pending owner push |
| `ubuntu-latest` (`161950365467`) | `verify_ai_infrastructure_browser.py:249` (`PathExplorer` `scrollWidth <= clientWidth + 1`) | `.path-explorer-panel` 5-button scope `radiogroup` (`Source`, `Declared`, `API`, `Checks`, `All`) with `padding: 7px 10px` overflowed narrow sidebar width (reproduced locally) | Added `.path-scope-switcher` flex-wrap + compact padding in `Workspace.css` / `PathExplorer.tsx` and detailed offending-child diagnostics in `verify_ai_infrastructure_browser.py` | 5/5 `verify_ai_infrastructure_browser.py` passed across `1024..1920px` light/dark | Pending owner push |
| `macos-latest` (`161950365746`) | `verify_orb_browser.py:640` (timed out 2.04s waiting for `isInertiaActive`, `last_value=False`) | Python per-step `time.sleep` + IPC roundtrip jitter pushed `timeSinceLastMove` past `timeoutMs = 75` or `dt >= 120` skipped `velocityRef` updates | Added `lastInertiaAttempt` debug snapshot + trailing velocity smoothing in `NetworkCanvas.tsx` and single-IPC `page.mouse.move(..., steps=6)` in `verify_orb_browser.py` | 10/10 `verify_orb_browser.py` passed on macOS `arm64` | Pending owner push |

---

## 2. Authority Map & Ponytail Simplifications

- **History Sampling (`crates/prebase-git/src/cochange.rs`)**: One bounded first-parent sampler (`sample_first_parent_history`) shared by CLI (`prebase cochange`) and HTTP (`/api/v1/cochange`, cached in `AppState::cochange_sample_cache` via existing `RevisionLruCache`). Zero per-file Git subprocesses, zero AST re-parsing per commit.
- **Architectural Evolution (`crates/prebase-core/src/architecture.rs`)**: Extended existing `compare_architecture` to `compare_architecture_with_scope` (replacing source-only `edge_map` with `scoped_edge_map` across `Source`, `Declared`, `Api`, `Operational`, and `All`). Source cycles remain strictly source-scoped even under `Declared`/`Api`/`Operational`/`All`.
- **Operational Checks & Safety (`crates/prebase-core/src/checks.rs`, `crates/prebase-parser/src/operational.rs`)**: Replaced cloning `Vec<String>` in `query_related_checks` reverse BFS with a `HashMap` predecessor map (`MAX_BFS_VISITED = 2000`), matched `TestReference` evidence directly, and rejected leading `/`, `\`, and Windows drive prefixes in `resolve_repo_path`.
- **Freshness & UI (`frontend/src/transport/statusInfo.ts`, `App.css`, `App.tsx`, `Workspace.css`, `Inspector.tsx`, `Normal2DOverview.tsx`, `ArchitectureComparison.tsx`)**: Unified `nonfresh:active` episode key, distinguished `freshness_unknown` vs `confirmed_stale` on `reconciliationFailed`, added semantic icons + dark/light tonal surfaces to `.live-freshness-bubble` & `.freshness-bubble-divet`, moved `.comparison-side-picker` into normal flow to eliminate 2D Compare overlap, and added opt-in 2D co-change overlay + `Changed together` Inspector section.

---

## 3. Policy, Bounds, and Metrics

- **First-parent policy (`first-parent-v1`)**: Anchored to a validated pinned commit SHA (dirty working tree excluded). Default window `N = 200` (max `1000`), broad-commit cap `max_changed_paths = 50` (max `500`), `min_support = 2` (min `1`), `limit = 25` (max `100`), `MAX_EVIDENCE_PER_PAIR = 20`, `MAX_OVERVIEW_AREA_PAIRS = 50`.
- **Lineage**: Reverse traversal over adjacent first-parent diffs (`git -c diff.renameLimit=200 diff-tree --stdin -z -r --name-status -M50%`). `Add` and `Copy` stop lineage at creation; unambiguous 1-to-1 `Rename` transfers anchor identity; collisions/ambiguity drop identity and increment `unresolved_lineage_count`.
- **Counting**: Exact `nA`, `nB`, `nAB` (distinct included commits), `Jaccard = nAB / (nA + nB - nAB)`, `a_conditioned_fraction = nAB / nA`, `b_conditioned_fraction = nAB / nB`. Ranked deterministically via `u128` cross-multiplied rational comparison. Co-change never enters `GraphSnapshot.edges`, `PathExplorer`, or source cycles.

---

## 4. Verification & Specialist Audits

- **Full Gate**: `cargo fmt --all --check && ./scripts/check.sh && ./scripts/build.sh && ./scripts/package.sh` passed (85 Vitest files / 973 tests, TypeScript `tsc --noEmit`, Clippy `-D warnings`, Rust workspace unit/integration tests, release binary + tarball `dist/prebase-v0.1.0-darwin-arm64.tar.gz`).
- **Deterministic History Corpus (`crates/prebase-git/tests/campaign39_history_association_tests.rs`)**: 3/3 passed (exact hand-calculated counts `4/5/3/0.5`, area deduplication, rename lineage + path-reuse/copy isolation, broad-commit cap, and `file://` `--depth=1` shallow clone).
- **CLI & Packaging**: `smoke_test_release_binary.py`, `verify_license_compliance.py`, `verify_cli_workflows.py` (including `prebase --json cochange` and `prebase --json evolution`), `./scripts/benchmark.sh` (5/5 tiers), and `verify_campaign22_resource_efficiency.py` passed.
- **Browser Repeatability**: 10/10 `verify_orb_browser.py`, 5/5 `verify_ai_infrastructure_browser.py`, 5/5 `verify_watcher_feedback_loop.py`, 3/3 `verify_campaign37`, `verify_campaign38`, `verify_campaign39`, plus `C13`, `behavioral_regression`, `C20`, `C23`, `C25`, `C27`, `C34`, `C35`, `C36` passed.
- **Specialist Reviews**:
  - `security-reviewer`: PASS (0 vulnerabilities).
  - `code-reviewer-editor`: Fixed `compare_cycles` source-only isolation across scopes (`architecture.rs`) and multi-layer edge/evidence lookup (`ArchitectureComparison.tsx`).
  - `ui-ux-reviewer`: Flagged `.comparison-side-picker` overlap in 2D Compare mode (`Workspace.css`) and `cochangeAssociations` redraw + `Edge key` entry (`Normal2DOverview.tsx`); both fixed and re-verified.

---

## 5. Known Limitations & Next Campaign (C40)

- Native Windows handle execution (`GetFinalPathNameByHandleW`) and remote Ubuntu/macOS runners require owner-approved push to GitHub Actions for remote matrix confirmation.
- Campaign 40 will complete final product-wide hardening, resource efficiency, and cross-platform distribution/installation readiness.
- All changes remain uncommitted in the working tree per governance rules.
