# Campaign 11 Decision Record: Composer, Model Controls, Settings Typography, Workspace Motion & Three-Platform Recovery

Date: 2026-12-03
Baseline: `a54d852d7beca48d5004ed09b45c7eab7eda3129` (`main`)

## 1. Phase 0 Live CI Audit (Run `47043805674`)
- **Ubuntu (`144038454240`) & macOS (`144038454744`)**: Both failed at `scripts/verify_ai_infrastructure_browser.py:155` (`enable_ai.check()` -> `Locator.check: Clicking the checkbox did not change its state`). `AiSettingsModal` updates `enabled` asynchronously via `POST /api/v1/ai/settings` before updating the controlled checkbox, and the script previously lacked an isolated `HOME`/`XDG_CONFIG_HOME`, masking the failure when a local developer config already had `enabled: true`.
- **Windows (`144038454751`)**: Failed in `Run Workspace Tests` (`commands::daemon::tests`: `test_save_session_atomic_0600_and_lock`, `windows_session_replace_is_atomic_and_state_handles_pin_directory`, `test_validate_live_session_and_multi_repo_isolation`) with `SetSecurityInfo failed with code 5` (`ERROR_ACCESS_DENIED`). `open_windows_state_handle` requested `FILE_READ_ATTRIBUTES | WRITE_DAC` without `READ_CONTROL` (`0x0002_0000`), which `SetSecurityInfo(..., SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, ...)` requires when reading/propagating the existing security descriptor.

## 2. Research Sources & Constraints
- **Gemini API Thinking & Deprecations (`aistudio.google.com/docs/thinking`, `aistudio.google.com/docs/deprecations`, checked 2026-12-03)**:
  - `thinkingLevel` (`MINIMAL`, `LOW`, `MEDIUM`, `HIGH`, `XHIGH`) and `thinkingBudget` (`i32`) are mutually exclusive on `GenerateContent` / `streamGenerateContent` (sending both triggers `400 Bad Request`).
  - `gemini-4-hydrogen` / `gemini-4-neon` support `low`, `medium`, `high`, `xhigh`; `gemini-3.8-flash` / `gemini-4-carbon` / `gemini-4-argon` support `low`, `medium`, `high` (`minimal` and `xhigh` error); `gemini-2.5-flash` and `gemini-2.5-pro` deprecated 2026-12-01 and rerouted to `gemini-3.5-flash-lite` and `gemini-3.8-flash`.
- **ARIA Menu/Popover & CSS Containment (`w3.org/WAI/ARIA/apg/patterns/menu-button/`, MDN Container Queries & Reduced Motion)**:
  - Model/effort picker uses ARIA `menu` / `menuitemradio` with click, keyboard (`ArrowUp`/`ArrowDown`/`ArrowRight`/`ArrowLeft`/`Enter`/`Space`/`Escape`), collision-aware positioning, and single-panel drill-in fallback on narrow panes.

## 3. Architectural Decisions
1. **Model Availability Policy (`AiPreferences` v4)**:
   - Persistent `disabled_models: Vec<String>` (canonical `<provider>:<model_id>`, capped at 200 entries) acts as a server-enforced deny-set. Newly positively verified compatible models are available by default; explicitly disabled models remain excluded across refreshes, restarts, migrations, and daemons.
   - All preference writes go through `AiPreferencesStore::update(...)` protected by a separate `.ai_settings.lock` file so concurrent model toggles, AI-off switches, and repo auto-send approvals cannot clobber each other.
   - `sync_preferences_from_disk` bumps `policy_generation` and invalidates preparations, cache, and affected active requests on any policy change (`enabled`, `disabled_models`, `transmission_policy`, `approved_auto_send_repos`, `model_selection`, `budget_selection`).
2. **Per-Request Chat Model & Effort (`ExecutionOptions`)**:
   - `PrepareAiRequest` accepts `execution_options: Option<ExecutionOptions>` (`model_selection`, `reasoning_effort`) with `#[serde(deny_unknown_fields)]`.
   - `useChatController` owns per-thread draft `(modelSelection, reasoningEffort)` defaulting to `Automatic`; composer selection never calls `updateAiSettings`.
   - Inspector AI tasks continue using the shared `Automatic` router over the allowed model pool.
   - Explicit unavailable/disabled chat model selection fails closed (`ModelIncompatible`) rather than silently substituting another model.
   - `payload_digest` and `AiCacheKey` bind resolved `model_id`, `reasoning_effort`, `thinking_level`/`thinking_budget`, and `policy_generation`.
3. **UI, Layout & Motion**:
   - Bottom navigation uses symmetric CSS Grid tracks (`minmax(0, 1fr) auto minmax(0, 1fr)`) so the 4 destinations stay centered within 2px across the full viewport regardless of left/right utility widths.
   - Settings styles `.ai-help-text` / `.setting-description` semantically and separates Provider/Credentials, Models (availability toggles), Privacy & Data, and Advanced diagnostics.
   - Chat composer uses a unified rounded shell with stacked auto-expanding textarea, `+` repository context attachment trigger, themed `ModelPicker` + effort submenu, and compact icon-only Send/Stop control, verified at `300px` minimum pane width.
   - Docked/expanded panes and center view switches use short CSS opacity/transform/width transitions with explicit presence/reduced-motion support and preserved graph camera & controller state.
