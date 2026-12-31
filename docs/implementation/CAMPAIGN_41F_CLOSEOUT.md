# Campaign 41F Closeout Record — `usePresence` CSS Transition Fallback Race (`campaign13`)

- **Status:** `LOCAL_GATE_PASSED_REMOTE_PENDING`
- **Baseline Commit:** `2a87ef88b0b2d73917f3100f687fcb88ec409310` (`main`)
- **Predecessor:** [CAMPAIGN_41E_CLOSEOUT.md](CAMPAIGN_41E_CLOSEOUT.md)
- **Authoritative Remote Baseline (#95):** GitHub Actions [Run #95](https://github.com/Qtrick/prebase-cli/actions/runs/53042234256) — `173 / 174` top-level required executions passed (`ubuntu-latest` [`164244194263`](https://github.com/Qtrick/prebase-cli/actions/runs/53042234256/job/164244194263): `62/62` PASS; `windows-latest` [`164244194393`](https://github.com/Qtrick/prebase-cli/actions/runs/53042234256/job/164244194393): `50/50` PASS; `macos-latest` [`164244194019`](https://github.com/Qtrick/prebase-cli/actions/runs/53042234256/job/164244194019): `61/62` PASS including `campaign33` PASS in `30.282s`, with only `campaign13` failing at `scripts/verify_campaign13_sidebar_browser.py` line `360`; `CI Aggregate Gate` [`164254491089`](https://github.com/Qtrick/prebase-cli/actions/runs/53042234256/job/164254491089): failed as intended).

---

## 1. Exact Root Cause in `#95` & Fix
- **Exact Fault in `#95` (`164244194019` `campaign13`):**
  - During `Right close` (`Close Ask PreBase` at `1260x840`), the RAF sampler recorded `t=90/95ms` (`slotW=380`, `anims=[]`), then a ~96ms CI frame gap until `t=191ms` where the CSS `width` (`260ms`) and `opacity` (`180ms`) transitions started (`currentTime: 0`).
  - At `t=461ms`, `anims` showed the CSS `width` transition still running (`currentTime: 249.968`, `slotW: 24`), yet `.agent-pane` had already unmounted (`surfaceW: None`) and `filterLabelVisible`/`zoomVisible` had flipped from `False` to `True`.
  - **Root cause:** `usePresence` (`frontend/src/utils/usePresence.ts`) armed its `closeDurationMs + 80` (`340ms`) safety fallback timeout immediately on React commit (`t~105ms`), before the browser painted and started the `260ms` CSS `width` transition (`t=191ms`). When `340ms` elapsed at `t~445ms` while the CSS transition was still running (`~254/260ms`), the fallback timer prematurely set `phase = 'unmounted'` (`mounted = false`, `isTransitioning = false`), unlocking `toolbarTierLock` in [App.tsx](file:///Users/qunyingfan/prebase-cli/frontend/src/app/App.tsx) mid-motion while `.agent-pane-slot` was still `24px` wide.
- **Minimal Root-Cause Fix:**
  - [usePresence.ts](file:///Users/qunyingfan/prebase-cli/frontend/src/utils/usePresence.ts): Added optional 5th parameter `elementRef?: RefObject<HTMLElement | null>` (stored via `elementRefRef` so effect dependencies stay unchanged). Added `scheduleFallback` which defers settling in `50ms` steps (capped at `MAX_ACTIVE_ANIMATION_POLLS = 8`, `400ms` max grace) whenever `elementRef.current.getAnimations()` reports an animation with `playState === 'running'`, allowing real CSS `transitionend` (`finishExit()` / `finishEnter()`) to settle cleanly. Cleared `timerRef.current` when `raf2` succeeds so no redundant background wakeup fires. Omitting `elementRef` (`ModelPicker`, `RevisionSelect`, unit tests) preserves exact existing timings.
  - [App.tsx](file:///Users/qunyingfan/prebase-cli/frontend/src/app/App.tsx): Moved `leftSlotRef` and `agentSlotRef` above `usePresence` and passed them to `leftPresence` and `agentPresence`.
  - [motionPolicyAndPresence.test.tsx](file:///Users/qunyingfan/prebase-cli/frontend/src/utils/__tests__/motionPolicyAndPresence.test.tsx): Added regression test proving `usePresence` defers `closing` and `entering` fallback timers while `getAnimations()` reports `playState: 'running'`, settles immediately on `finishExit()`, and enforces the `MAX_ACTIVE_ANIMATION_POLLS = 8` (`400ms`) cap if `transitionend` never fires.

---

## 2. Scoped UI Quality Audit (`.agents/skills/prebase-ui-audit/SKILL.md`)
- **Scope:** Scoped motion/lifecycle fix on `left-inspector-slot` / `agent-pane-slot` presence settlement and `toolbarTierLock` stability during pane open/close transitions (`2a87ef8`).
- **Fresh References Checked:**
  - Radix UI Presence (`@radix-ui/react-presence` CSS animation-end suspension + timeout safety patterns)
  - Linear design refresh (calmer chrome, layout stability across resizable sidebars and toolbars)
  - VS Code workbench sidebar sash & layout density stability
- **Before / After Visual & Motion Evidence (`1260x840`, dark & light themes):**
  - Baseline & After captures: [01-settled-dark-cards.png](file:///Users/qunyingfan/prebase-cli/test-results/campaign13-sidebar/01-settled-dark-cards.png), [02-settled-light-cards.png](file:///Users/qunyingfan/prebase-cli/test-results/campaign13-sidebar/02-settled-light-cards.png).
  - Rubric: Layout **PASS**, Typography **PASS**, Spacing/Alignment **PASS**, Theme/Contrast **PASS**, Responsive Layout & Toolbar Stability **PASS**, Interaction/Continuity **PASS**, Accessibility (`inert` + `aria-hidden` + `reduced-motion` immediate settle) **PASS**, Performance/Simplicity **PASS**.
- **Verification:**
  - `./scripts/build.sh` → binary SHA-256 `715615156635ad9261cd1ebbe28531a929c72cc358458521d31950238143308f`.
  - `./scripts/check.sh` → **PASS** (`89/89` Vitest `993/993` tests including `17/17` in `motionPolicyAndPresence.test.tsx`, `tsc --noEmit`, `cargo fmt`, `cargo clippy`, `39` Cargo test targets `311 passed; 0 failed; 3 ignored`).
  - `verify_campaign13_sidebar_browser.py` → **`3/3` PASS** on new binary.
  - `ci_suite_runner.py --os macos` → **`62/62` PASS** (`campaign13` `3.999s`, `campaign33` `19.743s`, `ci-runner-self-test` `3.496s`, `dev-workflow` `148.762s`).
  - `code-reviewer-editor` → **PASS**.

---

## 3. Next Action
- Review `git status --short` and `git diff`, commit and push manually to `origin main`, and confirm `62/62` macOS, `62/62` Ubuntu, `50/50` Windows, and `CI Aggregate Gate` pass on the pushed SHA.
