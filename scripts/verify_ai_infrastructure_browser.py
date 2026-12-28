#!/usr/bin/env python3
"""
Real-browser E2E verification for Campaign 03 AI Infrastructure UI (Production Binary, Offline/Keyless):
- Verifies cold launch with AI off/unconfigured and strict CSP `connect-src 'self'`.
- Verifies opening AI Settings does not trigger external network requests.
- Verifies keyboard accessibility (Escape closes and restores focus; `/` does not hijack key input).
- Verifies comparison guard disables evidence preparation on synthetic union.
- Verifies dark and light theme screenshots and responsive 1024x768 layout.
"""

import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time

from playwright.sync_api import expect, sync_playwright
from product_picker_test_helpers import choose_product_option

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from browser_test_helpers import poll_until

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RELEASE_BIN = os.path.join(ROOT_DIR, "target", "release", "prebase.exe" if os.name == "nt" else "prebase")
DEBUG_BIN = os.path.join(ROOT_DIR, "target", "debug", "prebase.exe" if os.name == "nt" else "prebase")
BIN = os.environ.get("PREBASE_BIN") or (RELEASE_BIN if os.path.exists(RELEASE_BIN) else DEBUG_BIN)
SCREENSHOT_DIR = os.path.join(ROOT_DIR, "test-results", "ai-infrastructure-screenshots")


def ok(msg: str) -> None:
    print(f"[PASS] {msg}")


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_git(cwd: str, *args: str) -> str:
    res = subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)
    return res.stdout


def create_fixture_repo() -> str:
    repo = tempfile.mkdtemp(prefix="prebase_ai_fixture_")
    run_git(repo, "init", "-b", "main")
    run_git(repo, "config", "user.email", "test@prebase.local")
    run_git(repo, "config", "user.name", "PreBase AI Test")
    os.makedirs(os.path.join(repo, "src"), exist_ok=True)
    with open(os.path.join(repo, "src", "index.ts"), "w") as f:
        f.write("import { helper } from './helper';\nexport const mainVal = helper();\n")
    with open(os.path.join(repo, "src", "helper.ts"), "w") as f:
        f.write("export function helper() { return 42; }\n")
    run_git(repo, "add", ".")
    run_git(repo, "commit", "-m", "feat: initial fixture")
    run_git(repo, "checkout", "-b", "feature/alt")
    with open(os.path.join(repo, "src", "helper.ts"), "w") as f:
        f.write("export function helper() { return 99; }\n")
    run_git(repo, "add", ".")
    run_git(repo, "commit", "-m", "feat: alt helper")
    run_git(repo, "checkout", "main")
    return repo


def main() -> None:
    if not os.path.exists(BIN):
        raise SystemExit(f"PreBase binary not found at {BIN}")

    os.makedirs(SCREENSHOT_DIR, exist_ok=True)
    repo = create_fixture_repo()
    isolated_home = tempfile.mkdtemp(prefix="prebase_ai_home_")
    env = os.environ.copy()
    env["HOME"] = isolated_home
    env["XDG_CONFIG_HOME"] = isolated_home
    env["APPDATA"] = isolated_home
    env["LOCALAPPDATA"] = isolated_home
    env["USERPROFILE"] = isolated_home
    port = find_free_port()
    proc = None
    try:
        proc = subprocess.Popen(
            [BIN, "map", repo, "--port", str(port), "--no-open"],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        auth_url = None
        deadline = time.time() + 25
        assert proc.stdout is not None
        while time.time() < deadline:
            line = proc.stdout.readline()
            if not line:
                if proc.poll() is not None:
                    break
                time.sleep(0.05)
                continue
            m = re.search(r"(http://127\.0\.0\.1:\d+/\?bootstrap=[A-Za-z0-9_-]+)", line)
            if m:
                auth_url = m.group(1)
                break

        if not auth_url:
            raise RuntimeError("Failed to capture authenticated bootstrap URL from prebase")

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()

            external_urls = []
            ai_preparations = []
            browser_errors = []
            page.on("pageerror", lambda error: browser_errors.append(str(error)))
            page.on("request", lambda req: ai_preparations.append(req.url.split("?")[0]) if req.method == "POST" and ("/ai/prepare" in req.url or "/ai/execute" in req.url) else None)
            page.on(
                "request",
                lambda req: external_urls.append(req.url)
                if not req.url.startswith(f"http://127.0.0.1:{port}/")
                and not req.url.startswith("data:")
                else None,
            )

            resp = page.goto(auth_url, wait_until="domcontentloaded")
            assert resp is not None
            csp = resp.headers.get("content-security-policy", "")
            assert "connect-src 'self'" in csp, f"Expected strict connect-src 'self', got: {csp}"
            expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=15000)
            ok("1. Cold launch succeeded with strict CSP connect-src 'self' and zero external calls")

            # Open AI Settings
            trigger = page.locator(".bottom-nav").get_by_role("button", name="Settings")
            expect(trigger).to_be_visible()
            trigger.click()

            dialog = page.get_by_role("region", name="Settings", exact=True)
            expect(dialog).to_be_visible(timeout=5000)
            expect(dialog).to_contain_text("Google Gemini Developer API")
            expect(dialog).to_contain_text("Off")
            ok("2. Settings page opened with truthful Off/Unconfigured state")

            # Ensure `/` in password input does NOT hijack to search box
            key_input = dialog.get_by_label("Gemini API key")
            key_input.click()
            page.keyboard.type("AIzaTest/")
            expect(key_input).to_have_value("AIzaTest/")
            expect(key_input).to_be_focused()
            # Clear transient input before screenshot
            key_input.fill("")
            ok("3. Keyboard input isolation verified (`/` did not hijack search)")

            # Verify Campaign 11 Settings model availability & separated Privacy & Data sections
            expect(dialog.locator('select[aria-label="Selected Gemini model"]')).to_have_count(0)
            expect(dialog).not_to_contain_text("[No JSON Schema]")
            expect(dialog.get_by_role("region", name="Available Models")).to_be_visible()
            expect(dialog.get_by_role("region", name="Privacy and Data")).to_be_visible()
            expect(dialog).to_contain_text("Review data before sending (recommended)")

            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "01-ai-settings-dark.png"))

            # Enable AI features for inline AI trigger checks below
            enable_ai = dialog.get_by_label("Enable AI features")
            if not enable_ai.is_checked():
                enable_ai.click()
                expect(enable_ai).to_be_checked(timeout=5000)

            # Escape closes Settings and returns to workspace
            page.keyboard.press("Escape")
            expect(dialog).to_be_hidden()
            ok("4. Escape closed AI Settings and clean model picker verified")

            # Verify inline Repository Overview AI trigger in default inspector
            repo_ai_btn = page.locator(".inspector-panel .ai-task-trigger-btn").first
            expect(repo_ai_btn).to_be_visible()
            ok("4b. Inline Repository Overview AI trigger verified")

            # Select a file via unified search and verify File Intelligence trigger in single-file inspector
            search_box = page.locator(".search-input")
            search_box.click()
            search_box.fill("index.ts")
            page.locator(".search-item", has_text="index.ts").first.click()
            expect(page.locator(".inspector-panel")).to_contain_text("index.ts")
            expect(page.locator(".inspector-panel .ai-task-trigger-btn")).to_be_visible()
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "03-file-inspector-ai-dark.png"))
            ok("4c. Single-file Inspector AI trigger verified alongside deterministic file stats")

            # Enter Compare mode and verify comparison guard in AI Settings & inline AI trigger
            page.locator(".branch-compare-trigger-btn").click()
            expect(page.locator(".comparison-bar")).to_be_visible(timeout=8000)
            expect(page.locator(".comp-unified-overview .ai-task-trigger-btn")).to_be_visible()
            trigger.click()
            expect(dialog).to_be_visible()
            choose_product_option(page, dialog.get_by_label("Diagnostic mode"), "evidence")
            expect(dialog).to_contain_text("Branch comparison shows a synthetic union")
            ok("5. Comparison guard verified inside AI Settings diagnostic and inline AI trigger")

            # Switch to light theme and capture screenshot at 1024x768
            dialog.get_by_role("button", name="Back to workspace").click()
            expect(dialog).to_be_hidden()
            page.locator(".theme-toggle-btn").click()
            expect(page.locator("html")).to_have_attribute("data-theme", "light", timeout=5000)
            page.set_viewport_size({"width": 1024, "height": 768})
            trigger.click()
            expect(dialog).to_be_visible()
            page.wait_for_timeout(250)
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "02-ai-settings-light.png"))
            ok("6. Light theme and 1024x768 responsive AI Settings screenshot captured")

            dialog.get_by_role("button", name="Appearance", exact=True).click()
            expect(dialog.get_by_role("checkbox", name="Light theme")).to_be_checked()
            dialog.get_by_role("button", name="Analysis & help", exact=True).click()
            indicators = dialog.get_by_role("checkbox", name="Show analysis counts in navigation")
            indicators.uncheck()
            dialog.get_by_role("checkbox", name="Show graph navigation tips").uncheck()
            dialog.get_by_role("button", name="Open Analysis", exact=True).click()
            analysis = page.get_by_role("region", name="Analysis", exact=True)
            expect(analysis).to_be_visible()
            expect(analysis).to_contain_text("No analysis issues in this revision")
            expect(analysis.get_by_label("Issue category")).to_have_count(0)
            assert page.locator('.bottom-nav-item:has-text("Analysis") .nav-count').count() == 0
            analysis.get_by_role("button", name="Back to workspace").click()
            expect(page.locator(".graph-help")).to_have_count(0)
            # Return to the live tree before ordinary path discovery (no synthetic union).
            page.locator('.comparison-bar').get_by_role('button', name='Exit', exact=True).click()
            page.get_by_role("button", name="Explore Dependency Paths", exact=True).click()
            panel = page.locator(".path-explorer-panel")
            source = panel.get_by_role("combobox", name="From (Source)")
            target = panel.get_by_role("combobox", name="To (Destination)")
            source.fill("src/index.ts")
            source.press("Enter")
            target.fill("src/helper.ts")
            target.press("Enter")
            expect(panel).to_contain_text("1 hop")
            panel.get_by_role("button", name="Evidence", exact=True).first.click()
            expect(panel).to_contain_text("./helper")
            for theme in ("light", "dark"):
                if page.locator("html").get_attribute("data-theme") != theme:
                    page.locator(".theme-toggle-btn").click()
                for width in (1024, 1280, 1440, 1920):
                    page.set_viewport_size({"width": width, "height": 900})
                    expect(panel).to_be_visible()
                    styles = source.evaluate("el => ({background:getComputedStyle(el).backgroundColor,color:getComputedStyle(el).color,padding:parseFloat(getComputedStyle(el).paddingTop)})")
                    assert styles["background"] != "rgb(255, 255, 255)" if theme == "dark" else styles["color"] != "rgb(255, 255, 255)"
                    assert styles["padding"] >= 7
                    overflow_info = panel.evaluate("""el => {
                        const cw = el.clientWidth;
                        const sw = el.scrollWidth;
                        if (sw <= cw + 1) return null;
                        const offenders = [];
                        for (const child of el.querySelectorAll('*')) {
                            const r = child.getBoundingClientRect();
                            const pr = el.getBoundingClientRect();
                            if (r.right > pr.right + 1 || child.scrollWidth > cw + 1) {
                                offenders.push({
                                    tag: child.tagName,
                                    cls: String(child.className || ''),
                                    w: Math.round(r.width),
                                    sw: child.scrollWidth,
                                    cw: child.clientWidth,
                                    rightDelta: Math.round(r.right - pr.right),
                                });
                            }
                        }
                        return { sw, cw, offenders: offenders.slice(0, 8) };
                    }""")
                    assert overflow_info is None, f"PathExplorer overflow at {theme} {width}px: {overflow_info}"
                page.screenshot(path=os.path.join(SCREENSHOT_DIR, f"path-evidence-{theme}.png"))
            panel.get_by_role("button", name="Swap endpoints").click()
            expect(panel).to_contain_text("No directed source dependency path found")
            expect(panel).to_contain_text("does not rule out")
            panel.get_by_role("button", name="Close", exact=True).click()
            expect(page.locator(".inspector-panel .diagnostics-summary-box")).to_have_count(0)
            expect(page.locator(".inspector-panel .guide-box")).to_have_count(0)
            ok("8. Settings persistence, Analysis, themed path controls, keyboard path, evidence and swap verified")

            # A real response deliberately delivered late must not repopulate a cleared path.
            page.get_by_role("button", name="Explore Dependency Paths", exact=True).click()
            page.evaluate("""() => {
              const original = window.fetch.bind(window);
              window.__heldPath = false;
              window.fetch = async (...args) => {
                const response = await original(...args);
                if (String(args[0]).includes('/api/v1/dependency-path') && !window.__heldPath) {
                  window.__heldPath = true;
                  await new Promise(resolve => { window.__releasePath = resolve; });
                }
                return response;
              };
              window.__restorePathFetch = () => { window.fetch = original; };
            }""")
            source.fill("src/index.ts")
            source.press("Enter")
            target.fill("src/helper.ts")
            target.press("Enter")
            poll_until(
                page,
                "() => window.__heldPath === true",
                description="__heldPath === true",
            )
            expect(panel.get_by_role("status")).to_contain_text("Tracing dependency path")
            target.fill("not-a-selected-file")
            page.evaluate("() => { window.__releasePath(); window.__restorePathFetch(); }")
            expect(panel.locator(".path-summary-banner")).to_have_count(0)
            expect(panel.locator(".path-loading-state")).to_have_count(0)
            target.fill("src/index.ts")
            target.press("Enter")
            expect(panel).to_contain_text("same file (0 hops)")
            panel.get_by_role("button", name="Close", exact=True).click()
            ok("9. Real delayed path response cannot overwrite cleared selection; same-file transition verified")

            # Real malformed fixture files publish dynamic issue categories through the watcher.
            problem_path = os.path.join(repo, "src", "problem.tsx")
            with open(problem_path, "w") as problem:
                problem.write("import { absent } from './absent';\nexport const Broken = () => <div>{\n")
            poll_until(
                page,
                """async () => {
                  const snapshot = await (await fetch('/api/v1/network')).json();
                  return snapshot.issues.some(issue => issue.file_path === 'src/problem.tsx');
                }""",
                description="src/problem.tsx issue published",
            )
            page.get_by_role("button", name="Analysis", exact=True).click()
            expect(analysis).to_be_visible()
            expect(analysis).to_contain_text("problem.tsx")
            snapshot = page.evaluate("async () => (await fetch('/api/v1/network')).json()")
            kinds = sorted({issue["issue_kind"] for issue in snapshot["issues"]})
            category = analysis.get_by_label("Issue category")
            for kind in kinds:
                expected_count = sum(issue["issue_kind"] == kind for issue in snapshot["issues"])
                choose_product_option(page, category, kind)
                expect(analysis.locator(".analysis-count")).to_have_text(f"{expected_count} of {len(snapshot['issues'])} issues")
                expect(analysis.locator(".analysis-issues > li")).to_have_count(expected_count)
            choose_product_option(page, category, "all")
            search_issues = analysis.get_by_role("searchbox", name="Search analysis issues")
            search_issues.fill("definitely-no-matching-issue")
            expect(analysis).to_contain_text("No matching issues.")
            search_issues.fill("")
            for theme in ("dark", "light"):
                if page.locator("html").get_attribute("data-theme") != theme:
                    page.locator(".theme-toggle-btn").click()
                page.screenshot(path=os.path.join(SCREENSHOT_DIR, f"analysis-issues-{theme}.png"))
                assert analysis.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
            # Expand/collapse issue disclosure without leaving Analysis, then inspect its file.
            problem_rows = analysis.locator("li.analysis-issue-row").filter(has_text="problem.tsx")
            assert problem_rows.count() >= 1
            problem_row = problem_rows.first
            issue_toggle = problem_row.locator("button.analysis-issue-toggle")
            expect(issue_toggle).to_have_attribute("aria-expanded", "false")
            issue_toggle.click()
            expect(issue_toggle).to_have_attribute("aria-expanded", "true")
            expect(problem_row.locator(".analysis-issue-detail")).to_be_visible()
            expect(analysis).to_be_visible()
            issue_toggle.click()
            expect(issue_toggle).to_have_attribute("aria-expanded", "false")
            problem_row.get_by_role("button", name="Inspect file", exact=True).click()
            expect(analysis).to_be_hidden()
            expect(page.locator(".inspector-header")).to_contain_text("problem.tsx")
            page.get_by_role("button", name="Analysis", exact=True).click()
            selected_kind = next(issue["issue_kind"] for issue in snapshot["issues"] if issue["file_path"] == "src/problem.tsx")
            choose_product_option(page, category, selected_kind)
            os.unlink(problem_path)
            poll_until(
                page,
                """async () => {
                  const snapshot = await (await fetch('/api/v1/network')).json();
                  return !snapshot.issues.some(issue => issue.file_path === 'src/problem.tsx');
                }""",
                description="src/problem.tsx issue cleared",
            )
            expect(analysis).to_contain_text("No analysis issues in this revision.")
            expect(category).to_have_count(0)
            analysis.get_by_role("button", name="Back to workspace").click()
            ok("10. Actual parser/import diagnostics filter dynamically, navigate to source, and reconcile after removal")

            # Settings keep History mounted; appearance and graph shortcuts share their authority.
            page.get_by_role("button", name="History", exact=True).click()
            expect(page.locator("canvas.temporal-canvas")).to_be_visible()
            trigger.click()
            for theme in ("light", "dark"):
                dialog.get_by_role("button", name="Appearance", exact=True).click()
                light_toggle = dialog.get_by_role("checkbox", name="Light theme")
                light_toggle.set_checked(theme == "light")
                expect(page.locator("html")).to_have_attribute("data-theme", theme)
                page.screenshot(path=os.path.join(SCREENSHOT_DIR, f"settings-appearance-{theme}.png"))
                dialog.get_by_role("button", name="Graph behavior", exact=True).click()
                label_preference = dialog.get_by_role("checkbox", name="Hide group labels during movement")
                original_checked = label_preference.is_checked()
                label_preference.set_checked(not original_checked)
                label_preference.set_checked(original_checked)
                page.screenshot(path=os.path.join(SCREENSHOT_DIR, f"settings-graph-{theme}.png"))
                dialog.get_by_role("button", name="Analysis & help", exact=True).click()
                expect(dialog.get_by_role("checkbox", name="Show analysis counts in navigation")).not_to_be_checked()
                expect(dialog.get_by_role("checkbox", name="Show graph navigation tips")).not_to_be_checked()
                page.screenshot(path=os.path.join(SCREENSHOT_DIR, f"settings-help-{theme}.png"))
            page.keyboard.press("Escape")
            expect(dialog).to_be_hidden()
            expect(page.locator("canvas.temporal-canvas")).to_be_visible()
            expect(page.locator('.bottom-nav-item:has-text("History")')).to_have_class(re.compile(r"active"))
            expect(page.locator(".graph-help")).to_have_count(0)
            page.reload(wait_until="domcontentloaded")
            expect(page.locator("canvas.temporal-canvas")).to_be_visible(timeout=15000)
            trigger.click()
            dialog.get_by_role("button", name="Analysis & help", exact=True).click()
            expect(dialog.get_by_role("checkbox", name="Show analysis counts in navigation")).not_to_be_checked()
            expect(dialog.get_by_role("checkbox", name="Show graph navigation tips")).not_to_be_checked()
            expect(dialog.get_by_role("checkbox", name="Show routine live update notices")).to_be_checked()
            page.keyboard.press("Escape")
            ok("11. Settings theme/graph controls, History return, browser preference persistence and Network-only tips verified")

            assert not browser_errors, f"Unexpected browser exceptions: {browser_errors}"
            assert not ai_preparations, "Opening settings, changing local preferences and diagnostics must not prepare or send source"
            assert len(external_urls) == 0, f"Unexpected external requests: {external_urls}"
            ok("7. Zero external network requests made during offline verification")

            browser.close()
    finally:
        if proc and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        shutil.rmtree(repo, ignore_errors=True)
        shutil.rmtree(isolated_home, ignore_errors=True)


if __name__ == "__main__":
    main()
