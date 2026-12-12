# Campaign 20 Decision Record — Temporal Intelligence, Branch & Commit Comparison UI, Optional Semantic Grouping & CI Recovery

**Baseline commit:** `da38cbafdad5e9e2654cb567f83bcc3efdcb0528` (`main` on `Qtrick/prebase-cli`)
**Remote CI baseline:** Run `#69` — `windows-latest` **PASSED** (6m); `ubuntu-latest` (9m) & `macos-latest` (13m) failed at `scripts/verify_area_exploration_browser.py:331` (`TimeoutError: locator('.close-btn')`, clicking a nested inspector `.close-btn` removed in Campaign 10/19).

---

## 1. Gate A — CI Recovery & Cross-Platform Preservation

- **`scripts/verify_area_exploration_browser.py`:** Replaced the stale `.close-btn` click at `clear_area_selection()` with the actual 3D canvas Overview breadcrumb (`button.breadcrumb-item`, text `Overview`) in `frontend/src/app/App.tsx`. Kept `.empty-inspector-placeholder` invisible assertion strict so clearing selection returns cleanly to Repository Overview with the overview orb state restored.
- **Native Windows Baseline:** Preserved all `#[cfg(not(windows))]` Unix-only raw-path tests, handle-pinned `ensure_prebase_dir_pinned` / ACL hardening, and `$LASTEXITCODE` checks in `.github/workflows/ci.yml`; registered `scripts/verify_campaign20_temporal_comparison_browser.py` in both Unix and Windows CI matrices. Note: native `windows-latest` and remote `ubuntu-latest` CI runs remain pending push to GitHub Actions (not executed locally on macOS).

---

## 2. Gate C — Branch Choice Semantics & Accessible Custom Selectors

- **Problem (`BranchChoice` ambiguity):** Prior comparison and branch dropdowns listed identical-commit local and configured remote tracking refs (`main` and `origin/main` at the same commit SHA) as equal first-level rows, confusing users into comparing a branch against its own alias and displaying raw native `<select>` OS popups.
- **Decision (`frontend/src/utils/branchChoices.ts`):**
  - Only collapse a configured upstream tracking remote (`local.upstream === "remotes/<remote>/<branch>"` or matching `origin/<local>` exact pair) when `local.commit_id === remote.commit_id`. Display the canonical local branch as a single primary option with secondary alias metadata (`= origin/main`).
  - Keep **diverged** upstream remotes, **unrelated local branches** sharing a commit SHA, **remote-only branches**, and **multi-remote branches** (`upstream/main` vs `origin/main` with slashes) completely distinct and independently selectable. Expose same-SHA remote aliases inside a collapsible `Show remote refs (N)` section so raw ref selection stays reversible (`pinnedTargetRef`, exact backend ref identity).
  - Default Compare target selection picks a distinct revision (`pickDefaultCompareTarget`) instead of a same-SHA alias.
- **Accessible Custom Control (`frontend/src/components/RevisionSelect.tsx`):** Replaced `<select>` controls across workspace branch switcher, `ComparisonBar` (`#compare-base-select`, `#compare-target-select`, mode selector), and `MultiBranchPanel` with a portal-mounted accessible custom listbox/combobox supporting keyboard navigation (`ArrowUp`/`ArrowDown`, `Home`/`End`, `Enter` strictly on `[role="option"]` or search input, `Escape` focus return, native `Tab` flow with blur-safe closing), search filtering, dark/light Midnight Slate / Porcelain Indigo theming, and reduced-motion behavior.

---

## 3. Gates D & E — Temporal Commit Comparison & History Visualization

- **Visualization Choice & Rejected Alternatives:**
  - *Evaluated:* (1) Topological lane DAG enhanced with typed comparison overlays and split/stack comparison detail; (2) Side-by-side dual-lane divergence view; (3) Force-directed or 2D MDS commit scatter plot.
  - *Decision:* Keep canonical topological lanes (`computeTemporalLayout`, `assignLanesToCommits`, `getLaneColor`, `temporalTextLayout`) and enhance History with contextual pair comparison overlays. Force-directed or MDS commit plots were rejected for primary navigation because MDS distances omit causality, parent direction, and merge ordering. No second 3D commit orb was introduced.
- **Server-Authoritative Bounded Membership (`POST /api/v1/git/compare/membership`):**
  - Added `classify_comparison_membership` in `crates/prebase-git/src/compare.rs` using `git rev-list --boundary` (truncated safely at `MAX_MEMBERSHIP_LOADED_COMMITS = 500`) across loaded visible SHAs rather than client-side guesswork.
  - Each loaded commit row receives exact verified classification: `base-only`, `target-only`, `shared`, or `unknown` (incomplete loaded ancestry), rendered via subtle left gutter bars, accessible role badges (`Base A`, `Tgt B`, or combined `A=B` when comparing the same commit), and a colorblind-safe legend—without repainting DAG lanes red/green or fabricating connectors.
- **Parent-Relative & Arbitrary Pair Flows (`HistoryComparisonDetail.tsx`, `ComparisonBar.tsx`):**
  - Supports **Compare two commits** (assigning arbitrary Base A and Target B via canvas click, `Enter`/keyboard row selection, or accessible DOM buttons in History detail, respecting exact user direction `A -> B` without chronological reordering), **Parent comparison** (including empty-tree root commit baseline `""` and explicit `parent_index` selection on multi-parent merges), swap (`A <-> B`), identical-tree explanatory status (`No net file changes across commits`), and **View in Network** / **Back to History** round-trip restoring exact comparison pair, active History file filter, and selected commit.
  - Guarded out-of-order fetch responses with request sequencing and avoided misleading branch-level banners during commit-pair History drill-out (`isHistoryDrillOut`).

---

## 4. Gate F — Optional AI-Assisted Semantic Commit Grouping

- **Privacy & Policy Architecture:**
  - Added `commit_grouping_enabled: bool` (default `false`) to `AiPreferences` (`schema_version = 5`, safely migrating v1–v4 preferences via `.ai_settings.lock` RMW locking and `commit_grouping_generation`).
  - Independent toggle in **Settings > AI & privacy** (`AI commit grouping`). Completely off when global AI is disabled; enabling it never triggers background calls. Disabling immediately cancels in-flight grouping work (`commit_grouping_generation` bump), retires previews/results, evicts grouping cache entries, and leaves ordinary History, **Ask PreBase**, and file/area AI summaries unaffected.
- **Bounded Extraction, Screening & Validation:**
  - `GitEngine::extract_commit_grouping_records` uses `-z` (`NUL`-delimited), per-invocation nonce framing (`__PREBASE_CG_<nonce>__`), `--first-parent -m --root`, `rev-list` scope validation, `is_safe_git_tree_path`, and path exclusions—capped at `MAX_GROUPING_COMMITS = 60`, `MAX_GROUPING_GROUPS = 8`, `MAX_GROUPING_FILES_PER_COMMIT = 12`. Author emails, remote URLs, git config, and raw patch/file source contents are omitted.
  - `prepare_commit_grouping_bundle` applies `contains_suspected_secret` canary screening across commit subjects/paths, surfaces exact `excluded_files_count` omissions, and binds consent + cache keys (`prebase.commit_grouping.v1`, `commit_grouping.v1`) to repo, scope, ordered SHAs, pair endpoints, filter, model/effort, and policy generations.
  - `validate_commit_grouping` + frontend `aiResponse.ts` enforce exact partition coverage (`every transmitted commit ID appears once in exactly one group or ungrouped`), per-commit evidence ownership (`member.evidence_ids` belong strictly to that commit), sanitized plain-text labels (`contains_disallowed_html_or_control`), and explicit limitations reporting. Locally computed metadata (commit counts, date span, Base/Target side breakdown) is authoritative—never taken from model output.
- **Non-Destructive Presentation (`HistoryGroupingPanel.tsx`):** Displayed beside/below History without reordering DAG rows, recoloring lanes, or fabricating patches. Selecting a theme highlights actual member commits in the History timeline (`activeThemeCommitIds`) via amber gutter indicators, allows selecting individual commits or explicitly setting Base/Target endpoints from real commits, and marks results stale on scope/filter/pagination changes.

---

## 5. Gate G — UI Quality Audit (`prebase-ui-audit`) & Review Resolutions

- **Product Research Benchmarks:**
  1. *Linear UI* — quiet row hierarchy, subdued borders, non-intrusive status indicators, consistent `30px` desktop control density.
  2. *GitKraken / GitLens / Sapling / Githru* — topological lane clarity, explicit `Base A` / `Target B` role pills, side-by-side / stacked pair comparison without hiding the DAG, collapsible non-cluttered comparison detail.
  3. *Zed / Vercel Geist* — crisp portal menus with keyboard listbox semantics, dark (`Midnight Slate`) & light (`Porcelain Indigo`) surface parity, single-row header balance, and full-width sidebar action stacking.
- **Concrete Baseline Defects Fixed:**
  - Duplicate `main` + `origin/main` native `<select>` dropdown rows -> unified `RevisionSelect` with deduplicated tracking alias metadata and collapsible remotes.
  - `START HERE` ellipsis (`Library Crate Root ...`), unaligned side-by-side overview buttons, and `"1 dependents"` grammar -> full wrapping title + singular/plural dependent badge (`1 dependent`) + full-width stacked primary actions.
  - Narrow History viewport duplicate `Exit` button & container-width collapse -> `@container history-workspace (max-width: 820px)` clean `Timeline | Comparison` switcher with single contextual `Exit`.
  - Independent `Security Reviewer` and `Code Reviewer` findings resolved: NUL-nonce log framing against subject spoofing, `commit_grouping_generation` TOCTOU post-await recheck, `MAX_GROUPING_COMMITS` aligned on group citations, frontend `commit_grouping` runtime schema validation, `RevisionSelect` `Enter`/blur/initial-focus fixes, light theme contrast token alignment (`#92400e` on amber tint, `--bg-primary` canvas backdrop), and stale compare-target clearing across branch/working-tree switches.
- **Visual Evidence Paths (captured & inspected via Chromium):**
  - Baseline: `test-results/campaign20-baseline/01-network-overview-dark-1500.png`, `02-network-overview-light-1500.png`, `03-compare-dark-1500.png`, `04-history-dark-1500.png`
  - Final Verification Galleries: `test-results/campaign20-browser/01-history-pair-compare-dark-1500.png`, `02-history-pair-compare-light-1500.png`, `03-history-narrow-1020.png`, `04-history-ai-grouping-dark.png`, and `test-results/campaign20-gate-g/01-overview-dark-1500.png`, `02-overview-light-1500.png`, `03-compare-revision-select-dark.png`, `04-compare-revision-select-light.png`, `05-settings-ai-light.png`, `06-settings-ai-dark.png`.
- **Rubric:** Hierarchy (Pass), Typography (Pass), Spacing/Alignment (Pass), Theme/Contrast (Pass), Responsive Geometry (Pass), Interaction/Continuity (Pass), Accessibility (Pass), Content Fidelity (Pass), Performance/Simplicity (Pass), Evidence (Pass).

---

## 6. Future Research Directions

- **Commit-Series Range-Diff & Structural Patch Similarity:** Investigate deterministic range-diff comparisons between contiguous verified commit series and metric-backed structural similarity (without conflating similarity distance with Git ancestry topology).
- **Theme-Level Cross-Branch Comparison:** Evaluate comparing AI-assisted commit themes across diverged branch tips once per-commit evidence coverage and independent cluster metrics are benchmarked.
