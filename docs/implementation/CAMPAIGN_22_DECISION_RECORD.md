# Campaign 22 Decision Record — Performance & Resource Engineering, Responsive Comparison UI, Optional Auto-Summaries, Keychain/Signing Research & Temporal Graph Expansion

**Baseline:** `Qtrick/prebase-cli`, commit `1bf31967239d06482dfa48f768665294b7b6f4af` (`main`), GitHub Actions Run `#71` (all 3 jobs green: `macos-latest`, `ubuntu-latest`, `windows-latest`).  
**Status:** Implemented locally and verified on macOS (`arm64`) release binary (`target/release/prebase`); all changes left uncommitted in the working tree for manual review (strict no-commit governance).

---

## 1. Gate A — Baseline Audit, Resource Profiling & macOS Tooling

### CI Baseline
- **Remote CI baseline:** Run `#71` (`1bf31967`) passed 3/3 jobs (`macos-latest`, `ubuntu-latest`, `windows-latest`), confirmed via user screenshot.
- **Sandbox `gh` note:** `gh run list` in this sandbox fails TLS certificate validation against `api.github.com`; TLS validation was never bypassed.
- **CI integration:** Added `scripts/verify_campaign22_resource_efficiency.py` and `scripts/verify_campaign22_performance_temporal_and_auto_summary_browser.py` to `.github/workflows/ci.yml` in both the Unix step sequence and the Windows PowerShell step sequence (with `$LASTEXITCODE` checks).

### Baseline vs Final Measured Metrics (400-file / 300-commit Repo + 100-commit Efficiency Suite)

| Metric | Baseline (`1bf31967`) | Final (`Campaign 22`) | Notes |
| --- | --- | --- | --- |
| Daemon startup (`startup_ms`) | `56.9 ms` | `57.2 ms` | Includes full 400-file index readiness |
| Post-index RSS (`after_index_ps.rss_kb`) | `18,672 KB` | `16,480 KB` | `-11.7%` RSS after index settle |
| 3D Network idle 5s (`frame_delta` / `cpu_delta_s`) | `0` / `0.0s` | `0` / `0.0s` | Zero idle rAF churn |
| 5-edit burst on 400-file repo (`daemon_cpu_delta_s` / `rss_kb`) | `0.30s` / `20,592 KB` | `0.24s` / `19,632 KB` | `-20%` daemon CPU via `ExtractionCache` |
| TemporalCanvas initial draw (`visibleRowsDrawn / loadedCommits`) | Full-list draw | `11 / 100` rows | Viewport virtualization (`verify_campaign22_resource_efficiency.py`) |
| TemporalCanvas 12 scroll steps | Re-laid out / redrew all rows | `layoutComputeCount=2`, `visibleRowsDrawn=15`, `textCacheHits: 11 -> 142` | rAF scroll coalescing + cached text layout |
| History Compare Base/Target clipping at `1280x800` | `target_clipped=true` (`67.5px` overflow), `base_swap_overlap=true` | `0` clipped, `0` overlapped across `1500..320`px (`dark` & `light`) | Container-queried 2-row Base/Target grid |

### Benchmark Suite (`./scripts/benchmark.sh`)
- `100 files (modular_cycle)`: `17ms` AST (`257ms` total)
- `100 files (deep_chain)`: `7ms` AST (`167ms` total)
- `500 files (dense_hub)`: `35ms` AST (`461ms` total)
- `500 files (sparse_areas)`: `25ms` AST (`237ms` total)
- `1000 files (modular_cycle)`: `51ms` AST (`631ms` total)

### Local macOS Profiling Guide (Activity Monitor / `sample` / `cargo-flamegraph`)
1. **Activity Monitor (`Energy` & `Memory` tabs):** Filter by `prebase` (daemon) and browser helper processes; verify `Idle Wake Ups = 0` and steady RSS when both Network 3D and History canvases are idle.
2. **CPU Sampling (`sample`):** Run `sample <pid> 5 -file prebase.sample.txt` during a live-edit burst or deep History search to verify hot frames stay bounded.
3. **Rust Flamegraph (`cargo-flamegraph`):** Install with `cargo install flamegraph`, then run `cargo flamegraph --bin prebase -- /path/to/repo --no-open` (or attach `--pid <pid>`) to inspect `prebase-parser`, `prebase-git`, and `prebase-server` hot paths.

---

## 2. Gate B — Performance & Resource Efficiency

### Frontend Canvas & Lifecycle (`TemporalCanvas.tsx`, `temporalVirtualization.ts`, `NetworkCanvas.tsx`, `App.tsx`)
- **`TemporalCanvas` viewport virtualization:** Extracted `computeVisibleRowRange` (`temporalVirtualization.ts`) with overscan rows, rAF scroll coalescing (`pendingScrollRef`), bounded text-truncation cache (`textCacheHits` / `textCacheMisses`), and row/edge culling outside the visible band so only visible commits and intersecting edges render.
- **`NetworkCanvas` & visibility lifecycle:** Eliminated idle rAF frames (`idle_3d_5s.frame_delta = 0`), reduced per-frame allocations, and added `visibilitychange` + inertia cancellation when `!isVisible` or `document.hidden`.

### Backend Incremental Parsing & Bounded Git/Revision Caches
- **Content-addressed AST cache (`crates/prebase-parser`, `watcher.rs`):** Added `ExtractionCache` keyed by content hash so live-edit bursts only re-parse changed files while preserving full `ImportResolver` resolution parity across unchanged dependents.
- **Revision & Git scan bounds (`crates/prebase-server/src/revision.rs`, `routes.rs`, `crates/prebase-git/src/engine.rs`):** Enforced a 64 MiB byte budget in `RevisionLruCache`, added `HistoryScanCache`, and bounded concurrent history searches via `history_search_semaphore`.

---

## 3. Gate C — Responsive Comparison UI & Theme Contrast

- **`RevisionSelect` (`fluid`) & `HistoryComparisonDetail.tsx`:** Removed hardcoded overflowing width assumptions and switched `.history-compare-pane` to `container-type: inline-size` with `@container` breakpoints collapsing the endpoint row into a 2-row Base A / Target B + Swap grid when narrow.
- **Tab Strip & Light/Dark Parity (`App.css`):** Fixed `.comp-tab-btn` flex icon+text spacing (`gap`), eliminated horizontal scrollbar leakage (`pane_scroll_width === pane_width`), and refined `[data-theme="light"]` contrast tokens.
- **Browser verification:** Zero clipping, zero overlap, and zero horizontal overflow verified across `1500`, `1280`, `1020`, `820`, `600`, `480`, and `320`px viewports in both dark and light themes (`verify_midpoint_bc.py` and `verify_campaign22_performance_temporal_and_auto_summary_browser.py`).

---

## 4. Gate D — Optional Automatic AI Summaries (Default-Off & Strictly Gated)

### Policy & Schema v6 (`crates/prebase-server/src/ai/types.rs`, `credentials.rs`, `service.rs`, `routes.rs`)
- Added independent `auto_summaries_enabled: bool` (default `false`) and `approved_auto_summary_repos: Vec<String>` (default `[]`), strictly separated from `SendOnRequestedAction` / `approved_auto_send_repos`.
- Schema migration v1–v5 → v6 resets auto-summary fields to disabled/empty so existing users never receive unexpected automatic preparation.
- Enforced server-side `AiTriggerMode` (`manual | automatic_summary`), master `Enable AI features` kill switch (`sync_and_require_enabled`), and mid-flight cancellation barriers before provider send (`test_campaign22_master_kill_switch_mid_flight_barrier_prevents_provider_send`).

### UI & Dwell Timer (`AiSettingsModal.tsx`, `AiTaskPanel.tsx`, `HistoryComparisonDetail.tsx`)
- Automatic summaries remain disabled by default in **Settings > AI & privacy**.
- When opted in, active summary surfaces wait for a `320ms` dwell timer before calling `prepare` with `trigger_mode: 'automatic_summary'`, fire zero requests when the Summary tab is hidden (`Changes graph` active) or visited `< 320ms`, yield cleanly to manual actions, and display a separate *"Allow automatic summaries for this repository"* consent option.
- Fixed a 1-frame empty-render race in `HistoryComparisonDetail.tsx` (`effectiveDetailTab` synchronously maps `'summary'` to `'files'` when AI is disabled).

---

## 5. Gate E — macOS Keychain & Release Signing Research Memo (Research Only — No Code Modified)

### Root Cause Observed Locally
1. **Keychain lookup path (`crates/prebase-server/src/ai/credentials.rs`, `service.rs`):**
   - `KeyringCredentialStore` stores and reads credentials via `KEYRING_SERVICE = "prebase-cli"` and `KEYRING_ACCOUNT = "gemini-developer-api-key"`.
   - `resolve_active_key` (`service.rs`) calls `sync_and_require_enabled` before reading from `KeyringCredentialStore`.
2. **Code-signing identity churn across builds:**
   - Inspecting `target/release/prebase` with `codesign -dv --verbose=2` shows:
     - `Format=Mach-O thin (arm64)`
     - `flags=0x20002(adhoc,linker-signed)`
     - `Signature=adhoc`
     - `TeamIdentifier=not set`
     - `Identifier=prebase-89eeb2d950f078e0` → `Identifier=prebase-f8bf187e5f70e149` across rebuilds.
   - macOS Keychain ACLs bind `"Always Allow"` trust to the binary's **Designated Requirement (DR)** (CDHash/signing identity). Because linker-signed adhoc binaries have no `TeamIdentifier` and regenerate a different CDHash/`Identifier` on every compile, macOS treats each rebuilt `prebase` binary as an untrusted new application accessing `"prebase-cli"`, re-prompting for the login keychain password even if `"Always Allow"` was previously clicked.
3. **Current Release Pipeline (`.github/workflows/release.yml`):**
   - Builds `aarch64-apple-darwin` and `x86_64-apple-darwin` binaries and packages raw `tar.gz` archives without Apple Developer ID signing or notarization.

### Options Comparison
| Option | Keychain ACL Stability | Implementation Cost | Recommendation |
| --- | --- | --- | --- |
| **Developer ID Application signing + Notarization** | Stable across upgrades (`TeamIdentifier` + fixed bundle/signing identifier) | Apple Developer Program account + CI secrets (`APPLE_SIGNING_CERTIFICATE_P12`, password, Apple ID / App-Specific Password or App Store Connect API key) | **Recommended for public macOS releases** |
| **Session-only in-memory key** (already supported in `Settings > AI`) | No Keychain prompt ever; key cleared on daemon stop | Zero (already exists) | Best local workaround for unsigned dev builds |
| **Manual `security` ACL / `-T` allowlist mutation** | Fragile; weakens Keychain boundary or breaks across CDHash changes | High maintenance, poor security posture | **Not recommended** |

### Future Release-Signing Checklist (Deferred — Not Implemented in Campaign 22)
1. Provision a **Developer ID Application** certificate and App Store Connect API key in GitHub Actions secrets.
2. In `.github/workflows/release.yml` (`macos` matrix targets), import the certificate into a temporary CI keychain, run `codesign --force --options runtime --timestamp --identifier com.prebase.cli --sign "Developer ID Application: ..." target/<triple>/release/prebase`, and verify with `codesign --verify --strict --verbose=2`.
3. Submit the packaged archive/zip to Apple `xcrun notarytool submit --wait`, staple if distributed as `.pkg`/`.dmg`, and document SHA-256 verification.

---

## 6. Gate F — Temporal Graph Expansion

1. **`Commits | Evolution` View Switcher & Linear Contraction (`evolutionLayout.ts`, `TemporalCanvas.tsx`, `SegmentInspector.tsx`, `HistoryActivityStrip.tsx`):**
   - Safely contracts contiguous degree-1 linear commit chains into expandable `EvolutionSegment` rows (`18 commits -> 4 rows / 2 segments` in E2E) while preserving all merge, branch, tag, comparison-endpoint, and search-matched commits uncontracted.
   - Added `HistoryActivityStrip` loaded-commit overview bar with click-to-jump navigation and `SegmentInspector` listing member commits with explicit `Collapse segment` and `Compare` actions.
2. **`Changes graph` Comparison Tab (`POST /api/v1/git/compare/history-graph`, `compare.rs`, `HistoryCompareGraph.tsx`):**
   - Renders bounded topological comparison lanes (`Base A unique`, `Target B unique`, `Shared ancestry trunk`) with clickable commit drill-in.
3. **Opt-In Content-Equivalent Patch Matching (`POST /api/v1/git/compare/patch-matches`, `engine.rs`, `compare.rs`):**
   - `Match equivalent patches` checkbox is **off by default** and triggers `git patch-id --stable` lazily only when toggled on, backed by `PatchIdCache` keyed on `(commit_hash, shallow_state_marker())` with excluded-file isolation, CLI byte limit (`24_000`), and merge/empty/binary guards.
4. **Bounded 2D `Snapshot similarity` Lens (`BranchSimilarityMap.tsx`, `SnapshotSimilarityLens.tsx`, `architecture.rs`):**
   - Expanded from 2-branch comparison to an interactive snapshot cohort (`3/16 max`) across `History`, `File content`, and lazy `Static architecture` metrics (`metrics` omitted until requested), with degenerate 0-distance node anti-overlap spread in `BranchSimilarityMap.tsx`.

---

## 7. Specialist Reviews & Verification Ledger

- **Independent Subagent Reviews Completed:**
  - *Performance & Git Reviewer* (`1a3287d2`), *Security & AI Privacy Reviewer* (`1dd5ce79`), *UI & Code Reviewer* (`02bb7c44`) — 0 Critical issues; all High/Medium findings (including `PatchIdCache` shallow marker keying, excluded-file patch isolation, master kill-switch mid-flight barrier, `BranchSimilarityMap` 0-distance label overlap, and `SegmentInspector` grid stacking) resolved and re-verified.
- **Full Verification Results (After Final Code Edit):**
  - `cargo fmt --all -- --check`: passed (exit 0)
  - `cargo clippy --workspace --all-targets --locked -- -D warnings`: passed (0 warnings)
  - `cargo test --workspace --locked`: passed (all workspace unit & integration tests, including `ai_infrastructure_tests`, `git_tests`, `branch_similarity_tests`)
  - `npm --prefix frontend run typecheck && npm --prefix frontend test && npm --prefix frontend run build:bundle`: **70/70 test files, 882/882 Vitest tests passed**
  - `NO_PROXY=127.0.0.1,localhost ./scripts/check.sh`: passed (`==> All verification checks PASSED!`)
  - `NO_PROXY=127.0.0.1,localhost ./scripts/benchmark.sh`: passed (all 5 scale tiers)
  - **All 36 CI Python/Playwright scripts** (`.github/workflows/ci.yml` Unix matrix): **36/36 passed**
  - **3× Consecutive Stress Repeat** (`verify_campaign13_sidebar_browser.py`, `verify_campaign20_temporal_comparison_browser.py`, `verify_campaign21_history_search_and_chat_browser.py`, `verify_campaign22_resource_efficiency.py`, `verify_campaign22_performance_temporal_and_auto_summary_browser.py`): **15/15 runs passed** after fixing the `effectiveDetailTab` AI-off fallback race.
- **Remaining Environmental / Cross-Platform Notes:**
  - Zen Browser (`/Applications/Zen.app`, `Mozilla Zen 1.24.3b`) `--headless --screenshot` hit macOS app-bundle `xattr` sandbox permission denial (`Operation not permitted` on `_CodeSignature`), so interactive browser checks ran in headless Chromium; native `ubuntu-latest` and `windows-latest` CI runs are pending user push.
