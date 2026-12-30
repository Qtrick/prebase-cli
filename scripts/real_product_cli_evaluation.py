#!/usr/bin/env python3
"""
PreBase CLI — Hands-on Real-World Product Evaluation & Verification
Executes actual compiled CLI binary against 3 repository archetypes:
  Repo A: Small TypeScript Component & Dependency Fixture
  Repo B: Multi-Branch Rich Git History Topology (>50 commits)
  Repo C: Actual PreBase Codebase (Read-Only)
Exercises all real-use checklists across Network, 2D, and Temporal modes.
"""

import os
import sys
import time
import shutil
import tempfile
import subprocess
import urllib.request
import json
import re
from playwright.sync_api import sync_playwright, expect

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.join(ROOT_DIR, "scripts"))
from browser_test_helpers import resolve_prebase_binary, stop_server_process  # noqa: E402

BIN = str(resolve_prebase_binary(ROOT_DIR))
FAILURE_ARTIFACT_DIR = os.environ.get(
    "PREBASE_FAILURE_ARTIFACT_DIR", os.path.join(ROOT_DIR, "test-results", "failure-artifacts")
)
os.makedirs(FAILURE_ARTIFACT_DIR, exist_ok=True)

def mask_credentials(text: str) -> str:
    """Masks bootstrap tokens, session cookies, and bearer tokens in logs and traces."""
    if not text:
        return text
    text = re.sub(r'bootstrap=[A-Za-z0-9_-]+', 'bootstrap=[REDACTED]', text)
    text = re.sub(r'prebase_session(?:_\d+)?=[A-Za-z0-9_-]+', 'prebase_session=[REDACTED]', text)
    text = re.sub(r'x-prebase-session:\s*[^\r\n]+', 'x-prebase-session: [REDACTED]', text)
    text = re.sub(r'Bearer\s+[A-Za-z0-9_-]+', 'Bearer [REDACTED]', text)
    return text

def sanitized_excepthook(exc_type, exc_value, exc_traceback):
    import traceback
    tb_str = "".join(traceback.format_exception(exc_type, exc_value, exc_traceback))
    sys.stderr.write(mask_credentials(tb_str))

sys.excepthook = sanitized_excepthook

def capture_failure_artifacts(prefix: str, page, log_file_path: str, exc: Exception):
    log("FAIL-CAPTURE", f"Capturing sanitized failure artifacts for '{prefix}' to {FAILURE_ARTIFACT_DIR}...")
    try:
        if page:
            try:
                shot_path = os.path.join(FAILURE_ARTIFACT_DIR, f"{prefix}_failure.png")
                page.screenshot(path=shot_path, full_page=True)
                log("FAIL-CAPTURE", f"Screenshot saved -> {shot_path}")
            except Exception as e:
                log("FAIL-CAPTURE", f"Could not capture screenshot: {e}")

            try:
                dom_path = os.path.join(FAILURE_ARTIFACT_DIR, f"{prefix}_dom.html")
                with open(dom_path, "w", encoding="utf-8") as f:
                    f.write(mask_credentials(page.content()))
                log("FAIL-CAPTURE", f"DOM state saved -> {dom_path}")
            except Exception as e:
                log("FAIL-CAPTURE", f"Could not capture DOM: {e}")

        diag_path = os.path.join(FAILURE_ARTIFACT_DIR, f"{prefix}_diagnostics.json")
        diagnostics = {
            "timestamp": time.time(),
            "prefix": prefix,
            "error": mask_credentials(str(exc)),
            "current_url": mask_credentials(page.url) if page else None,
        }
        if page:
            try:
                diagnostics["network_meta"] = page.evaluate(
                    "() => fetch('/api/v1/network').then(r => r.json()).then(d => ({ revision: d.revision, node_count: d.nodes.length, edge_count: d.edges.length }))"
                )
            except Exception as e:
                diagnostics["network_meta_err"] = str(e)
            try:
                diagnostics["status_meta"] = page.evaluate("() => fetch('/api/v1/status').then(r => r.json())")
            except Exception as e:
                diagnostics["status_meta_err"] = str(e)

        try:
            with open(diag_path, "w", encoding="utf-8") as f:
                json.dump(diagnostics, f, indent=2)
            log("FAIL-CAPTURE", f"Diagnostics saved -> {diag_path}")
        except Exception as e:
            log("FAIL-CAPTURE", f"Could not save diagnostics: {e}")

        if log_file_path and os.path.exists(log_file_path):
            try:
                with open(log_file_path, "r", encoding="utf-8", errors="replace") as f:
                    raw_log = f.read()
                sanitized_log = mask_credentials(raw_log)
                log_out_path = os.path.join(FAILURE_ARTIFACT_DIR, f"{prefix}_server_sanitized.log")
                with open(log_out_path, "w", encoding="utf-8") as f:
                    f.write(sanitized_log)
                log("FAIL-CAPTURE", f"Sanitized logs saved -> {log_out_path}")
            except Exception as e:
                log("FAIL-CAPTURE", f"Could not save sanitized log: {e}")
    except Exception as capture_err:
        log("FAIL-CAPTURE", f"Failed while capturing failure artifacts: {capture_err}")

def log(step, msg):
    print(f"\x1b[36m[{step}]\x1b[0m {mask_credentials(str(msg))}", flush=True)

def success(msg):
    print(f"\x1b[32m[PASS]\x1b[0m {mask_credentials(str(msg))}", flush=True)

def fail(msg):
    print(f"\x1b[31m[FAIL]\x1b[0m {mask_credentials(str(msg))}", file=sys.stderr, flush=True)
    sys.exit(1)

def parse_startup_info(log_path):
    startup_url, bootstrap_token = None, None
    for _ in range(50):
        if os.path.exists(log_path):
            with open(log_path, "r") as f:
                content = f.read()
                for line in content.splitlines():
                    if "Server running at:" in line:
                        startup_url = line.split("Server running at:")[1].strip()
                        startup_url = re.sub(r'\x1b\[[0-9;]*[a-zA-Z]', '', startup_url)
                        if "bootstrap=" in startup_url:
                            bootstrap_token = startup_url.split("bootstrap=")[1].split("&")[0].split(" ")[0].strip()
                        break
        if startup_url and bootstrap_token:
            break
        time.sleep(0.1)
    return startup_url, bootstrap_token

def test_repository_a_small_deps(p):
    log("REPO-A", "Creating Small TypeScript Component & Dependency Fixture...")
    workspace = tempfile.mkdtemp(prefix="prebase-eval-workspaceA-")
    repo_dir = os.path.join(workspace, "repo")
    log_dir = os.path.join(workspace, "logs")
    os.makedirs(repo_dir, exist_ok=True)
    os.makedirs(log_dir, exist_ok=True)
    log_file_path = os.path.join(log_dir, "server.log")
    page = None
    browser = None
    proc = None
    try:
        # Create components, utils, isolated file, and unsupported file
        src = os.path.join(repo_dir, "src")
        comp = os.path.join(src, "components")
        utils = os.path.join(src, "utils")
        os.makedirs(comp, exist_ok=True)
        os.makedirs(utils, exist_ok=True)

        with open(os.path.join(utils, "math.ts"), "w") as f:
            f.write("export function sum(a: number, b: number) { return a + b; }\n")
        with open(os.path.join(comp, "Button.tsx"), "w") as f:
            f.write('import { sum } from "../utils/math";\nexport const Button = () => <button>{sum(1, 2)}</button>;\n')
        with open(os.path.join(comp, "Card.tsx"), "w") as f:
            f.write('import { Button } from "./Button";\nexport const Card = () => <div><Button /></div>;\n')
        with open(os.path.join(src, "index.ts"), "w") as f:
            f.write('import { Card } from "./components/Card";\nconsole.log(Card);\n')
        with open(os.path.join(src, "isolated.ts"), "w") as f:
            f.write('export const ISOLATED_FLAG = true;\n')
        with open(os.path.join(repo_dir, "build.log"), "w") as f:
            f.write('Build completed successfully.\n')

        # Test CLI default map launch with dynamic port allocation (port 0)
        log_file = open(log_file_path, "w")
        cmd = [BIN, "--port", "0", "--no-open", "map", repo_dir]
        proc = subprocess.Popen(cmd, stdout=log_file, stderr=subprocess.STDOUT)
        
        try:
            startup_url, token = parse_startup_info(log_file_path)
            assert startup_url and token, "Could not acquire startup URL"
            success("CLI started on Repo A with dynamic port allocation")

            browser = p.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width": 1280, "height": 800})
            page.goto(startup_url, wait_until="domcontentloaded")
            expect(page.locator(".status-indicator:has-text('Index Ready')")).to_be_visible(timeout=10000)
            success("Browser loaded Repo A with Ready index")

            # 1. Verify exact graph topology & isolated file behavior via browser session
            snap = page.evaluate("() => fetch('/api/v1/network').then(r => r.json())")
            nodes = {n["id"]: n for n in snap["nodes"]}
            assert "src/index.ts" in nodes, "src/index.ts must exist in graph nodes"
            assert "src/components/Card.tsx" in nodes, "src/components/Card.tsx must exist"
            assert "src/components/Button.tsx" in nodes, "src/components/Button.tsx must exist"
            assert "src/utils/math.ts" in nodes, "src/utils/math.ts must exist"
            assert "src/isolated.ts" in nodes, "src/isolated.ts must exist"
            assert "build.log" in nodes, "build.log must exist as discovered file"

            # Check isolated node semantics
            assert nodes["src/isolated.ts"]["direct_dependency_count"] == 0
            assert nodes["src/isolated.ts"]["direct_dependent_count"] == 0

            # Check exact directed edge topology (index -> Card -> Button -> math)
            edges = [(e["source_file_id"], e["target_file_id"]) for e in snap["edges"]]
            assert ("src/index.ts", "src/components/Card.tsx") in edges
            assert ("src/components/Card.tsx", "src/components/Button.tsx") in edges
            assert ("src/components/Button.tsx", "src/utils/math.ts") in edges
            assert len(edges) == 3, f"Expected exactly 3 edges, got {len(edges)}: {edges}"
            success("Exact graph topology, dependencies, evidence, and isolated node verified")

            # 2. Verify Network Canvas rendered
            expect(page.locator(".network-canvas")).to_be_visible(timeout=5000)
            
            # 3. Select node via search with camera orientation verification
            cam_before = page.evaluate("() => window.__prebaseNetworkDebug ? window.__prebaseNetworkDebug.getCamera() : null")
            assert cam_before is not None, "window.__prebaseNetworkDebug must be available"

            search_input = page.locator(".search-input")
            search_input.fill("Card")
            page.wait_for_selector("#search-dropdown-list", timeout=5000)
            page.locator(".search-item:has-text('Card.tsx')").first.click()
            expect(page.locator(".inspector-panel")).to_contain_text("Card.tsx", timeout=5000)

            cam_after = page.evaluate("() => window.__prebaseNetworkDebug ? window.__prebaseNetworkDebug.getCamera() : null")
            assert cam_after is not None, "window.__prebaseNetworkDebug must be available"
            assert abs(cam_before['yaw'] - cam_after['yaw']) < 1e-4, f"Yaw changed: {cam_before['yaw']} vs {cam_after['yaw']}"
            assert abs(cam_before['pitch'] - cam_after['pitch']) < 1e-4, f"Pitch changed: {cam_before['pitch']} vs {cam_after['pitch']}"
            assert abs(cam_before['zoom'] - cam_after['zoom']) < 1e-4, f"Zoom changed: {cam_before['zoom']} vs {cam_after['zoom']}"
            assert abs(cam_before['panX'] - cam_after['panX']) < 1e-4, f"PanX changed: {cam_before['panX']} vs {cam_after['panX']}"
            assert abs(cam_before['panY'] - cam_after['panY']) < 1e-4, f"PanY changed: {cam_before['panY']} vs {cam_after['panY']}"
            success("Search selection found and selected Card.tsx with strict camera orientation preservation assertion")

            # 4. Direct 2D Exploration
            page.locator("button.mode-btn:has-text('2D Graph')").click()
            page.locator(".network-2d-mode-bar").get_by_role("radio", name="Relationships", exact=True).click()
            expect(page.locator(".relationship-container")).to_be_visible(timeout=5000)
            success("Switched to 2D Relationship Explorer")

            # Verify direct dependencies (Button.tsx) and dependents (index.ts)
            expect(page.locator(".inspector-panel")).to_contain_text("Button.tsx", timeout=5000)
            expect(page.locator(".inspector-panel")).to_contain_text("index.ts", timeout=5000)
            success("Card.tsx direct dependencies and dependents accurately confirmed")

            # 5. Non-optional Refocus on Button.tsx and Back navigation
            button_rel = page.locator(".inspector-panel .relation-item-btn:has-text('Button.tsx')")
            expect(button_rel).to_be_visible(timeout=5000)
            button_rel.click()

            refocus_btn = page.locator("button.refocus-2d-btn:has-text('Focus relationships here')")
            expect(refocus_btn).to_be_visible(timeout=5000)
            refocus_btn.click()
            expect(page.locator(".inspector-panel h3.file-name")).to_have_text("Button.tsx", timeout=5000)

            back_btn = page.locator("button.hud-btn.back-btn")
            expect(back_btn).to_be_visible(timeout=5000)
            back_btn.click()
            expect(page.locator(".inspector-panel h3.file-name")).to_have_text("Card.tsx", timeout=5000)
            success("2D Refocus on neighbor and Back navigation verified (non-optional assertion passed)")

            # 6. Return to 3D
            page.locator("button.mode-btn:has-text('3D Overview')").click()
            expect(page.locator(".network-canvas")).to_be_visible(timeout=5000)
            success("Returned from 2D to 3D Overview")

            browser.close()
            browser = None
        except Exception as exc:
            capture_failure_artifacts("repoA", page, log_file_path, exc)
            raise exc
        finally:
            if browser:
                browser.close()
            if proc:
                proc.terminate()
                proc.wait(timeout=5)
            log_file.close()
    finally:
        shutil.rmtree(workspace, ignore_errors=True)

def test_repository_b_rich_git(p):
    log("REPO-B", "Testing Multi-Branch Rich Git History (>50 commits)...")
    workspace = tempfile.mkdtemp(prefix="prebase-eval-workspaceB-")
    repo_dir = os.path.join(workspace, "repo")
    log_dir = os.path.join(workspace, "logs")
    os.makedirs(repo_dir, exist_ok=True)
    os.makedirs(log_dir, exist_ok=True)
    log_file_path = os.path.join(log_dir, "server.log")
    page = None
    browser = None
    proc = None
    try:
        git = lambda *args: subprocess.check_call(
            ["git"] + list(args), cwd=repo_dir, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
        git("init", "-b", "main")
        git("config", "user.name", "Eval User")
        git("config", "user.email", "eval@prebase.dev")

        src = os.path.join(repo_dir, "src")
        os.makedirs(src, exist_ok=True)
        with open(os.path.join(src, "app.ts"), "w") as f:
            f.write("console.log('init');\n")
        git("add", ".")
        git("commit", "-m", "feat: initial commit")

        # Feature branch
        git("checkout", "-b", "feature/service")
        with open(os.path.join(src, "service.ts"), "w") as f:
            f.write("export const apiService = () => 'ok';\n")
        git("add", ".")
        git("commit", "-m", "feat: add apiService")

        git("checkout", "main")
        git("merge", "--no-ff", "feature/service", "-m", "merge: feature/service into main")

        for i in range(1, 52):
            with open(os.path.join(repo_dir, "LOG.md"), "a") as f:
                f.write(f"Entry {i}\n")
            git("add", "LOG.md")
            git("commit", "-m", f"chore: entry {i}")

        log_file = open(log_file_path, "w")
        cmd = [BIN, "--port", "0", "--no-open", "history", repo_dir]
        proc = subprocess.Popen(cmd, stdout=log_file, stderr=subprocess.STDOUT)
        
        try:
            startup_url, token = parse_startup_info(log_file_path)
            assert startup_url and token, "Could not acquire startup URL"
            success("CLI started on Repo B in history mode")

            browser = p.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width": 1280, "height": 800})
            page.goto(startup_url, wait_until="domcontentloaded")
            expect(page.locator(".status-indicator:has-text('Index Ready')")).to_be_visible(timeout=10000)

            # Verify initial overview in inspector before commit selection
            expect(page.locator(".inspector-panel")).to_contain_text("Git History Overview", timeout=5000)
            expect(page.locator(".inspector-panel")).to_contain_text("50 of 54 commits loaded", timeout=5000)
            success("Contextual Temporal Overview rendered prior to commit selection")

            # Click commit dot via actual mouse
            canvas = page.locator(".temporal-canvas-container canvas")
            box = canvas.bounding_box()
            pos = page.evaluate("() => window.__prebaseTemporalDebug ? window.__prebaseTemporalDebug.getScreenPosition(0) : null")
            assert pos, "Screen position for commit 0 must exist"
            page.mouse.click(box["x"] + pos["x"], box["y"] + pos["y"])
            expect(page.locator(".inspector-panel .sha-text")).to_be_visible(timeout=5000)
            success("CommitInspector displayed via real pointer event")

            # Pagination
            page.locator(".pagination-btn:has-text('Load older commits')").click()
            expect(page.locator(".temporal-header-info")).to_contain_text("54 of 54", timeout=10000)
            success("Loaded remaining commits via anchor pagination")

            # Live commit test while browser is open
            with open(os.path.join(repo_dir, "LOG.md"), "a") as f:
                f.write("Live commit\n")
            git("add", "LOG.md")
            git("commit", "-m", "feat: 55th live commit")
            expect(page.locator(".temporal-header-info")).to_contain_text("55", timeout=15000)
            success("Live Git commit detected via SSE without page reload")

            browser.close()
            browser = None
        except Exception as exc:
            capture_failure_artifacts("repoB", page, log_file_path, exc)
            raise exc
        finally:
            if browser:
                browser.close()
            if proc:
                proc.terminate()
                proc.wait(timeout=5)
            log_file.close()
    finally:
        shutil.rmtree(workspace, ignore_errors=True)

def test_repository_c_read_only_prebase(p):
    log("REPO-C", "Launching PreBase against its own codebase (read-only)...")
    log_dir = tempfile.mkdtemp(prefix="prebase-eval-logsC-")
    log_file_path = os.path.join(log_dir, "prebase-self.log")
    log_file = open(log_file_path, "w")
    isolated_copy = tempfile.mkdtemp(prefix="prebase-eval-repoC-copy-")
    shutil.copytree(
        ROOT_DIR,
        isolated_copy,
        dirs_exist_ok=True,
        ignore=shutil.ignore_patterns(".prebase", "target", "node_modules", "test-results", ".git", ".reference"),
    )
    target_repo = isolated_copy
    log("REPO-C", "Evaluating a faithful isolated source copy; the user's daemon is untouched")
    page = None
    browser = None
    proc = None
    cmd = [BIN, "--port", "0", "--no-open", "map", target_repo]
    proc = subprocess.Popen(cmd, stdout=log_file, stderr=subprocess.STDOUT)
    try:
        startup_url, token = parse_startup_info(log_file_path)
        assert startup_url and token, "Could not acquire startup URL"
        success("CLI started on actual PreBase repository")

        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.goto(startup_url, wait_until="domcontentloaded")
        expect(page.locator(".status-indicator:has-text('Index Ready')")).to_be_visible(timeout=15000)
        success("PreBase repository indexed and browser loaded")

        # Verify areas in PreBase
        expect(page.locator(".network-canvas")).to_be_visible(timeout=5000)
        expect(page.locator(".inspector-panel")).to_contain_text("PreBase", timeout=5000)
        success("PreBase architectural areas and overview verified")

        # Verify search works in real repo
        search = page.locator(".search-input")
        search.fill("App.tsx")
        page.wait_for_selector("#search-dropdown-list", timeout=5000)
        expect(page.locator(".search-item:has-text('App.tsx')").first).to_be_visible(timeout=5000)
        page.locator(".search-item:has-text('App.tsx')").first.click()
        expect(page.locator(".inspector-panel")).to_contain_text("App.tsx", timeout=5000)
        success("Search and node selection confirmed on real codebase")

        # Test responsive layouts
        for w, h in [(1024, 768), (1280, 800), (1440, 900), (1920, 1080)]:
            page.set_viewport_size({"width": w, "height": h})
            time.sleep(0.2)
            expect(page.locator(".network-canvas")).to_be_visible()
            expect(page.locator(".inspector-panel")).to_be_visible()
        success("Responsive layouts verified (1024x768 to 1920x1080)")

        browser.close()
        browser = None
    except Exception as exc:
        capture_failure_artifacts("repoC", page, log_file_path, exc)
        raise exc
    finally:
        if browser:
            browser.close()
        if proc:
            proc.terminate()
            proc.wait(timeout=5)
        log_file.close()
        shutil.rmtree(log_dir, ignore_errors=True)
        if isolated_copy:
            shutil.rmtree(isolated_copy, ignore_errors=True)

def test_failure_behaviors():
    log("FAILURES", "Testing error handling & failure behaviors...")
    
    # 1. Invalid repository path
    res = subprocess.run([BIN, "--no-open", "map", "/nonexistent/path/for/sure"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert res.returncode != 0, "CLI must fail on non-existent path"
    success("Non-existent repository path rejected with non-zero exit code")

    # 2. Arbitrary non-project directory rejection (strict project validation)
    tmp_empty = tempfile.mkdtemp()
    try:
        res_empty = subprocess.run([BIN, "--no-open", "map", tmp_empty], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert res_empty.returncode != 0, "CLI must reject arbitrary non-project directory"
        success("Arbitrary non-project directory rejected with non-zero exit code")
    finally:
        shutil.rmtree(tmp_empty, ignore_errors=True)

    # 3. No-watch mode with dynamic port allocation (port 0) on a valid project
    tmp_proj = tempfile.mkdtemp()
    try:
        with open(os.path.join(tmp_proj, "package.json"), "w") as f:
            f.write('{"name": "eval-no-watch", "version": "1.0.0"}')
        os.makedirs(os.path.join(tmp_proj, "src"), exist_ok=True)
        with open(os.path.join(tmp_proj, "src", "index.ts"), "w") as f:
            f.write("export const ready = true;\n")

        proc = subprocess.Popen([BIN, "--port", "0", "--no-open", "--no-watch", "map", tmp_proj], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(1.0)
        assert proc.poll() is None, "Server must remain running in --no-watch mode"
        proc.terminate()
        proc.wait(timeout=5)
        success("--no-watch mode launches cleanly on port 0 and terminates gracefully")
    finally:
        shutil.rmtree(tmp_proj, ignore_errors=True)

def main():
    print("=" * 80)
    print("PreBase CLI — Hands-on Real-World Product Evaluation")
    print("=" * 80)

    if not os.path.exists(BIN):
        fail(f"Executable not found at {BIN}")

    with sync_playwright() as p:
        test_repository_a_small_deps(p)
        test_repository_b_rich_git(p)
        test_repository_c_read_only_prebase(p)
        test_failure_behaviors()

    print("=" * 80)
    print("\x1b[32mALL REAL-WORLD PRODUCT EVALUATION CHECKS PASSED!\x1b[0m")
    print("=" * 80)

if __name__ == "__main__":
    main()

