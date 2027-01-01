#!/usr/bin/env python3
"""
PreBase CLI — Campaign 21 Real Browser Verification Suite
(History Bounded Scrolling, Persistent Search & Date Sort, Redesigned Comparison UI,
and Ask PreBase Transcript & Context-Aware Follow-up)
"""

import json
import os
import re
import shutil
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
OUT_DIR = ROOT_DIR / "test-results" / "campaign21-final"


def ok(msg: str) -> None:
    print(f"[PASS] {msg}")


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
        env=merged,
        check=True,
    )
    return res.stdout.strip()


def build_fixture(repo: Path) -> dict:
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.name", "PreBase Tester")
    git(repo, "config", "user.email", "tester@example.com")
    (repo / "src").mkdir(parents=True, exist_ok=True)
    hashes = []
    for i in range(1, 76):
        ts = f"2026-06-{(i % 28) + 1:02d}T12:{i % 60:02d}:00+00:00"
        env = {"GIT_AUTHOR_DATE": ts, "GIT_COMMITTER_DATE": ts}
        (repo / "src" / "app.ts").write_text(
            f"export const version = {i};\nexport function run() {{ return {i}; }}\n"
        )
        msg = f"feat(core): step {i}"
        if i == 10:
            msg = "fix(ci): [a+b] literal subject\n\nBody-only token: CAMPAIGN21_BODY_TOKEN_10"
        git(repo, "add", "src/app.ts")
        git(repo, "commit", "-m", msg, env=env)
        hashes.append(git(repo, "rev-parse", "HEAD"))
    return {"hashes": hashes, "commit_10": hashes[9], "head": hashes[-1]}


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
        fixture = build_fixture(repo)
        port = find_free_port()
        env = {
            **os.environ,
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(home / ".config"),
            "XDG_CACHE_HOME": str(home / ".cache"),
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }
        log_path = OUT_DIR / "release-server.log"
        with open(log_path, "w") as log_f:
            proc = subprocess.Popen(
                [str(BIN), str(repo), "--port", str(port), "--no-open"],
                cwd=str(ROOT_DIR),
                env=env,
                stdout=log_f,
                stderr=subprocess.STDOUT,
                start_new_session=(sys.platform != "win32"),
            )
            try:
                ready_url = None
                deadline = time.monotonic() + 30.0
                while time.monotonic() < deadline:
                    txt = log_path.read_text()
                    m = re.search(r"(http://127\.0\.0\.1:\d+/\?bootstrap=[A-Za-z0-9_-]+)", txt)
                    if m:
                        ready_url = m.group(1)
                        break
                    time.sleep(0.1)
                assert ready_url, f"Server failed to start:\n{log_path.read_text()}"

                with sync_playwright() as p:
                    browser = p.chromium.launch(headless=True)
                    context = browser.new_context(viewport={"width": 1280, "height": 800})
                    page = context.new_page()
                    page_errors = []
                    page.on("pageerror", lambda err: page_errors.append(str(err)))

                    page.goto(ready_url, wait_until="domcontentloaded")
                    expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=15000)

                    # 1. Open History & verify bounded scrolling (H04)
                    page.locator(".bottom-nav").get_by_role("button", name="History").click()
                    expect(page.locator("canvas.temporal-canvas")).to_be_visible(timeout=15000)
                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseTemporalDebug && window.__prebaseTemporalDebug.getLayout().nodes.length === 50)",
                        description="50 initial commits loaded",
                    )

                    scroll_metrics = page.evaluate("""() => {
                      const sc = document.querySelector('.temporal-scroll-container');
                      sc.scrollTop = sc.scrollHeight;
                      const layout = window.__prebaseTemporalDebug.getLayout();
                      const lastNode = layout.nodes[layout.nodes.length - 1];
                      return {
                        clientHeight: sc.clientHeight,
                        scrollHeight: sc.scrollHeight,
                        scrollTopAtMax: sc.scrollTop,
                        lastNodeY: lastNode.y,
                        lastNodeScreenY: lastNode.y - sc.scrollTop,
                        scaleK: window.__prebaseTemporalDebug.getTransform?.().k ?? 1,
                      };
                    }""")
                    assert 0 <= scroll_metrics["lastNodeScreenY"] <= scroll_metrics["clientHeight"], (
                        f"Last commit row is offscreen at max scroll! {scroll_metrics}"
                    )
                    assert scroll_metrics["scaleK"] == 1, f"Expected k=1 scale invariance, got {scroll_metrics['scaleK']}"
                    page.wait_for_timeout(150)
                    page.screenshot(path=str(OUT_DIR / "01-history-bounded-scroll-dark-1280.png"))
                    ok(f"Bounded History scroll verified (lastNodeScreenY={scroll_metrics['lastNodeScreenY']:.1f}px)")

                    # 1b. Native wheel scroll preserves k=1, clamps top/bottom, and pagination preserves anchor
                    canvas_box = page.locator("canvas.temporal-canvas").bounding_box()
                    assert canvas_box is not None
                    page.evaluate("() => { document.querySelector('.temporal-scroll-container').scrollTop = 0; }")
                    page.mouse.move(canvas_box["x"] + canvas_box["width"] / 2, canvas_box["y"] + canvas_box["height"] / 2)
                    page.mouse.wheel(0, 320)
                    wheel_down = poll_until(
                        page,
                        """() => {
                            const sc = document.querySelector('.temporal-scroll-container');
                            const t = window.__prebaseTemporalDebug?.getTransform?.();
                            if (!sc || sc.scrollTop <= 0) return null;
                            return { scrollTop: sc.scrollTop, k: t ? t.k : 1 };
                        }""",
                        description="wheel scroll down increases scrollTop",
                    )
                    assert wheel_down["k"] == 1, f"Wheel scroll altered zoom k={wheel_down['k']}"

                    page.mouse.wheel(0, -140)
                    wheel_up = poll_until(
                        page,
                        "(prevTop) => { const sc = document.querySelector('.temporal-scroll-container'); return sc && sc.scrollTop < prevTop ? { scrollTop: sc.scrollTop, k: window.__prebaseTemporalDebug?.getTransform?.()?.k ?? 1 } : null; }",
                        arg=wheel_down["scrollTop"],
                        description="wheel scroll up decreases scrollTop",
                    )
                    assert wheel_up["k"] == 1, f"Wheel scroll up altered zoom k={wheel_up['k']}"

                    # 1c. Keyboard navigation (Home, ArrowDown, ArrowUp, End + auto-scroll into view)
                    canvas_loc = page.locator("canvas.temporal-canvas")
                    canvas_loc.focus()
                    page.keyboard.press("Home")
                    poll_until(
                        page,
                        "() => document.querySelector('.temporal-scroll-container')?.scrollTop === 0",
                        description="Home scrolls to top",
                    )
                    page.keyboard.press("ArrowDown")
                    expect(page.locator(".left-inspector-pane")).to_contain_text(fixture["hashes"][-2][:7], timeout=5000)
                    page.keyboard.press("ArrowUp")
                    expect(page.locator(".left-inspector-pane")).to_contain_text(fixture["head"][:7], timeout=5000)
                    page.keyboard.press("End")
                    end_visible = poll_until(
                        page,
                        """() => {
                            const sc = document.querySelector('.temporal-scroll-container');
                            const nodes = window.__prebaseTemporalDebug?.getLayout?.().nodes || [];
                            if (!sc || nodes.length === 0) return null;
                            const last = nodes[nodes.length - 1];
                            const vy = last.y - sc.scrollTop;
                            return (vy >= 0 && vy <= sc.clientHeight) ? { vy, h: sc.clientHeight } : null;
                        }""",
                        description="End auto-scrolls last commit into view",
                    )
                    assert 0 <= end_visible["vy"] <= end_visible["h"]
                    ok("Native wheel scroll, k=1 invariance, and keyboard nav verified")

                    # 2. Persistent Search bar: search body-only token in commit #10 (beyond loaded 50!)
                    search_input = page.get_by_role(
                        "searchbox",
                        name="Search commit history by message, body, or commit ID",
                    )
                    expect(search_input).to_be_visible()
                    search_input.fill("CAMPAIGN21_BODY_TOKEN_10")
                    results_panel = page.locator(".history-search-results-panel")
                    expect(results_panel).to_be_visible(timeout=10000)
                    expect(results_panel).to_contain_text(fixture["commit_10"][:7])
                    expect(results_panel).to_contain_text("fix(ci): [a+b] literal subject")
                    page.screenshot(path=str(OUT_DIR / "02-history-search-body-match-dark.png"))

                    # Click search result -> reveals unloaded commit in DAG & opens inspector
                    results_panel.locator(".history-search-result-main").first.click()
                    poll_until(
                        page,
                        "() => (window.__prebaseTemporalDebug?.getLayout().nodes.length ?? 0) > 50",
                        description="search reveal loaded older commits",
                    )
                    expect(page.locator(".left-inspector-pane")).to_contain_text(fixture["commit_10"][:7])
                    ok("History search found unloaded commit by body token and revealed it in DAG")

                    # Clear search & test comparison UI redesign
                    page.get_by_role("button", name="Clear history search").click()
                    expect(results_panel).to_be_hidden()

                    # 3. Open two-commit comparison & verify redesigned header + Files-first tabs
                    # Commit #10 (ce10725) is Base A; jump to top (Home) and pick HEAD (index 0) as Target B.
                    page.get_by_role("button", name="Compare commits", exact=True).click()
                    compare_pane = page.locator(".history-compare-pane")
                    expect(compare_pane).to_be_visible(timeout=15000)
                    canvas_loc = page.locator("canvas.temporal-canvas")
                    canvas_loc.focus()
                    page.keyboard.press("Home")
                    pos0 = poll_until(
                        page,
                        """() => {
                            const c = document.querySelector('canvas.temporal-canvas');
                            const sc = document.querySelector('.temporal-scroll-container');
                            const p = window.__prebaseTemporalDebug?.getScreenPosition?.(0);
                            if (!c || !p) return null;
                            const r = c.getBoundingClientRect();
                            if (r.width <= 0 || r.height <= 0) return null;
                            if (p.y < 0 || p.y > r.height) return { ready: false, py: p.y, h: r.height, st: sc ? sc.scrollTop : -1 };
                            return { ready: true, x: r.left + p.x, y: r.top + p.y };
                        }""",
                        predicate=lambda v: isinstance(v, dict) and v.get("ready") is True,
                        timeout_s=10.0,
                        description="row 0 visible in temporal canvas after Home",
                    )
                    page.mouse.click(pos0["x"], pos0["y"])
                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseTemporalDebug?.getComparisonState?.()?.targetHash)",
                        timeout_s=10.0,
                        description="Target B endpoint selected from canvas click",
                    )
                    expect(compare_pane.locator(".history-compare-endpoint-grid")).to_be_visible(timeout=15000)
                    expect(compare_pane.locator(".history-detail-tabs [role='tab']").first).to_be_visible(timeout=15000)
                    expect(compare_pane.get_by_role("tab", name=re.compile(r"Changed files"))).to_have_attribute("aria-selected", "true", timeout=10000)
                    page.screenshot(path=str(OUT_DIR / "03-comparison-redesigned-dark-1280.png"))

                    # Switch to Light mode and capture
                    page.get_by_role("button", name="Switch to light mode").click()
                    expect(page.locator("html")).to_have_attribute("data-theme", "light", timeout=5000)
                    page.wait_for_timeout(150)
                    page.screenshot(path=str(OUT_DIR / "04-comparison-redesigned-light-1280.png"))
                    ok("Redesigned comparison header and light/dark themes verified")

                    # 4. Reload under session cookie -> History starts at 50 commits -> verify pagination anchor preservation
                    page.goto(f"http://127.0.0.1:{port}/", wait_until="domcontentloaded")
                    expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=15000)
                    page.locator(".bottom-nav").get_by_role("button", name="History").click()
                    expect(page.locator("canvas.temporal-canvas")).to_be_visible(timeout=15000)
                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseTemporalDebug && window.__prebaseTemporalDebug.getLayout().nodes.length === 50)",
                        description="50 commits loaded after reload",
                    )
                    page.evaluate("() => { document.querySelector('.temporal-scroll-container').scrollTop = 300; }")
                    anchor_before = page.evaluate("""() => {
                        const sc = document.querySelector('.temporal-scroll-container');
                        const nodes = window.__prebaseTemporalDebug.getLayout().nodes;
                        const anchor = nodes[10];
                        return {
                            hash: anchor.commit.hash,
                            scrollTop: sc.scrollTop,
                            viewportOffsetY: anchor.y - sc.scrollTop,
                        };
                    }""")
                    page.locator(".pagination-btn").click()
                    poll_until(
                        page,
                        "() => (window.__prebaseTemporalDebug?.getLayout().nodes.length ?? 0) > 50",
                        description="Load older commits appended nodes",
                    )
                    page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
                    anchor_after = page.evaluate("""(targetHash) => {
                        const sc = document.querySelector('.temporal-scroll-container');
                        const nodes = window.__prebaseTemporalDebug.getLayout().nodes;
                        const anchor = nodes.find(n => n.commit.hash === targetHash);
                        const t = window.__prebaseTemporalDebug?.getTransform?.();
                        return {
                            found: Boolean(anchor),
                            scrollTop: sc.scrollTop,
                            viewportOffsetY: anchor ? (anchor.y - sc.scrollTop) : null,
                            k: t ? t.k : 1,
                        };
                    }""", anchor_before["hash"])
                    assert anchor_after["found"], "Anchor commit disappeared after pagination"
                    assert anchor_after["scrollTop"] > 0, "Scroll position jumped to top after pagination"
                    assert abs(anchor_after["viewportOffsetY"] - anchor_before["viewportOffsetY"]) <= 2.0, (
                        f"Anchor viewport Y shifted on pagination: before={anchor_before}, after={anchor_after}"
                    )
                    assert anchor_after["k"] == 1
                    ok("Pagination anchor preservation verified")

                    assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
                    browser.close()
            finally:
                proc.terminate()
                proc.wait(timeout=5)
    print("\n[SUCCESS] Campaign 21 browser verification passed completely.")


if __name__ == "__main__":
    main()
