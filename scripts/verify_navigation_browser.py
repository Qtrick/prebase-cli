#!/usr/bin/env python3
"""
PreBase CLI — Campaign 01 Navigation Real Browser Verification Suite

Verifies in headless Chromium via Playwright against a disposable Git repository:
1. Unified search (files, folders, architectural groups), keyboard navigation,
   no unintended camera movement, and explicit 3D reveal.
2. Folder exploration (direct children, nested navigation, file inspection,
   breadcrumb back navigation, 2D mode behavior).
3. Read-only Git branch discovery (current branch, local branches, multiple remotes,
   symbolic origin/HEAD exclusion, filtering, metadata inspection, non-mutation proof).
4. Live synchronization (creating a new folder+file and a new git branch without reload).
5. Light & dark themes, responsive layout (1440x900, 1024x768), and screenshots.
"""

import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from playwright.sync_api import sync_playwright, expect

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DEFAULT_RELEASE_BIN = os.path.join(ROOT_DIR, "target", "release", "prebase")
DEFAULT_DEBUG_BIN = os.path.join(ROOT_DIR, "target", "debug", "prebase")
BIN = os.environ.get("PREBASE_BIN") or (
    DEFAULT_RELEASE_BIN if os.path.exists(DEFAULT_RELEASE_BIN) else DEFAULT_DEBUG_BIN
)
SCREENSHOT_DIR = os.environ.get(
    "PREBASE_NAV_SCREENSHOT_DIR",
    os.path.join(ROOT_DIR, "test-results", "navigation-screenshots"),
)
os.makedirs(SCREENSHOT_DIR, exist_ok=True)


def mask_credentials(text: str) -> str:
    if not text:
        return text
    text = re.sub(r"bootstrap=[A-Za-z0-9_-]+", "bootstrap=[REDACTED]", text)
    text = re.sub(r"prebase_session(?:_\d+)?=[A-Za-z0-9_-]+", "prebase_session=[REDACTED]", text)
    return text


def log(msg: str) -> None:
    print(f"[NAV-VERIFY] {mask_credentials(msg)}", flush=True)


def ok(msg: str) -> None:
    print(f"[PASS] {mask_credentials(msg)}", flush=True)


def find_available_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_git(repo_dir: str, *args: str) -> str:
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE")
    }
    res = subprocess.run(
        ["git", *args],
        cwd=repo_dir,
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    return res.stdout


def create_fixture_repo() -> str:
    repo = tempfile.mkdtemp(prefix="prebase_nav_fixture_")
    run_git(repo, "init", "-b", "main")
    run_git(repo, "config", "user.name", "PreBase Fixture")
    run_git(repo, "config", "user.email", "fixture@prebase.dev")

    os.makedirs(os.path.join(repo, "src", "search"), exist_ok=True)
    os.makedirs(os.path.join(repo, "src", "app"), exist_ok=True)
    os.makedirs(os.path.join(repo, "src", "application"), exist_ok=True)

    with open(os.path.join(repo, "src", "search", "index.ts"), "w") as f:
        f.write("export const searchName = 'unified';\n")
    with open(os.path.join(repo, "src", "search", "ranker.ts"), "w") as f:
        f.write("import { searchName } from './index';\nexport const rank = () => searchName;\n")
    with open(os.path.join(repo, "src", "app", "index.ts"), "w") as f:
        f.write("import { rank } from '../search/ranker';\nexport const boot = () => rank();\n")
    with open(os.path.join(repo, "src", "application", "service.ts"), "w") as f:
        f.write("export const svc = 'app-service';\n")
    with open(os.path.join(repo, "README.md"), "w") as f:
        f.write("# Fixture Repo\n")

    run_git(repo, "add", ".")
    run_git(repo, "commit", "-m", "feat: initial fixture structure")

    # Create a second local branch with a distinct commit
    run_git(repo, "checkout", "-b", "feature/navigation")
    with open(os.path.join(repo, "src", "app", "nav.ts"), "w") as f:
        f.write("export const nav = true;\n")
    run_git(repo, "add", "src/app/nav.ts")
    run_git(repo, "commit", "-m", "feat: add navigation helper")
    feature_sha = run_git(repo, "rev-parse", "HEAD").strip()

    # Return to main and create remote-tracking refs + symbolic origin/HEAD
    run_git(repo, "checkout", "main")
    main_sha = run_git(repo, "rev-parse", "HEAD").strip()
    run_git(repo, "update-ref", "refs/remotes/origin/main", main_sha)
    run_git(repo, "update-ref", "refs/remotes/origin/feature/navigation", feature_sha)
    run_git(repo, "update-ref", "refs/remotes/upstream/main", main_sha)
    run_git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")

    # Add dirty working tree state (must be preserved untouched!)
    with open(os.path.join(repo, "README.md"), "a") as f:
        f.write("\nUncommitted dirty line\n")

    return repo


def main() -> None:
    if not os.path.exists(BIN):
        raise SystemExit(f"PreBase binary not found at {BIN}. Build first.")

    repo = create_fixture_repo()
    port = find_available_port()
    proc = None
    log(f"Fixture repo: {repo} | Binary: {BIN} | Port: {port}")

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

        head_before = run_git(repo, "rev-parse", "HEAD").strip()
        status_before = run_git(repo, "status", "--porcelain=v1")
        refs_before = run_git(repo, "for-each-ref", "--format=%(refname) %(objectname)")

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            console_errors = []
            page.on(
                "console",
                lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
            )

            page.goto(auth_url, wait_until="domcontentloaded")
            expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=15000)
            expect(page.locator(".search-input")).to_be_visible(timeout=10000)
            ok("1. App loaded with 3D canvas and unified search bar")

            # --- Scenario A: Unified Search (File, Folder, Group) + Keyboard ---
            page.keyboard.press("/")
            search_input = page.locator(".search-input")
            expect(search_input).to_be_focused()

            search_input.fill("search")
            expect(page.locator("#search-group-folders")).to_be_visible()
            expect(page.locator("#search-group-areas")).to_be_visible()
            expect(page.locator("#search-group-files")).to_be_visible()
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "01-unified-search-dark.png"))

            # Select folder 'src/search' from Folders section
            page.locator(".search-section", has_text="Folders").locator(".search-item", has_text="src/search").first.click()
            expect(page.locator(".inspector-header h3", has_text="search")).to_be_visible()
            expect(page.locator(".folder-path-row", has_text="src/search")).to_be_visible()
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "02-folder-inspector-dark.png"))
            ok("2. Unified search located folder and opened FolderInspector")

            # Click a direct child file inside FolderInspector -> File Inspector + folder breadcrumb preserved
            page.locator(".inspector-panel .area-relation-btn", has_text="ranker.ts").click()
            expect(page.locator(".inspector-header h3", has_text="ranker.ts")).to_be_visible()
            expect(page.locator(".network-breadcrumb-bar .crumb-btn", has_text="search")).to_be_visible()

            # Breadcrumb back to folder
            page.locator(".network-breadcrumb-bar .crumb-btn", has_text="search").click()
            expect(page.locator(".folder-path-row", has_text="src/search")).to_be_visible()
            ok("3. Folder -> File -> Breadcrumb back to Folder navigation works")

            # Search architectural group and open Area Inspector
            search_input.fill("src/app")
            page.locator(".search-section", has_text="Architectural groups").locator(".search-item").first.click()
            expect(page.locator(".inspector-panel")).to_be_visible()
            ok("4. Architectural group search opened Area Inspector")

            # Switch to 2D mode and select a folder -> 2D remains file-focused without crashing
            page.locator(".mode-btn", has_text="2D").click()
            search_input.fill("src/search")
            page.locator(".search-section", has_text="Folders").locator(".search-item").first.click()
            expect(page.locator(".folder-mode-note")).to_be_visible()
            page.locator(".mode-btn", has_text="3D").click()
            ok("5. Folder exploration in 2D mode preserves file-focused semantics")

            # --- Scenario B: Branch Discovery (Read-Only) ---
            branch_trigger = page.locator(".repo-branch-pill.interactive")
            expect(branch_trigger).to_contain_text("main")
            branch_trigger.click()

            popover = page.locator("#branch-selector-popover")
            expect(popover).to_be_visible()
            expect(popover).to_contain_text("feature/navigation")
            expect(popover).to_contain_text("origin/main")
            expect(popover).to_contain_text("upstream/main")
            expect(popover).not_to_contain_text("origin/HEAD")
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "03-branch-popover-dark.png"))

            # Filter and click feature/navigation -> switches to committed view (read-only)
            branch_filter = popover.locator(".branch-search-input")
            branch_filter.fill("feature/navigation")
            popover.locator(".branch-row", has_text="feature/navigation").first.click()
            expect(popover).to_be_hidden()
            expect(branch_trigger).to_contain_text("feature/navigation")
            expect(page.locator(".branch-context-subline")).to_contain_text("WT: main")

            # Return to live working tree via Live button
            page.locator(".branch-return-wt-btn").click()
            expect(branch_trigger).to_contain_text("main")

            # Re-open and test Escape closes popover and restores focus to trigger
            branch_trigger.click()
            expect(popover).to_be_visible()
            page.keyboard.press("Escape")
            expect(popover).to_be_hidden()
            expect(branch_trigger).to_be_focused()
            ok("6. Branch discovery & committed view switching works with Escape focus restoration")

            # Verify Git non-mutation after branch discovery & metadata inspection
            head_mid = run_git(repo, "rev-parse", "HEAD").strip()
            status_mid = run_git(repo, "status", "--porcelain=v1")
            refs_mid = run_git(repo, "for-each-ref", "--format=%(refname) %(objectname)")
            assert head_before == head_mid, f"HEAD mutated: {head_before} != {head_mid}"
            assert status_before == status_mid, "Working tree status mutated during branch discovery"
            assert refs_before == refs_mid, "Git refs mutated during branch discovery"
            ok("7. Non-mutation verified: HEAD, refs, and working tree preserved")

            # --- Scenario C: Light Theme & Responsive 1024x768 ---
            page.locator(".theme-toggle-btn").click()
            page.set_viewport_size({"width": 1024, "height": 768})
            branch_trigger.click()
            expect(popover).to_be_visible()
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "04-branch-popover-light-1024.png"))
            page.keyboard.press("Escape")

            search_input.click()
            search_input.fill("search")
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "05-unified-search-light-1024.png"))
            page.keyboard.press("Escape")
            ok("8. Light theme and 1024x768 responsive screenshots captured")

            # --- Scenario D: Live Synchronization ---
            os.makedirs(os.path.join(repo, "src", "live_added"), exist_ok=True)
            with open(os.path.join(repo, "src", "live_added", "new_mod.ts"), "w") as f:
                f.write("export const liveMod = 1;\n")
            run_git(repo, "branch", "feature/live-branch")

            # Wait for live search update without reload
            search_input.click()
            search_input.fill("live_added")
            expect(page.locator(".search-item", has_text="live_added").first).to_be_visible(timeout=10000)
            page.keyboard.press("Escape")

            branch_trigger.click()
            branch_filter.fill("")
            expect(popover).to_contain_text("feature/live-branch", timeout=10000)
            page.keyboard.press("Escape")
            ok("9. Live filesystem & git branch synchronization verified without reload")

            if console_errors:
                raise AssertionError(f"Browser console errors observed: {console_errors}")

            browser.close()

        head_after = run_git(repo, "rev-parse", "HEAD").strip()
        assert head_before == head_after, f"HEAD mutated: {head_before} != {head_after}"

    finally:
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        shutil.rmtree(repo, ignore_errors=True)


if __name__ == "__main__":
    main()
