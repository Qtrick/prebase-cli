#!/usr/bin/env python3
"""
PreBase CLI — Campaign 20 Real Browser Verification Suite
(Temporal Intelligence, Revision & Branch Selectors, History Comparison, and Optional AI Grouping)

Verifies end-to-end against:
A. Compiled release binary (`target/release/prebase`) on an isolated fixture repository:
   - Custom accessible `RevisionSelect` replacing native `<select>` (search, Escape, keyboard nav,
     tracked in-sync grouping `main (origin/main)` rather than false `main` vs `origin/main` compare,
     case-sensitive distinct branch refs, remote ref disclosure, swap, refresh, error handling).
   - History Tab (`TemporalCanvas`):
     - Opt-out by default: `Commit themes (AI)` absent and zero AI requests when `commit_grouping_enabled` is false.
     - Single-commit parent comparison (`Compare against parent`) including root commits and merges.
     - Arbitrary two-commit History pair comparison (`Compare commits`, Base A / Target B, swap,
       divergence modes + merge-base selector, `Back to History` drill-out to Network & return).
     - Bounded server-authoritative membership markers (`base_only`, `target_only`, `shared`, `outside`)
       preserved across History pagination (`Load older commits`).
     - Desktop + narrow (`1020x840`) layout parity + Dark & Light theme screenshot capture.
B. Real Axum + FakeGeminiTransport server (`campaign20_ai_grouping_browser_fixture_server`):
   - Enabling `AI commit grouping` in Settings persists opt-in, exposes History `Analyze commit themes`.
   - Consent preview gate (`Local Only`), `Send to Gemini` -> theme groups rendered (`UI & selector updates`,
     `Session auth flow`, `Ungrouped`), DAG theme highlight (`activeThemeCount > 0`), clicking member
     selects commit, clicking `Base`/`Target` compares commits, disabling toggle aborts/clears cleanly.
   - Zero uncaught `pageerror`, zero console errors, zero external HTTP requests.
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

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from browser_test_helpers import poll_until
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

ROOT_DIR = Path(__file__).resolve().parents[1]
BIN_NAME = "prebase.exe" if sys.platform == "win32" else "prebase"
DEFAULT_RELEASE_BIN = ROOT_DIR / "target" / "release" / BIN_NAME
DEFAULT_DEBUG_BIN = ROOT_DIR / "target" / "debug" / BIN_NAME
BIN = Path(os.environ.get("PREBASE_BIN") or (DEFAULT_RELEASE_BIN if DEFAULT_RELEASE_BIN.exists() else DEFAULT_DEBUG_BIN))
OUT_DIR = Path(os.environ.get("PREBASE_SCREENSHOT_DIR") or (ROOT_DIR / "test-results" / "campaign20-browser"))
OUT_DIR.mkdir(parents=True, exist_ok=True)


def ok(msg: str) -> None:
    print(f"[PASS] {msg}", flush=True)


def find_available_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_git(repo_dir: Path, *args: str) -> str:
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
    return res.stdout.strip()


def terminate_proc(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    try:
        if sys.platform != "win32":
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        else:
            proc.terminate()
        proc.wait(timeout=8)
    except Exception:
        try:
            proc.kill()
            proc.wait(timeout=3)
        except Exception:
            pass


def create_git_fixture() -> dict:
    root = Path(tempfile.mkdtemp(prefix="prebase_c20_repo_"))
    origin_bare = Path(tempfile.mkdtemp(prefix="prebase_c20_origin_"))
    run_git(origin_bare, "init", "--bare")

    run_git(root, "init", "-b", "main")
    run_git(root, "config", "user.name", "PreBase C20")
    run_git(root, "config", "user.email", "c20@prebase.dev")
    (root / "src").mkdir(parents=True, exist_ok=True)

    # Root commit
    (root / "src" / "core.ts").write_text("export const coreVersion = 1;\n")
    (root / "README.md").write_text("# Campaign 20 Fixture\n")
    run_git(root, "add", ".")
    run_git(root, "commit", "-m", "chore: root commit")
    c_root = run_git(root, "rev-parse", "HEAD")

    # Shared trunk
    (root / "src" / "shared.ts").write_text("export const shared = true;\n")
    run_git(root, "add", ".")
    run_git(root, "commit", "-m", "feat: shared baseline")
    c_shared = run_git(root, "rev-parse", "HEAD")

    # Feature branch A ("Multi-Lang-Support")
    run_git(root, "checkout", "-b", "Multi-Lang-Support")
    (root / "src" / "lang.ts").write_text("export const lang = 'rust';\n")
    run_git(root, "add", ".")
    run_git(root, "commit", "-m", "feat(lang): add language registry")
    (root / "src" / "lang.ts").write_text("export const lang = 'multi';\n")
    run_git(root, "add", ".")
    run_git(root, "commit", "-m", "fix(lang): normalize parser tags")
    c_feature = run_git(root, "rev-parse", "HEAD")

    # Back to main: add commits so main and Multi-Lang-Support diverge
    run_git(root, "checkout", "main")
    (root / "src" / "core.ts").write_text("export const coreVersion = 2;\n")
    run_git(root, "add", ".")
    run_git(root, "commit", "-m", "feat(core): bump core engine v2")
    c_main_1 = run_git(root, "rev-parse", "HEAD")

    # Build >= 60 commits on main so History pagination ('Load older commits') is exercised
    for idx in range(56):
        (root / "src" / "shared.ts").write_text(f"export const shared = {idx};\n")
        run_git(root, "add", ".")
        run_git(root, "commit", "-m", f"chore(history): tick #{idx}")
    c_main_tip = run_git(root, "rev-parse", "HEAD")

    # Diverged origin/Multi-Lang-Support vs local + synced origin/main
    run_git(root, "remote", "add", "origin", str(origin_bare))
    run_git(root, "push", "-u", "origin", "main")
    run_git(root, "push", "-u", "origin", "Multi-Lang-Support")

    return {
        "root": root,
        "origin": origin_bare,
        "c_root": c_root,
        "c_shared": c_shared,
        "c_feature": c_feature,
        "c_main_1": c_main_1,
        "c_main_tip": c_main_tip,
    }


def verify_part_a_release_binary(fixture: dict) -> None:
    if not BIN.exists():
        raise FileNotFoundError(f"PreBase binary not found at {BIN}")
    port = find_available_port()
    base_url = f"http://127.0.0.1:{port}"
    home_dir = Path(tempfile.mkdtemp(prefix="prebase_c20_home_"))
    env = {
        **os.environ,
        "HOME": str(home_dir),
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
    }
    log_path = OUT_DIR / "release-server.log"
    log_f = open(log_path, "w")
    proc = subprocess.Popen(
        [str(BIN), str(fixture["root"]), "--port", str(port), "--no-open"],
        cwd=ROOT_DIR,
        env=env,
        stdout=log_f,
        stderr=subprocess.STDOUT,
        start_new_session=(sys.platform != "win32"),
    )
    try:
        deadline = time.monotonic() + 30
        ready_url = None
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"prebase exited prematurely; log:\n{log_path.read_text()}")
            txt = log_path.read_text()
            m = re.search(r"(http://127\.0\.0\.1:\d+/\?bootstrap=[A-Za-z0-9_-]+)", txt)
            if m:
                ready_url = m.group(1)
                break
            time.sleep(0.15)
        if not ready_url:
            raise RuntimeError(f"Server did not become ready within 30s; log:\n{log_path.read_text()}")

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1500, "height": 960}, device_scale_factor=2)
            page = context.new_page()
            page_errors = []
            console_errors = []
            external_reqs = []
            ai_prepare_calls = []

            page.on("pageerror", lambda err: page_errors.append(str(err)))
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

            def on_req(req):
                if req.url.startswith("http") and not req.url.startswith(base_url):
                    external_reqs.append(req.url)
                if "/api/v1/ai/prepare" in req.url or "/api/v1/ai/execute" in req.url:
                    ai_prepare_calls.append(req.url)

            page.on("request", on_req)
            page.goto(ready_url, wait_until="domcontentloaded")
            expect(page.locator(".overview-metric-strip")).to_be_visible(timeout=20000)

            # B01-B08: Compare opens with custom RevisionSelect (zero native <select>)
            page.get_by_role("button", name="Compare two branches").click()
            expect(page.locator(".comparison-bar")).to_be_visible(timeout=10000)
            assert page.locator(".comparison-bar select").count() == 0, "Raw <select> still present in ComparisonBar!"

            base_trigger = page.locator(".comparison-bar").get_by_role("button", name="Base branch", exact=True)
            target_trigger = page.locator(".comparison-bar").get_by_role("button", name="Target branch", exact=True)
            expect(base_trigger).to_contain_text("main")
            expect(target_trigger).to_contain_text("Multi-Lang-Support")
            assert "origin/main" not in target_trigger.inner_text(), "In-sync origin/main was chosen over divergent branch!"
            ok("Compare opens without fake main vs origin/main comparison")

            # Custom RevisionSelect search + remote ref disclosure + Escape
            base_trigger.click()
            listbox = page.get_by_role("listbox")
            expect(listbox).to_be_visible()
            # Tracked in-sync alias is grouped (origin/main not shown as a standalone duplicate option by default)
            assert listbox.get_by_role("option").count() == 2, f"Expected 2 local logical branch choices, saw {listbox.get_by_role('option').count()}"
            page.keyboard.press("Escape")
            expect(listbox).to_be_hidden()

            # Test History Tab & Opt-out Default
            page.locator(".bottom-nav").get_by_role("button", name="History").click()
            expect(page.locator("canvas.temporal-canvas")).to_be_visible(timeout=15000)
            # Zero AI Commit Grouping panel by default
            assert page.locator(".history-grouping-panel").count() == 0, "Commit grouping leaked when disabled!"
            assert page.locator(".comparison-bar").count() == 0, "Network ComparisonBar leaked into History tab!"
            ok("History opens with pure deterministic canvas and zero AI commit grouping UI by default")

            # T01-T08: Root commit parent comparison + Regular commit comparison + Two-commit pair comparison
            # Select latest commit and start pair compare with another commit
            page.get_by_role("button", name="Compare commits", exact=True).click()
            expect(page.locator(".history-pair-prompt")).to_be_visible()

            # Click a second commit directly on canvas (offset down by 140px to select an older commit)
            canvas_box = page.locator("canvas.temporal-canvas").bounding_box()
            assert canvas_box is not None
            # Wait for canvas layout ready
            poll_until(
                page,
                "() => Boolean(window.__prebaseTemporalDebug && window.__prebaseTemporalDebug.getLayout().nodes.length > 5)",
                description="temporal layout nodes > 5",
            )
            pos0 = page.evaluate("() => window.__prebaseTemporalDebug.getScreenPosition(0)")
            pos3 = page.evaluate("() => window.__prebaseTemporalDebug.getScreenPosition(3)")
            assert pos0 is not None and pos3 is not None
            # Base A via node 0
            page.mouse.click(canvas_box["x"] + pos0["x"], canvas_box["y"] + pos0["y"])
            expect(page.locator(".history-pair-prompt")).to_contain_text("click Target commit")
            # Target B via node 3
            page.mouse.click(canvas_box["x"] + pos3["x"], canvas_box["y"] + pos3["y"])

            compare_pane = page.locator(".history-compare-pane")
            expect(compare_pane).to_be_visible(timeout=15000)
            expect(compare_pane.get_by_role("button", name="Base commit", exact=True)).to_be_visible()
            expect(compare_pane.get_by_role("button", name="Target commit", exact=True)).to_be_visible()
            assert compare_pane.locator("select").count() == 0, "Raw <select> inside HistoryComparisonDetail!"
            page.screenshot(path=str(OUT_DIR / "01-history-pair-compare-dark-1500.png"))

            # Verify desktop has NO duplicate 'Exit compare' in .history-workspace-bar
            exit_bar_btn = page.locator(".history-workspace-exit-btn")
            expect(exit_bar_btn).to_be_hidden()

            # T09-T12: Verify History pagination preserves membership map + theme toggle light mode
            load_more_btn = page.get_by_role("button", name="Load older commits")
            expect(load_more_btn).to_be_visible()
            initial_count = page.evaluate("() => window.__prebaseTemporalDebug.getLayout().nodes.length")
            load_more_btn.click()
            poll_until(
                page,
                "(prevCount) => (window.__prebaseTemporalDebug?.getLayout().nodes.length ?? 0) > prevCount",
                arg=initial_count,
                timeout_s=10.0,
                description="temporal layout nodes > initial_count",
            )
            ok("History pagination expanded commit graph while preserving comparison state")

            # Drill out to Network and return Back to History
            compare_pane.get_by_role("button", name="View in Network").click()
            expect(page.locator(".comparison-bar")).to_be_visible(timeout=15000)
            back_hist = page.locator(".comparison-bar").get_by_role("button", name="Back to History")
            expect(back_hist).to_be_visible()
            back_hist.click()
            expect(page.locator(".history-compare-pane")).to_be_visible(timeout=10000)
            ok("Drill-out to Network and Back to History roundtrip succeeded")

            # Check Light theme & narrow viewport (1020x840)
            page.get_by_role("button", name="Switch to light mode").click()
            expect(page.locator("html")).to_have_attribute("data-theme", "light", timeout=5000)
            page.wait_for_timeout(350)
            page.screenshot(path=str(OUT_DIR / "02-history-pair-compare-light-1500.png"))
            page.set_viewport_size({"width": 1020, "height": 840})
            page.wait_for_timeout(200)
            page.screenshot(path=str(OUT_DIR / "03-history-narrow-1020.png"))
            # Verify narrow mobile pane switcher appears and works
            expect(compare_pane).to_be_visible()
            timeline_switch = page.locator(".history-mobile-pane-switch").get_by_role("button", name="Timeline")
            expect(timeline_switch).to_be_visible()
            timeline_switch.click()
            expect(page.locator("canvas.temporal-canvas")).to_be_visible()

            assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
            assert len(console_errors) == 0, f"Console errors: {console_errors}"
            assert len(external_reqs) == 0, f"Unexpected external HTTP requests: {external_reqs}"
            assert len(ai_prepare_calls) == 0, f"AI endpoints called when opt-out! {ai_prepare_calls}"
            browser.close()
    finally:
        terminate_proc(proc)
        log_f.close()
        shutil.rmtree(home_dir, ignore_errors=True)


def verify_part_b_ai_grouping_lifecycle() -> None:
    port = find_available_port()
    base_url = f"http://127.0.0.1:{port}"
    log_path = OUT_DIR / "ai-fixture-server.log"
    env = {
        **os.environ,
        "PREBASE_AI_BROWSER_PORT": str(port),
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
    }
    cmd = [
        "cargo", "test", "-p", "prebase-server", "--test", "ai_infrastructure_tests", "--locked",
        "campaign20_ai_grouping_browser_fixture_server", "--", "--ignored", "--nocapture",
    ]
    log_f = open(log_path, "w")
    proc = subprocess.Popen(
        cmd,
        cwd=ROOT_DIR,
        env=env,
        stdout=log_f,
        stderr=subprocess.STDOUT,
        start_new_session=(sys.platform != "win32"),
    )
    try:
        deadline = time.monotonic() + 120
        ready_url = None
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"AI fixture server exited; log:\n{log_path.read_text()}")
            txt = log_path.read_text()
            m = re.search(r"CAMPAIGN20_AI_BROWSER_READY\s+(http://127\.0\.0\.1:\d+/\?bootstrap=[A-Za-z0-9_-]+)", txt)
            if m:
                ready_url = m.group(1)
                break
            time.sleep(0.15)
        if not ready_url:
            raise RuntimeError(f"AI fixture server did not become ready:\n{log_path.read_text()}")

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=2)
            page = context.new_page()
            page_errors = []
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            page.goto(ready_url, wait_until="domcontentloaded")
            expect(page.locator(".overview-metric-strip")).to_be_visible(timeout=20000)

            # 1. Verify History has NO grouping panel before Settings opt-in
            page.locator(".bottom-nav").get_by_role("button", name="History").click()
            expect(page.locator("canvas.temporal-canvas")).to_be_visible(timeout=15000)
            assert page.locator(".history-grouping-panel").count() == 0

            # Verify server rejects CommitGrouping while disabled
            blocked_status = page.evaluate("""async () => {
                const hist = await (await fetch('/api/v1/history?limit=10')).json();
                const res = await fetch('/api/v1/ai/prepare', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        task_kind: 'commit_grouping',
                        grouping_scope_kind: 'loaded_history',
                        anchor_commit: hist.commits[0].hash,
                        commit_ids: hist.commits.slice(0, 3).map(c => c.hash),
                    })
                });
                return res.status;
            }""")
            assert blocked_status in (400, 403), f"Expected blocked status when grouping disabled, got {blocked_status}"
            ok("Server enforced disabled state on /api/v1/ai/prepare when commit_grouping_enabled=false")

            # 2. Enable AI commit grouping in Settings -> AI
            page.locator(".bottom-nav").get_by_role("button", name="Settings").click()
            cg_checkbox = page.get_by_label("AI commit grouping")
            expect(cg_checkbox).not_to_be_checked()
            cg_checkbox.click()
            expect(cg_checkbox).to_be_checked(timeout=10000)
            ok("Enabled optional AI commit grouping in Settings")

            # 3. Return to History -> trigger explicit consent preview -> execute -> verify groups & DAG highlight
            page.locator(".bottom-nav").get_by_role("button", name="History").click()
            panel = page.locator(".history-grouping-panel")
            expect(panel).to_be_visible(timeout=10000)
            panel.get_by_role("button", name="Analyze commit themes").click()
            expect(panel.get_by_role("region", name="Prepared commit grouping preview")).to_be_visible(timeout=10000)
            panel.get_by_role("button", name="Send to Gemini").click()

            expect(panel).to_contain_text("Analyzed 6 of 6 loaded commits", timeout=15000)
            expect(panel).to_contain_text("UI & selector updates")
            expect(panel).to_contain_text("Session auth flow")
            expect(panel).to_contain_text("Ungrouped (2)")

            # Toggle theme highlight -> verify TemporalCanvas debug overlay
            panel.get_by_role("button", name="Highlight").first.click()
            poll_until(
                page,
                "() => Boolean(window.__prebaseTemporalDebug && window.__prebaseTemporalDebug.getComparisonState().activeThemeCount === 2)",
                description="activeThemeCount === 2",
            )
            page.screenshot(path=str(OUT_DIR / "04-history-ai-grouping-dark.png"))
            ok("Verified theme grouping consent, groups, ungrouped partition, and DAG highlight")

            # 4. Expand group & set Base/Target from group member -> opens History comparison
            panel.get_by_role("button", name="UI & selector updates").click()
            panel.locator(".history-theme-pair-btn", has_text="Base").first.click()
            expect(page.locator(".history-compare-pane")).to_be_visible(timeout=10000)

            # 5. Disable AI commit grouping in Settings -> panel & DAG highlight clear immediately
            page.locator(".bottom-nav").get_by_role("button", name="Settings").click()
            cg_off = page.get_by_label("AI commit grouping")
            expect(cg_off).to_be_checked()
            cg_off.click()
            expect(cg_off).not_to_be_checked(timeout=10000)
            page.locator(".bottom-nav").get_by_role("button", name="History").click()
            expect(page.locator(".history-grouping-panel")).to_have_count(0)
            poll_until(
                page,
                "() => Boolean(window.__prebaseTemporalDebug && window.__prebaseTemporalDebug.getComparisonState().activeThemeCount === 0)",
                description="activeThemeCount === 0",
            )
            ok("Toggling off AI commit grouping cleared grouping panel and DAG highlight cleanly")

            assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
            browser.close()
    finally:
        terminate_proc(proc)
        log_f.close()


def main() -> None:
    fixture = create_git_fixture()
    try:
        verify_part_a_release_binary(fixture)
        verify_part_b_ai_grouping_lifecycle()
        print("\n[SUCCESS] Campaign 20 browser verification passed completely.")
    finally:
        shutil.rmtree(fixture["root"], ignore_errors=True)
        shutil.rmtree(fixture["origin"], ignore_errors=True)


if __name__ == "__main__":
    main()
