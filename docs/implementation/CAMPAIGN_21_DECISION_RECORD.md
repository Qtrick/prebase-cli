# Campaign 21 Decision Record

**Baseline:** `Qtrick/prebase-cli`, commit `bb4c68f6957b57ea54b670db5afdaa68e4318698`, Run #70 (December 12, 2026).  
**Status:** Implemented locally and verified on macOS (`aarch64`) release binary; remote CI runs pending user manual push (strict no-commit governance).

---

## 1. CI Recovery (Gate A)

### Baseline Run #70 Failures
- **Windows (`windows-latest`) & Ubuntu (`ubuntu-latest`)**: Failed at `scripts/verify_campaign20_temporal_comparison_browser.py:278` with `Page.wait_for_function: EvalError: Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive: "script-src 'self'"`.
- **macOS (`macos-latest`)**: Failed at `scripts/verify_campaign13_sidebar_browser.py:281` (`assert len(mid_rclose) >= 2`), where a fixed 360ms rAF sampler started before Playwright's click dispatch and captured only one intermediate frame under CI runner load.
- **Note on `gh` CLI**: `gh run list` in this local environment fails TLS verification (`x509: "api.github.com" certificate is not trusted`); TLS verification was never bypassed, and failure evidence was grounded from the Run #70 excerpts and local reproduction.

### Changes
- Added `scripts/browser_test_helpers.py` (`poll_until`) using Playwright's CSP-safe `page.evaluate(fn, arg)` and `time.monotonic()` with immediate failure on CSP `EvalError`.
- Migrated all active `wait_for_function` calls in `verify_campaign20_temporal_comparison_browser.py`, `verify_ai_infrastructure_browser.py`, `verify_revision_and_comparison_browser.py`, and `verify_workspace_chrome_geometry.py` to `poll_until` or `expect(...).to_have_attribute(...)`.
- Added a `tokenize`-based strict-CSP lint guard in `scripts/check.sh` to reject active `wait_for_function(` calls in `scripts/*.py`.
- Updated `scripts/verify_campaign13_sidebar_browser.py` to arm `transitionrun`/`transitionstart`/`transitionend` listeners, start the motion window on actual transition start (ignoring prior closing `transitionend` events), and classify heavy CI rAF starvation (`max_gap >= 90ms` with active CSS transition duration > 0).
- Registered `scripts/verify_campaign21_history_search_and_chat_browser.py` in `.github/workflows/ci.yml` for both Unix (`ubuntu-latest`, `macos-latest`) and Windows (`$LASTEXITCODE` propagation).

---

## 2. History Bounded Scrolling & Persistent Search (Gate C)

### Scroll Extent Root Cause & Fix
- **Baseline measurement** (`1280x800`, 50 of 85 commits): `clientHeight = 664`, `scrollHeight = 3528`, `scrollTopAtMax = 2864`, `lastNodeY = 2804` (`lastNodeScreenY = -60px`, scrolling the last commit completely off the top of the viewport and leaving a full viewport of blank space).
- **Root cause**: Sticky `<canvas style="height: 100%">` contributed `clientHeight` (`664px`) in normal flow, and `.temporal-scroll-spacer` added `Math.max(layout.bounds.height + 120, 600)` (`2864px`), double-counting the viewport. Additionally, `.temporal-pagination-bar` was `position: absolute; bottom: 16px`, overlapping the bottom of the canvas.
- **Fix**:
  - `frontend/src/graphs/temporal/TemporalCanvas.tsx`: Computes `totalContentHeight = Math.ceil(Math.max(lastNode.y + ROW_HEIGHT / 2, maxEdgeY + 8) + 24)` and sets spacer height to `Math.max(0, totalContentHeight - viewportSize.height)`. Sets `overscrollBehaviorY: 'contain'`, clamps `scrollTop` when content shrinks, and supports `revealCommitRequest`.
  - `frontend/src/graphs/temporal/temporalTextLayout.ts`: Removed `Math.max(60, ...)` floor when remaining width is narrower than 60px.
  - `frontend/src/app/App.css`: Converted `.temporal-pagination-bar` to a non-overlapping flex footer inside `.history-timeline-pane`.

### Persistent History Search & Date Navigation
- **Backend (`crates/prebase-git`, `crates/prebase-server`)**:
  - Added `GitEngine::search_history_at` and `GET /api/v1/history/search`.
  - Scoped to validated `anchor` (pinned HEAD or committed SHA) and optional `file_filter` (`--follow` literal pathspec).
  - Supports case-insensitive literal substring matching on subject and full commit body, full/abbreviated SHA prefix (`>= 4` hex chars, `ambiguous_sha_prefix` flag), `committer` or `author` date range (`from_inclusive` / `to_exclusive` UTC Unix seconds), and `newest` / `oldest` sorting.
  - Uses 7-field NUL-delimited `git log --format=%H%x00%P%x00%an%x00%at%x00%ct%x00%s%x00%b%x00` with `GIT_LITERAL_PATHSPECS=1` and `GIT_OPTIONAL_LOCKS=0`, bounded `max_scan` (default 5000, max 10000), and versioned cursor `v1:<pinned_head>:<fingerprint>:<offset>`.
- **Frontend (`frontend/src/components/HistorySearchBar.tsx`, `App.tsx`)**:
  - Persistent search bar at the top of `.history-timeline-pane` (`/` and `Cmd/Ctrl+F` scoped to History, `Escape` closes/clears).
  - Selecting an unloaded result inspects the commit immediately and performs bounded pagination (up to 5 pages of 200) to reveal its topological row in `TemporalCanvas`, with `Base A` / `Target B` quick-assign actions.

---

## 3. Comparison UI Redesign (Gate D)

- Redesigned `frontend/src/components/HistoryComparisonDetail.tsx` header into a predictable container-queried grid (`.history-compare-title-row`, `.history-compare-endpoint-grid` with `Base A` / `Swap` / `Target B`, and `.history-compare-mode-row` with mode selector, optional merge-base selector, and direct `Ask about changes` action).
- Moved `AiTaskPanel` out of the middle of the changed-files list into a dedicated `Summary` tab (kept mounted with `display: none` when inactive so switching tabs preserves state without duplicate requests), leaving `Changed files (N)` as the default primary view.

---

## 4. Context-Aware Ask PreBase & Transcript Overhaul (Gates E, F, G)

### Root Cause & Canonical Context Resolver
- `prepare_repository_chat_bundle` and `execute_repository_chat_tool_loop` previously called `resolve_single_context` unconditionally, rejecting `BranchComparison`, `CommitComparison`, `MultiBranchComparison`, and `CommitHistoryScope` with `Invalid context selector for single-revision task.`.
- Added `ResolvedChatContext::{Single, Pair, Parent, Multi, History}` and `resolve_chat_context` in `crates/prebase-server/src/ai/evidence.rs`, revalidating endpoints, merge bases, parent indices, and commit scopes server-side.
- Implemented `prepare_non_single_chat_bundle` with `ComparisonAggregate`, `CommitMetadata`, deterministic architecture delta, and question-scored `DiffHunk` + side-aware `SourceExcerpt` (`base` / `target` / `diff`) evidence, with strict secret/canary screening.
- Extended `crates/prebase-server/src/ai/tools.rs` (`ToolExecutionContext` now holds `&ResolvedChatContext`) with side-aware snapshot tools and `get_comparison_summary`, `list_changed_files`, `inspect_file_change`, `inspect_commit`, `search_history`, and `inspect_architecture_changes`.
- Enforced `commit_grouping_enabled` policy in `service.rs` on `CommitHistoryScope` preparation and every tool-loop round.
- Updated `frontend/src/utils/chatThreads.ts` (`formatContextKey`) to serialize canonical JSON tuples including effective endpoints, merge base, multi-branch semantics, and `commit_history_scope`.
- Updated `App.tsx` `currentAiContext` to prioritize active History/Network comparisons and selected History commits.

### Transcript & UI Overhaul (`ChatPage.tsx`, `App.css`)
- Removed the 32px bot/user avatar gutter, `.chat-answer-card` / `.chat-answer-block` nested cards, and concatenated `AI-Generated<model>` badges.
- User messages render in right-aligned `.chat-user-bubble` containers; assistant responses render as flowing content directly on the pane background with compact provenance (`model · context · Cached`) and a `Copy` action.
- Added collapsible tool-activity disclosure (`Inspected N steps`), imported structured comparison rendering, and scope-relevant empty-state prompts.

---

## 5. UI Research & Audit Summary (Gate B)

- **References consulted**: GitLens (`https://help.gitkraken.com/gitlens/gl-features-commit-graph-and-history/`), GitKraken Desktop (`https://help.gitkraken.com/gitkraken-desktop/search/`), Git `git-log` / `git-diff` docs, Linear design refresh (`https://linear.app/now/behind-the-latest-design-refresh`), Antigravity agent side panel (`https://antigravity.google/docs/ide/agent-side-panel/`), Claude Code (`https://code.claude.com/docs/en/interactive-mode`), OpenCode (`https://github.com/anomalyco/opencode`), VS Code Chat (`https://code.visualstudio.com/docs/chat/chat-overview`), assistant-ui (`https://www.assistant-ui.com/docs/primitives`), and OWASP LLM Prompt Injection Prevention.
- **Adopted**: Persistent non-scrolling search header, labeled endpoint grid, right-aligned user bubbles with flowing assistant prose, and bounded read-only tool disclosure.
- **Rejected**: Replacing Canvas DAG with DOM/SVG, introducing external chat UI frameworks or remote storage, auto-sending without explicit consent, and token-by-token unvalidated prose streaming.

---

## 6. Future Temporal Graph Research (Research Only — Not Implemented)

- **Githru** (IEEE TVCG 2020, `10.1109/TVCG.2020.3030414`) & **Sapling Smartlog**: Context-preserving commit clustering should operate as a companion cluster/summary view rather than replacing authoritative Git parent-child DAG edges or mutating topology with AI theme proximity.
- **Candidate comparison metrics for future work**: Stable `git patch-id` matching, file-path Jaccard overlap, added/removed dependency-edge deltas, normalized architectural area-vector differences, and `git range-diff`-inspired hunk alignment (noting Git's warning that `range-diff` text is human-oriented, not a stable machine schema).

---

## 7. Remaining Limitations

- Live Gemini provider reasoning quality was not executed (requires user-configured API key); backend evidence preparation, tool contracts, and secret screening were verified via deterministic Rust integration tests and `FakeGeminiTransport`.
- Native Windows and Linux CI runs are pending user push of these uncommitted changes.
