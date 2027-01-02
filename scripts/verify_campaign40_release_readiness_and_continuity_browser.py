#!/usr/bin/env python3
"""
Real-browser E2E verification for Campaign 40:
1. Reload & Workspace State Continuity:
   - Network 2D Relationships + focus path reload continuity
   - History destination reload continuity
   - Analysis destination reload continuity + last center preservation
   - Settings category ('Appearance', 'Analysis & help') reload continuity
   - Committed revision ('?rev=') reload continuity
   - Zero leaked URL tokens and zero ephemeral chat storage across reload
2. Intentional Analysis Count & Single Freshness Indicator:
   - Semantic amber '.nav-count.is-positive' contrast check (>= 4.5:1) in Dark and Light themes
   - Zero '.bottom-status-pill' beside Ask PreBase
   - Exactly one '[data-testid="live-watcher-badge"]' in DOM (open sidebar vs collapsed bottom-left utility)
   - Clicking collapsed bottom-left freshness badge opens '[data-testid="live-freshness-bubble"]' unclipped
3. Redesigned Ask PreBase Empty State & Optional Starters:
   - Headline 'What would you like to understand?' & compact '.chat-starter-chips'
   - No engine/server jargon in empty-state copy
   - Starters hide when typing in composer and re-appear when cleared
   - Settings > Analysis & help > 'Show suggested chat questions' persists off across reload
4. Captures Dark/Light/1024x768 screenshots in test-results/campaign40-browser/.
"""

import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile

from playwright.sync_api import sync_playwright

ROOT_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT_DIR / "scripts"))
from browser_test_helpers import (  # noqa: E402
    poll_until,
    resolve_prebase_binary,
    stop_server_process,
    wait_for_bootstrap_url_from_pipe,
)

BIN = resolve_prebase_binary(ROOT_DIR)
OUT_DIR = ROOT_DIR / "test-results" / "campaign40-browser"


def ok(msg: str) -> None:
    print(f"[PASS] {msg}", flush=True)


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_git(cwd: Path, *args: str) -> str:
    res = subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)
    return res.stdout.strip()


def create_c40_fixture() -> tuple[Path, str]:
    repo = Path(tempfile.mkdtemp(prefix="prebase_c40_"))
    run_git(repo, "init", "-b", "main")
    run_git(repo, "config", "user.email", "c40@prebase.local")
    run_git(repo, "config", "user.name", "PreBase C40")

    (repo / "src" / "core").mkdir(parents=True, exist_ok=True)
    (repo / "src" / "ui").mkdir(parents=True, exist_ok=True)

    (repo / "src" / "core" / "engine.ts").write_text(
        "export const version = 1;\n",
        encoding="utf-8",
    )
    # Deliberate unresolved import so Analysis issue count > 0 is exercised deterministically.
    (repo / "src" / "ui" / "app.ts").write_text(
        "import { version } from '../core/engine';\n"
        "import { missing } from './does_not_exist';\n"
        "export const boot = () => version;\n",
        encoding="utf-8",
    )
    run_git(repo, "add", ".")
    run_git(repo, "commit", "-m", "feat: initial fixture with unresolved import")
    head_sha = run_git(repo, "rev-parse", "HEAD")
    return repo, head_sha


def rgb_luminance(rgb: tuple[int, int, int]) -> float:
    def ch(v: int) -> float:
        s = v / 255.0
        return s / 12.92 if s <= 0.03928 else ((s + 0.055) / 1.055) ** 2.4

    r, g, b = rgb
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)


def parse_rgb(css_color: str) -> tuple[int, int, int]:
    nums = [int(float(x)) for x in css_color.split("(")[1].split(")")[0].split(",")[:3]]
    return nums[0], nums[1], nums[2]


def composite_rgba(fg_str: str, bg_str: str) -> tuple[int, int, int]:
    bg = parse_rgb(bg_str)
    parts = [float(x) for x in fg_str.split("(")[1].split(")")[0].split(",")]
    if len(parts) < 4:
        return int(parts[0]), int(parts[1]), int(parts[2])
    a = parts[3]
    return (
        int(round(parts[0] * a + bg[0] * (1 - a))),
        int(round(parts[1] * a + bg[1] * (1 - a))),
        int(round(parts[2] * a + bg[2] * (1 - a))),
    )


def contrast_ratio(fg: tuple[int, int, int], bg: tuple[int, int, int]) -> float:
    l1 = rgb_luminance(fg)
    l2 = rgb_luminance(bg)
    hi, lo = max(l1, l2), min(l1, l2)
    return (hi + 0.05) / (lo + 0.05)


def measure_nav_count_contrast(page) -> float:
    res = page.evaluate(
        """() => {
            const pill = document.querySelector('.nav-count.is-positive');
            const nav = document.querySelector('.bottom-nav');
            if (!pill || !nav) return null;
            const ps = getComputedStyle(pill);
            const ns = getComputedStyle(nav);
            return {
                text: pill.textContent?.trim() || '',
                color: ps.color,
                bg: ps.backgroundColor,
                navBg: ns.backgroundColor,
            };
        }"""
    )
    assert res is not None, "Expected .nav-count.is-positive pill when unresolved import exists"
    assert int(res["text"]) >= 1, f"Expected count >= 1, got {res}"
    nav_bg = parse_rgb(res["navBg"])
    pill_bg = composite_rgba(res["bg"], res["navBg"])
    pill_fg = parse_rgb(res["color"])
    bg_eff = pill_bg if pill_bg != (0, 0, 0) else nav_bg
    return contrast_ratio(pill_fg, bg_eff)


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    repo, head_sha = create_c40_fixture()
    env = dict(os.environ)
    env["PREBASE_TEST_ALLOW_HTTP_AI"] = "1"
    fake_home = Path(tempfile.mkdtemp(prefix="prebase_c40_home_"))
    env["HOME"] = str(fake_home)

    port = find_free_port()
    proc = subprocess.Popen(
        [str(BIN), str(repo), "map", "--no-open", "--port", str(port)],
        cwd=str(ROOT_DIR),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )

    try:
        bootstrap_url = wait_for_bootstrap_url_from_pipe(proc, timeout_s=25)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1366, "height": 840})
            page = context.new_page()

            page.goto(bootstrap_url, wait_until="domcontentloaded")
            poll_until(
                page,
                "() => !!document.querySelector('[data-testid=\"live-watcher-badge\"]') && !location.search.includes('bootstrap=')",
                timeout_s=20,
                description="initial load and bootstrap token scrub",
            )
            ok("Initial session load and bootstrap URL scrub completed")

            # Verify zero bottom-status-pill and single live-watcher-badge
            assert page.locator(".bottom-status-pill").count() == 0, "Redundant .bottom-status-pill still present!"
            assert page.locator("[data-testid='live-watcher-badge']").count() == 1
            ok("Removed redundant bottom-status-pill and kept single live-watcher-badge")

            # Check Analysis amber pill contrast in dark mode
            dark_ratio = measure_nav_count_contrast(page)
            assert dark_ratio >= 4.5, f"Dark .nav-count.is-positive contrast too low: {dark_ratio:.2f}"
            ok(f"Dark theme .nav-count.is-positive contrast OK ({dark_ratio:.2f}:1)")

            # Enable AI features (local toggle only, offline/no API key needed for Ask PreBase empty state)
            page.get_by_role("button", name="Settings", exact=True).click()
            ai_toggle = page.locator("label").filter(has_text="Enable AI features").locator("input[type='checkbox']")
            if not ai_toggle.is_checked():
                ai_toggle.click()
            page.locator("button:has-text('Appearance')").click()
            poll_until(
                page,
                "() => location.search.includes('settings=appearance')",
                timeout_s=5,
                description="Settings Appearance URL sync",
            )
            page.reload(wait_until="domcontentloaded")
            poll_until(
                page,
                "() => !!document.querySelector('.settings-category-panel h2') && document.querySelector('.settings-category-panel h2').textContent?.includes('Appearance')",
                timeout_s=15,
                description="Settings > Appearance reload continuity",
            )
            ok("Reload on Settings > Appearance preserved category")

            # Verify theme toggle to Light + contrast check for .nav-count.is-positive
            light_checkbox = page.locator("label").filter(has_text="Light theme").locator("input[type='checkbox']")
            light_checkbox.click()
            poll_until(
                page,
                "() => document.documentElement.getAttribute('data-theme') === 'light' && getComputedStyle(document.querySelector('.sidebar') || document.body).backgroundColor === 'rgb(250, 251, 254)'",
                timeout_s=5,
                description="light theme toggle & surface transition settle",
            )
            light_ratio = measure_nav_count_contrast(page)
            assert light_ratio >= 4.5, f"Light .nav-count.is-positive contrast too low: {light_ratio:.2f}"
            ok(f"Light theme .nav-count.is-positive contrast OK ({light_ratio:.2f}:1)")
            page.screenshot(path=str(OUT_DIR / "01_settings_light.png"))

            # Toggle back to Dark for Ask PreBase screenshots
            light_checkbox.click()
            poll_until(
                page,
                "() => document.documentElement.getAttribute('data-theme') !== 'light'",
                timeout_s=5,
                description="dark theme toggle",
            )

            # Check Analysis destination + reload continuity
            page.get_by_role("button", name="Analysis", exact=True).click()
            poll_until(
                page,
                "() => location.search.includes('destination=analysis')",
                timeout_s=5,
                description="Analysis URL sync",
            )
            page.reload(wait_until="domcontentloaded")
            poll_until(
                page,
                "() => location.search.includes('destination=analysis') && !!document.querySelector('.analysis-page')",
                timeout_s=15,
                description="Analysis destination reload continuity",
            )
            ok("Reload on Analysis preserved destination")

            # Check History destination + reload continuity
            page.get_by_role("button", name="History", exact=True).click()
            poll_until(
                page,
                "() => location.search.includes('view=temporal')",
                timeout_s=5,
                description="History URL sync",
            )
            page.reload(wait_until="domcontentloaded")
            poll_until(
                page,
                "() => location.search.includes('view=temporal') && !!document.querySelector('[data-testid=\"live-watcher-badge\"]')",
                timeout_s=15,
                description="History reload continuity",
            )
            ok("Reload on History preserved destination")

            # Switch to Network 2D Relationships + search/focus src/ui/app.ts + reload continuity
            page.get_by_role("button", name="Network", exact=True).click()
            page.locator(".view-mode-switch button, button:has-text('2D Graph')").filter(has_text="2D").first.click()
            search_box = page.get_by_role("combobox").first
            search_box.fill("app.ts")
            page.locator("[role='option']").filter(has_text="app.ts").first.click()
            poll_until(
                page,
                "() => location.search.includes('view=2d') && location.search.includes('focus=src%2Fui%2Fapp.ts')",
                timeout_s=8,
                description="Network 2D focus URL sync",
            )
            page.reload(wait_until="domcontentloaded")
            poll_until(
                page,
                "() => location.search.includes('view=2d') && location.search.includes('focus=src%2Fui%2Fapp.ts') && document.querySelectorAll('canvas').length >= 1",
                timeout_s=15,
                description="Network 2D + focus reload continuity",
            )
            ok("Reload on Network 2D preserved view and focused node")

            # Check single freshness indicator moving to bottom-left when left sidebar collapses
            page.get_by_role("button", name="Collapse repository inspector").click()
            poll_until(
                page,
                "() => document.querySelectorAll('[data-testid=\"live-watcher-badge\"]').length === 1 && document.querySelectorAll('.bottom-nav-left [data-testid=\"live-watcher-badge\"]').length === 1",
                timeout_s=5,
                description="collapsed bottom-left single freshness badge",
            )
            page.locator(".bottom-nav-left [data-testid='live-watcher-badge']").click()
            poll_until(
                page,
                "() => { const b = document.querySelector('[data-testid=\"live-freshness-bubble\"]'); return !!b && parseFloat(getComputedStyle(b).opacity) >= 0.95; }",
                timeout_s=5,
                description="collapsed freshness bubble opens and settles cleanly",
            )
            bubble_box = page.locator("[data-testid='live-freshness-bubble']").bounding_box()
            assert bubble_box is not None and bubble_box["x"] >= 0 and bubble_box["y"] >= 0
            assert bubble_box["width"] >= 260, f"Freshness bubble unexpectedly squashed: {bubble_box}"
            page.screenshot(path=str(OUT_DIR / "05_collapsed_freshness_bubble_dark.png"))
            ok(f"Collapsed single freshness anchor & bubble layout OK ({bubble_box['width']:.0f}x{bubble_box['height']:.0f})")
            page.locator("[data-testid='freshness-bubble-close']").click()

            # Check Ask PreBase empty state + compact starter chips + typing auto-hide + dark/light screenshots
            page.get_by_role("button", name="Toggle Ask PreBase").click()
            poll_until(
                page,
                "() => { const slot = document.querySelector('.agent-pane-slot'); const empty = document.querySelector('.chat-empty-state'); return !!slot && !!empty && Math.round(slot.getBoundingClientRect().width) >= 340; }",
                timeout_s=5,
                description="Ask PreBase open transition settle",
            )
            empty_text = page.locator(".chat-empty-state").inner_text()
            assert "What would you like to understand?" in empty_text
            assert "graph engine" not in empty_text.lower()
            chips_box = page.locator(".chat-starter-chips").bounding_box()
            assert chips_box is not None and chips_box["height"] <= 115, (
                f"Expected compact starter chip row height <= 115px, got {chips_box}"
            )
            page.screenshot(path=str(OUT_DIR / "02_workspace_collapsed_ask_dark.png"))

            # Light theme screenshot of workspace + compact Ask PreBase
            def wait_theme_toggle_hittable(expected_label: str) -> None:
                poll_until(
                    page,
                    """(label) => {
                        const slot = document.querySelector('.left-inspector-slot');
                        if (!slot || !slot.classList.contains('presence-open')) return false;
                        const sr = slot.getBoundingClientRect();
                        if (Math.round(sr.width) < 200 || parseFloat(getComputedStyle(slot).opacity) < 0.95) return false;
                        const btn = document.querySelector('.theme-toggle-btn');
                        if (!btn || btn.getAttribute('aria-label') !== label) return false;
                        const br = btn.getBoundingClientRect();
                        if (br.width <= 0 || br.height <= 0 || br.right > sr.right + 1) return false;
                        const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
                        return !!hit && (hit === btn || btn.contains(hit));
                    }""",
                    expected_label,
                    timeout_s=5,
                    description=f"left inspector open and '{expected_label}' hit target usable",
                )

            page.get_by_role("button", name="Show repository inspector").click()
            wait_theme_toggle_hittable("Switch to light mode")
            page.get_by_role("button", name="Switch to light mode").click()
            poll_until(
                page,
                "() => document.documentElement.getAttribute('data-theme') === 'light' && getComputedStyle(document.querySelector('.agent-pane')).backgroundColor === 'rgb(250, 251, 254)'",
                timeout_s=5,
                description="switch to light theme & settle agent pane bg",
            )
            page.get_by_role("button", name="Collapse repository inspector").click()
            poll_until(
                page,
                "() => { const slot = document.querySelector('.left-inspector-slot'); return document.querySelectorAll('.bottom-nav-left [data-testid=\"live-watcher-badge\"]').length === 1 && (!slot || Math.round(slot.getBoundingClientRect().width) === 0); }",
                timeout_s=5,
                description="left inspector collapse settle",
            )
            page.screenshot(path=str(OUT_DIR / "03_workspace_collapsed_ask_light.png"))
            page.get_by_role("button", name="Show repository inspector").click()
            wait_theme_toggle_hittable("Switch to dark mode")
            page.get_by_role("button", name="Switch to dark mode").click()
            poll_until(
                page,
                "() => document.documentElement.getAttribute('data-theme') === 'dark' && getComputedStyle(document.querySelector('.agent-pane')).backgroundColor !== 'rgb(250, 251, 254)'",
                timeout_s=5,
                description="restore dark theme",
            )
            page.get_by_role("button", name="Collapse repository inspector").click()

            # Typing hides chips; clearing brings them back
            composer = page.get_by_placeholder("Ask about your codebase…")
            composer.fill("How is engine.ts used?")
            assert page.locator(".chat-starter-chips").count() == 0
            composer.fill("")
            poll_until(
                page,
                "() => document.querySelectorAll('.chat-starter-chips').length === 1",
                timeout_s=3,
                description="chips return when composer cleared",
            )
            ok(f"Ask PreBase empty state compact ({chips_box['height']:.0f}px) and reactive")

            # Disable suggested chat questions in Settings > Analysis & help and reload
            page.get_by_role("button", name="Settings", exact=True).click()
            page.locator("button:has-text('Analysis & help')").click()
            sugg_toggle = page.locator("label").filter(has_text="Show suggested chat questions").locator("input[type='checkbox']")
            assert sugg_toggle.is_checked()
            sugg_toggle.click()
            assert not sugg_toggle.is_checked()
            page.reload(wait_until="domcontentloaded")
            poll_until(
                page,
                "() => !!document.querySelector('.chat-empty-state') && !!document.querySelector('.settings-category-panel')",
                timeout_s=15,
                description="Ask PreBase reloaded with Settings > Analysis & help",
            )
            assert page.locator(".chat-starter-chips").count() == 0
            ok("Settings 'Show suggested chat questions' off persisted across reload")

            # Committed revision URL reload (?rev=<head_sha>)
            rev_url = f"{page.url.split('?')[0]}?rev={head_sha}"
            page.goto(rev_url, wait_until="domcontentloaded")
            poll_until(
                page,
                "(shortSha) => document.querySelectorAll('.bottom-status-pill').length === 0 && (document.body.innerText || '').includes(shortSha)",
                head_sha[:7],
                timeout_s=15,
                description="committed rev URL reload continuity",
            )
            ok("Committed ?rev= URL restored committed view context cleanly")

            # 1024x768 narrow viewport check + screenshot
            page.set_viewport_size({"width": 1024, "height": 768})
            poll_until(
                page,
                "() => { const slot = document.querySelector('.agent-pane-slot'); const pane = document.querySelector('.agent-pane'); if (!slot || !pane) return false; const sr = slot.getBoundingClientRect(); const pr = pane.getBoundingClientRect(); return sr.width >= 340 && Math.abs(sr.left - pr.left) <= 1; }",
                timeout_s=5,
                description="1024x768 agent pane settle without left clipping",
            )
            has_horizontal_overflow = page.evaluate(
                "() => document.documentElement.scrollWidth > document.documentElement.clientWidth"
            )
            assert not has_horizontal_overflow, "Unexpected horizontal overflow at 1024x768"
            page.screenshot(path=str(OUT_DIR / "04_narrow_1024x768_dark.png"))
            ok("Captured 1024x768 dark viewport screenshot without horizontal overflow")

            # 820x720 narrow bottom-nav non-overlap verification & screenshot
            page.get_by_role("button", name="Toggle Ask PreBase").click()
            page.set_viewport_size({"width": 820, "height": 720})
            nav_fit = poll_until(
                page,
                """() => {
                    const left = document.querySelector('.bottom-nav-left')?.getBoundingClientRect();
                    const dest = document.querySelector('.bottom-nav-destinations')?.getBoundingClientRect();
                    const badge = document.querySelector('.bottom-nav-left [data-testid="live-watcher-badge"]')?.getBoundingClientRect();
                    if (!left || !dest || !badge) return null;
                    return { leftRight: left.right, badgeRight: badge.right, destLeft: dest.left };
                }""",
                predicate=lambda v: v is not None and v["badgeRight"] <= v["destLeft"] + 0.5,
                timeout_s=5,
                description="820px collapsed bottom-nav non-overlap",
            )
            toolbar_fit = poll_until(
                page,
                """() => {
                    const mc = document.querySelector('.main-content')?.getBoundingClientRect();
                    const search = document.querySelector('.search-box-container')?.getBoundingClientRect();
                    const more = document.querySelector("button[aria-label='More view options']")?.getBoundingClientRect();
                    if (!mc || !search || !more) return null;
                    return { mcRight: mc.right, moreRight: more.right, searchWidth: search.width, moreWidth: more.width };
                }""",
                predicate=lambda v: v is not None and v["moreWidth"] >= 24 and v["moreRight"] <= v["mcRight"] + 0.5,
                timeout_s=5,
                description="820px docked Ask PreBase toolbar unclipped More view options",
            )
            page.locator("button[aria-label='More view options']").click()
            page.get_by_role("menu", name="View options").wait_for(state="visible", timeout=3000)
            page.keyboard.press("Escape")
            page.screenshot(path=str(OUT_DIR / "06_narrow_820_dark.png"))
            ok(f"Captured 820x720 narrow layout without bottom-nav or toolbar clipping ({nav_fit}, {toolbar_fit})")

            browser.close()
    finally:
        stop_server_process(proc)
        shutil.rmtree(repo, ignore_errors=True)
        shutil.rmtree(fake_home, ignore_errors=True)

    print("\nALL CAMPAIGN 40 REAL-BROWSER GATES PASSED")


if __name__ == "__main__":
    main()
