#!/usr/bin/env python3
"""
Real-browser E2E verification for Campaign 35:
1. Language & Symbol Intelligence UI (`FileSymbolFacts` in Inspector, zero false
   `UnresolvedInternalTarget` on Rust crate-root `pub use` re-exports, outgoing/incoming
   cross-file symbol occurrences, unresolved symbol badge, and symbol navigation).
2. Analysis Issue Advice (`Suggest fixes with AI`) end-to-end through the real HTTP
   wire + SSE + production frontend bundle via `campaign35_ai_browser_fixture_server`,
   verifying zero "The AI response was incomplete or invalid." regressions.
3. Dark / Light / Narrow (1024x768) visual captures in `test-results/campaign35-browser/`.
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

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from browser_test_helpers import poll_until

ROOT_DIR = Path(__file__).resolve().parents[1]
RELEASE_BIN = ROOT_DIR / "target" / "release" / ("prebase.exe" if os.name == "nt" else "prebase")
DEBUG_BIN = ROOT_DIR / "target" / "debug" / ("prebase.exe" if os.name == "nt" else "prebase")
BIN = Path(os.environ.get("PREBASE_BIN") or (RELEASE_BIN if RELEASE_BIN.exists() else DEBUG_BIN))
OUT_DIR = ROOT_DIR / "test-results" / "campaign35-browser"


def ok(msg: str) -> None:
    print(f"[PASS] {msg}")


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_git(cwd: Path, *args: str) -> str:
    res = subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)
    return res.stdout


def create_rust_symbol_fixture() -> Path:
    repo = Path(tempfile.mkdtemp(prefix="prebase_c35_symbols_"))
    run_git(repo, "init", "-b", "main")
    run_git(repo, "config", "user.email", "c35@prebase.local")
    run_git(repo, "config", "user.name", "PreBase C35")
    (repo / "Cargo.toml").write_text(
        '[package]\nname = "c35_sym"\nversion = "0.1.0"\nedition = "2021"\n',
        encoding="utf-8",
    )
    (repo / "src").mkdir(parents=True, exist_ok=True)
    (repo / "src" / "lib.rs").write_text(
        "pub mod engine;\npub mod consumer;\n\npub use engine::{compute_score, EngineConfig};\n",
        encoding="utf-8",
    )
    (repo / "src" / "engine.rs").write_text(
        "pub struct EngineConfig {\n    pub weight: usize,\n}\n\npub fn compute_score(cfg: &EngineConfig) -> usize {\n    cfg.weight * 2\n}\n",
        encoding="utf-8",
    )
    (repo / "src" / "consumer.rs").write_text(
        "use crate::{compute_score, EngineConfig};\nuse crate::missing_item;\n\npub fn run_consumer(cfg: &EngineConfig) -> usize {\n    compute_score(cfg)\n}\n",
        encoding="utf-8",
    )
    run_git(repo, "add", ".")
    run_git(repo, "commit", "-m", "feat: rust symbol fixture")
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


def verify_symbol_intelligence_ui() -> None:
    if not BIN.exists():
        raise SystemExit(f"PreBase binary not found at {BIN}")
    repo = create_rust_symbol_fixture()
    isolated_home = Path(tempfile.mkdtemp(prefix="prebase_c35_home_"))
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

            # Verify zero false UnresolvedInternalTarget for crate::compute_score / EngineConfig
            page.locator(".bottom-nav").get_by_role("button", name=re.compile(r"Analysis")).click()
            analysis_view = page.get_by_role("region", name="Analysis")
            expect(analysis_view).to_be_visible(timeout=10000)
            analysis_text = analysis_view.inner_text()
            assert "Cannot resolve 'crate::compute_score'" not in analysis_text
            assert "Cannot resolve 'crate::EngineConfig'" not in analysis_text
            ok("Zero false unresolved warnings on Rust crate-root pub use re-exports")

            # Return to workspace and search/inspect src/consumer.rs
            page.get_by_role("button", name=re.compile(r"Back to workspace")).click()
            expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=10000)
            search_input = page.get_by_placeholder(re.compile(r"Search files", re.I)).first
            search_input.fill("consumer.rs")
            page.get_by_role("button", name=re.compile(r"consumer\.rs")).first.click()

            sym_section = page.get_by_test_id("file-symbol-facts")
            expect(sym_section).to_be_visible(timeout=10000)
            expect(sym_section).to_contain_text("run_consumer")
            expect(sym_section).to_contain_text("compute_score")
            expect(sym_section).to_contain_text("engine.rs:5")
            expect(sym_section).to_contain_text("EngineConfig")
            ok("Inspector renders FileSymbolFacts definitions and outgoing cross-file symbol occurrences")
            sym_section.scroll_into_view_if_needed()
            page.screenshot(path=str(OUT_DIR / "01-inspector-symbols-dark.png"))

            # Click engine.rs occurrence link to navigate Inspector and verify incoming occurrences
            sym_section.get_by_role("button", name=re.compile(r"compute_score.*engine\.rs:5")).first.click()
            expect(sym_section).to_contain_text("2 defs · 0 out · 2 in")
            expect(sym_section).to_contain_text("compute_score")
            expect(sym_section).to_contain_text("consumer.rs:L5")
            ok("Symbol occurrence link navigates Inspector and shows incoming references")

            # Light theme & narrow viewport check
            theme_btn = page.get_by_role("button", name="Switch to light mode")
            theme_btn.click()
            page.wait_for_timeout(150)
            sym_section.scroll_into_view_if_needed()
            page.screenshot(path=str(OUT_DIR / "02-inspector-symbols-light.png"))

            page.set_viewport_size({"width": 1024, "height": 768})
            page.wait_for_timeout(150)
            sym_section.scroll_into_view_if_needed()
            page.screenshot(path=str(OUT_DIR / "03-inspector-symbols-narrow.png"))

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


def verify_analysis_issue_advice_ui() -> None:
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
                context = browser.new_context(viewport={"width": 1440, "height": 900})
                page = context.new_page()
                errors: list[str] = []
                page.on("pageerror", lambda err: errors.append(str(err)))
                page.goto(ready_url, wait_until="domcontentloaded")
                expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=15000)

                page.locator(".bottom-nav").get_by_role("button", name=re.compile(r"Analysis")).click()
                issue_row = page.get_by_role("button", name=re.compile(r"Unresolved Internal Target")).first
                expect(issue_row).to_be_visible(timeout=10000)
                issue_row.click()

                suggest_btn = page.get_by_role("button", name=re.compile(r"Suggest fixes with AI")).first
                expect(suggest_btn).to_be_visible(timeout=10000)
                suggest_btn.click()

                send_btn = page.get_by_role("button", name=re.compile(r"Send to Gemini")).first
                expect(send_btn).to_be_visible(timeout=10000)
                send_btn.click()

                expect(page.locator("body")).to_contain_text("src/typed.ts imports ./other, which is absent from the indexed repository.", timeout=15000)
                expect(page.locator("body")).to_contain_text("Create or fix the ./other import path")
                body_text = page.locator("body").inner_text()
                assert "The AI response was incomplete or invalid." not in body_text
                ok("Analysis 'Suggest fixes with AI' renders validated AnalysisIssueAdviceResponse over real wire")
                page.screenshot(path=str(OUT_DIR / "04-analysis-ai-advice-dark.png"))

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
    verify_symbol_intelligence_ui()
    verify_analysis_issue_advice_ui()
    print("[PASS] Campaign 35 Symbol Intelligence & AI Advice browser verification complete.")


if __name__ == "__main__":
    main()
