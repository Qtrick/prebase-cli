# Campaign 10 — Engineering Decision Record

Date: December 2, 2026  
Baseline: `25735998ac4bfa06dc0a095feb408682289357f9`

## 1. Baseline Findings & Screenshot Remediation Targets
1. **Unstyled `.ai-target-link` buttons**: `AiTaskPanel.tsx` renders `<button className="ai-target-link mono">` for `Where to Start` / `Inspect Next` paths, but no `.ai-target-link` CSS rule existed, producing glaring white native buttons with centered text in dark mode.
2. **Full-screen Chat & misleading header**: `activeTab === 'chat'` replaced the graph canvas, suppressed the right inspector, and fell through to the `Commit history` header (`activeTab === 'network'` check).
3. **Unstyled/contrasting composer & native controls**: Missing root `color-scheme` caused OS-default native widgets, prominent browser-blue focus outline on `.chat-composer-input`, and low-contrast disabled `.chat-send-btn`.
4. **Chat operation ownership & consent bugs**: `ChatPage.tsx` held `activeAbortRef`/`activePrepIdRef` inside the mounted view (canceling on unmount), fetched a separate local `aiSettings`, sent `consent_confirmed: true` even on auto-send, and `AiEventEmitter::try_send` could drop terminal events under slow subscribers.
5. **AI-off boundary**: `AiPreferences.enabled` hid nothing in `App.tsx`/`Inspector.tsx`/`ChatPage.tsx` and did not gate `test_connection_and_refresh_models` or secondary `ensure_eligible_catalog` paths on the backend.
6. **Windows CI failure (`run 46825243371`)**: `crates/prebase-cli/src/commands/daemon.rs:762` failed Clippy on `let mut ea` (`variable does not need to be mutable`) after `&mut ea` was changed to `&ea`.

## 2. External Research & Selected Adaptations
- **VS Code Workbench Layout** (`code.visualstudio.com/docs/configure/custom-layout`, `layout.ts`, `auxiliaryBarPart.ts`): Separate primary workspace destination from independent secondary sidebar visibility; adapted to PreBase as a **contextual left inspector + central graph/history + docked/expanded right agent + compact bottom nav** (without an extension host or drag-anywhere grid).
- **Zed Agent Panel** (`zed.dev/docs/ai/agent-panel`): Docked right pane with width resize, compact thread switcher (no permanent 240px thread rail inside a 360px dock), and expanded reading mode sharing the same conversation state.
- **VS Code / Zed AI Opt-Out** (`chat.disableAIFeatures`, `zed.dev/docs/ai/quick-start`): Genuine product-wide AI-off switch that hides all AI surfaces and blocks all provider/metadata traffic while preserving deterministic graph, history, comparison, and analysis.
- **MDN `color-scheme`, `accent-color`, `appearance`** + **W3C APG Window Splitter**: Explicit root `color-scheme` matching `[data-theme]` + `accent-color: var(--accent-brand)` + low-specificity `:where(...)` form baseline + shared button/path primitives + keyboard-accessible `role="separator"` splitters.
- **React State Preservation & `ResizeObserver`**: Lift chat draft/operation ownership above presentation so collapsing/expanding/switching views never aborts in-flight turns or resets graph camera/layout.

## 3. Workspace Layout Alternatives Considered
| Option | Decision | Reason |
|---|---|---|
| Full-screen Chat tab (Campaign 09) | Rejected | Hides the primary graph workspace and breaks side-by-side exploration. |
| Fourth permanent column | Rejected | Overcrowds desktop viewports and duplicates overview/inspector. |
| Temporary overlay drawer only | Rejected | Prevents simultaneous graph + chat + inspector workflows. |
| Bottom chat panel | Rejected | Compresses vertical graph height and conflicts with bottom navigation. |
| **Contextual Left + Central Canvas + Docked/Expanded Right Agent + Compact Bottom Nav** | **Chosen** | Keeps graph central, inspector contextual, agent optional & resizable, and supports expanded reading without unmounting state. |

## 4. State Ownership & Cross-Daemon AI-Off Boundary
- **Workspace State (`App.tsx`)**: Separates `mainView: 'network' | 'history' | 'analysis' | 'settings'` from `leftPaneOpen`, `agentPaneMode: 'closed' | 'docked' | 'expanded'`, and clamped `leftPaneWidth` / `rightPaneWidth` (persisted only as non-secret layout prefs).
- **Chat Controller (`ChatSessionController` / `AiTaskSession`)**: Owns `threads`, `activeThreadId`, per-thread drafts, `attachedPaths`, and in-flight `AbortController` + `preparationId` keyed by `(threadId, turnId)` above `AgentPane` presentation.
- **AI-Off Server Authority (`AiService` + `AiPreferencesStore`)**:
  - *Alternatives for cross-daemon sync*: (a) file-watch background thread per daemon, (b) IPC socket, (c) **lightweight file-backed revalidation on `get_settings`, `prepare`, `execute`, `list/refresh_models`, and each tool-loop round + generation check**.
  - *Chosen*: **(c)** — zero new background threads/sockets, fail-closed on unreadable/corrupt prefs, immediate cross-daemon enforcement before any vault read or HTTPS dispatch, and local cancellation of in-flight requests on `enabled: false`.

## 5. Theme & Control Foundation
- Set `color-scheme: dark` on `:root` and `color-scheme: light` on `[data-theme="light"]`, plus `accent-color: var(--accent-brand)`.
- Add low-specificity `:where(button, input, textarea, select)` font/color inheritance and shared `.ai-target-link`, `.ui-btn-*`, `.ai-citation-chip` contracts across `App.css` and `Workspace.css`.
- Verify with both Vitest and Playwright computed-style assertions (`backgroundColor`, `color`, `borderColor`, `colorScheme`) in dark/light themes under opposite OS `prefers-color-scheme`.
