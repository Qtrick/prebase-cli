#!/usr/bin/env python3
"""Real browser structural comparison against a disposable, read-only Git fixture."""
import json
import os
import queue
import re
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from verify_revision_and_comparison_browser import BIN, find_available_port, run_git

ROOT = Path(__file__).resolve().parent.parent
ARTIFACTS = ROOT / "test-results" / "architecture-comparison"


def fixture():
    root = tempfile.mkdtemp(prefix="prebase_architecture_")
    run_git(root, "init", "-b", "main")
    run_git(root, "config", "user.name", "Architecture Fixture")
    run_git(root, "config", "user.email", "fixture@prebase.dev")
    for name in ("x", "y", "z"):
        Path(root, "src", name).mkdir(parents=True)
    Path(root, "package.json").write_text('{"name":"architecture-fixture"}')
    Path(root, "src/x/a.ts").write_text("import { b } from '../y/b';\nexport const a = b;\n")
    Path(root, "src/y/b.ts").write_text("import { a } from '../x/a';\nexport const b = a;\n" + "\n".join(f"export const stable{i} = {i};" for i in range(20)))
    Path(root, "src/y/c.ts").write_text("export const c = 1;\n")
    run_git(root, "add", "-A")
    run_git(root, "commit", "-m", "base: static cycle and cross-area imports")
    base = run_git(root, "rev-parse", "HEAD").strip()
    run_git(root, "checkout", "-b", "feature/architecture")
    Path(root, "src/x/a.ts").write_text("import { c } from '../y/c';\nexport const a = c;\n")
    Path(root, "src/y/b.ts").rename(Path(root, "src/z/moved.ts"))
    run_git(root, "add", "-A")
    run_git(root, "commit", "-m", "change: redirect import, move member, resolve cycle")
    target = run_git(root, "rev-parse", "HEAD").strip()
    run_git(root, "checkout", "main")
    Path(root, "dirty.txt").write_text("Working tree must remain untouched.\n")
    return root, base, target


def main():
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    root, base, target = fixture()
    before = run_git(root, "status", "--porcelain=v1")
    refs_before = run_git(root, "show-ref")
    head_before = run_git(root, "rev-parse", "HEAD")
    proc = None
    try:
        proc = subprocess.Popen([BIN, "map", root, "--port", str(find_available_port()), "--no-open"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        lines = queue.Queue()
        def pump():
            for line in proc.stdout:
                lines.put(line)
        threading.Thread(target=pump, daemon=True).start()
        url = None
        for _ in range(300):
            try:
                line = lines.get(timeout=0.1)
            except queue.Empty:
                continue
            match = re.search(r"http://127\.0\.0\.1:\d+/\?bootstrap=[A-Za-z0-9_-]+", line)
            if match:
                url = match.group()
                break
        assert url, "Isolated executable did not return its authenticated startup URL"
        origin = url.split("/?", 1)[0]
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(url, wait_until="domcontentloaded")
            expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=20000)
            response = page.request.get(f"{origin}/api/v1/git/compare/architecture?base={base}&target={target}")
            assert response.ok, response.status
            data = response.json()
            counts = data["delta"]["relationship_counts"]
            assert counts["added"] == 1 and counts["removed"] == 1 and counts["unchanged"] == 1, counts
            assert any(c["status"] == "resolved" for c in data["delta"]["cycles"])
            assert any(f["renamed"] for f in data["delta"]["files"])
            page.locator(".branch-compare-trigger-btn").click()
            section = page.get_by_role("region", name="Architectural comparison")
            expect(section).to_contain_text("1 added", timeout=20000)
            expect(section).to_contain_text("1 removed")
            expect(section).to_contain_text("1 cycle changes")
            for theme in ("dark", "light"):
                actual = page.locator("html").get_attribute("data-theme")
                if actual != theme:
                    page.locator(".theme-toggle-btn").click()
                for lens in ("Relationships", "Areas", "Cycles"):
                    section.get_by_role("button", name=lens, exact=True).click()
                    expect(section.get_by_role("button", name=lens, exact=True)).to_have_attribute("aria-pressed", "true")
                    page.screenshot(path=str(ARTIFACTS / f"{theme}-{lens.lower()}.png"))
                section.get_by_role("button", name="Relationships", exact=True).click()
                removed = section.locator(".architecture-list button", has=page.locator(".architecture-status.removed")).first
                removed.click()
                detail = section.locator(".architecture-detail")
                expect(detail).to_contain_text("removed relationship")
                expect(detail).to_contain_text("../y/b")
                expect(detail).to_contain_text("Line 1:1")
                expect(detail).to_contain_text("No relationship in this side.")
                page.screenshot(path=str(ARTIFACTS / f"{theme}-removed-evidence.png"))
                detail.get_by_role("button", name="Back to architecture overview").click()
                page.set_viewport_size({"width": 1024, "height": 768})
                assert section.evaluate("e => e.scrollWidth <= e.clientWidth + 2"), "Architecture content overflows inspector"
                style = section.locator(".architecture-list button").first.evaluate("e => {const s=getComputedStyle(e);return {padding:parseFloat(s.paddingTop),color:s.color,bg:s.backgroundColor}}")
                assert style["padding"] >= 8, style
                page.screenshot(path=str(ARTIFACTS / f"{theme}-narrow.png"))
                page.set_viewport_size({"width": 1440, "height": 900})
            root_data = page.request.get(f"{origin}/api/v1/git/compare/architecture?commit={base}").json()
            assert root_data["effective_base_commit"] is None
            assert root_data["delta"]["relationship_counts"]["removed"] == 0
            assert root_data["delta"]["relationship_counts"]["added"] == 2
            assert not errors, errors
            browser.close()
        assert run_git(root, "status", "--porcelain=v1") == before
        assert run_git(root, "show-ref") == refs_before
        assert run_git(root, "rev-parse", "HEAD") == head_before
        (ARTIFACTS / "observed.json").write_text(json.dumps({"counts": counts, "git_unchanged": True, "browser_errors": errors, "themes": ["dark", "light"], "viewports": [1440, 1024]}, indent=2))
        print("PASS: actual structural comparison, rename/area/cycle facts, base-only evidence, themes, narrow styles, root baseline, read-only Git")
    finally:
        if proc and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    main()
