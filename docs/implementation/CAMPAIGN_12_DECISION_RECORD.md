# Campaign 12 Decision Record — Workspace Motion, Stable Geometry & Native Windows CI Recovery

## 1. Baseline & Gate A — Native Windows CI Recovery
- **Baseline commit**: `68cf2b6e7a913e2c323595662100efaef9da80ec` (`main`)
- **Remote CI run**: [Run #61 (`47271845062`)](https://github.com/Qtrick/prebase-cli/actions/runs/47271845062)
  - `Test & Lint (ubuntu-latest)` (`144836067266`): **success**
  - `Test & Lint (macos-latest)` (`144836067374`): **success**
  - `Test & Lint (windows-latest)` (`144836066995`): **failure** in `Run Workspace Tests` (`commands::daemon::tests::windows_session_replace_is_atomic_and_state_handles_pin_directory` panicked at `crates/prebase-cli/src/commands/daemon.rs:1197:9`: `assertion failed: fs::rename(&directory, root.join("moved-state")).is_err()`).
- **Chronology vs. Run `47043805674`**:
  - Run `47043805674` failed earlier with `SetSecurityInfo failed with code 5` (`ERROR_ACCESS_DENIED`) because `open_windows_state_handle` lacked `READ_CONTROL`.
  - Campaign 11 added `READ_CONTROL` to `open_windows_state_handle`, resolving ACL writes, which allowed execution to reach line 1197 where `fs::rename` unexpectedly succeeded.
- **Root Cause (MS-FSA / `IoSetShareAccess`)**:
  - `open_windows_state_handle` opened `.prebase` with `FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC` and `FILE_SHARE_READ | FILE_SHARE_WRITE` (omitting `FILE_SHARE_DELETE`).
  - Under Windows NT share-access rules, metadata/security-only desired access (`FILE_READ_ATTRIBUTES`, `READ_CONTROL`, `WRITE_DAC`) does **not** set `ReadAccess`, `WriteAccess`, or `DeleteAccess` in `SHARE_ACCESS`, so omitting `FILE_SHARE_DELETE` is not enforced against `fs::rename` (which requests `DELETE`).
- **Fix & Security Contract**:
  - Split directory pinning (`pin_windows_state_directory`) from ACL hardening (`open_windows_acl_handle` + `restrict_handle_to_current_user_acl`):
    - **Directory Pinning**: `FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES`, share `FILE_SHARE_READ | FILE_SHARE_WRITE` (no `FILE_SHARE_DELETE`), flags `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT`, plus `reject_windows_reparse_handle`. `FILE_LIST_DIRECTORY` sets `ReadAccess = 1` and enforces `SharedDelete = 0` on the `.prebase` directory FCB while allowing concurrent `read_dir`, `pin_windows_state_directory`, and child-file I/O (`server.json`, `server.log`, `server.lock`).
    - **ACL Hardening**: `FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC`, share `FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE`, flags `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT`, plus handle-bound `SetSecurityInfo` (`restrict_handle_to_current_user_acl`) so open handles (`open_secure_log_file`, `save_session` tmp file, `acquire_startup_lock`) are hardened without path-reopen TOCTOU.
    - **Pin Continuity**: `ensure_prebase_dir_pinned` keeps the directory pin alive across `ensure_prebase_dir` into callers, and `remove_session_if_owned` aborts if `acquire_startup_lock` fails.
  - **Threat Boundaries**: Protects local NTFS state directories against concurrent rename/replacement while a daemon guard is held; unsupported/network filesystems without share-access enforcement are outside local NTFS guarantees.
- **CI Workflow**: Added missing `$LASTEXITCODE` check after `verify_architecture_comparison_browser.py` in `.github/workflows/ci.yml` and wired `verify_campaign12_motion_browser.py` into all 3 jobs.

## 2. Motion Architecture & Design Decisions (P1–P3)
- **Research Inputs**:
  - Windows `CreateFile` / `FILE_LIST_DIRECTORY` / `IoCheckShareAccess` docs; `web.dev/articles/animations-guide`; MDN `prefers-reduced-motion`, `transitionend`/`transitioncancel`, and HTML `inert`; VS Code `layout.ts`/`sidebarPart.ts` and Zed `dock.rs` (separating slot/dock geometry from inner content layout).
- **Candidate Pane Architecture**:
  - *Rejected*: Animating `width` directly on the inline-size container (causes continuous descendant text reflow on every frame) or duplicating `ChatPage` DOM trees (breaks draft/focus/selection/listener identity).
  - *Chosen*: **Slot + Stable Inner Surface** (`left-inspector-slot` / `agent-pane-slot` animate clipping occupancy while inner `.left-inspector-surface` / `.agent-pane-surface` hold the resolved destination width and `container-type: inline-size`).
  - For **docked <-> expanded** right pane: a single live `ChatPage` tree inside a coordinated transition state; at most one layout change happens while content opacity is briefly dimmed (`opacity` phase), never continuous intermediate wraps.
- **Motion Timing & Easing** (shared CSS tokens + JS lifecycle):
  - Pane open: `300ms cubic-bezier(0.22, 1, 0.36, 1)`; pane close: `260ms cubic-bezier(0.4, 0, 1, 1)`.
  - Docked <-> expanded: `300ms cubic-bezier(0.22, 1, 0.36, 1)`.
  - Network / History destination fade: `240ms cubic-bezier(0.22, 1, 0.36, 1)` (opacity-only, no transform/camera reset).
  - Settings / Analysis entry: `210ms` surface + bounded top-to-bottom group stagger (`32ms` step, capped after first 5 groups so below-fold content is immediately available).
  - Menus / popovers: `160ms`.
  - Hover / focus feedback: `110ms` (or instant).
  - Disabled / `prefers-reduced-motion`: `0ms` decorative transitions, zero pending close timers.
- **Effective Motion Policy**:
  - `WorkspacePreferences.disableTransitionalAnimations` (`false` default, stored in `prebase_workspace_preferences_v1` under **Settings -> Appearance**).
  - Single authority: `motionEnabled = !disableTransitionalAnimations && !systemPrefersReducedMotion`, subscribed live via `matchMedia('(prefers-reduced-motion: reduce)')` and exposed via `data-reduced-motion="true|false"` on `document.documentElement` (covering portals).
  - **Intentional Functional Exceptions**: Progress spinners (`aiSpin`, `spin`), live AI streaming text, and direct pointer/keyboard splitter resizing + direct graph camera manipulation remain active.
