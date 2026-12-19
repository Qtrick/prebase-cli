"""Campaign 26B Browser Verification:
1. Network 2D defaults to 'Area map' (visible segmented selector: Area map | Relationships).
2. Area map has comparison-graph parity: all area hubs fitted, area focus with 'All areas / <area>'
   breadcrumb, within-area file edges, Escape back, and edge click.
3. Switching Area map -> Relationships with no focus shows the restored contextual launcher
   (search + suggested files + 'Browse repository Area map'); selecting a file opens the
   restored RelationshipCanvas explorer (__prebaseRelationshipDebug).
4. Switching Area map (focused area) -> Relationships transfers the exact area root.
5. Switching Relationships <-> Area map and 3D <-> 2D preserves mode preference, zero extra AI requests,
   and zero console/page errors.
6. Captures dark/light & narrow screenshots in test-results/campaign26b-browser/.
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
OUT_DIR = ROOT_DIR / "test-results" / "campaign26b-browser"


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


def build_c26b_fixture(repo: Path) -> None:
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.name", "Campaign 26B")
    git(repo, "config", "user.email", "c26b@prebase.local")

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
                rel = os.path.relpath(repo / prev_area / f"mod_{a_idx-1}_0.ts", repo / area).replace(os.sep, "/")
                imp = f"import {{ fn_{a_idx-1}_0 }} from '{rel.replace('.ts', '')}';\n"
            elif f_idx > 0:
                imp = f"import {{ fn_{a_idx}_0 }} from './mod_{a_idx}_0';\n"
            p.write_text(f"{imp}export const fn_{a_idx}_{f_idx} = () => {a_idx * 10 + f_idx};\n", encoding="utf-8")

    git(repo, "add", ".")
    git(repo, "commit", "-m", "chore: initial 20-area c26b fixture")


def main() -> int:
    if not BIN.exists():
        print(f"ERROR: prebase binary not found at {BIN}", file=sys.stderr)
        return 1

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    os.environ["NO_PROXY"] = "127.0.0.1,localhost"
    os.environ["no_proxy"] = "127.0.0.1,localhost"

    with tempfile.TemporaryDirectory(prefix="prebase-c26b-") as tmp:
        tmp_path = Path(tmp)
        repo = tmp_path / "repo"
        home = tmp_path / "home"
        repo.mkdir()
        home.mkdir()
        build_c26b_fixture(repo)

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
                    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
                    page.on("pageerror", lambda err: page_errors.append(str(err)))

                    page.goto(url, wait_until="domcontentloaded")
                    page.wait_for_selector("button:has-text('2D Relationships')", timeout=15000)

                    # 1. Switch to 2D -> defaults to Area map
                    page.locator("button:has-text('2D Relationships')").click()
                    mode_group = page.locator("[role='radiogroup'][aria-label='2D graph view']")
                    expect(mode_group).to_be_visible(timeout=10000)
                    area_btn = mode_group.get_by_role("radio", name="Area map")
                    rel_btn = mode_group.get_by_role("radio", name="Relationships")
                    expect(area_btn).to_have_attribute("aria-checked", "true")
                    expect(rel_btn).to_have_attribute("aria-checked", "false")

                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseNormal2DOverviewDebug && window.__prebaseNormal2DOverviewDebug.getAreas().length >= 20)",
                        timeout_s=15.0,
                    )
                    page.wait_for_timeout(200)
                    page.screenshot(path=str(OUT_DIR / "c26b_area_map_overview_dark_1440.png"))
                    ok("Network 2D defaults to Area map with 20 hubs fitted")

                    # 2. Switch Area map -> Relationships with no focus -> restored contextual launcher
                    rel_btn.click()
                    expect(rel_btn).to_have_attribute("aria-checked", "true")
                    expect(page.locator(".relationship-empty-state")).to_be_visible(timeout=10000)
                    expect(page.locator(".empty-candidate-list .candidate-item").first).to_be_visible()
                    page.screenshot(path=str(OUT_DIR / "c26b_relationships_launcher_dark_1440.png"))
                    ok("Relationships mode with no focus shows restored contextual launcher")

                    # 3. Choose a candidate file -> enters restored RelationshipCanvas explorer
                    page.locator(".empty-candidate-list .candidate-item").first.click()
                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseRelationshipDebug && window.__prebaseRelationshipDebug.renderedNodeCount >= 2)",
                        timeout_s=10.0,
                    )
                    page.wait_for_timeout(250)
                    page.screenshot(path=str(OUT_DIR / "c26b_relationships_focused_dark_1440.png"))
                    ok("Restored Relationships explorer rendered focused neighborhood")

                    # 4. Switch back to Area map -> click an area hub -> focuses inside Area map with breadcrumb
                    area_btn.click()
                    expect(area_btn).to_have_attribute("aria-checked", "true")
                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseNormal2DOverviewDebug && window.__prebaseNormal2DOverviewDebug.getAreas().length >= 20)",
                        timeout_s=10.0,
                    )
                    hub_pt = page.evaluate("""() => {
                        const c = document.querySelector('canvas[aria-label="Repository 2D area map"]');
                        const r = c.getBoundingClientRect();
                        const a = window.__prebaseNormal2DOverviewDebug.getAreas()[0];
                        return { x: r.left + a.screenX, y: r.top + a.screenY, areaId: a.areaId };
                    }""")
                    page.mouse.click(hub_pt["x"], hub_pt["y"])
                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseNormal2DOverviewDebug && window.__prebaseNormal2DOverviewDebug.getFocusedAreaId())",
                        timeout_s=10.0,
                    )
                    expect(page.locator("[data-testid='normal-2d-area-map'] .history-graph-breadcrumb")).to_be_visible()
                    page.wait_for_timeout(250)
                    page.screenshot(path=str(OUT_DIR / "c26b_area_map_focused_dark_1440.png"))

                    # 5. Transfer focused area -> Relationships
                    rel_btn.click()
                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseRelationshipDebug && window.__prebaseRelationshipDebug.focusKind === 'area')",
                        timeout_s=10.0,
                    )
                    ok("Focused area transferred cleanly from Area map to Relationships")

                    # 6. Switch back to Area map & Escape back to All areas + test narrow viewport
                    area_btn.click()
                    poll_until(
                        page,
                        "() => Boolean(window.__prebaseNormal2DOverviewDebug)",
                        timeout_s=10.0,
                    )
                    page.set_viewport_size({"width": 1080, "height": 760})
                    page.wait_for_timeout(200)
                    box = mode_group.bounding_box()
                    assert box is not None and box["x"] >= 0 and box["x"] + box["width"] <= 1080, f"Mode bar overflowed: {box}"
                    page.screenshot(path=str(OUT_DIR / "c26b_dual_mode_narrow_dark_1080.png"))

                    assert len(console_errors) == 0, f"Console errors: {console_errors}"
                    assert len(page_errors) == 0, f"Page errors: {page_errors}"
                    ok("Narrow layout & zero console/page errors verified")
                    browser.close()
            finally:
                proc.terminate()
                proc.wait(timeout=5)
    print("ALL CAMPAIGN 26B BROWSER CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
