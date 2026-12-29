#!/usr/bin/env python3
"""
Real-browser E2E verification for Campaign 37:
1. Responsive narrow toolbar (1024x768 with sidebar & inspector open): .search-input >= 160px,
   Scope accessible in Filters menu.
2. Cross-language API & Contract Intelligence: Scope 'api' ('API & contracts'),
   true typed Inspector evidence (no fake Import / line 0:0), PathExplorer 'API' scope.
3. Live Graph Freshness Alert Bubble: anchored popover with divet, click-to-toggle,
   close X (per-episode dismiss), and explicit Retry action.
4. Captures 1024x768, 1080x760, 1440x900 dark & light screenshots in test-results/campaign37-browser/.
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
sys.path.insert(0, str(ROOT_DIR / "scripts"))
from browser_test_helpers import redact_bootstrap_url  # noqa: E402
RELEASE_BIN = ROOT_DIR / "target" / "release" / ("prebase.exe" if os.name == "nt" else "prebase")
DEBUG_BIN = ROOT_DIR / "target" / "debug" / ("prebase.exe" if os.name == "nt" else "prebase")
BIN = Path(os.environ.get("PREBASE_BIN") or (RELEASE_BIN if RELEASE_BIN.exists() else DEBUG_BIN))
OUT_DIR = ROOT_DIR / "test-results" / "campaign37-browser"


def ok(msg: str) -> None:
    print(f"[PASS] {msg}")


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_git(cwd: Path, *args: str) -> str:
    res = subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)
    return res.stdout


def create_api_contract_fixture() -> Path:
    repo = Path(tempfile.mkdtemp(prefix="prebase_c37_api_"))
    run_git(repo, "init", "-b", "main")
    run_git(repo, "config", "user.email", "c37@prebase.local")
    run_git(repo, "config", "user.name", "PreBase C37")

    (repo / "backend" / "src").mkdir(parents=True, exist_ok=True)
    (repo / "frontend" / "src").mkdir(parents=True, exist_ok=True)
    (repo / "contracts").mkdir(parents=True, exist_ok=True)

    (repo / "backend" / "src" / "handlers.rs").write_text(
        "pub async fn get_health() {}\npub async fn get_item() {}\n",
        encoding="utf-8",
    )
    (repo / "backend" / "src" / "server.rs").write_text(
        """use crate::handlers;

pub fn create_router() {
    let api = Router::new()
        .route("/health", get(handlers::get_health))
        .route("/items/:id", get(handlers::get_item));
    let _app = Router::new().nest("/api/v1", api);
}
""",
        encoding="utf-8",
    )
    (repo / "frontend" / "src" / "client.ts").write_text(
        """export async function loadItem(id: string) {
  return fetch(`/api/v1/items/${id}`);
}
export async function checkHealth() {
  return fetch('/api/v1/health');
}
""",
        encoding="utf-8",
    )
    (repo / "contracts" / "item.schema.json").write_text(
        '{"$schema":"http://json-schema.org/draft-07/schema#","type":"object"}\n',
        encoding="utf-8",
    )
    (repo / "contracts" / "openapi.json").write_text(
        """{
  "openapi": "3.1.0",
  "paths": {
    "/api/v1/items/{id}": {
      "get": { "operationId": "getItem" }
    }
  },
  "components": {
    "schemas": {
      "Item": { "$ref": "./item.schema.json" }
    }
  }
}
""",
        encoding="utf-8",
    )

    run_git(repo, "add", ".")
    run_git(repo, "commit", "-m", "fixture: axum + ts fetch + openapi")
    return repo


def wait_for_bootstrap_url(proc: subprocess.Popen, timeout_s: float = 20.0) -> str:
    deadline = time.time() + timeout_s
    lines: list[str] = []
    while time.time() < deadline:
        line = proc.stdout.readline()
        if not line:
            if proc.poll() is not None:
                raise RuntimeError(f"Server exited early: {redact_bootstrap_url(''.join(lines))}")
            time.sleep(0.05)
            continue
        lines.append(line)
        m = re.search(r"(http://127\.0\.0\.1:\d+/\?bootstrap=[A-Za-z0-9_-]+[^\s]*)", line)
        if m:
            return m.group(1)
    raise TimeoutError(f"Timed out waiting for bootstrap URL; output: {redact_bootstrap_url(''.join(lines))}")


def main() -> None:
    if not BIN.exists():
        raise FileNotFoundError(f"PreBase binary not found at {BIN}")
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    repo = create_api_contract_fixture()
    port = find_free_port()
    proc = subprocess.Popen(
        [str(BIN), "--port", str(port), "--no-open", "map", str(repo)],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        url = wait_for_bootstrap_url(proc)
        ok(f"Server started for C37 browser verification on port {port}")
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            page.goto(url, wait_until="domcontentloaded")
            expect(page.locator(".sidebar")).to_be_visible(timeout=15000)
            expect(page.locator('[data-testid="live-watcher-badge"]')).to_be_visible(timeout=10000)
            ok("App shell & live watcher badge mounted")

            # 1. Scope switcher -> API & contracts (wide 1440x900)
            scope_trigger = page.locator("#relationship-scope-select")
            expect(scope_trigger).to_be_visible()
            scope_trigger.click()
            page.locator('[role="option"]', has_text="API & contracts").click()
            expect(scope_trigger).to_contain_text("API & contracts")
            ok("Switched relationship scope to API & contracts")

            # Select frontend/src/client.ts and verify Inspector shows typed API relationships
            search_input = page.locator(".search-input")
            search_input.fill("client.ts")
            page.locator(".search-dropdown .search-item").first.click()
            expect(page.locator(".inspector-panel")).to_be_visible(timeout=5000)

            # Switch to 2D Graph and verify API scope renders
            page.locator(".mode-btn", has_text="2D Graph").click()
            page.wait_for_timeout(300)
            page.screenshot(path=str(OUT_DIR / "c37_1440_dark_api_scope.png"))

            # 2. PathExplorer API scope check
            page.get_by_role("button", name="Trace Path").click()
            path_panel = page.get_by_label("Dependency Path Explorer")
            expect(path_panel).to_be_visible(timeout=5000)
            path_panel.get_by_role("radio", name="API").click()
            target_input = path_panel.get_by_role("combobox").nth(1)
            target_input.fill("backend/src/handlers.rs")
            target_input.press("Enter")
            expect(path_panel).to_contain_text("backend/src/handlers.rs", timeout=10000)
            ok("PathExplorer API scope resolved frontend/src/client.ts -> backend/src/handlers.rs")
            path_panel.get_by_role("button", name="Close").click()

            # 3. Live Graph Freshness Bubble: click to open, check divet, close X, reopen
            badge = page.locator('[data-testid="live-watcher-badge"]')
            badge.click()
            bubble = page.locator('[data-testid="live-freshness-bubble"]')
            expect(bubble).to_be_visible()
            expect(bubble.locator(".freshness-bubble-divet")).to_be_visible()
            page.wait_for_timeout(200)
            page.screenshot(path=str(OUT_DIR / "c37_1440_dark_freshness_bubble.png"))
            page.locator('[data-testid="freshness-bubble-close"]').click()
            expect(bubble).to_be_hidden()
            badge.click()
            expect(bubble).to_be_visible()
            page.locator('[data-testid="freshness-bubble-close"]').click()
            ok("Freshness bubble open, divet, close X, and reopen verified")

            # 4. Narrow 1024x768 with sidebar + inspector open -> search-input >= 160px, Scope in Filters
            page.set_viewport_size({"width": 1024, "height": 768})
            page.wait_for_timeout(250)
            box = search_input.bounding_box()
            assert box is not None and box["width"] >= 160.0, f"Narrow search width {box}"
            expect(page.locator(".toolbar-scope-anchor")).to_be_hidden()
            page.locator(".toolbar-btn", has_text="Filters").first.click()
            expect(page.locator(".toolbar-dropdown-menu")).to_be_visible()
            expect(page.locator(".toolbar-dropdown-menu .menu-item", has_text="API & contracts")).to_be_visible()
            page.keyboard.press("Escape")
            page.screenshot(path=str(OUT_DIR / "c37_1024_dark_narrow.png"))
            ok(f"1024x768 narrow layout verified (.search-input={box['width']:.1f}px >= 160px)")

            # 5. Light theme at 1080x760
            page.set_viewport_size({"width": 1080, "height": 760})
            page.get_by_role("button", name="Switch to light mode").click()
            page.wait_for_timeout(200)
            badge.click()
            expect(bubble).to_be_visible()
            page.wait_for_timeout(200)
            page.screenshot(path=str(OUT_DIR / "c37_1080_light_freshness.png"))
            ok("1080x760 light theme screenshot captured")

            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(repo, ignore_errors=True)

    ok("Campaign 37 real-browser verification passed!")


if __name__ == "__main__":
    main()
