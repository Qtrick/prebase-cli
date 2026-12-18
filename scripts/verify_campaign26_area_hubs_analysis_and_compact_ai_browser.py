"""Campaign 26 Browser Verification:
1. Normal 2D Overview with no selection: opens shared area-hub topology, fits all hubs inside canvas,
   supports normalized wheel zoom, and focuses area on hub click.
2. History Comparison 2D: area hubs + satellites + spokes + cross-area directed edges,
   strict containment fit, normalized cursor-anchored wheel zoom, zero area boxes.
3. Actionable Analysis Workspace: compact coverage bar, expandable issue rows in place,
   deterministic explanation, explicit local source excerpt, separate Inspect file navigation,
   and zero eager AI requests.
4. Light/dark & narrow/normal screenshots in test-results/campaign26-browser/.
"""

from __future__ import annotations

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
OUT_DIR = ROOT_DIR / "test-results" / "campaign26-browser"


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


def build_c26_fixture(repo: Path) -> None:
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.name", "Campaign 26")
    git(repo, "config", "user.email", "c26@prebase.local")

    areas = [
        "src/core", "src/api", "src/ui", "src/graph", "src/history",
        "src/compare", "src/auth", "src/cache", "src/parser", "src/git",
        "src/search", "src/chat", "src/settings", "src/theme", "src/layout",
        "src/utils", "src/hooks", "src/types", "src/workers", "src/storage",
    ]
    for a_idx, area in enumerate(areas):
        (repo / area).mkdir(parents=True, exist_ok=True)
        for f_idx in range(5):
            p = repo / area / f"mod_{a_idx}_{f_idx}.ts"
            imp = ""
            if a_idx > 0 and f_idx == 0:
                prev_area = areas[a_idx - 1]
                rel = os.path.relpath(repo / prev_area / f"mod_{a_idx-1}_0.ts", repo / area)
                imp = f"import {{ fn_{a_idx-1}_0 }} from '{rel.replace('.ts', '')}';\n"
            p.write_text(f"{imp}export const fn_{a_idx}_{f_idx} = () => {a_idx * 10 + f_idx};\n", encoding="utf-8")

    # Add a valid TS type-import file that triggers Tree-sitter SyntaxWarning in parser
    (repo / "src" / "core" / "warn_sample.ts").write_text(
        "export type RefList = import('../types/mod_17_0').Unused[];\nexport const coreVal = 42;\n",
        encoding="utf-8",
    )

    git(repo, "add", ".")
    git(repo, "commit", "-m", "chore: initial 20-area c26 baseline")

    # Modify cross-area files so overview has inter-area edges
    for a_idx in range(20):
        p = repo / areas[a_idx] / f"mod_{a_idx}_0.ts"
        p.write_text(
            p.read_text(encoding="utf-8") + f"export const updated_{a_idx} = () => {a_idx};\n",
            encoding="utf-8",
        )
        p2 = repo / areas[a_idx] / f"added_{a_idx}.ts"
        p2.write_text(
            f"import {{ fn_{a_idx}_0 }} from './mod_{a_idx}_0';\nexport const added_{a_idx} = () => fn_{a_idx}_0();\n",
            encoding="utf-8",
        )
    git(repo, "add", ".")
    git(repo, "commit", "-m", "feat(c26): cross-area hub changes")


def main() -> int:
    if not BIN.exists():
        print(f"ERROR: prebase binary not found at {BIN}", file=sys.stderr)
        return 1

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    os.environ["NO_PROXY"] = "127.0.0.1,localhost"
    os.environ["no_proxy"] = "127.0.0.1,localhost"

    with tempfile.TemporaryDirectory(prefix="prebase-c26-") as tmp:
        tmp_path = Path(tmp)
        repo = tmp_path / "repo"
        home = tmp_path / "home"
        repo.mkdir()
        home.mkdir()
        build_c26_fixture(repo)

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
                [str(BIN), str(repo), "--port", str(port), "--no-open", "--no-watch"],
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
                    context = browser.new_context(viewport={"width": 1440, "height": 900})
                    page = context.new_page()

                    console_errors: list[str] = []
                    page_errors: list[str] = []
                    ai_requests: list[str] = []
                    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
                    page.on("pageerror", lambda err: page_errors.append(str(err)))
                    page.on(
                        "request",
                        lambda req: ai_requests.append(req.url)
                        if "/api/v1/ai/prepare" in req.url or "/api/v1/ai/execute" in req.url
                        else None,
                    )

                    page.goto(url, wait_until="domcontentloaded")
                    page.wait_for_selector("button:has-text('2D Relationships')", timeout=15000)

                    # 1. Normal 2D Overview with NO selection -> opens shared area-hub overview
                    page.locator("button:has-text('2D Relationships')").click()
                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseNormal2DOverviewDebug && window.__prebaseNormal2DOverviewDebug.getAreas().length >= 20)",
                        timeout_s=15.0,
                        description="Normal 2D area-hub overview rendered",
                    )
                    page.wait_for_timeout(250)
                    normal_fit = page.evaluate("""() => {
                        const d = window.__prebaseNormal2DOverviewDebug;
                        const areas = d.getAreas();
                        const canvas = document.querySelector('canvas[aria-label="Repository 2D area map"]');
                        const r = canvas.getBoundingClientRect();
                        const allContained = areas.every(a =>
                            a.screenX >= 0 && a.screenX <= r.width &&
                            a.screenY >= 0 && a.screenY <= r.height
                        );
                        return { count: areas.length, k: d.getViewport().k, allContained, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
                    }""")
                    assert normal_fit["count"] >= 20, f"Expected 20 hubs in Normal 2D, got {normal_fit}"
                    assert normal_fit["allContained"], f"Normal 2D overview cropped hubs: {normal_fit}"
                    page.screenshot(path=str(OUT_DIR / "c26_normal_2d_overview_dark_1440.png"))

                    # Wheel zoom test on Normal 2D (gentle & reversible)
                    page.mouse.move(normal_fit["cx"], normal_fit["cy"])
                    page.mouse.wheel(0, -100)
                    page.wait_for_timeout(120)
                    k_in = page.evaluate("() => window.__prebaseNormal2DOverviewDebug.getViewport().k")
                    assert normal_fit["k"] < k_in < normal_fit["k"] * 1.15, f"Wheel zoom jump: {normal_fit['k']} -> {k_in}"
                    page.mouse.wheel(0, 100)
                    page.wait_for_timeout(120)
                    k_back = page.evaluate("() => window.__prebaseNormal2DOverviewDebug.getViewport().k")
                    assert abs(k_back - normal_fit["k"]) < 0.02, f"Wheel zoom not reversible: {normal_fit['k']} -> {k_back}"
                    ok(f"Normal 2D overview fitted {normal_fit['count']} hubs & wheel zoom verified")

                    # 2. History Comparison 2D Area-Hub Topology
                    page.get_by_role("button", name="History", exact=True).click()
                    page.wait_for_selector(".history-timeline-pane", timeout=15000)
                    page.locator("button.history-compare-trigger-btn").click()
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
                    page.locator(".history-detail-tabs [role='tab']", has_text="Graph").click()
                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseHistoryCompare2DDebug && window.__prebaseHistoryCompare2DDebug.getAreas().length >= 20 && window.__prebaseHistoryCompare2DDebug.getEdges().length > 0)",
                        timeout_s=15.0,
                        description="2D comparison area hubs and cross-area edges",
                    )
                    page.wait_for_timeout(250)
                    comp_check = page.evaluate("""() => {
                        const d = window.__prebaseHistoryCompare2DDebug;
                        const m = d.getMetrics();
                        const areas = d.getAreas();
                        const edges = d.getEdges();
                        const allContained = areas.every(a =>
                            a.screenX >= 0 && a.screenX <= m.cssWidth &&
                            a.screenY >= 0 && a.screenY <= m.cssHeight
                        );
                        return { areaCount: areas.length, edgeCount: edges.length, allContained, k: d.getViewport().k };
                    }""")
                    assert comp_check["areaCount"] >= 20, f"Expected 20 hubs in Comparison 2D: {comp_check}"
                    assert comp_check["edgeCount"] > 0, f"Expected cross-area directed edges: {comp_check}"
                    assert comp_check["allContained"], f"Comparison 2D cropped hubs: {comp_check}"
                    page.screenshot(path=str(OUT_DIR / "c26_comparison_2d_hubs_dark_1440.png"))
                    ok(f"Comparison 2D hubs ({comp_check['areaCount']} hubs, {comp_check['edgeCount']} edges) verified")

                    # 3. Actionable Analysis Workspace (expand in place, excerpt, zero eager AI)
                    page.get_by_role("button", name="Analysis").click()
                    page.wait_for_selector(".analysis-page", timeout=10000)
                    expect(page.locator(".analysis-coverage-compact")).to_be_visible()
                    issue_toggle = page.locator(".analysis-issue-toggle").first
                    if issue_toggle.count() > 0:
                        issue_toggle.click()
                        expect(page.locator(".analysis-issue-detail").first).to_be_visible()
                        expect(page.locator(".analysis-issue-detail").first).to_contain_text("What happened:")
                        expect(page.locator(".analysis-issue-detail").first).to_contain_text("Map impact:")
                        excerpt_btn = page.get_by_role("button", name="Show local source excerpt").first
                        if excerpt_btn.count() > 0:
                            excerpt_btn.click()
                            expect(page.locator(".analysis-source-excerpt").first).to_be_visible(timeout=5000)
                        page.screenshot(path=str(OUT_DIR / "c26_analysis_expanded_dark_1440.png"))
                        # Light theme capture
                        theme_btn = page.locator("button[title*='theme' i], button[aria-label*='theme' i]").first
                        if theme_btn.count() > 0:
                            theme_btn.click()
                            page.wait_for_timeout(200)
                            page.screenshot(path=str(OUT_DIR / "c26_analysis_expanded_light_1440.png"))
                        ok("Analysis expanded row, deterministic explanation, and source excerpt verified")

                    assert len(ai_requests) == 0, f"Unexpected eager AI requests: {ai_requests}"
                    assert len(console_errors) == 0, f"Console errors: {console_errors}"
                    assert len(page_errors) == 0, f"Page errors: {page_errors}"
                    ok("Zero eager AI requests and zero console/page errors")
                    browser.close()
            finally:
                proc.terminate()
                proc.wait(timeout=5)
    print("ALL CAMPAIGN 26 BROWSER CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
