"""Campaign 23 Browser Verification: History Comparison Workbench, Reversible Endpoints,
Adjustable Dock, Compact One-Line Tabs, Embedded Network Graph, and Fold History Toggle.
"""

from __future__ import annotations

import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT_DIR / "scripts"))
from browser_test_helpers import poll_until

BIN = Path(os.environ.get("PREBASE_BIN") or (ROOT_DIR / "target" / "release" / "prebase"))
OUT_DIR = ROOT_DIR / "test-results" / "campaign23-after"


def ok(msg: str) -> None:
    print(f"[PASS] {msg}")


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def git(repo: Path, *args: str, env: dict[str, str] | None = None) -> str:
    merged = os.environ.copy()
    if env:
        merged.update(env)
    return subprocess.check_output(
        ["git", "-c", "commit.gpgsign=false", "-C", str(repo), *args],
        env=merged,
        text=True,
    ).strip()


def build_c23_fixture(repo: Path) -> dict[str, str]:
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.name", "Campaign 23")
    git(repo, "config", "user.email", "c23@prebase.local")

    (repo / "src").mkdir(parents=True, exist_ok=True)
    (repo / "src" / "core.ts").write_text("export const core = () => 1;\n", encoding="utf-8")
    (repo / "src" / "legacy.ts").write_text("export const legacy = () => 'old';\n", encoding="utf-8")
    (repo / "src" / "app.ts").write_text(
        "import { core } from './core';\nimport { legacy } from './legacy';\nexport const run = () => core() + legacy().length;\n",
        encoding="utf-8",
    )
    git(repo, "add", ".")
    git(repo, "commit", "-m", "chore: root commit")
    root_sha = git(repo, "rev-parse", "HEAD")

    # 15 linear commits on main so Fold history contracts cleanly
    for i in range(1, 16):
        (repo / "src" / "core.ts").write_text(f"export const core = () => {i + 1};\n", encoding="utf-8")
        git(repo, "add", ".")
        git(repo, "commit", "-m", f"feat(core): linear step {i} with long subject for compact header testing")

    merge_base = git(repo, "rev-parse", "HEAD")

    # Diverged branch with add, modify, remove, rename, and cherry-pickable patch
    git(repo, "checkout", "-b", "feat/c23-workbench")
    (repo / "src" / "patch_helper.ts").write_text("export const patchHelper = () => 42;\n", encoding="utf-8")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "feat: add patch helper")
    cherry_src = git(repo, "rev-parse", "HEAD")

    (repo / "src" / "added_mod.ts").write_text(
        "import { core } from './core';\nexport const added = () => core() * 2;\n",
        encoding="utf-8",
    )
    git(repo, "mv", "src/legacy.ts", "src/renamed_legacy.ts")
    (repo / "src" / "app.ts").write_text(
        "import { core } from './core';\nimport { added } from './added_mod';\nexport const run = () => core() + added();\n",
        encoding="utf-8",
    )
    git(repo, "add", ".")
    git(repo, "commit", "-m", "feat: add added_mod, rename legacy, update app")
    feat_tip = git(repo, "rev-parse", "HEAD")

    # Back to main: cherry-pick patch_helper + add main-only file
    git(repo, "checkout", "main")
    git(repo, "cherry-pick", cherry_src)
    (repo / "src" / "main_only.ts").write_text("export const mainOnly = () => 'main';\n", encoding="utf-8")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "feat: main-only change")
    main_tip = git(repo, "rev-parse", "HEAD")

    return {
        "root_sha": root_sha,
        "merge_base": merge_base,
        "feat_tip": feat_tip,
        "main_tip": main_tip,
    }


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
        fixture = build_c23_fixture(repo)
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
                ready_url = None
                deadline = time.monotonic() + 30.0
                while time.monotonic() < deadline:
                    txt = log_path.read_text(encoding="utf-8")
                    m = re.search(r"(http://127\.0\.0\.1:\d+/\?bootstrap=[A-Za-z0-9_-]+)", txt)
                    if m:
                        ready_url = m.group(1)
                        break
                    time.sleep(0.1)
                if not ready_url:
                    raise RuntimeError(f"Server failed to start: {log_path.read_text(encoding='utf-8')}")

                with sync_playwright() as p:
                    browser = p.chromium.launch(headless=True)
                    context = browser.new_context(viewport={"width": 1280, "height": 800})
                    page = context.new_page()

                    try:
                        console_errors: list[str] = []
                        page_errors: list[str] = []
                        compare_calls: list[str] = []
                        history_graph_calls: list[str] = []
                        patch_match_calls: list[str] = []

                        page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
                        page.on("pageerror", lambda err: page_errors.append(str(err)))

                        def on_req(req) -> None:
                            u = req.url
                            if "/api/v1/git/compare/history-graph" in u:
                                history_graph_calls.append(u)
                            elif "/api/v1/git/compare/patch-matches" in u:
                                patch_match_calls.append(u)
                            elif "/api/v1/git/compare" in u and "membership" not in u:
                                compare_calls.append(u)

                        page.on("request", on_req)

                        page.goto(ready_url, wait_until="domcontentloaded")
                        poll_until(
                            page,
                            "() => document.querySelectorAll('canvas.network-canvas').length > 0",
                            description="initial network canvas",
                        )

                        # Switch to History
                        page.locator("button.bottom-nav-item", has_text="History").click()
                        poll_until(
                            page,
                            "() => !!window.__prebaseTemporalDebug && window.__prebaseTemporalDebug.getLayout().nodes.length >= 15",
                            description="history timeline loaded",
                        )

                        # Gate E: Fold history default OFF
                        fold_btn = page.locator("button.history-fold-toggle-btn")
                        expect(fold_btn).to_be_visible()
                        assert fold_btn.get_attribute("aria-pressed") == "false"
                        assert page.evaluate("() => window.__prebaseTemporalDebug.getMetrics().viewMode") == "commits"
                        fold_btn.click()
                        poll_until(
                            page,
                            "() => window.__prebaseTemporalDebug.getMetrics().viewMode === 'evolution'",
                            description="fold history enabled",
                        )
                        fold_btn.click()
                        poll_until(
                            page,
                            "() => window.__prebaseTemporalDebug.getMetrics().viewMode === 'commits'",
                            description="fold history disabled",
                        )
                        ok("Gate E: Fold history toggle defaults OFF and switches cleanly")

                        # Gate B: Fresh Compare commits with no selected commit -> empty A/B, 0 compare calls
                        page.locator("button.history-compare-trigger-btn").click()
                        expect(page.locator(".history-compare-pane")).to_be_visible()
                        expect(page.locator("#history-compare-swap-btn, .history-compare-swap-btn")).to_be_disabled()
                        assert len(compare_calls) == 0, f"Expected 0 compare calls when pair empty: {compare_calls}"

                        # Click node 0 -> Base A, still 0 compare calls
                        canvas_box = page.locator("canvas.temporal-canvas").bounding_box()
                        assert canvas_box
                        pos0 = page.evaluate("() => window.__prebaseTemporalDebug.getScreenPosition(0)")
                        pos2 = page.evaluate("() => window.__prebaseTemporalDebug.getScreenPosition(2)")
                        pos4 = page.evaluate("() => window.__prebaseTemporalDebug.getScreenPosition(4)")
                        assert pos0 and pos2 and pos4

                        page.mouse.click(canvas_box["x"] + pos0["x"], canvas_box["y"] + pos0["y"])
                        poll_until(
                            page,
                            "() => !!window.__prebaseTemporalDebug.getComparisonState().pendingBaseHash",
                            description="pending Base A selected",
                        )
                        assert len(compare_calls) == 0, "Expected 0 compare calls with only Base A"

                        # Click node 2 -> Target B -> runs comparison once
                        page.mouse.click(canvas_box["x"] + pos2["x"], canvas_box["y"] + pos2["y"])
                        poll_until(
                            page,
                            "() => document.querySelectorAll('.history-compare-pane .history-detail-tabs [role=\"tab\"]').length >= 4",
                            description="pair comparison loaded",
                        )
                        assert len(compare_calls) == 1, f"Expected 1 compare call, got {len(compare_calls)}"
                        expect(page.locator(".history-compare-swap-btn")).to_be_enabled()

                        # Click Base A node again -> releases ONLY A, retains B!
                        base_before = page.evaluate("() => window.__prebaseTemporalDebug.getComparisonState().baseHash")
                        target_before = page.evaluate("() => window.__prebaseTemporalDebug.getComparisonState().targetHash")
                        assert base_before and target_before
                        page.mouse.click(canvas_box["x"] + pos0["x"], canvas_box["y"] + pos0["y"])
                        poll_until(
                            page,
                            "() => !window.__prebaseTemporalDebug.getComparisonState().baseHash && window.__prebaseTemporalDebug.getComparisonState().pendingTargetHash",
                            description="Base A released while Target B retained",
                        )
                        expect(page.locator(".history-compare-swap-btn")).to_be_disabled()
                        expect(page.locator(".history-compare-incomplete-state")).to_be_visible()

                        # Click node 4 -> fills A, triggers new comparison (node4, node2)
                        page.mouse.click(canvas_box["x"] + pos4["x"], canvas_box["y"] + pos4["y"])
                        poll_until(
                            page,
                            "() => !!window.__prebaseTemporalDebug.getComparisonState().baseHash && !!window.__prebaseTemporalDebug.getComparisonState().targetHash",
                            description="missing Base A reselected",
                        )
                        assert len(compare_calls) == 2
                        ok("Gate B: Endpoint release, Target retention, and immediate reselection verified")

                        # Gate C: Compact header, one-line tabs, resizable/hideable/expandable dock
                        geom = page.evaluate("""() => {
                            const pane = document.querySelector('.history-compare-pane');
                            const header = document.querySelector('.history-compare-header');
                            const tabs = Array.from(document.querySelectorAll('.history-detail-tabs [role="tab"]'));
                            const tabTops = Array.from(new Set(tabs.map(t => Math.round(t.getBoundingClientRect().top))));
                            const base = document.querySelector('#history-compare-base-select');
                            const target = document.querySelector('#history-compare-target-select');
                            const tabsRect = document.querySelector('.history-detail-tabs').getBoundingClientRect();
                            return {
                                paneWidth: Math.round(pane.getBoundingClientRect().width),
                                headerHeight: Math.round(header.getBoundingClientRect().height),
                                tabsBottomFromTop: Math.round(tabsRect.bottom - pane.getBoundingClientRect().top),
                                tabRows: tabTops.length,
                                sameEndpointRow: Math.abs(base.getBoundingClientRect().top - target.getBoundingClientRect().top) < 4,
                                docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
                            };
                        }""")
                        assert geom["tabRows"] == 1, f"Tabs wrapped: {geom}"
                        assert geom["sameEndpointRow"], f"Endpoints stacked: {geom}"
                        assert not geom["docOverflow"], f"Horizontal overflow: {geom}"
                        assert geom["tabsBottomFromTop"] <= 185, f"Chrome too tall: {geom}"
                        page.screenshot(path=str(OUT_DIR / "c23-compare-files-dark-1280.png"))

                        # Splitter keyboard resize
                        splitter = page.locator(".history-compare-splitter")
                        expect(splitter).to_be_visible()
                        w_before = geom["paneWidth"]
                        splitter.focus()
                        page.keyboard.press("Shift+ArrowLeft")
                        poll_until(
                            page,
                            f"() => Math.round(document.querySelector('.history-compare-pane').getBoundingClientRect().width) > {w_before}",
                            description="splitter keyboard resize",
                        )

                        # Expand -> restores -> Hide -> Show comparison
                        page.locator("button[aria-label='Expand comparison']").click()
                        expect(page.locator(".history-timeline-pane")).to_be_hidden()
                        page.locator("button[aria-label='Restore comparison size']").click()
                        expect(page.locator(".history-timeline-pane")).to_be_visible()
                        page.locator("button[aria-label='Hide comparison']").click()
                        expect(page.locator(".history-compare-pane-shell")).to_be_hidden()
                        show_btn = page.locator("button.history-show-compare-btn")
                        expect(show_btn).to_be_visible()
                        show_btn.click()
                        expect(page.locator(".history-compare-pane-shell")).to_be_visible()
                        ok(f"Gate C: Compact header/tabs ({geom['tabsBottomFromTop']}px) and splitter/expand/hide/reopen verified")

                        # Gate D: Embedded 2D Comparison Graph inside History (Compact default + Detailed toggle, no 3D)
                        page.locator("button[role='tab'][aria-label='Changes graph']").click()
                        page.wait_for_selector("[data-testid='history-embedded-network-graph']", timeout=8000)
                        expect(page.locator("[data-testid='history-embedded-network-graph']").get_by_role("button", name="3D", exact=True)).to_have_count(0)
                        expect(page.locator("[data-testid='history-embedded-network-graph']").get_by_role("button", name="Compact", exact=True)).to_have_attribute("aria-pressed", "true")
                        poll_until(
                            page,
                            "() => !!window.__prebaseHistoryCompare2DDebug && window.__prebaseHistoryCompare2DDebug.getAreas().length > 0",
                            description="embedded comparison completed overview with painted hubs",
                        )
                        assert len(history_graph_calls) == 0, f"Commit ancestry should not auto-fetch: {history_graph_calls}"
                        assert len(patch_match_calls) == 0, f"Patch matches should not auto-fetch: {patch_match_calls}"
                        page.screenshot(path=str(OUT_DIR / "c23-embedded-graph-dark-1280.png"))

                        # Overview LOD intentionally paints hubs rather than unreadable file marks.
                        # Drill through a real painted hub, then request detail through normal controls.
                        graph = page.locator("[data-testid='history-embedded-network-graph']")
                        hub = page.evaluate("() => window.__prebaseHistoryCompare2DDebug.getAreas()[0]")
                        box = graph.locator("canvas.history-2d-canvas").bounding_box()
                        assert box and hub
                        page.mouse.click(box["x"] + hub["screenX"], box["y"] + hub["screenY"])
                        poll_until(page, "() => Boolean(window.__prebaseHistoryCompare2DDebug.getMetrics().focusedAreaId)", description="painted area hub drill-in")
                        poll_until(page, "() => window.__prebaseHistoryCompare2DDebug.getAreas().length > 0", description="focused comparison completed frame")
                        for _ in range(12):
                            if page.evaluate("() => window.__prebaseHistoryCompare2DDebug.getProjectedNodes().length > 0"):
                                break
                            generation = page.evaluate("() => window.__prebaseHistoryCompare2DDebug.getFrameGeneration()")
                            graph.get_by_role("button", name="Zoom in graph", exact=True).click()
                            poll_until(page, f"() => window.__prebaseHistoryCompare2DDebug.getFrameGeneration() > {generation} && window.__prebaseHistoryCompare2DDebug.getAreas().length > 0", description="zoom produced completed comparison frame")
                        assert page.evaluate("() => window.__prebaseHistoryCompare2DDebug.getProjectedNodes().length > 0"), "Focused area must expose an actual readable painted file"

                        # Click a node in embedded 2D graph -> selection card -> View diff navigates to Changed files
                        node_pt = page.evaluate("""() => {
                            const nodes = window.__prebaseHistoryCompare2DDebug.getProjectedNodes();
                            return nodes.length > 0 ? { x: nodes[0].screenX, y: nodes[0].screenY } : null;
                        }""")
                        gbox = page.locator("[data-testid='history-embedded-network-graph'] canvas.history-2d-canvas").bounding_box()
                        assert node_pt and gbox and gbox["width"] > 200 and gbox["height"] > 150
                        page.mouse.click(gbox["x"] + node_pt["x"], gbox["y"] + node_pt["y"])
                        page.wait_for_selector(".history-graph-selection-card", timeout=5000)

                        page.locator(".history-graph-selection-card").get_by_role("button", name="View diff", exact=True).click()
                        expect(page.locator("#right-tab-files")).to_have_attribute("aria-selected", "true")
                        page.get_by_role("tab", name="Changes graph", exact=True).click()

                        # Expand secondary Commit ancestry disclosure -> lazy fetch works
                        page.locator("button.history-ancestry-disclosure-btn").click()
                        page.wait_for_selector("[data-testid='compare-history-graph']", timeout=8000)
                        assert len(history_graph_calls) >= 1
                        ok("Gate D: Embedded Network Graph, node selection, and lazy Commit ancestry verified")

                        # Light mode capture
                        page.get_by_role("button", name="Switch to light mode").click()
                        page.wait_for_timeout(150)
                        page.screenshot(path=str(OUT_DIR / "c23-embedded-graph-light-1280.png"))

                        assert not console_errors, f"Console errors: {console_errors}"
                        assert not page_errors, f"Page errors: {page_errors}"
                        ok("Zero console/page errors across Campaign 23 E2E")
                    except Exception:
                        # Capture only synthetic fixture graph geometry; never URLs/bootstrap tokens.
                        page.screenshot(path=str(OUT_DIR / "c23-failure.png"))
                        diagnostics = page.evaluate("""() => {
                            const d = window.__prebaseHistoryCompare2DDebug;
                            return d ? {metrics: d.getMetrics(), areas: d.getAreas(),
                                nodes: d.getProjectedNodes(), frame: d.getFrameGeneration()} : {ready: false};
                        }""")
                        (OUT_DIR / "c23-failure.json").write_text(json.dumps(diagnostics, indent=2), encoding="utf-8")
                        raise
                    finally:
                        browser.close()
            finally:
                proc.terminate()
                proc.wait(timeout=5)


if __name__ == "__main__":
    main()
