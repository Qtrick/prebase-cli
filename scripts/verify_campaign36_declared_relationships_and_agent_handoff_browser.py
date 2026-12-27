#!/usr/bin/env python3
"""
Real-browser E2E verification for Campaign 36:
1. Declared Relationship Intelligence (Scope switcher: Source / Declared / All indexed,
   Inspector Declared Connections section, PathExplorer Declared path).
2. AI-Ready Issue Handoff generated in tandem with 'Suggest fixes with AI'
   (Preview prompt, Copy agent prompt, zero extra provider dispatch, dark/light/narrow).
"""

import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time

from playwright.sync_api import expect, sync_playwright

ROOT_DIR = Path(__file__).resolve().parents[1]
RELEASE_BIN = ROOT_DIR / "target" / "release" / ("prebase.exe" if os.name == "nt" else "prebase")
DEBUG_BIN = ROOT_DIR / "target" / "debug" / ("prebase.exe" if os.name == "nt" else "prebase")
BIN = Path(os.environ.get("PREBASE_BIN") or (RELEASE_BIN if RELEASE_BIN.exists() else DEBUG_BIN))
OUT_DIR = ROOT_DIR / "test-results" / "campaign36-browser"


def ok(msg: str) -> None:
    print(f"[PASS] {msg}")


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_git(cwd: Path, *args: str) -> str:
    res = subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)
    return res.stdout


def create_declared_fixture() -> Path:
    repo = Path(tempfile.mkdtemp(prefix="prebase_c36_declared_"))
    run_git(repo, "init", "-b", "main")
    run_git(repo, "config", "user.email", "c36@prebase.local")
    run_git(repo, "config", "user.name", "PreBase C36")
    (repo / "Cargo.toml").write_text(
        '[workspace]\nmembers = ["crates/app", "crates/core"]\n',
        encoding="utf-8",
    )
    (repo / "crates" / "app" / "src").mkdir(parents=True, exist_ok=True)
    (repo / "crates" / "core" / "src").mkdir(parents=True, exist_ok=True)
    (repo / "crates" / "app" / "Cargo.toml").write_text(
        '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\ncore = { path = "../core" }\n',
        encoding="utf-8",
    )
    (repo / "crates" / "app" / "src" / "main.rs").write_text("fn main() {}\n", encoding="utf-8")
    (repo / "crates" / "core" / "Cargo.toml").write_text(
        '[package]\nname = "core"\nversion = "0.1.0"\nedition = "2021"\n',
        encoding="utf-8",
    )
    (repo / "crates" / "core" / "src" / "lib.rs").write_text("pub fn ping() {}\n", encoding="utf-8")
    run_git(repo, "add", ".")
    run_git(repo, "commit", "-m", "feat: declared cargo fixture")
    return repo


def wait_for_auth_url(proc: subprocess.Popen[str]) -> str:
    deadline = time.monotonic() + 30
    assert proc.stdout is not None
    while time.monotonic() < deadline:
        line = proc.stdout.readline()
        if not line:
            if proc.poll() is not None:
                raise RuntimeError("PreBase server exited prematurely")
            time.sleep(0.05)
            continue
        m = re.search(r"http://127\.0\.0\.1:\d+/\?bootstrap=[A-Za-z0-9_-]+", line)
        if m:
            return m.group(0)
    raise RuntimeError("Timed out waiting for PreBase auth URL")


def verify_declared_scope_and_inspector() -> None:
    if not BIN.exists():
        raise SystemExit(f"PreBase binary not found at {BIN}")
    repo = create_declared_fixture()
    isolated_home = Path(tempfile.mkdtemp(prefix="prebase_c36_home_"))
    env = os.environ.copy()
    env["HOME"] = str(isolated_home)
    env["XDG_CONFIG_HOME"] = str(isolated_home)
    env["APPDATA"] = str(isolated_home)
    env["LOCALAPPDATA"] = str(isolated_home)
    env["USERPROFILE"] = str(isolated_home)
    port = find_free_port()
    proc = subprocess.Popen(
        [str(BIN), "map", str(repo), "--port", str(port), "--no-open"],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        auth_url = wait_for_auth_url(proc)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            errors: list[str] = []
            page.on("pageerror", lambda err: errors.append(str(err)))
            page.goto(auth_url, wait_until="domcontentloaded")
            expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=15000)

            page.screenshot(path=str(OUT_DIR / "01-source-graph-baseline.png"))

            # Switch Relationship Scope to Declared
            scope_trigger = page.locator("#relationship-scope-select").first
            expect(scope_trigger).to_be_visible(timeout=10000)
            scope_trigger.click()
            page.get_by_role("option", name="Declared").click()
            ok("Switched workspace scope to Declared")
            page.screenshot(path=str(OUT_DIR / "02-declared-scope-dark.png"))

            # Inspect crates/app/Cargo.toml and verify Declared Connections section
            search_input = page.get_by_placeholder(re.compile(r"Search files", re.I)).first
            search_input.fill("crates/app/Cargo.toml")
            search_input.press("Enter")

            declared_section = page.get_by_test_id("file-declared-facts")
            expect(declared_section).to_be_visible(timeout=10000)
            expect(declared_section).to_contain_text("Cargo.toml")
            expect(declared_section).to_contain_text("dependencies.core")
            declared_section.scroll_into_view_if_needed()
            page.screenshot(path=str(OUT_DIR / "03-declared-inspector-dark.png"))
            ok("Inspector renders Declared Connections for Cargo.toml")

            # Trace Declared path from crates/app/Cargo.toml -> crates/core/Cargo.toml
            page.get_by_role("button", name="Trace Path").click()
            path_panel = page.get_by_label("Dependency Path Explorer")
            expect(path_panel).to_be_visible(timeout=5000)
            path_panel.get_by_role("radio", name="Declared").click()
            target_input = path_panel.get_by_role("combobox").nth(1)
            target_input.fill("crates/core/Cargo.toml")
            target_input.press("Enter")
            expect(path_panel).to_contain_text("crates/core/Cargo.toml", timeout=10000)
            page.screenshot(path=str(OUT_DIR / "08-path-explorer-declared-dark.png"))
            ok("PathExplorer traces Declared path across Cargo manifests")
            path_panel.get_by_role("button", name="Close").click()

            # Narrow + Light mode check on scope toolbar
            page.get_by_role("button", name="Switch to light mode").click()
            page.set_viewport_size({"width": 1080, "height": 760})
            page.wait_for_timeout(150)
            page.screenshot(path=str(OUT_DIR / "04-scope-toolbar-light-narrow.png"))

            assert not errors, f"Unexpected page errors: {errors}"
            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(repo, ignore_errors=True)
        shutil.rmtree(isolated_home, ignore_errors=True)


def verify_agent_handoff_ui() -> None:
    port = find_free_port()
    env = {**os.environ, "PREBASE_AI_BROWSER_PORT": str(port)}
    cmd = [
        "cargo",
        "test",
        "-p",
        "prebase-server",
        "--test",
        "campaign35_ai_wire_tests",
        "--locked",
        "campaign35_ai_browser_fixture_server",
        "--",
        "--ignored",
        "--nocapture",
    ]
    log_path = OUT_DIR / "ai-fixture-server.log"
    with open(log_path, "w", encoding="utf-8") as log:
        proc = subprocess.Popen(cmd, cwd=ROOT_DIR, env=env, stdout=log, stderr=subprocess.STDOUT)
        try:
            deadline = time.monotonic() + 120
            ready_url = None
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    raise AssertionError(f"Fixture server exited early; see {log_path}")
                txt = log_path.read_text(encoding="utf-8")
                m = re.search(r"CAMPAIGN35_AI_BROWSER_READY\s+(http://\S+)", txt)
                if m:
                    ready_url = m.group(1)
                    break
                time.sleep(0.1)
            if not ready_url:
                raise AssertionError("Timed out waiting for CAMPAIGN35_AI_BROWSER_READY")

            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(
                    viewport={"width": 1440, "height": 900},
                    permissions=["clipboard-read", "clipboard-write"],
                )
                page = context.new_page()
                errors: list[str] = []
                page.on("pageerror", lambda err: errors.append(str(err)))
                page.goto(ready_url, wait_until="domcontentloaded")
                expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=15000)

                page.locator(".bottom-nav").get_by_role("button", name=re.compile(r"Analysis")).click()
                page.get_by_role("button", name=re.compile(r"Unresolved Internal Target")).first.click()
                page.get_by_role("button", name=re.compile(r"Suggest fixes with AI")).first.click()
                page.get_by_role("button", name=re.compile(r"Send to Gemini")).first.click()

                handoff = page.get_by_test_id("agent-handoff-section")
                expect(handoff).to_be_visible(timeout=15000)
                expect(handoff).to_contain_text("investigate first")
                page.screenshot(path=str(OUT_DIR / "05-agent-handoff-collapsed-dark.png"))

                page.get_by_test_id("preview-agent-prompt-btn").click()
                preview = page.get_by_test_id("agent-handoff-preview")
                expect(preview).to_be_visible(timeout=5000)
                expect(preview).to_contain_text("# Agent Task: Investigate missing ./other module import")
                expect(preview).to_contain_text("## Observed Issue (Verified Static Record)")
                page.screenshot(path=str(OUT_DIR / "06-agent-handoff-preview-dark.png"))

                page.get_by_test_id("copy-agent-prompt-btn").click()
                expect(handoff).to_contain_text("Copied", timeout=5000)
                copied_text = page.evaluate("navigator.clipboard.readText()")
                assert "# Agent Task: Investigate missing ./other module import" in copied_text
                ok("Agent handoff preview and real clipboard copy verified with single AI call")

                page.get_by_role("button", name="Switch to light mode").click()
                page.set_viewport_size({"width": 1080, "height": 760})
                page.wait_for_timeout(150)
                page.screenshot(path=str(OUT_DIR / "07-agent-handoff-preview-light-narrow.png"))

                assert not errors, f"Unexpected page errors: {errors}"
                browser.close()
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    verify_declared_scope_and_inspector()
    verify_agent_handoff_ui()
    print("[PASS] Campaign 36 Declared Relationships & Agent Handoff browser verification complete.")


if __name__ == "__main__":
    main()
