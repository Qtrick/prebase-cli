# Campaign 27 Decision Record — Historical 2D Relationships Restoration & Cross-Platform CI Recovery

**Date:** 2026-12-18  
**Baseline HEAD:** `1bfd4a01ec38738ef98355d88015e6377906f8a0` (GitHub Actions Run #76 — all 3 jobs failed)  
**Historical Reference Baseline:** `619f7a073dc8bb7edaddcf6d690391cb7171b315` (Campaign 25, GitHub Actions Run #75 `49980599517` — all 3 jobs green)  
**Status:** Verified locally on macOS (`arm64`); `ubuntu-latest` and `windows-latest` CI runs pending user review & push.

---

## 1. Reference Provenance & Visual Parity Audit

Extracted `PreBase_Campaign_27_Historical_Relationships_Reference_Pack.zip` into `/tmp/prebase-c27-ref`:
- `reference-source/prebase-cli-main(20261217-050445).zip` (`619f7a0`, C25 green reference, SHA-256 `d5dea85d...`)
- `reference-source/prebase-cli-main(20261209-051132).zip` (`cb8b8a6`, C17 screenshot-era reference, SHA-256 `cdaa7239...`)
- `reference-source/prebase-cli-main(20261208-183711).zip` (`0825d2c`, C16 layered/network reference, SHA-256 `7f92ebb2...`)
- Historical visual references: `historic/01-original-directed-file-relationship.png`, `02-2026-12-09-00.01.26-area-detailed.webp`, `03-2026-12-09-00.02.53-file-compact.webp`, `04-2026-12-09-00.05.55-dense-area.webp`, `05-2026-12-09-00.06.04-dense-overview-inspector.webp`, `06..08`
- Preserved views: `preserve/09-2026-12-17-general-area-map.webp`, `preserve/10-2026-12-17-comparison-area-map.webp`
- Rejected regression: `rejected/11-2026-12-17-relationships-regression.webp` (`crates/prebase-parser`, 1 Hop, All, Detailed)

### Visual Regression Identified & Restored
Diffing `619f7a0` vs `1bfd4a0` showed that `RelationshipCanvas.tsx` had added synthetic visual ornamentation contrary to the historical UI:
1. **Palette:** Restored C25's quiet neutral `edgeDefault` (`rgba(100, 116, 139, 0.45)` light / `rgba(100, 116, 139, 0.55)` dark) and `edgeExport` (`#8b5cf6` / `#a78bfa`), removing the saturated blue/violet `edgeHop2` override.
2. **Hop Rings & Badges:** Deleted the synthetic dashed concentric `1st hop` / `2nd hop` guide rings, ring pill labels, and per-neighbor `area` / `1 hop` / `2 hop` card badges, restoring full `maxTextW` filename fitting.
3. **Containment & Edge Hierarchy:** Restored subtle `'Contains'` dashed guides (`rgba(13, 148, 136, 0.25)` light / `rgba(45, 212, 191, 0.22)` dark, `lineWidth = 1`, `[4, 5]` dash), C25 edge weights (`2.6 / 2.2 / 1.8 / 1.25`), quiet unselected alpha (`0.35` when `>32` nodes, `0.72` otherwise), and `6 / 7.5` arrowheads.
4. **Congested Area Directional Dense Routing (`relationshipLayout.ts`):** `crates/prebase-parser` (10 members, 15 external dependents, 10 external dependencies) previously fell under `directCount > 40` / `totalVisible > 50` and rendered as a radial tangle. Refined `selectEffectiveArrangement` with `isCongestedArea`:
   ```ts
   const isCongestedArea =
     graphData.focusKind === 'area' &&
     (omission.totalMembers ?? 0) >= 4 &&
     omission.totalDirectDependents >= 3 &&
     omission.totalDirectDependencies >= 3 &&
     (totalVisible >= 22 || graphData.edges.length >= 28);
   ```
   Sparse areas (`docs`, `src`) and small file neighborhoods remain `'network'`, while congested mixed in/out areas enter the historical multi-lane directional `'dense'` layout cleanly.
5. **Retained C26/C26B Integrations:** Preserved `Normal2DOverview.tsx`, `Network2DView` (`Area map | Relationships`) mode selector, `hasActiveCanvas` gate, `ResizeObserver` dependencies, `computeNormalizedWheelZoom`, and fixed live `workspace:navigate` 2D focus routing in `App.tsx` (`if (view === '2d' && focus) setNetwork2DView('relationships')`).

---

## 2. Gate A — Remote CI Failure Diagnosis & Recovery (`Run #76 — 50232643595`)

| Runner | Job ID | First Failing Step | Concrete Root Cause | Fix Implemented |
|---|---|---|---|---|
| `macos-latest` | `154926122166` | `verify_dev_workflow.py` (Tests E & M) | **E:** Expected `dist/index.html` mtime to change on `--force-frontend` even when unchanged (C26 preserves live mtimes when byte-identical). **M:** Checked `-p prebase-server` after `build.rs` moved to `crates/prebase-assets`. | Updated Test **E** to verify `--force-frontend` runs Vite, preserves mtime when byte-identical, and updates `dist/index.html` on real HTML edits. Updated Test **M** to check `-p prebase-assets` and `--bin prebase` (missing, empty, and temp-sentinel symlink), and hardened `crates/prebase-assets/build.rs` against root symlinks and 0-byte `index.html`. |
| `ubuntu-latest` | `154926122180` | `verify_dev_workflow.py` (Tests E & M) | Same E & M root causes as macOS. | Same fixes as macOS. |
| `windows-latest` | `154926121859` | `verify_ai_infrastructure_browser.py:326` | Stale selector `.analysis-issue-title button` after C26 disclosure redesign (`li.analysis-issue-row` + `button.analysis-issue-toggle` + `button.analysis-inspect-btn`). | Updated `verify_ai_infrastructure_browser.py` to toggle `button.analysis-issue-toggle` (`aria-expanded`), verify details without navigation, collapse, then click `Inspect file`. Added `$LASTEXITCODE` guards after every script in `.github/workflows/ci.yml` Windows job, and POSIX separator normalization in `verify_campaign26b_dual_2d_views_browser.py` & `verify_campaign27_historical_relationships_browser.py`. |

Also updated legacy 2D Relationships tests (`real_product_cli_evaluation.py`, `verify_orb_browser.py`, `verify_behavioral_regression_browser.py`, `verify_campaign18_geometry_and_navigation_browser.py`) to explicitly click the `Relationships` pill after entering `2D` (since Network 2D now defaults to `Area map`), and fixed a `frameGeneration` drag race in `verify_campaign16_relationship_layouts_browser.py`.

---

## 3. Research Consulted

- [ELK Layered](https://eclipse.dev/elk/reference/algorithms/org-eclipse-elk-layered.html) & [Graphviz Dot via ELK](https://eclipse.dev/elk/reference/algorithms/org-eclipse-elk-graphviz-dot.html): Informed directional incoming → member → outgoing lane separation for congested area neighborhoods without adding external graph layout dependencies.
- [Playwright Python locators](https://playwright.dev/python/docs/locators): Used semantic role/text locators (`get_by_role("button", name="Inspect file", exact=True)`) and scoped row locators.
- [Cargo build scripts](https://doc.rust-lang.org/cargo/reference/build-scripts.html): Validated `rerun-if-changed` and fail-closed ownership inside `crates/prebase-assets/build.rs`.
- [MDN WheelEvent.deltaMode](https://developer.mozilla.org/en-US/docs/Web/API/WheelEvent/deltaMode) & [React Flow layouting](https://reactflow.dev/learn/layouting/layouting): Preserved normalized anchor zoom and center-invariant `Compact | Detailed` appearance toggles.
- [WAI-ARIA radiogroup](https://www.w3.org/WAI/ARIA/apg/patterns/radio/) & [GitHub Actions logs](https://docs.github.com/actions/monitoring-and-troubleshooting-workflows/using-workflow-run-logs): Maintained accessible `Area map | Relationships` radiogroup and verified actual remote job logs before editing.

---

## 4. Visual Evidence (`test-results/campaign27-browser/`)

- `01_sparse_file_compact_dark_1440.png`: Sparse 2-node file (`styles.ts <- entry.ts`), Compact circles, selection ring, clean arrow — matches `historic/03`.
- `02_sparse_docs_area_detailed_dark_1440.png`: Sparse `docs` area (`ROADMAP.md`), restrained `Detailed` cards, subtle dashed containment — matches `historic/02`.
- `03_congested_area_dense_detailed_dark_1440.png` & `04_congested_area_dense_compact_dark_1440.png`: Synthetic congested `crates/parser_sim` area automatically routing to directional multi-lane `Dense layout` — matches `historic/04`.
- `05_dense_narrow_1080.png` & `06_congested_area_light_1440.png`: Narrow `1080×760` zero-HUD-overlap and light-theme hierarchy checks.
- `07_real_area_map_preserved_dark_1440.png`: Real `prebase-cli` `Area map` preserved.
- `08_real_prebase_parser_1hop_detailed_dark_1440.png`: Real `crates/prebase-parser` (1 Hop, All, Detailed) rendered in directional multi-lane `Dense layout` (`EXTERNAL DEPENDENTS · 2 lanes | PREBASE-PARSER · 10 members | EXTERNAL DEPENDENCIES`) — directly resolves `rejected/11`.

---

## 5. Verification Ledger, Build Timings & Specialist Reviews

- **Frontend & Rust (`./scripts/check.sh`):** 74 Vitest files / 911 tests passed, strict-CSP script check passed, shell syntax passed, `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, Rust workspace tests passed.
- **Release Build Timings (`./scripts/build.sh`):**
  - Warm no-op `./scripts/build.sh`: `0.42s` real (`0.29s` Cargo)
  - Forced identical `./scripts/build.sh --force-frontend`: `4.24s` real (`975ms` Vite, `0.09s` Cargo — `Frontend bundle output identical; preserving existing dist/ timestamps`)
  - Frontend-dirty release build (after `App.tsx` edit): `3.49s` Rust (`prebase-assets` + `prebase-cli` only; `prebase-server` skipped)
- **3x Stress Repeats (30/30 passed):** 3 consecutive rounds of `verify_dev_workflow.py --only E,M`, `verify_ai_infrastructure_browser.py`, and Campaigns `16, 17, 18, 19, 25, 26, 26B, 27`.
- **Full macOS CI Matrix:** `smoke_test_release_binary.py`, `verify_cli_workflows.py`, `verify_installation_workflows.py`, `real_product_cli_evaluation.py`, `test_cookie_port_scoping.py`, `test_benchmark_robustness.py`, `e2e_stage2_verification.py`, `e2e_full_verification.py`, `verify_orb_browser.py`, `verify_area_exploration_browser.py`, `verify_area_labels_browser.py`, `verify_temporal_lifecycle_browser.py`, `verify_watcher_feedback_loop.py`, `verify_behavioral_regression_browser.py`, `verify_unrestricted_rotation_and_zoom_browser.py`, `verify_session_reuse_browser.py`, `verify_navigation_browser.py`, `verify_revision_and_comparison_browser.py`, `verify_ai_lifecycle_browser.py`, `verify_architecture_comparison_browser.py`, `verify_campaign10`–`15`, `verify_campaign20`–`24`, and `./scripts/benchmark.sh` (all 5 tiers) — **all PASSED on macOS**.
- **Specialist Reviews:** `code-reviewer-editor` confirmed zero conclusive defects; `security-reviewer` confirmed zero security or strict-CSP defects.
- **Pending Remote Platforms:** `ubuntu-latest` and `windows-latest` matrix jobs in `.github/workflows/ci.yml` await user review, commit, and push.
