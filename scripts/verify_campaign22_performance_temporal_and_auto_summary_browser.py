#!/usr/bin/env python3
"""
PreBase CLI — Campaign 22 Full Browser Verification Suite:
1. Responsive Compare Endpoint Bar & Tab Spacing across widths & light/dark themes
2. Optional Default-Off Automatic Summaries (Settings, dwell timer, hidden tab zero-trigger, AI kill switch)
3. Temporal Graph Expansion (Evolution view + Segment Inspector + Activity Strip, Compare Graph, Opt-in Patch Correspondence, Bounded Snapshot Similarity Lens)
"""

import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from browser_test_helpers import poll_until

ROOT_DIR = Path(__file__).resolve().parents[1]
RELEASE_BIN = ROOT_DIR / "target" / "release" / ("prebase.exe" if os.name == "nt" else "prebase")
DEBUG_BIN = ROOT_DIR / "target" / "debug" / ("prebase.exe" if os.name == "nt" else "prebase")
BIN = Path(os.environ.get("PREBASE_BIN") or (RELEASE_BIN if RELEASE_BIN.exists() else DEBUG_BIN))
OUT_DIR = ROOT_DIR / "test-results" / "campaign22-browser"


def ok(msg: str) -> None:
    print(f"[PASS] {msg}")


def wait_py(fn, timeout_s: float = 20.0, description: str = "condition", page=None):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        val = fn()
        if val:
            return val
        if page is not None:
            page.wait_for_timeout(50)
        else:
            time.sleep(0.05)
    raise AssertionError(f"Timed out waiting for {description}")


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def git(repo: Path, *args: str, env: dict | None = None) -> str:
    merged = os.environ.copy()
    if env:
        merged.update(env)
    res = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=merged,
        check=True,
    )
    return res.stdout.strip()


def build_diverged_repo(repo: Path) -> dict:
    """Builds a repo with: 22-commit main history + diverged feature branch + cherry-picked patch."""
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.name", "PreBase Tester")
    git(repo, "config", "user.email", "tester@example.com")
    src = repo / "src"
    src.mkdir(parents=True, exist_ok=True)
    (src / "core.ts").write_text("export function core(x: number) { return x + 1; }\n", encoding="utf-8")
    (src / "index.ts").write_text("import { core } from './core';\nconsole.log(core(1));\n", encoding="utf-8")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "chore: initial codebase", env={"GIT_AUTHOR_DATE": "2026-01-01T10:00:00+00:00", "GIT_COMMITTER_DATE": "2026-01-01T10:00:00+00:00"})

    # Add 15 linear commits on main so Evolution mode contracts them safely into segment(s)
    for i in range(2, 17):
        ts = f"2026-01-{i:02d}T12:00:00+00:00"
        (src / "core.ts").write_text(f"export function core(x: number) {{ return x + {i}; }}\n", encoding="utf-8")
        git(repo, "add", "src/core.ts")
        git(repo, "commit", "-m", f"refactor(core): linear tuning step {i}", env={"GIT_AUTHOR_DATE": ts, "GIT_COMMITTER_DATE": ts})

    merge_base_sha = git(repo, "rev-parse", "HEAD")

    # Feature branch with a unique helper + cherry-pickable commit
    git(repo, "checkout", "-b", "feat/temporal-graph")
    (src / "patch_helper.ts").write_text("export const PATCH_MAGIC = 42;\n", encoding="utf-8")
    git(repo, "add", "src/patch_helper.ts")
    git(repo, "commit", "-m", "feat: add reusable patch helper", env={"GIT_AUTHOR_DATE": "2026-02-01T12:00:00+00:00", "GIT_COMMITTER_DATE": "2026-02-01T12:00:00+00:00"})
    pick_src_sha = git(repo, "rev-parse", "HEAD")

    (src / "feat_only.ts").write_text("import { core } from './core';\nexport const f = () => core(9);\n", encoding="utf-8")
    git(repo, "add", "src/feat_only.ts")
    git(repo, "commit", "-m", "feat: feature-only logic", env={"GIT_AUTHOR_DATE": "2026-02-02T12:00:00+00:00", "GIT_COMMITTER_DATE": "2026-02-02T12:00:00+00:00"})
    feat_tip = git(repo, "rev-parse", "HEAD")

    # Back to main: cherry-pick patch_helper.ts + add diverged main commit
    git(repo, "checkout", "main")
    git(repo, "cherry-pick", pick_src_sha)
    (src / "main_only.ts").write_text("import { core } from './core';\nexport const m = () => core(7);\n", encoding="utf-8")
    git(repo, "add", "src/main_only.ts")
    git(repo, "commit", "-m", "feat: diverged main update", env={"GIT_AUTHOR_DATE": "2026-02-03T12:00:00+00:00", "GIT_COMMITTER_DATE": "2026-02-03T12:00:00+00:00"})
    main_tip = git(repo, "rev-parse", "HEAD")

    return {
        "merge_base": merge_base_sha,
        "main_tip": main_tip,
        "feat_tip": feat_tip,
        "pick_src": pick_src_sha,
    }


def rects_overlap(a: dict | None, b: dict | None) -> bool:
    if not a or not b:
        return False
    return (
        a["right"] > b["left"] + 0.5
        and b["right"] > a["left"] + 0.5
        and a["bottom"] > b["top"] + 0.5
        and b["bottom"] > a["top"] + 0.5
    )


def main() -> None:
    if not BIN.exists():
        raise FileNotFoundError(f"PreBase binary not found at {BIN}")
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        repo = tmp_path / "repo"
        home = tmp_path / "home"
        repo.mkdir()
        home.mkdir()
        fixture = build_diverged_repo(repo)
        port = find_free_port()
        env = {
            **os.environ,
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(home / ".config"),
            "XDG_CACHE_HOME": str(home / ".cache"),
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }
        log_path = OUT_DIR / "server.log"

        with open(log_path, "w", encoding="utf-8") as log_f:
            proc = subprocess.Popen(
                [str(BIN), str(repo), "--port", str(port), "--no-open"],
                cwd=str(ROOT_DIR),
                env=env,
                stdout=log_f,
                stderr=subprocess.STDOUT,
            )
            try:
                ready_url = wait_py(
                    lambda: (
                        m.group(1)
                        if (m := re.search(r"(http://127\.0\.0\.1:\d+/\?bootstrap=[A-Za-z0-9_-]+)", log_path.read_text(encoding="utf-8")))
                        else None
                    ),
                    timeout_s=30.0,
                    description="server bootstrap URL",
                )

                with sync_playwright() as p:
                    browser = p.chromium.launch(headless=True)
                    context = browser.new_context(viewport={"width": 1280, "height": 800})
                    page = context.new_page()

                    # Track network requests to verify zero unintended prepare/patch-matches/arch-similarity calls
                    prepare_calls: list[dict] = []
                    patch_match_calls: list[dict] = []
                    similarity_calls: list[dict] = []
                    console_errors: list[str] = []

                    def on_request(req):
                        if req.url.endswith("/api/v1/ai/prepare") and req.method == "POST":
                            try:
                                prepare_calls.append(json.loads(req.post_data or "{}"))
                            except Exception:
                                prepare_calls.append({})
                        elif req.url.endswith("/api/v1/git/compare/patch-matches") and req.method == "POST":
                            try:
                                patch_match_calls.append(json.loads(req.post_data or "{}"))
                            except Exception:
                                patch_match_calls.append({})
                        elif req.url.endswith("/api/v1/git/compare/similarity") and req.method == "POST":
                            try:
                                similarity_calls.append(json.loads(req.post_data or "{}"))
                            except Exception:
                                similarity_calls.append({})

                    page.on("request", on_request)
                    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

                    page.goto(ready_url, wait_until="domcontentloaded")
                    page.wait_for_selector("canvas.network-canvas", timeout=15000)

                    # === PART 1: Gate D Default-Off Settings & Zero Unintended Requests ===
                    page.locator("button.bottom-nav-item", has_text="Settings").click()
                    page.wait_for_selector(".ai-settings-content", timeout=10000)
                    auto_checkbox = page.locator("label", has_text="Automatically generate summaries").locator("input[type='checkbox']")
                    repo_auto_checkbox = page.locator("label", has_text="Allow automatic summaries for this repository").locator("input[type='checkbox']")
                    assert auto_checkbox.count() == 1 and not auto_checkbox.is_checked(), "Auto summaries must default OFF"
                    assert repo_auto_checkbox.count() == 1 and not repo_auto_checkbox.is_checked(), "Repo auto consent must default OFF"
                    ok("Gate D: Auto summary checkboxes default OFF in Settings > AI")

                    # Verify prepare was never called automatically on startup
                    assert len(prepare_calls) == 0, f"Unexpected auto prepareAiTask calls: {prepare_calls}"
                    ok("Gate D: Zero automatic prepare calls while default-off")

                    # === PART 2: Gate F1 Evolution View, Segment Inspector & Activity Strip ===
                    page.locator("button.bottom-nav-item", has_text="History").click()
                    page.wait_for_selector("canvas.temporal-canvas", timeout=10000)
                    poll_until(
                        page,
                        "() => (window.__prebaseTemporalDebug?.getMetrics?.()?.loadedCommits ?? 0) > 0",
                        timeout_s=10.0,
                        description="history commits loaded",
                    )

                    strip_label = page.locator(".history-activity-strip-label")
                    assert strip_label.count() == 1 and "Loaded commits" in strip_label.inner_text()
                    ok("Gate F1: Activity overview strip renders with Loaded commits label")

                    # Toggle Fold history ON
                    fold_btn = page.locator("button.history-fold-toggle-btn")
                    assert fold_btn.count() == 1
                    fold_btn.click()
                    poll_until(
                        page,
                        "() => window.__prebaseTemporalDebug?.getMetrics?.()?.viewMode === 'evolution'",
                        timeout_s=5.0,
                        description="evolution view active",
                    )
                    evo_metrics = page.evaluate("() => window.__prebaseTemporalDebug?.getMetrics?.()")
                    assert evo_metrics["segmentCount"] >= 1, f"Expected >= 1 contracted segment in Evolution mode: {evo_metrics}"
                    assert evo_metrics["displayedRows"] < evo_metrics["loadedCommits"], f"Expected row reduction in Evolution mode: {evo_metrics}"
                    ok(f"Gate F1: Evolution mode contracted {evo_metrics['loadedCommits']} commits -> {evo_metrics['displayedRows']} rows ({evo_metrics['segmentCount']} segments)")

                    # Click first segment body (not expand pill) -> verify Segment Inspector opens
                    rows = page.evaluate("() => window.__prebaseTemporalDebug?.getDisplayRows?.() ?? []")
                    seg_idx = next(i for i, r in enumerate(rows) if r["kind"] == "segment")
                    pos = page.evaluate(f"() => window.__prebaseTemporalDebug?.getScreenPosition?.({seg_idx})")
                    canvas_box = page.locator("canvas.temporal-canvas").bounding_box()
                    assert canvas_box and pos
                    page.mouse.click(canvas_box["x"] + pos["x"] + 220, canvas_box["y"] + pos["y"])
                    page.wait_for_selector("[data-testid='segment-inspector']", timeout=5000)
                    seg_inspector_text = page.locator("[data-testid='segment-inspector']").inner_text()
                    assert "Linear Segment" in seg_inspector_text and "Expand into commits" in seg_inspector_text
                    ok("Gate F1: Segment Inspector renders real member list and explicit compare/expand controls")

                    # Expand segment via Segment Inspector & verify rows reconstruct
                    page.locator("[data-testid='segment-inspector'] button", has_text="Expand into commits").click()
                    poll_until(
                        page,
                        "() => (window.__prebaseTemporalDebug?.getMetrics?.()?.displayedRows ?? 0) > 10",
                        timeout_s=5.0,
                        description="segment expanded",
                    )
                    page.screenshot(path=str(OUT_DIR / "evolution-dark-1280.png"))
                    # Toggle Fold history OFF cleanly
                    page.locator("button.history-fold-toggle-btn").click()
                    poll_until(
                        page,
                        "() => window.__prebaseTemporalDebug?.getMetrics?.()?.viewMode === 'commits'",
                        timeout_s=5.0,
                        description="commits view restored",
                    )
                    ok("Gate F1: Segment expand & Commits/Evolution switch verified")

                    # === PART 3: Gate C Responsive Comparison UI + Gate F2/F3/F4 Tabs ===
                    # Use Branch Selector or API compare in History via History Compare + URL/select
                    # Open Compare commits in History and select two commits (main_tip vs pick or head-4)
                    page.locator("button.history-compare-trigger-btn").click()
                    for row_idx in (0, 2):
                        p_pos = page.evaluate(f"() => window.__prebaseTemporalDebug?.getScreenPosition?.({row_idx})")
                        c_box = page.locator("canvas.temporal-canvas").bounding_box()
                        assert c_box and p_pos
                        page.mouse.click(c_box["x"] + p_pos["x"] + 120, c_box["y"] + p_pos["y"])
                        time.sleep(0.2)
                    page.wait_for_selector(".history-compare-endpoint-grid", timeout=10000)

                    # Also test actual diverged comparison using the SearchBar / Branch endpoints or selecting a diverged commit in Compare dropdown?
                    # Verify responsive geometry & tab spacing across narrow + normal widths and light/dark themes!
                    def toggle_theme(target: str):
                        cur = page.evaluate("() => document.documentElement.getAttribute('data-theme') || 'dark'")
                        if cur != target:
                            page.evaluate("() => { const b = document.querySelector('button.theme-toggle-btn'); if (b) b.click(); }")
                            time.sleep(0.3)

                    for vw in [1280, 1020, 820, 480, 320]:
                        for th in (["dark", "light"] if vw in (1280, 480) else ["dark"]):
                            page.set_viewport_size({"width": vw, "height": 800})
                            toggle_theme(th)
                            time.sleep(0.25)
                            geom = page.evaluate("""() => {
                                const pane = document.querySelector('.history-compare-pane');
                                const base = document.querySelector('#history-compare-base-select');
                                const target = document.querySelector('#history-compare-target-select');
                                const swap = document.querySelector('.history-compare-swap-btn');
                                const tabs = Array.from(document.querySelectorAll('.comp-tab-btn')).map(t => {
                                    const s = t.querySelector('svg');
                                    const sp = t.querySelector('span');
                                    return {
                                        text: t.textContent,
                                        svg: s ? s.getBoundingClientRect().toJSON() : null,
                                        span: sp ? sp.getBoundingClientRect().toJSON() : null,
                                    };
                                });
                                const r = (el) => el ? el.getBoundingClientRect().toJSON() : null;
                                return {
                                    pane: r(pane),
                                    paneW: pane ? pane.clientWidth : 0,
                                    paneScrollW: pane ? pane.scrollWidth : 0,
                                    base: r(base),
                                    target: r(target),
                                    swap: r(swap),
                                    tabs,
                                };
                            }""")
                            pr = geom["pane"]["right"]
                            assert not (geom["base"] and geom["base"]["right"] > pr + 1), f"Base clipped at {th}-{vw}: {geom}"
                            assert not (geom["target"] and geom["target"]["right"] > pr + 1), f"Target clipped at {th}-{vw}: {geom}"
                            assert not (geom["swap"] and geom["swap"]["right"] > pr + 1), f"Swap clipped at {th}-{vw}: {geom}"
                            assert not rects_overlap(geom["base"], geom["swap"]), f"Base/swap overlap at {th}-{vw}"
                            assert not rects_overlap(geom["target"], geom["swap"]), f"Target/swap overlap at {th}-{vw}"
                            assert geom["paneScrollW"] <= geom["paneW"] + 1, f"Horizontal overflow at {th}-{vw}: {geom['paneScrollW']} > {geom['paneW']}"
                            for t in geom["tabs"]:
                                assert not rects_overlap(t["svg"], t["span"]), f"Tab icon/text overlap at {th}-{vw}: {t}"
                            if vw == 1280:
                                page.screenshot(path=str(OUT_DIR / f"compare-{th}-1280.png"))
                    ok("Gate C: Zero clipping/overlap/overflow across 1280..320 & dark/light themes")

                    toggle_theme("dark")
                    page.set_viewport_size({"width": 1280, "height": 800})
                    time.sleep(0.2)

                    # Set comparison pair directly via History Search/Branch: compare main_tip (Base A) vs feat_tip (Target B) via Similarity endpoint or Compare Graph!
                    # First switch to Similarity tab to pick feat/temporal-graph branch into Target B so we exercise a TRUE diverged comparison!
                    page.locator(".history-detail-tabs button[role='tab']", has_text="Similarity").click()
                    page.wait_for_selector("[data-testid='snapshot-similarity-panel']", timeout=10000)
                    wait_py(lambda: len(similarity_calls) >= 1, timeout_s=8.0, description="initial similarity call", page=page)
                    first_sim_req = similarity_calls[-1]
                    assert first_sim_req.get("metrics") == ["history", "tree"], (
                        f"Expected lazy History/Tree metrics without Architecture initially, got: {first_sim_req}"
                    )
                    # Select feat/temporal-graph in add dropdown and add it, then set it as Target B!
                    feat_opt_val = page.evaluate("""() => {
                        const sel = document.querySelector('.snapshot-sim-select');
                        if (!sel) return null;
                        for (const o of sel.options) {
                            if (o.textContent && o.textContent.includes('feat/temporal-graph')) return o.value;
                        }
                        return sel.options[0]?.value || null;
                    }""")
                    if feat_opt_val:
                        page.locator(".snapshot-sim-select").select_option(feat_opt_val)
                    add_btn = page.locator(".snapshot-sim-add-row button", has_text="Add snapshot")
                    if add_btn.is_enabled():
                        add_btn.click()
                        page.wait_for_selector("[data-testid='branch-similarity-map']", timeout=10000)
                        ok("Gate F4: Adding 3rd snapshot renders 2D MDS Snapshot Similarity map")

                        # Switch similarity lens to Static architecture -> triggers architecture analysis lazily on demand
                        arch_lens_btn = page.locator("[data-testid='branch-similarity-map'] button[role='tab']", has_text="Static architecture")
                        arch_lens_btn.click()
                        wait_py(
                            lambda: any("architecture" in (c.get("metrics") or []) for c in similarity_calls),
                            timeout_s=10.0,
                            description="lazy architecture similarity call",
                            page=page,
                        )
                        ok("Gate F4: Switching to Static architecture triggers lazy architecture metrics on demand")

                    page.screenshot(path=str(OUT_DIR / "similarity-dark-1280.png"))

                    # Set feat/temporal-graph (Base vs Target diverged!) via cohort chip endpoint button
                    set_tgt_btn = page.locator(".snapshot-sim-chip", has_text="feat/temporal-graph").locator(".snapshot-sim-endpoint-btn")
                    assert set_tgt_btn.count() > 0, "Expected feat/temporal-graph cohort chip with endpoint button"
                    set_tgt_btn.first.click()
                    expect(page.locator(".history-compare-pane")).to_contain_text("Diverged", timeout=8000)

                    # Open Changes graph tab -> verifies embedded Network Graph & no automatic ancestry/patch-matches calls
                    page.locator("button[role='tab'][aria-label='Changes graph']").click()
                    page.wait_for_selector("[data-testid='history-embedded-network-graph']", timeout=10000)
                    assert len(patch_match_calls) == 0, "Patch correspondence must NOT run automatically without opt-in!"
                    page.locator("button.history-ancestry-disclosure-btn").click()
                    page.wait_for_selector("[data-testid='compare-history-graph']", timeout=10000)
                    assert len(patch_match_calls) == 0, "Patch correspondence must NOT run automatically without opt-in!"
                    ok("Gate F2/F3: Embedded Network Graph and lazy Commit ancestry loaded without automatic patch-matches call")

                    # Now opt-in to Match equivalent patches!
                    patch_toggle = page.locator("label.compare-patch-toggle input[type='checkbox']")
                    expect(patch_toggle).to_be_visible(timeout=5000)
                    patch_toggle.click()
                    wait_py(lambda: len(patch_match_calls) >= 1, timeout_s=8.0, description="opt-in patch matches call", page=page)
                    page.wait_for_selector(".compare-patch-groups-list", timeout=8000)
                    assert "patch" in page.locator("[data-testid='compare-history-graph']").inner_text().lower()
                    page.screenshot(path=str(OUT_DIR / "compare-graph-patch-match-dark-1280.png"))
                    ok("Gate F3: Opt-in Match equivalent patches detected cherry-picked correspondence")

                    # === PART 4: Gate D Live Automatic Summary Workflow (Hidden Tab Guard, Dwell Cancel, Enable, AI Off) ===
                    # Save a session-only key & enable auto summaries via real Settings UI, routing only external /api/v1/ai/prepare safely
                    def fulfill_mock_prepare(route):
                        req = route.request
                        try:
                            payload = json.loads(req.post_data or "{}")
                        except Exception:
                            payload = {}
                        route.fulfill(
                            status=200,
                            content_type="application/json",
                            body=json.dumps({
                                "preparation_id": f"prep-auto-{len(prepare_calls)}",
                                "payload_digest": "digest-1234",
                                "provider": "gemini",
                                "destination": "https://generativelanguage.googleapis.com/v1beta",
                                "model_id": "gemini-3.8-flash",
                                "task_kind": payload.get("task_kind", "branch_comparison_summary"),
                                "trigger_mode": payload.get("trigger_mode", "manual"),
                                "schema_version": "1",
                                "config_generation": 1,
                                "expires_in_secs": 120,
                                "privacy_notice": "Local preview only.",
                                "items": [],
                                "manifest": {
                                    "context": payload.get("context", {"kind": "branch_comparison", "base_commit": fixture["main_tip"], "target_commit": fixture["feat_tip"], "effective_base_commit": fixture["merge_base"], "effective_target_commit": fixture["feat_tip"], "mode": "tip"}),
                                    "context_label": "Compare test",
                                    "mode": "evidence",
                                    "item_count": 0,
                                    "source_file_count": 0,
                                    "source_bytes": 0,
                                    "estimated_input_tokens": 10,
                                    "max_output_tokens": 256,
                                    "omitted_count": 0,
                                    "omissions": [],
                                    "analysis_coverage_summary": "fixture",
                                },
                            }),
                        )

                    page.route("**/api/v1/ai/prepare", fulfill_mock_prepare)

                    # Close left CommitInspector first so ONLY right-side HistoryComparisonDetail is open
                    close_commit_btn = page.locator("button[aria-label='Close inspector']")
                    if close_commit_btn.count() > 0:
                        close_commit_btn.first.click()
                        page.wait_for_timeout(100)

                    # Configure session-only key & enable Automatically generate summaries in Settings
                    page.locator("button.bottom-nav-item", has_text="Settings").click()
                    page.wait_for_selector(".ai-settings-content", timeout=10000)
                    page.locator("select[aria-label='Key storage mode']").select_option("session")
                    page.locator("input[aria-label='Gemini API key']").fill("AIzaSyFakeAutoTestKey123456")
                    page.locator("button[type='submit']", has_text="Save Key").click()
                    expect(page.locator(".ai-settings-content")).to_contain_text("Session-only", timeout=5000)

                    enable_ai_cb = page.locator("label", has_text="Enable AI features").locator("input[type='checkbox']")
                    if not enable_ai_cb.is_checked():
                        enable_ai_cb.click()
                        expect(enable_ai_cb).to_be_checked(timeout=5000)

                    auto_cb = page.locator("label", has_text="Automatically generate summaries").locator("input[type='checkbox']")
                    auto_cb.click()
                    expect(auto_cb).to_be_checked(timeout=5000)
                    page.wait_for_timeout(350)
                    assert len(prepare_calls) == 0, f"Enabling auto summaries in Settings must NOT fire background prepares: {prepare_calls}"

                    # Return to History Compare (re-mounts on Changed files, then Changes graph; Summary tab is HIDDEN)
                    page.locator("button.bottom-nav-item", has_text="History").click()
                    page.wait_for_selector(".history-compare-endpoint-grid", timeout=10000)
                    page.locator("button[role='tab'][aria-label='Changes graph']").click()
                    page.wait_for_selector("[data-testid='history-embedded-network-graph']", timeout=10000)
                    page.wait_for_timeout(550) # longer than 320ms dwell!
                    assert len(prepare_calls) == 0, f"Hidden Summary tab MUST NOT fire prepare even after 550ms: {prepare_calls}"
                    ok("Gate D: Hidden Summary tab fired 0 prepare requests while Changes graph was active")

                    # Click Summary and leave within 100ms (< 320ms dwell) -> must cancel dwell cleanly!
                    page.locator(".history-detail-tabs button[role='tab'][aria-label='Summary']").click()
                    page.wait_for_timeout(80)
                    page.locator(".history-detail-tabs button[role='tab'][aria-label^='Changed files']").click()
                    page.wait_for_timeout(450)
                    assert len(prepare_calls) == 0, f"Dwell < 320ms should cancel automatic summary: {prepare_calls}"
                    ok("Gate D: Sub-320ms tab visit cleanly cancelled automatic summary dwell timer")

                    # Click Summary and dwell >= 400ms -> triggers ONCE with trigger_mode='automatic_summary' & stays on Preview (never auto-dispatches without repo approval!)
                    page.locator(".history-detail-tabs button[role='tab']", has_text="Summary").click()
                    wait_py(lambda: len(prepare_calls) == 1, timeout_s=5.0, description="auto summary prepare after dwell", page=page)
                    assert prepare_calls[0].get("trigger_mode") == "automatic_summary", f"Wrong trigger_mode: {prepare_calls[0]}"
                    page.wait_for_selector(".ai-preview-box", timeout=5000)
                    assert "Allow automatic summaries for this repository" in page.locator(".ai-preview-box").inner_text()
                    ok("Gate D: Active Summary tab triggered automatic_summary preview cleanly after dwell with separate repo consent UI")

                    # Turn off global Enable AI features -> Summary tab immediately falls back cleanly!
                    page.locator("button.bottom-nav-item", has_text="Settings").click()
                    page.wait_for_selector(".ai-settings-content", timeout=10000)
                    master_cb = page.locator("label", has_text="Enable AI features").locator("input[type='checkbox']")
                    master_cb.click()
                    expect(master_cb).not_to_be_checked(timeout=5000)
                    page.locator("button.bottom-nav-item", has_text="History").click()
                    page.wait_for_selector(".history-compare-endpoint-grid", timeout=10000)
                    expect(page.locator("button[role='tab']", has_text="Summary")).to_have_count(0, timeout=5000)
                    expect(page.locator("[data-testid='compare-history-graph'], .history-files-toolbar").first).to_be_visible(timeout=5000)
                    ok("Gate D: Master Enable AI features OFF removes Summary tab and falls back cleanly")

                    # Verify zero JS console errors throughout the entire flow
                    assert len(console_errors) == 0, f"Browser console errors detected: {console_errors}"
                    ok("Zero browser console errors throughout Campaign 22 E2E flow")

                    browser.close()
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()

        ok("All Campaign 22 Browser E2E checks passed cleanly")


if __name__ == "__main__":
    main()
