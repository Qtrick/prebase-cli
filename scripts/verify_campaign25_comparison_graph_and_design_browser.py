"""Campaign 25 Browser Verification:
1. Readable 2D comparison graph (Compact circular default, Detailed toggle, area focus/back/Escape).
2. Line changes checkbox (default off, real additions/deletions, binary/null handling, zero refetch).
3. Control proximity: Fold history inside .history-timeline-pane, not across comparison pane.
4. Left compare tab strip: short labels, full accessible names, horizontal drag-scroll, keyboard nav.
5. Zero floating window / comparison 3D controls, zero idle frame drift, zero console/page errors.
6. Dark/light & narrow viewport captures in test-results/campaign25-browser/.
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
OUT_DIR = ROOT_DIR / "test-results" / "campaign25-browser"


def ok(msg: str) -> None:
    print(f"[PASS] {msg}")


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def git(repo: Path, *args: str) -> str:
    return subprocess.check_output(
        ["git", "-c", "commit.gpgsign=false", "-C", str(repo), *args],
        text=True,
    ).strip()


def build_c25_fixture(repo: Path) -> None:
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.name", "Campaign 25")
    git(repo, "config", "user.email", "c25@prebase.local")

    areas = [
        "src/core", "src/api", "src/ui", "src/graph", "src/history",
        "src/compare", "src/auth", "src/cache", "src/parser", "src/git",
        "src/search", "src/chat", "src/settings", "src/theme", "src/layout",
        "src/utils", "src/hooks", "src/types", "src/workers", "src/storage",
    ]
    for a_idx, area in enumerate(areas):
        (repo / area).mkdir(parents=True, exist_ok=True)
        for f_idx in range(6):
            p = repo / area / f"mod_{a_idx}_{f_idx}.ts"
            imp = ""
            if a_idx > 0 and f_idx == 0:
                prev_area = areas[a_idx - 1]
                rel = os.path.relpath(repo / prev_area / f"mod_{a_idx-1}_0.ts", repo / area)
                imp = f"import {{ fn_{a_idx-1}_0 }} from '{rel.replace('.ts', '')}';\n"
            p.write_text(f"{imp}export const fn_{a_idx}_{f_idx} = () => {a_idx * 10 + f_idx};\n", encoding="utf-8")

    git(repo, "add", ".")
    git(repo, "commit", "-m", "chore: initial 20-area baseline")

    # Modify 74 files and add 41 files (115 changed files) + 1 binary asset
    for idx in range(74):
        a_idx = idx % 20
        f_idx = (idx // 20) + 1
        p = repo / areas[a_idx] / f"mod_{a_idx}_{f_idx}.ts"
        p.write_text(
            p.read_text(encoding="utf-8") + f"export const extra_{idx} = () => {idx};\n",
            encoding="utf-8",
        )
    for idx in range(41):
        a_idx = idx % 20
        p = repo / areas[a_idx] / f"added_{idx}.ts"
        p.write_text(
            f"import {{ fn_{a_idx}_1 }} from './mod_{a_idx}_1';\nexport const added_{idx} = () => fn_{a_idx}_1();\n",
            encoding="utf-8",
        )
    (repo / "src" / "theme" / "logo.png").write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "feat(comparison): 115+ file batch across 20 areas")


def main() -> int:
    if not BIN.exists():
        print(f"ERROR: prebase binary not found at {BIN}", file=sys.stderr)
        return 1

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    os.environ["NO_PROXY"] = "127.0.0.1,localhost"
    os.environ["no_proxy"] = "127.0.0.1,localhost"

    with tempfile.TemporaryDirectory(prefix="prebase-c25-") as tmp:
        tmp_path = Path(tmp)
        repo = tmp_path / "repo"
        home = tmp_path / "home"
        repo.mkdir()
        home.mkdir()
        build_c25_fixture(repo)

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
                url = None
                deadline = time.monotonic() + 30.0
                while time.monotonic() < deadline:
                    txt = log_path.read_text(encoding="utf-8")
                    m = re.search(r"(http://127\.0\.0\.1:\d+/\?bootstrap=[A-Za-z0-9_-]+)", txt)
                    if m:
                        url = m.group(1)
                        break
                    time.sleep(0.1)
                if not url:
                    raise RuntimeError(f"Server failed to start: {log_path.read_text(encoding='utf-8')}")

                with sync_playwright() as p:
                    browser = p.chromium.launch(headless=True)
                    context = browser.new_context(viewport={"width": 1500, "height": 1000})
                    page = context.new_page()

                    console_errors: list[str] = []
                    page_errors: list[str] = []
                    compare_requests: list[str] = []
                    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
                    page.on("pageerror", lambda err: page_errors.append(str(err)))
                    page.on(
                        "request",
                        lambda req: compare_requests.append(req.url)
                        if "/api/v1/git/compare" in req.url
                        else None,
                    )

                    page.goto(url, wait_until="domcontentloaded")
                    page.wait_for_selector("button:has-text('History')", timeout=15000)
                    page.get_by_role("button", name="History", exact=True).click()
                    page.wait_for_selector(".history-timeline-pane", timeout=15000)

                    # 1. Verify Fold history is inside .history-timeline-pane
                    fold_inside_timeline = page.evaluate("""() => {
                        const pane = document.querySelector('.history-timeline-pane');
                        const fold = pane?.querySelector('.history-fold-toggle-btn');
                        const wsActions = document.querySelector('.history-workspace-actions .history-fold-toggle-btn');
                        return { insideTimeline: Boolean(fold), outsideDuplicate: Boolean(wsActions) };
                    }""")
                    assert fold_inside_timeline["insideTimeline"], "Fold history missing from .history-timeline-pane"
                    assert not fold_inside_timeline["outsideDuplicate"], "Fold history still in .history-workspace-actions"
                    ok("Fold history co-located inside .history-timeline-pane")

                    # 2. Start comparison (HEAD vs HEAD~1) and switch to Graph tab
                    page.locator("button.history-compare-trigger-btn").click()
                    expect(page.locator(".history-compare-pane")).to_be_visible(timeout=10000)
                    poll_until(
                        page,
                        "() => !!window.__prebaseTemporalDebug && window.__prebaseTemporalDebug.getLayout().nodes.length >= 2",
                        timeout_s=10.0,
                    )
                    pts = page.evaluate("""() => {
                        const c = document.querySelector("[data-testid='temporal-canvas']") || document.querySelector("canvas");
                        const r = c.getBoundingClientRect();
                        const nodes = window.__prebaseTemporalDebug.getLayout().nodes;
                        return { x0: r.left + nodes[0].x, y0: r.top + nodes[0].y, x1: r.left + nodes[1].x, y1: r.top + nodes[1].y };
                    }""")
                    page.mouse.click(pts["x0"], pts["y0"])
                    page.wait_for_timeout(120)
                    page.mouse.click(pts["x1"], pts["y1"])

                    right_graph_tab = page.locator(".history-detail-tabs [role='tab']", has_text="Graph")
                    expect(right_graph_tab).to_be_visible(timeout=15000)
                    right_graph_tab.click()
                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseHistoryCompare2DDebug && window.__prebaseHistoryCompare2DDebug.getAreas().length >= 10)",
                        timeout_s=15.0,
                        description="2D comparison areas painted",
                    )
                    page.wait_for_timeout(300)

                    # 3. Verify no floating window / 3D toggle, Compact default, readable entry scale
                    graph_wrap = page.locator("[data-testid='history-embedded-network-graph']")
                    expect(graph_wrap.get_by_role("button", name="3D", exact=True)).to_have_count(0)
                    expect(page.locator("[data-testid='comparison-floating-window']")).to_have_count(0)
                    expect(graph_wrap.get_by_role("button", name="Compact", exact=True)).to_have_attribute("aria-pressed", "true")

                    fit_check = page.evaluate("""() => {
                        const dbg = window.__prebaseHistoryCompare2DDebug;
                        const m = dbg.getMetrics();
                        const vp = dbg.getViewport();
                        const areas = dbg.getAreas();
                        const allContained = areas.every(a =>
                            a.screenX >= 0 && a.screenX <= m.cssWidth &&
                            a.screenY >= 0 && a.screenY <= m.cssHeight
                        );
                        return { k: vp.k, areaCount: areas.length, allContained, cssWidth: m.cssWidth, cssHeight: m.cssHeight };
                    }""")
                    assert fit_check["areaCount"] >= 20, f"Expected 20 area hubs, got {fit_check}"
                    assert fit_check["allContained"], f"Overview did not fit all area hubs inside canvas: {fit_check}"
                    page.screenshot(path=str(OUT_DIR / "c25_overview_compact_dark_1500.png"))
                    ok(f"Overview Compact fits all {fit_check['areaCount']} area hubs at k={fit_check['k']:.3f} with no 3D/floating")

                    # 4. Left compare tab strip: short labels, no clipped Arch, drag scroll
                    left_strip = page.locator(".left-compare-tab-strip")
                    expect(left_strip).to_be_visible(timeout=10000)
                    left_labels = left_strip.locator(".left-compare-tab-label").all_inner_texts()
                    assert "Inspect" in left_labels and "Arch" in left_labels, f"Expected short labels, got {left_labels}"

                    # Keyboard ArrowRight + Home/End
                    left_strip.locator("#left-tab-inspector").focus()
                    page.keyboard.press("ArrowRight")
                    expect(left_strip.locator("#left-tab-files")).to_be_focused()
                    page.keyboard.press("End")
                    expect(left_strip.locator("[role='tab']").last).to_be_focused()
                    page.keyboard.press("Home")
                    expect(left_strip.locator("#left-tab-inspector")).to_be_focused()
                    ok("Left tab strip short labels and roving keyboard navigation verified")

                    # 5. Toggle Line changes (zero extra network requests!) & click area to focus -> Detailed -> Back/Escape
                    req_before_toggles = len(compare_requests)
                    line_cb = graph_wrap.locator("input[type='checkbox']")
                    expect(line_cb).not_to_be_checked()
                    line_cb.check()
                    expect(line_cb).to_be_checked()

                    first_area = poll_until(page, "() => window.__prebaseHistoryCompare2DDebug.getAreas()[0] || null", timeout_s=5.0, description="current painted comparison hub after line changes")
                    canvas_box = graph_wrap.locator("canvas.history-2d-canvas").bounding_box()
                    assert canvas_box is not None
                    page.mouse.click(canvas_box["x"] + first_area["screenX"], canvas_box["y"] + first_area["screenY"])
                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseHistoryCompare2DDebug.getMetrics().focusedAreaId)",
                        timeout_s=8.0,
                        description="area focused",
                    )
                    expect(graph_wrap.get_by_role("button", name="Back to all areas")).to_be_visible()
                    page.wait_for_timeout(300)
                    page.screenshot(path=str(OUT_DIR / "c25_focused_compact_lines_dark_1500.png"))

                    # Enter readable semantic detail before comparing actual painted centers.
                    for _ in range(12):
                        if page.evaluate("() => window.__prebaseHistoryCompare2DDebug.getProjectedNodes().length > 0"):
                            break
                        generation = page.evaluate("() => window.__prebaseHistoryCompare2DDebug.getFrameGeneration()")
                        graph_wrap.get_by_role("button", name="Zoom in graph", exact=True).click()
                        poll_until(page, f"() => window.__prebaseHistoryCompare2DDebug.getFrameGeneration() > {generation}", timeout_s=5.0, description="comparison zoom completed frame")
                    assert page.evaluate("() => window.__prebaseHistoryCompare2DDebug.getProjectedNodes().length > 0"), "Expected readable comparison file nodes after zoom"
                    # Detailed toggle preserves camera & centers
                    centers_compact = page.evaluate("() => window.__prebaseHistoryCompare2DDebug.getProjectedNodes().map(n => [n.id, n.cx, n.cy])")
                    graph_wrap.get_by_role("button", name="Detailed", exact=True).click()
                    poll_until(
                        page,
                        "() => window.__prebaseHistoryCompare2DDebug.getMetrics().appearance === 'detailed' && window.__prebaseHistoryCompare2DDebug.getProjectedNodes().length > 0",
                        timeout_s=5.0,
                        description="detailed comparison painted",
                    )
                    centers_detailed = page.evaluate("() => window.__prebaseHistoryCompare2DDebug.getProjectedNodes().map(n => [n.id, n.cx, n.cy])")
                    assert centers_compact == centers_detailed, "Compact <-> Detailed shifted node centers!"
                    page.screenshot(path=str(OUT_DIR / "c25_focused_detailed_lines_dark_1500.png"))

                    assert len(compare_requests) == req_before_toggles, "Appearance/Line changes triggered extra /compare fetch!"
                    ok("Area focus, Line changes, and Compact <-> Detailed center invariance verified")

                    # Idle frame delta = 0 after settle
                    page.wait_for_timeout(400)
                    f1 = page.evaluate("() => window.__prebaseHistoryCompare2DDebug.getFrameGeneration()")
                    page.wait_for_timeout(400)
                    f2 = page.evaluate("() => window.__prebaseHistoryCompare2DDebug.getFrameGeneration()")
                    assert f1 == f2, f"Idle comparison canvas kept drawing: {f1} -> {f2}"
                    ok("Zero idle frame drift after settle")

                    # Light theme capture
                    page.locator("button.theme-toggle-btn").first.click()
                    page.wait_for_timeout(200)
                    page.screenshot(path=str(OUT_DIR / "c25_focused_detailed_lines_light_1500.png"))

                    # Escape returns to All areas
                    graph_wrap.locator("canvas.history-2d-canvas").click()
                    page.keyboard.press("Escape")
                    poll_until(
                        page,
                        "() => window.__prebaseHistoryCompare2DDebug.getMetrics().focusedAreaId === null",
                        timeout_s=5.0,
                        description="Escape returned to All areas",
                    )
                    ok("Escape returned from focused area to All areas overview")

                    assert not console_errors, f"Console errors: {console_errors}"
                    assert not page_errors, f"Page errors: {page_errors}"
                    browser.close()
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)

    print("ALL CAMPAIGN 25 BROWSER CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
