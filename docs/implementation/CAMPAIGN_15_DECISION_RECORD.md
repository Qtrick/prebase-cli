# Campaign 15 Decision Record — Selected Area Rendering, AI Explanation Presentation, Permanent UI Quality Gate, and Windows CI Recovery

**Date:** 2026-12-07  
**Baseline Commit:** `c43ac386511abadbddd7bb312005b319aedbc4e0` (`main`)  
**Scope:** Windows `prebase-git` CI recovery, persistent Antigravity/cross-host UI quality gate, selected architectural area anchor visibility in `NetworkCanvas`, and shared `AiTaskPanel` presentation polish.

---

## 1. Live GitHub Actions & Environment Audit (Gate 0)

- **Remote:** `https://github.com/Qtrick/prebase-cli.git` (`main` at `c43ac386511abadbddd7bb312005b319aedbc4e0`).
- **Live `gh` CLI check:** `gh run list --repo Qtrick/prebase-cli --limit 10` and `gh run view 47730256014 --log-failed` failed in this sandbox with `tls: failed to verify certificate: x509: "api.github.com" certificate is not trusted`.
- **Verified Run #64 (`47730256014`, `2026-12-07 01:41:02 UTC`):**
  - Ubuntu (`146337747427`): Success
  - macOS (`146337747156`): Success
  - Windows (`146337747464`): Failed at Step 9 (`Run Workspace Tests`) on `tests::test_git_status_filename_exactness_spaces_and_renames` (`crates/prebase-git/src/lib.rs:136:9`):
    `Expected trailing spaces preserved, got: ["renamed file with spaces.txt", "   leading_space.txt", "trailing_space.txt"]`
  - Earlier Windows blockers (`windows_startup_lock_pins_directory_and_allows_session_io`, `windows_session_replace_is_atomic_and_state_handles_pin_directory`, `safe_reader::tests::test_safe_read_rejects_directory`, and Windows Clippy) passed in Run #64.
- **Host toolchains:** `rustc 1.99.0`, `cargo 1.99.0`, `node v24.17.0`, `npm 12.2.0`, `python3 3.13.13`, `agy 1.5.16`, target `aarch64-apple-darwin` (no native Windows MSVC runner available locally).

---

## 2. Windows CI Recovery (Gate A — P0)

- **Root Cause:** `test_git_status_filename_exactness_spaces_and_renames` wrote `trailing_space.txt   ` via `std::fs::write` and asserted that `status.dirty_files` contained `"trailing_space.txt   "`. On Windows, ordinary Win32 file creation strips trailing ASCII spaces, materializing `"trailing_space.txt"` on disk. The parser (`git status --porcelain=v1 -z -uall`) did not trim anything; it faithfully reported what was on disk.
- **Fix:**
  1. Extracted `pub(crate) fn parse_porcelain_z_dirty_files(status_bytes: &[u8]) -> Vec<String>` in `crates/prebase-git/src/engine.rs`, called directly by `GitEngine::get_status`. Preserves exact bytes after the 3-byte `XY ` prefix and consumes `orig_path` for `R`/`C` in either status column.
  2. Added `test_porcelain_z_parser_preserves_exact_whitespace_and_renames` in `crates/prebase-git/src/lib.rs` to test synthetic NUL-delimited byte records (leading spaces, trailing spaces, renames, copies, embedded `->`, tabs, Unicode, malformed records) on **all** platforms including Windows.
  3. Updated `test_git_status_filename_exactness_spaces_and_renames` to retain strict `"trailing_space.txt   "` disk+status assertions on `#[cfg(not(windows))]` and enumerate `std::fs::read_dir` on `#[cfg(windows)]` so `status.dirty_files` is verified against the actual materialized filename on disk.
  4. Added `scripts/verify_campaign15_selection_and_summary_browser.py` to `.github/workflows/ci.yml` for both Unix/macOS and Windows jobs with `$LASTEXITCODE` propagation.

---

## 3. Permanent Research-Led UI Quality Gate (Gate B — P1)

- **Antigravity Discovery Check (`agy 1.5.16`):**
  - `.agents/rules/*.md` uses `trigger: always_on` + `description` YAML frontmatter.
  - `.agents/skills/<name>/SKILL.md` is the canonical reusable skill path.
  - `.agents/rules/session-close-commit-message.md` lacked YAML frontmatter; added minimal `trigger: always_on` frontmatter without altering its governance prose.
- **Installed Files:**
  - `.agents/rules/ui-quality-gate.md` (`trigger: always_on` conditional rule)
  - `.agents/skills/prebase-ui-audit/SKILL.md` (canonical 7-step research-led audit procedure)
  - Updated `AGENTS.md` and `.cursor/rules/PreBase-Development-Governance.mdc` with compact pointers to `.agents/skills/prebase-ui-audit/SKILL.md`.

---

## 4. UI Research, Baseline, and Audit (Gate B + Gate E)

### 4.1 Research References (Accessed 2026-12-07)

| Product / Source | Type | Observed Pattern | Adopted / Rejected |
| --- | --- | --- | --- |
| Linear (`linear.app/changelog/2020-06-30`, `linear.app/now/how-we-redesigned-the-linear-ui`, `linear.app/now/behind-the-latest-design-refresh`) | Launch + Redesign | Density without clutter; dimmed secondary metadata; standardized inspector headers; suppressed visual competition. | **Adopted:** Quiet metadata row, removed redundant `AI-Generated` badge, clear title-vs-section hierarchy. **Rejected:** Linear-specific LCH palette overhaul. |
| Vercel v0 & Geist (`vercel.com/blog/announcing-v0-generative-ui`, `vercel.com/geist/typography`) | Launch + Design System | Distinct `copy-14` vs `label-12` roles; monospace reserved for identifiers/metrics; tight label line-height vs readable prose. | **Adopted:** Explicit inspector scale (`13px` title, `11px` uppercase section headings, `12px/1.5` prose, monospace model IDs/paths). **Rejected:** Importing Geist font assets. |
| Figma (`figma.com/blog/design-meet-the-internet/`, `figma.com/blog/building-a-professional-design-tool-on-the-web/`) | Launch + Product | Canvas-centric workspace; parent container outline/identity preserved when inspecting group. | **Adopted:** Retaining selected area monogram badge + outer ring in `area` focus. **Rejected:** Heavy multi-level layer tree chrome. |
| Raycast (`raycast.com/blog/hello-world`, `raycast.com/blog/the-new-raycast`) | Launch + Redesign | Compact action groups, consistent >=24px icon targets, deliberate spacing. | **Adopted:** `26x26px` icon buttons in `.ai-result-head-actions` wrapping cleanly onto a second row at narrow widths. **Rejected:** Command-palette modal patterns. |
| Stripe Workbench (`stripe.com` / designsystems, accessed 2026-12-07) | Product / Design System | Ink contrast restraint, clear separation between editorial prose and raw technical data. | **Adopted:** Consistent `--text-primary` / `--text-secondary` / `--text-muted` hierarchy. |
| Datadog DRUIDS Inspector (`datadoghq.com`, accessed 2026-12-07) | Product / Design System | Dual-font engine (sans prose vs monospace IDs/paths) and compact `11-13px` inspector scale. | **Adopted:** Sans prose for `.ai-claim-text` / `.ai-result-obs`, monospace for model IDs/paths/evidence IDs. |
| React Flow & Obsidian Graph (`reactflow.dev`, `obsidian.md`, accessed 2026-12-07) | Visualization Tool | Parent group/container remains visibly highlighted when focused/selected. | **Adopted:** Selected area anchor drawn above dimmed nodes with `>= 0.86` opacity floor. |

### 4.2 Baseline vs. After Evidence

- **Baseline Artifacts (`test-results/campaign15-baseline/`):**
  - `02-selected-area-dark.png`: Selected `architecture` area showed only 6 blue/orange file nodes; parent `AR` monogram node and label disappeared.
  - `03-ai-summary-dark-normal.png` & `04-ai-summary-light-normal.png`: `.ai-result-box` width `225px`, `.ai-result-title` truncated (`Area...`), `.ai-status-pill.active` (`AI-Generated`) wrapped into a `48.9x45px` circle, `.ai-subblock-title` and `.ai-subblock p` inherited `16px` font size.
- **After Artifacts (`test-results/campaign15-browser/`):**
  - `01-selected-area-dark.png`, `02-ai-summary-dark.png`, `03-ai-summary-light.png`, `04-ai-summary-light-wide.png`:
    - Selected `AR` badge + outer ring + `architecture / 6 files` label visible in both dark and light themes.
    - `Area summary` title untruncated (`scrollWidth <= clientWidth`), no `AI-Generated` badge, 4 action buttons `>= 26px`, `.ai-subblock-title` `11px`, `.ai-claim-text` `12px`, `.ai-result-obs` `12.5px`, `.ai-result-title` `13px`, zero horizontal overflow.

### 4.3 Audit Rubric

| Dimension | Status | Evidence |
| --- | --- | --- |
| Visual hierarchy | **Pass** | Removed redundant `AI-Generated` badge; clear distinction between `13px` title, `11px` uppercase subblock headings, `12px` claims, and `11px` metadata. |
| Typography | **Pass** | Eliminated `16px` inherited headings/paragraphs via explicit `.ai-structured-body`, `.ai-subblock`, `.ai-subblock-title`, `.ai-claim-text` rules. |
| Spacing and alignment | **Pass** | Consistent `12px` section gap, `6px` title-to-content gap, `26x26px` action buttons aligned cleanly at narrow and wide widths. |
| Theme and semantic color | **Pass** | Verified Dark (`Midnight Slate`) and Light (`Porcelain Indigo`); darkened light-mode `.ai-cite-chip` / `.ai-target-link` to `#0369a1` for >=4.5:1 contrast. |
| Responsive layout | **Pass** | Verified `1260x840` (narrow inspector) and `1500x1000` with zero horizontal overflow (`scrollWidth <= clientWidth`). |
| Interaction and continuity | **Pass** | Selected area anchor painted and clickable; hidden non-selected anchors do not hijack clicks; clicking selected anchor reaffirms selection. |
| Accessibility | **Pass** | `<h4 className="ai-result-title">`, `aria-expanded`, descriptive `aria-label`s, `>= 26px` targets, reduced-motion preserved. |
| Content fidelity and states | **Pass** | Preserved `Fresh`/`Cached`, model ID, captured context, stale warning, `0 supported files` limitation, citations, and evidence drawer. |
| Performance and simplicity | **Pass** | Reused existing projection/draw helpers, zero new dependencies, zero per-frame allocations added. |
| Verification | **Pass** | Real-browser Playwright verification (`verify_campaign15_selection_and_summary_browser.py`), Vitest, and Rust tests executed after final edit. |

---

## 5. Selected Area Anchor & Hit-Test Contract (Gate C — P2)

- Exported `getEligibleDrawnAreaAnchorIds` and `computeAreaAnchorAlpha` from `frontend/src/graphs/network/NetworkCanvas.tsx`.
- In `area` scope, only the selected area anchor is eligible (`[selectedAreaId]`) — avoiding overview clutter while preserving the parent monogram, color, outer ring, and attached label.
- Drawn after nodes (before area labels) with `alpha >= 0.86` so member/dimmed nodes and back-facing depth never hide the selected parent.
- `renderedAreaAnchorIdsRef` and `renderedAreaAnchorsRef` track actual painted anchors each frame; `obstacleGrid`, `findAreaAnchorAtPoint`, hover, and click only operate on actually drawn anchors. Clicking the selected badge reaffirms selection instead of deselecting.

---

## 6. Security & Privacy Review

- **Windows path/git boundary:** No `\\?\` namespace escapes, no global path trimming, no ACL/safe-reader weakening.
- **AI presentation:** Output remains React-escaped (no `dangerouslySetInnerHTML`), no new provider calls on render/theme/selection, provenance and limitations preserved.
- **Browser tests:** Offline Playwright route fixture used for visual/DOM verification; no credentials or private repo data exposed.
