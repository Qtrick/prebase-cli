# Campaign 41E Closeout Record — Campaign 33 Case 7 Midpoint Ghost-Picking Stabilization

- **Status:** `LOCAL_GATE_PASSED_REMOTE_PENDING`
- **Baseline Commit:** `4ce534cac330431bc0f5ed03e6a818ac0fce4be8` (`main`)
- **Predecessor:** [CAMPAIGN_41D_CLOSEOUT.md](CAMPAIGN_41D_CLOSEOUT.md)
- **Authoritative Remote Baseline (#94):** GitHub Actions [Run #94](https://github.com/Qtrick/prebase-cli/actions/runs/53025166959) — `173 / 174` top-level required executions passed (`ubuntu-latest` [`164196997301`](https://github.com/Qtrick/prebase-cli/actions/runs/53025166959/job/164196997301): `62/62` PASS; `windows-latest` [`164196941350`](https://github.com/Qtrick/prebase-cli/actions/runs/53025166959/job/164196941350): `50/50` PASS confirming Campaign 41D `ci-runner-self-test` (`3.141s`) fix; `macos-latest` [`164196938236`](https://github.com/Qtrick/prebase-cli/actions/runs/53025166959/job/164196938236): `61/62` PASS with only `campaign33` failing at `scripts/verify_campaign33_area_rearrangement_and_motion_browser.py` line `553` `AssertionError: Exiting ghost must not expose pointer cursor`; `CI Aggregate Gate` [`164208279834`](https://github.com/Qtrick/prebase-cli/actions/runs/53025166959/job/164208279834): failed as intended).

---

## 1. Root Cause Diagnosis & Fix

- **Evidence from `#94` Artifact & Local Diagnostic Reproduction:**
  - Downloaded `browser-failure-artifacts-macos-latest` (`c33_fixture_diagnostics.json`, `c33_fixture_failure.png`) from Run `#94`. In `c33_fixture_failure.png`, `Area: src/beta` is active and `src/dense` (`dense / src/dense / 53 files`) has its hover halo and tooltip open on the right side of the canvas.
  - Local diagnostic stepping of the exact `src/alpha:compact -> src/beta:compact` transition (`GRAPH_MOTION_TIMINGS.areaRearrangeMs = 520` ms in `frontend/src/utils/motionPolicy.ts`) proved:
    - In `src/alpha:compact`, exiting `src/delta` sits at `(770.125, 290.75)` with `radiusPx = 30`.
    - In `src/beta:compact`, entering `src/dense` appears at `(765.125, 282.0)` with `radiusPx = 30` — only `10.08` CSS px from `delta_a3`'s center.
    - Exiting `src/delta` stays stationary and strictly `pickable = false` (`alpha` fades to `<= 0.01` around `p ~ 0.54`), and `src/dense` becomes `pickable = true` at `p >= 0.625` (`alpha >= 0.5`).
  - **What happened vs hypothesis:** Production picking and transition logic in [Normal2DOverview.tsx](file:///Users/qunyingfan/prebase-cli/frontend/src/graphs/relationship/Normal2DOverview.tsx), [areaFocusTransition.ts](file:///Users/qunyingfan/prebase-cli/frontend/src/graphs/relationship/areaFocusTransition.ts), and [graphPicking.ts](file:///Users/qunyingfan/prebase-cli/frontend/src/graphs/relationship/graphPicking.ts) behaved correctly; no runtime defect was found. Instead, Case 7 in [verify_campaign33_area_rearrangement_and_motion_browser.py](file:///Users/qunyingfan/prebase-cli/scripts/verify_campaign33_area_rearrangement_and_motion_browser.py) relied on an unsynchronized `time.sleep(0.18)` plus subsequent Playwright IPC round-trips (`evaluate`, `mouse.move`, `evaluate`) targeting stale `delta_a3` coordinates without checking `transitionGeneration`, `fromScopeKey`/`toScopeKey`, `src/delta` visibility/phase, or active pickable neighbors — and silently skipped the block if `mid_snap["phase"] != "animating"`. Under CI macOS scheduling jitter, `pointermove` landed at `p >= 0.625` when `src/delta` had faded out and entering `src/dense` (`10.08` CSS px away) had become `pickable = true`, legitimately triggering `cursor = "pointer"` and the `src/dense` tooltip.
- **Minimal Test-Only Fix ([verify_campaign33_area_rearrangement_and_motion_browser.py](file:///Users/qunyingfan/prebase-cli/scripts/verify_campaign33_area_rearrangement_and_motion_browser.py)):**
  - Added `point_to_segment_distance`, `is_point_clear_of_pickable_targets`, and `find_ghost_only_canvas_point` matching `graphPicking.ts` exact CSS hit slop tolerances (circle `max(r + 6, 11)`, rect `+6`, polyline edge `<= 7`, plus `1.5` CSS px margin and `document.elementFromPoint === canvas`).
  - Isolated Case 7 into a dedicated `clock_context` (`storage_state=context.storage_state()`, `base_app_url = startup_url.split("?", 1)[0]`, Playwright `clock.install()` -> `clock.pause_at(...)` -> bounded `clock.run_for(...)` -> `clock.resume()`), leaving all other real-time animation, RAF quiescence, reduced-motion, and real-repo checks untouched.
  - Unconditionally asserts `transitionGeneration == gen_a3 + 1`, `fromScopeKey.startswith("src/alpha:")`, `toScopeKey.startswith("src/beta:")`, `phase == "animating"`, stationary visible exiting `src/delta` (`phase == "exiting"`, `pickable is False`, `alpha >= 0.25`), real `pointermove` and `pointerdown` delivery onto `<canvas>` during `gen_a3 + 1`, `cursor != "pointer"` (`"grab"`), zero hover tooltip, non-selection of `src/delta` on click, and positive live `src/gamma` hover (`cursor == "pointer"`) and midpoint click retargeting (`toScopeKey.startswith("src/gamma:")`).
  - Updated Case 8's `"All areas"` transition guard so returning from Case 7's isolated context cleanly proceeds from overview.
- **Zero Production Code Changed:** Only `scripts/verify_campaign33_area_rearrangement_and_motion_browser.py` and this closeout document were edited.

---

## 2. Campaign 41E Completion Ledger (`E41.01`–`E41.05`)

| Gate | Status | Proof Summary |
|---|---|---|
| `E41.01 — #94 diagnosis` | **PASS** | `#94` `173/174` confirmed (`ubuntu-latest` `62/62`, `windows-latest` `50/50`, `macos-latest` `61/62` only `campaign33` line `553`); downloaded `browser-failure-artifacts-macos-latest`; local diagnostic confirmed `src/dense` enters `10.08` CSS px from `delta_a3` and becomes pickable at `p >= 0.625`, matching `c33_fixture_failure.png` |
| `E41.02 — Case 7 stabilization` | **PASS** | Isolated Playwright `clock` context + `find_ghost_only_canvas_point` + capture-phase `pointermove`/`pointerdown` verification in [verify_campaign33_area_rearrangement_and_motion_browser.py](file:///Users/qunyingfan/prebase-cli/scripts/verify_campaign33_area_rearrangement_and_motion_browser.py); zero product Rust/TS/UI changes; `code-reviewer-editor` (`PASS`) and `security-reviewer` (`PASS`, `0` blocking findings) verified |
| `E41.03 — finite & full local verification` | **PASS** | `3/3` fresh Campaign 33 runs passed (`2` direct runs + `1` targeted `ci_suite_runner.py`, `19.673s`); `ci_suite_runner.py --validate-inventory` confirmed `62` macOS / `62` Linux / `50` Windows; `./scripts/check.sh` passed (`89/89` Vitest `992/992`, `39` Cargo test targets `311 passed / 0 failed / 3 ignored`); `ci-runner-self-test` passed (`3.533s` targeted, `3.488s` in full run); full `ci_suite_runner.py --os macos` passed **`62/62 PASS`** on binary SHA-256 `13b8c591aa41964eb01acc5b2f46bae378f81a5118469ee81f505c3fd21866fd` (`campaign33` `20.453s`, `case7_delta_mid_alpha=0.904`, `case7_mid_progress=0.179`, `case7_ghost_cursor='grab'`, `case7_gamma_cursor='pointer'`); `git diff --check` clean |
| `E41.04 — closeout & hygiene` | **PASS** | Recorded baseline, root-cause findings, provenance, diff summary, and non-UI scope note (no UI/product changes; `ui-quality-gate` not applicable to test-script-only edit) without git mutations or credential leaks |
| `E41.05 — exact native remote gate` | **REMOTE PENDING** | Awaits owner manual review, commit, and push to verify `62/62` macOS, `62/62` Ubuntu, `50/50` Windows, and `CI Aggregate Gate` on the pushed SHA |

---

## 3. Next Action & Remaining Backlog
- **Owner Continuation:** Review `git status --short` and `git diff`, commit and push manually to `origin main`, and inspect the next GitHub Actions run (`E41.05`). Once `62/62` macOS, `62/62` Ubuntu, `50/50` Windows, and `CI Aggregate Gate` pass on the pushed SHA (`VERIFIED_COMPLETE`), proceed to **Campaign 42** (`npm install -g @prebase/cli` provisional) upon owner authorization.
- **Deferred (C42 / C43):** npm installation engineering and clean-machine validation, pre-publish `cargo audit --locked`, native `x86_64` macOS & glibc floor validation, version-aware daemon replacement/rollback, and `.network-mode-switcher` P2 roving `tabIndex`.
