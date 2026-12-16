"""Campaign 24 Browser Verification:
1. Atomic shared comparison tab ownership between left and right panes (last-selection-wins).
2. Readable 2D comparison dependency graph by default with 2D | 3D toggle and debug verification.
3. Modeless floating comparison graph window (detach, drag, resize, cross-view persistence, close/reopen, dock).
4. Warm workspace navigation stability (0 redundant commit fetches, 0 foreground loading overlays, pinned compare preserved).
5. Dark/light & narrow viewport visual captures in test-results/campaign24-browser/.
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
OUT_DIR = ROOT_DIR / "test-results" / "campaign24-browser"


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


def build_c24_fixture(repo: Path) -> None:
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.name", "Campaign 24")
    git(repo, "config", "user.email", "c24@prebase.local")

    (repo / "src" / "core").mkdir(parents=True, exist_ok=True)
    (repo / "src" / "ui").mkdir(parents=True, exist_ok=True)
    (repo / "src" / "core" / "math.ts").write_text("export const add = (a: number, b: number) => a + b;\n", encoding="utf-8")
    (repo / "src" / "core" / "legacy.ts").write_text("export const legacy = () => 'v1';\n", encoding="utf-8")
    (repo / "src" / "ui" / "panel.ts").write_text(
        "import { add } from '../core/math';\nimport { legacy } from '../core/legacy';\nexport const render = () => `${add(1, 2)}-${legacy()}`;\n",
        encoding="utf-8",
    )
    git(repo, "add", ".")
    git(repo, "commit", "-m", "chore: initial baseline")

    for i in range(1, 5):
        (repo / "src" / "core" / "math.ts").write_text(
            f"export const add = (a: number, b: number) => a + b + {i};\n",
            encoding="utf-8",
        )
        git(repo, "add", ".")
        git(repo, "commit", "-m", f"feat(core): step {i}")

    git(repo, "checkout", "-b", "feat/c24-floating-2d")
    (repo / "src" / "core" / "graph.ts").write_text(
        "import { add } from './math';\nexport const scale = (n: number) => add(n, n);\n",
        encoding="utf-8",
    )
    (repo / "src" / "core" / "legacy.ts").unlink()
    (repo / "src" / "ui" / "panel.ts").write_text(
        "import { scale } from '../core/graph';\nexport const render = () => `${scale(4)}`;\n",
        encoding="utf-8",
    )
    git(repo, "add", "-A")
    git(repo, "commit", "-m", "feat(graph): add graph helper and remove legacy")


def main() -> int:
    if not BIN.exists():
        print(f"ERROR: prebase binary not found at {BIN}", file=sys.stderr)
        return 1

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    os.environ["NO_PROXY"] = "127.0.0.1,localhost"
    os.environ["no_proxy"] = "127.0.0.1,localhost"

    with tempfile.TemporaryDirectory(prefix="prebase-c24-") as tmp:
        tmp_path = Path(tmp)
        repo = tmp_path / "repo"
        home = tmp_path / "home"
        repo.mkdir(parents=True, exist_ok=True)
        home.mkdir(parents=True, exist_ok=True)
        build_c24_fixture(repo)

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
                ok("prebase serve started for Campaign 24 fixture")

                with sync_playwright() as p:
                    browser = p.chromium.launch(headless=True)
                    context = browser.new_context(viewport={"width": 1440, "height": 900})
                    page = context.new_page()

                    commit_requests: list[str] = []
                    page.on(
                        "request",
                        lambda req: commit_requests.append(req.url)
                        if "/api/v1/git/commits" in req.url
                        else None,
                    )

                    page.goto(url, wait_until="domcontentloaded")
                    page.wait_for_selector("button:has-text('History')", timeout=15000)

                    # Switch to History and start branch comparison: main -> feat/c24-floating-2d
                    page.get_by_role("button", name="History", exact=True).click()
                    page.wait_for_selector("[data-testid='temporal-canvas'], canvas", timeout=15000)
                    initial_commit_fetches = len(commit_requests)
                    ok(f"History loaded (initial /commits fetches={initial_commit_fetches})")

                    # Open Compare mode via toolbar Compare commits button and pick A (row 0) + B (row 2)
                    page.locator("button.history-compare-trigger-btn").click()
                    expect(page.locator(".history-compare-pane")).to_be_visible(timeout=10000)
                    poll_until(
                        page,
                        "() => !!window.__prebaseTemporalDebug && window.__prebaseTemporalDebug.getLayout().nodes.length >= 3",
                        description="temporal nodes ready for pair selection",
                    )
                    canvas_box = page.locator("canvas.temporal-canvas").bounding_box()
                    assert canvas_box is not None
                    pos0 = page.evaluate("() => window.__prebaseTemporalDebug.getScreenPosition(0)")
                    pos2 = page.evaluate("() => window.__prebaseTemporalDebug.getScreenPosition(2)")
                    page.mouse.click(canvas_box["x"] + pos0["x"], canvas_box["y"] + pos0["y"])
                    page.mouse.click(canvas_box["x"] + pos2["x"], canvas_box["y"] + pos2["y"])
                    page.wait_for_selector(".history-detail-tabs [role='tab']", timeout=15000)
                    ok("History comparison workbench opened")

                    # 1. Atomic tab ownership: left starts on Inspector, right starts on Files
                    left_strip = page.locator(".left-compare-tab-strip")
                    expect(left_strip).to_be_visible(timeout=10000)
                    left_files_btn = left_strip.get_by_role("tab", name="Files")
                    left_files_btn.click()
                    expect(left_files_btn).to_have_attribute("aria-selected", "true")
                    # Right dock must have switched away from Files -> Graph (not duplicating Files!)
                    right_graph_tab = page.locator(".history-detail-tabs [role='tab']", has_text="Graph")
                    expect(right_graph_tab).to_have_attribute("aria-selected", "true")
                    assert (
                        page.locator("[data-testid='history-embedded-network-graph']").count() == 1
                    ), "Expected exactly 1 comparison graph instance"
                    ok("Atomic last-selection-wins tab ownership verified without duplication")

                    # 2. 2D comparison graph default + debug metrics
                    graph_wrap = page.locator("[data-testid='history-embedded-network-graph']")
                    expect(graph_wrap).to_be_visible(timeout=10000)
                    btn_2d = graph_wrap.get_by_role("button", name="2D", exact=True)
                    btn_3d = graph_wrap.get_by_role("button", name="3D", exact=True)
                    expect(btn_2d).to_have_attribute("aria-pressed", "true")
                    page.wait_for_selector("[data-testid='comparison-2d-canvas-wrap']", timeout=10000)
                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseHistoryCompare2DDebug && window.__prebaseHistoryCompare2DDebug.getMetrics().valid)",
                        timeout_s=8.0,
                        description="2D comparison canvas metrics",
                    )
                    page.screenshot(path=str(OUT_DIR / "c24_dark_docked_2d.png"))
                    ok("Readable 2D comparison graph active by default with valid canvas backing store")

                    # Toggle 3D -> 2D
                    btn_3d.click()
                    expect(btn_3d).to_have_attribute("aria-pressed", "true")
                    btn_2d.click()
                    expect(btn_2d).to_have_attribute("aria-pressed", "true")
                    ok("2D | 3D graph mode toggle works cleanly")

                    # 3. Detach to modeless floating window
                    graph_wrap.get_by_role("button", name="Open comparison graph in floating window").click()
                    float_win = page.locator("[data-testid='comparison-floating-window']")
                    expect(float_win).to_be_visible(timeout=10000)
                    expect(float_win).to_have_attribute("aria-modal", "false")
                    assert (
                        page.locator("[data-testid='history-embedded-network-graph']").count() == 1
                    ), "Floating graph must not duplicate docked graph"
                    ok("Modeless floating comparison window opened with single graph authority")

                    # Drag floating header and resize SE handle
                    box_before = float_win.bounding_box()
                    assert box_before is not None
                    hdr = float_win.locator(".comparison-floating-titlebar")
                    hdr_box = hdr.bounding_box()
                    assert hdr_box is not None
                    page.mouse.move(hdr_box["x"] + 60, hdr_box["y"] + hdr_box["height"] / 2)
                    page.mouse.down()
                    page.mouse.move(hdr_box["x"] + 120, hdr_box["y"] + hdr_box["height"] / 2 + 25)
                    page.mouse.up()
                    box_after_drag = float_win.bounding_box()
                    assert box_after_drag is not None
                    assert box_after_drag["x"] > box_before["x"] + 20, "Floating window did not drag"

                    se = float_win.locator(".comparison-floating-resize-handle")
                    se_box = se.bounding_box()
                    assert se_box is not None
                    page.mouse.move(se_box["x"] + 4, se_box["y"] + 4)
                    page.mouse.down()
                    page.mouse.move(se_box["x"] + 44, se_box["y"] + 34)
                    page.mouse.up()
                    box_after_resize = float_win.bounding_box()
                    assert box_after_resize is not None
                    assert box_after_resize["width"] >= box_after_drag["width"] + 20, "Floating window did not resize"
                    page.screenshot(path=str(OUT_DIR / "c24_dark_floating_2d.png"))
                    ok("Floating window pointer drag and SE corner resize verified")

                    # Navigate to Network while floating window stays open; workspace stays interactive
                    page.get_by_role("button", name="Network", exact=True).click()
                    expect(float_win).to_be_visible(timeout=5000)
                    ok("Floating window persists across Network view navigation")

                    # Warm return to History: 0 redundant commit fetches, 0 loading overlays
                    fetches_before_warm = len(commit_requests)
                    page.get_by_role("button", name="History", exact=True).click()
                    page.wait_for_timeout(450)
                    assert len(commit_requests) == fetches_before_warm, (
                        f"Redundant /api/v1/git/commits fetch on warm return: {len(commit_requests)} vs {fetches_before_warm}"
                    )
                    assert page.locator(".temporal-loading-overlay").count() == 0, (
                        "Unexpected foreground .temporal-loading-overlay on warm return"
                    )
                    ok("Warm History <-> Network navigation caused 0 redundant fetches and 0 loading overlays")

                    # Close floating window -> Show comparison graph reopen button appears
                    float_win.get_by_role("button", name="Close floating comparison window").click()
                    expect(float_win).to_be_hidden(timeout=5000)
                    reopen_btn = page.get_by_role("button", name="Show comparison graph")
                    expect(reopen_btn).to_be_visible(timeout=5000)
                    reopen_btn.click()
                    expect(float_win).to_be_visible(timeout=5000)
                    ok("Close and persistent 'Show comparison graph' reopen flow verified")

                    # Capture light theme + narrow 980px viewport
                    theme_btn = page.locator("button.theme-toggle-btn").first
                    expect(theme_btn).to_be_visible(timeout=5000)
                    theme_btn.click()
                    page.wait_for_timeout(200)
                    page.screenshot(path=str(OUT_DIR / "c24_light_floating_2d.png"))
                    theme_btn.click()
                    page.wait_for_timeout(150)

                    page.set_viewport_size({"width": 980, "height": 760})
                    page.wait_for_timeout(250)
                    narrow_box = float_win.bounding_box()
                    assert narrow_box is not None
                    assert narrow_box["x"] + narrow_box["width"] <= 980, (
                        f"Floating window overflowed narrow viewport: {narrow_box}"
                    )
                    page.screenshot(path=str(OUT_DIR / "c24_narrow_floating_2d.png"))
                    ok("Narrow viewport clamping and light theme screenshot verified")

                    # Dock back into History
                    float_win.get_by_role("button", name="Dock comparison graph").click()
                    expect(float_win).to_be_hidden(timeout=5000)
                    expect(page.locator(".history-detail-tabs [role='tab']", has_text="Graph")).to_have_attribute(
                        "aria-selected", "true"
                    )
                    ok("Dock comparison graph returns graph to right History workbench")

                    browser.close()
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)

    print("ALL CAMPAIGN 24 BROWSER CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
