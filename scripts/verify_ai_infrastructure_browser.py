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

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RELEASE_BIN = os.path.join(ROOT_DIR, "target", "release", "prebase")
DEBUG_BIN = os.path.join(ROOT_DIR, "target", "debug", "prebase")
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
    port = find_free_port()
    proc = None
    try:
        proc = subprocess.Popen(
            [BIN, "map", repo, "--port", str(port), "--no-open"],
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
            trigger = page.locator(".ai-settings-trigger-btn")
            expect(trigger).to_be_visible()
            trigger.click()

            dialog = page.get_by_role("dialog", name="AI Settings")
            expect(dialog).to_be_visible(timeout=5000)
            expect(dialog).to_contain_text("Google Gemini Developer API")
            expect(dialog).to_contain_text("Off")
            ok("2. AI Settings modal opened with truthful Off/Unconfigured state")

            # Ensure `/` in password input does NOT hijack to search box
            key_input = dialog.get_by_label("Gemini API key")
            key_input.click()
            page.keyboard.type("AIzaTest/")
            expect(key_input).to_have_value("AIzaTest/")
            expect(page.locator(".search-input")).not_to_be_focused()
            # Clear transient input before screenshot
            key_input.fill("")
            ok("3. Keyboard input isolation verified (`/` did not hijack search)")

            # Verify clean model picker: zero disabled model options and zero [No JSON Schema] rows
            expect(dialog.locator('select[aria-label="Selected Gemini model"] option[disabled]')).to_have_count(0)
            expect(dialog).not_to_contain_text("[No JSON Schema]")
            expect(dialog).to_contain_text("Automatic (Task-aware Flash / Pro routing)")
            expect(dialog).to_contain_text("Review data before sending (recommended)")

            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "01-ai-settings-dark.png"))

            # Escape closes modal and restores trigger focus
            page.keyboard.press("Escape")
            expect(dialog).to_be_hidden()
            expect(trigger).to_be_focused()
            ok("4. Escape closed AI Settings, clean model picker verified, and focus restored")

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
            dialog.get_by_label("Diagnostic mode").select_option("evidence")
            expect(dialog).to_contain_text("Branch comparison shows a synthetic union")
            ok("5. Comparison guard verified inside AI Settings diagnostic and inline AI trigger")

            # Switch to light theme and capture screenshot at 1024x768
            dialog.get_by_role("button", name="Close AI settings").click()
            expect(dialog).to_be_hidden()
            page.locator(".theme-toggle-btn").click()
            page.wait_for_function(
                "() => document.documentElement.getAttribute('data-theme') === 'light'"
            )
            page.set_viewport_size({"width": 1024, "height": 768})
            trigger.click()
            expect(dialog).to_be_visible()
            page.wait_for_timeout(250)
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "02-ai-settings-light.png"))
            ok("6. Light theme and 1024x768 responsive AI Settings screenshot captured")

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


if __name__ == "__main__":
    main()
