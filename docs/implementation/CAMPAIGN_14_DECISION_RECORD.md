# Campaign 14 Decision Record: Visual Identity, Graph-Aware Ask PreBase & CI Recovery

## Scope & Decisions

1. **CI Recovery (Gate A)**
   - **Strict-CSP Playwright Polling**: Replaced `page.wait_for_function` in `scripts/verify_campaign13_sidebar_browser.py` with a CSP-safe `page.evaluate(...)` Python polling loop so `script-src 'self'` remains unrelaxed (`EvalError` eliminated).
   - **Windows Directory Rejection**: In `crates/prebase-core/src/safe_reader.rs`, after reparse-point and symlink checks during component-walk handle opening on Windows, explicitly check `!final_meta.file_type().is_file()` and return `SafeReadError::NotARegularFile`, aligning Windows behavior with Unix without weakening symlink/ADS/reparse protections.

2. **Visual Identity & Action Card Hierarchy (Gate B)**
   - **Dark (`Midnight Slate`) & Light (`Porcelain Indigo`) Tokens**: Tuned `App.css`, `Workspace.css`, and `canvasTheme.ts` (`#0d111a` / `#7c8aff` dark, `#f1f4fa` / `#4554b1` light) and updated canvas edge test assertions to match.
   - **Centered Action Buttons & Overview Scoping**: Centered `.ai-task-panel > .ai-task-bar` icon+label alignment and removed the generic `Ask about this` button from Repository Overview (`AiTaskPanel` only renders `Ask about this` when a typed `selectionReference` is supplied).

3. **Graph-Aware Ask PreBase (Gates C–E)**
   - **Typed `GraphContextReference` Contract**: Added 7 discriminated reference kinds (`file`, `dependency_edge`, `area`, `folder`, `area_connection`, `area_set`, `file_pair`) shared between TypeScript (`frontend/src/types/ai.ts`, `frontend/src/utils/graphContextRefs.ts`) and Rust (`crates/prebase-server/src/ai/types.rs`, `routes.rs`, `service.rs`, `evidence.rs`).
   - **Active-Thread & Snapshot Fixes**: Fixed `useChatController.seedDraft` so `Ask about this` attaches typed references to the active same-context thread (or opens a fresh draft if the active thread belongs to another revision/comparison or is busy), preserves existing composer text verbatim, enforces a 6-item cap, and freezes sent-turn reference chips on `ChatTurn`.
   - **Server-Side Verification & Digest Binding**: `prepare_repository_chat_bundle` validates every reference against the pinned `GraphSnapshot` / `GraphIndex` (preserving edge direction, folder boundary prefixes, and secret/path exclusion rules), injects `+1200` retrieval boost, bumps `AI_REPO_CHAT_PROMPT_VERSION = "repo_chat.v2"`, and binds canonical reference identities into `payload_digest` and `AiCacheKey`.
