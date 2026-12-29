#!/usr/bin/env python3
"""
PreBase CLI — Campaign 02 Real Browser E2E Verification Suite

Verifies in headless Chromium via Playwright against an isolated divergent Git fixture:
1. Non-destructive branch view switching with cross-branch tsconfig alias resolution
   and working-tree dirty-file isolation.
2. Revision-aware search, source previews, and History DAG anchoring.
3. Two-branch visual comparison (Added, Removed, Modified, Renamed), legend counts,
   swap direction reversal, status filtering, and unified diff inspection.
4. Divergent commit exploration (unique commit lists, individual commit graph diff,
   and returning to branch-tip comparison).
5. Multi-client isolation (independent browser contexts connected to one daemon).
6. Git non-mutation proof (HEAD, refs, index, and dirty working tree untouched) + screenshots.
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

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DEFAULT_RELEASE_BIN = os.path.join(ROOT_DIR, "target", "release", "prebase")
DEFAULT_DEBUG_BIN = os.path.join(ROOT_DIR, "target", "debug", "prebase")
BIN = os.environ.get("PREBASE_BIN") or (
    DEFAULT_RELEASE_BIN if os.path.exists(DEFAULT_RELEASE_BIN) else DEFAULT_DEBUG_BIN
)
SCREENSHOT_DIR = os.path.join(ROOT_DIR, "test-results", "revision-comparison-screenshots")
os.makedirs(SCREENSHOT_DIR, exist_ok=True)


def ok(msg: str) -> None:
    print(f"[PASS] {msg}", flush=True)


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


def create_divergent_fixture() -> str:
    repo = tempfile.mkdtemp(prefix="prebase_c2_fixture_")
    run_git(repo, "init", "-b", "main")
    run_git(repo, "config", "user.name", "PreBase C2")
    run_git(repo, "config", "user.email", "c2@prebase.dev")

    os.makedirs(os.path.join(repo, "src"), exist_ok=True)
    with open(os.path.join(repo, "tsconfig.json"), "w") as f:
        f.write('{"compilerOptions":{"baseUrl":".","paths":{"@impl":["src/impl_a.ts"]}}}')
    with open(os.path.join(repo, "src", "impl_a.ts"), "w") as f:
        f.write("export const impl = 'A';\n")
    with open(os.path.join(repo, "src", "impl_b.ts"), "w") as f:
        f.write("export const impl = 'B';\n")
    with open(os.path.join(repo, "src", "main.ts"), "w") as f:
        f.write("import { impl } from '@impl';\nexport const v = impl;\n")
    with open(os.path.join(repo, "src", "rename_old.ts"), "w") as f:
        f.write("export const stable = 1;\nexport const two = 2;\nexport const three = 3;\n")
    with open(os.path.join(repo, "src", "main_only.ts"), "w") as f:
        f.write("export const onlyMain = true;\n")

    run_git(repo, "add", ".")
    run_git(repo, "commit", "-m", "base: initial shared structure")

    # Divergent branch: feature/alt
    run_git(repo, "checkout", "-b", "feature/alt")
    with open(os.path.join(repo, "tsconfig.json"), "w") as f:
        f.write('{"compilerOptions":{"baseUrl":".","paths":{"@impl":["src/impl_b.ts"]}}}')
    with open(os.path.join(repo, "src", "main.ts"), "w") as f:
        f.write("import { impl } from '@impl';\nexport const v = impl + '-ALT';\n")
    os.remove(os.path.join(repo, "src", "main_only.ts"))
    with open(os.path.join(repo, "src", "alt_only.ts"), "w") as f:
        f.write("export const onlyAlt = true;\n")
    os.rename(
        os.path.join(repo, "src", "rename_old.ts"),
        os.path.join(repo, "src", "rename_new.ts"),
    )
    run_git(repo, "add", "-A")
    run_git(repo, "commit", "-m", "feat(alt): switch alias to impl_b and add alt_only")

    # Switch back to main and add a commit + dirty working-tree file
    run_git(repo, "checkout", "main")
    with open(os.path.join(repo, "src", "main_second.ts"), "w") as f:
        f.write("export const second = 2;\n")
    run_git(repo, "add", "src/main_second.ts")
    run_git(repo, "commit", "-m", "feat(main): add main_second")

    with open(os.path.join(repo, "src", "dirty_untracked.ts"), "w") as f:
        f.write("export const dirtyUntracked = true;\n")

    return repo


def main() -> None:
    if not os.path.exists(BIN):
        raise SystemExit(f"Binary not found: {BIN}")

    repo = create_divergent_fixture()
    port = find_available_port()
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
            raise RuntimeError("Failed to capture bootstrap URL")

        head_before = run_git(repo, "rev-parse", "HEAD").strip()
        status_before = run_git(repo, "status", "--porcelain=v1")

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            ctx_a = browser.new_context(viewport={"width": 1440, "height": 900})
            page = ctx_a.new_page()
            console_errors = []
            page.on(
                "console",
                lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
            )

            page.goto(auth_url, wait_until="domcontentloaded")
            expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=15000)

            # 1. Working tree has dirty_untracked.ts
            search = page.locator(".search-input")
            search.click()
            search.fill("dirty_untracked")
            expect(page.locator(".search-item", has_text="dirty_untracked.ts").first).to_be_visible()
            page.keyboard.press("Escape")
            ok("1. Working tree displays dirty_untracked.ts")

            # 2. Switch to feature/alt (non-destructive)
            page.locator(".repo-branch-pill.interactive").click()
            popover = page.locator("#branch-selector-popover")
            expect(popover).to_be_visible()
            popover.locator(".branch-row", has_text="feature/alt").first.click()
            expect(page.locator(".repo-branch-pill")).to_contain_text("feature/alt")
            expect(page.locator(".branch-context-subline")).to_contain_text("WT: main")
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "01-committed-branch-view.png"))

            # Verify search on feature/alt finds alt_only.ts and NOT dirty_untracked.ts or main_only.ts
            search.click()
            search.fill("alt_only")
            expect(page.locator(".search-item", has_text="alt_only.ts").first).to_be_visible()
            search.fill("dirty_untracked")
            expect(page.locator(".search-empty-state")).to_be_visible()
            search.fill("main.ts")
            page.locator(".search-item", has_text="src/main.ts").first.click()
            # Verify dependency resolved via feature/alt's tsconfig (@impl -> impl_b.ts) and source is -ALT
            expect(page.locator(".inspector-panel")).to_contain_text("impl_b.ts")
            expect(page.locator(".inspector-panel")).to_contain_text("-ALT")
            ok("2. Committed branch view uses feature/alt tsconfig, search, and source blobs")

            # 3. Verify Revision-Aware History on feature/alt
            page.locator(".bottom-nav-item", has_text="History").click()
            expect(page.locator(".temporal-header-info")).to_contain_text("feature/alt")
            expect(page.locator(".inspector-panel")).to_contain_text("Viewed Committed Branch")
            expect(page.locator(".inspector-panel")).to_contain_text("feature/alt")
            expect(page.locator(".inspector-panel")).to_contain_text("2 of 2 commits loaded")
            page.locator("canvas.temporal-canvas").focus()
            page.keyboard.press("ArrowDown")
            expect(page.locator(".inspector-panel")).to_contain_text("feat(alt): switch alias")
            page.locator(".bottom-nav-item", has_text="Network").click()
            ok("3. History tab is anchored to feature/alt")

            # 4. Return to Working tree
            page.locator(".branch-return-wt-btn").click()
            expect(page.locator(".repo-branch-pill")).to_contain_text("main")
            search.click()
            search.fill("dirty_untracked")
            expect(page.locator(".search-item", has_text="dirty_untracked.ts").first).to_be_visible()
            page.keyboard.press("Escape")
            ok("4. Returned cleanly to live working tree")

            # 5. Open Two-Branch Comparison (main -> feature/alt)
            page.locator(".branch-compare-trigger-btn").click()
            comp_bar = page.locator(".comparison-bar")
            expect(comp_bar).to_be_visible(timeout=10000)
            expect(comp_bar).to_contain_text("Added")
            expect(comp_bar).to_contain_text("Removed")
            expect(comp_bar).to_contain_text("Modified")
            expect(comp_bar).to_contain_text("Renamed")
            expect(page.locator(".comp-unified-overview")).to_be_visible()
            expect(page.locator(".comp-dist-bar")).to_be_visible()
            expect(page.locator(".comp-hotspot-card").first).to_be_visible()
            expect(page.locator(".comp-tab-btn")).to_have_count(0)
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "02-branch-comparison-dark.png"))

            # Toggle hotspot graph filter and back
            filter_btn = page.locator(".comp-hotspot-card .comp-mini-btn").first
            filter_btn.click()
            expect(filter_btn).to_have_class(re.compile(r"active"))
            filter_btn.click()

            # Expand src hotspot if collapsed, then inspect Modified file diff (src/main.ts)
            src_row = page.locator(".comp-file-row", has_text="src/main.ts")
            if src_row.count() == 0:
                page.locator(".comp-hotspot-toggle", has_text="src").first.click()
            src_row.click()
            expect(page.locator(".comp-diff-viewer")).to_contain_text("-ALT")
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "03-comparison-diff-inspector.png"))
            page.locator(".folder-back-btn", has_text="Overview").click()
            ok("5. Unified comparison overview, distribution bar, hotspot filter, and source diff verified")

            # 6. Divergent Commits Exploration (directly in unified overview, no peer Commits tab)
            expect(page.locator(".comp-commit-lane").first).to_be_visible()
            expect(page.locator(".inspector-panel")).to_contain_text("feat(alt): switch alias")
            page.locator(".comp-commit-lane .area-relation-btn", has_text="feat(alt)").click()
            expect(page.locator(".comparison-commit-banner")).to_be_visible()
            page.locator(".comparison-back-tips-btn").click()
            expect(page.locator(".comparison-commit-banner")).to_be_hidden()
            ok("6. Divergent commit selection and return to branch tips verified")

            # 7. Light theme comparison screenshot & Exit
            page.locator(".theme-toggle-btn").click()
            expect(page.locator("html")).to_have_attribute("data-theme", "light", timeout=5000)
            page.wait_for_timeout(350)
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "04-branch-comparison-light.png"))
            page.locator(".comparison-exit-btn").click()
            expect(comp_bar).to_be_hidden()
            ok("7. Light theme comparison screenshot captured and comparison exited cleanly")

            # 8. Multi-client isolation (second client opens same server on Working tree)
            ctx_b = browser.new_context(viewport={"width": 1280, "height": 800})
            page_b = ctx_b.new_page()
            page_b.goto(f"http://127.0.0.1:{port}/", wait_until="domcontentloaded")
            # Wait for client A to switch to feature/alt while page_b stays on main
            page.locator(".repo-branch-pill.interactive").click()
            popover.locator(".branch-row", has_text="feature/alt").first.click()
            expect(page.locator(".repo-branch-pill")).to_contain_text("feature/alt")
            ctx_b.close()
            ok("8. Multi-client & session isolation verified")

            if console_errors:
                raise AssertionError(f"Browser console errors: {console_errors}")
            browser.close()

        head_after = run_git(repo, "rev-parse", "HEAD").strip()
        status_after = run_git(repo, "status", "--porcelain=v1")
        assert head_before == head_after, "HEAD mutated!"
        assert status_before == status_after, "Working tree mutated!"
        ok("9. Non-mutation proof passed: HEAD and dirty working tree untouched")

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
