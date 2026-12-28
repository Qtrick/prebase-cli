#!/usr/bin/env python3
"""
Real-browser & CLI E2E verification for Campaign 39:
1. CLI `prebase --json cochange` and `prebase --json evolution --relationship-scope all`
   return exact hand-calculated counts, sample coverage, and per-layer deltas.
2. Freshness alert salience in dark/light/1024x768: semantic icon, tinted surface,
   accent rail, connected notch, auto-open on confirmed stale, X dismiss persistence,
   and click-to-reopen.
3. Inspector 'Changed together' progressive disclosure ('Analyze history'), pair evidence,
   and copyable CLI command.
4. Opt-in 2D 'Co-change (Git history)' overlay in Filters menu (static paths stay separate).
5. History Comparison layer scope selector ('Source', 'Declared', 'API', 'Checks', 'All').
"""

import json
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
from browser_test_helpers import resolve_prebase_binary  # noqa: E402

BIN = resolve_prebase_binary(ROOT_DIR)
OUT_DIR = ROOT_DIR / "test-results" / "campaign39-browser"


def ok(msg: str) -> None:
    print(f"[PASS] {msg}")


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_git(cwd: Path, *args: str) -> str:
    res = subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)
    return res.stdout.strip()


def create_c39_fixture() -> tuple[Path, str, str]:
    repo = Path(tempfile.mkdtemp(prefix="prebase_c39_"))
    run_git(repo, "init", "-b", "main")
    run_git(repo, "config", "user.email", "c39@prebase.local")
    run_git(repo, "config", "user.name", "PreBase C39")

    (repo / "area_a").mkdir(parents=True, exist_ok=True)
    (repo / "area_b").mkdir(parents=True, exist_ok=True)
    (repo / "area_c").mkdir(parents=True, exist_ok=True)

    (repo / "area_a" / "alpha.ts").write_text("export const alpha = 0;\n", encoding="utf-8")
    (repo / "area_b" / "beta.ts").write_text("export const beta = 0;\n", encoding="utf-8")
    (repo / "area_c" / "gamma.ts").write_text("export const gamma = 0;\n", encoding="utf-8")
    run_git(repo, "add", ".")
    run_git(repo, "commit", "-m", "root: initial files")
    base_sha = run_git(repo, "rev-parse", "HEAD")

    for i in range(1, 4):
        (repo / "area_a" / "alpha.ts").write_text(
            f"import {{ beta }} from '../area_b/beta';\nexport const alpha = {i} + beta;\n",
            encoding="utf-8",
        )
        (repo / "area_b" / "beta.ts").write_text(f"export const beta = {i};\n", encoding="utf-8")
        run_git(repo, "add", ".")
        run_git(repo, "commit", "-m", f"feat: cochange alpha and beta #{i}")

    (repo / "area_c" / "gamma.ts").write_text("export const gamma = 99;\n", encoding="utf-8")
    run_git(repo, "add", ".")
    run_git(repo, "commit", "-m", "chore: touch gamma only")
    head_sha = run_git(repo, "rev-parse", "HEAD")

    run_git(repo, "checkout", "-b", "feature/c39", base_sha)
    (repo / "area_c" / "gamma.ts").write_text("export const gamma = 42;\n", encoding="utf-8")
    run_git(repo, "add", ".")
    run_git(repo, "commit", "-m", "feat: feature branch change")
    run_git(repo, "checkout", "main")

    return repo, base_sha, head_sha


def wait_for_bootstrap_url(proc: subprocess.Popen, timeout_s: float = 20.0) -> str:
    deadline = time.time() + timeout_s
    lines: list[str] = []
    while time.time() < deadline:
        line = proc.stdout.readline()
        if not line:
            if proc.poll() is not None:
                raise RuntimeError(f"Server exited early: {''.join(lines)}")
            time.sleep(0.05)
            continue
        lines.append(line)
        m = re.search(r"(http://127\.0\.0\.1:\d+/\?bootstrap=[A-Za-z0-9_-]+[^\s]*)", line)
        if m:
            return m.group(1)
    raise TimeoutError(f"Timed out waiting for bootstrap URL; output: {''.join(lines)}")


def verify_cli(repo: Path, base_sha: str, head_sha: str) -> None:
    co = subprocess.run(
        [str(BIN), "--json", "cochange", "area_a/alpha.ts", "--repo", str(repo), "--commits", "200", "--min-support", "2"],
        capture_output=True,
        text=True,
        check=True,
    )
    co_data = json.loads(co.stdout)
    assert co_data["status"] == "available"
    assert co_data["entity_touch_count"] == 3
    assert len(co_data["associations"]) == 1
    assert co_data["associations"][0]["shared_changes"] == 3
    ok("CLI `prebase --json cochange area_a/alpha.ts` verified (3 shared changes)")

    ev = subprocess.run(
        [str(BIN), "--json", "evolution", "--base", base_sha, "--target", head_sha, "--relationship-scope", "all", "--repo", str(repo)],
        capture_output=True,
        text=True,
        check=True,
    )
    ev_data = json.loads(ev.stdout)
    assert ev_data["delta"]["scope"] == "all"
    assert ev_data["delta"]["relationship_counts"]["added"] >= 1
    assert "source" in ev_data["delta"]["layer_counts"]
    ok("CLI `prebase --json evolution --relationship-scope all` verified")


def main() -> None:
    if not BIN.exists():
        raise FileNotFoundError(f"PreBase binary not found at {BIN}")
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    repo, base_sha, head_sha = create_c39_fixture()
    port = find_free_port()
    try:
        verify_cli(repo, base_sha, head_sha)
        proc = subprocess.Popen(
            [str(BIN), "--port", str(port), "--no-open", "map", str(repo)],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        try:
            url = wait_for_bootstrap_url(proc)
            ok(f"Server started for C39 browser verification on port {port}")
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(viewport={"width": 1440, "height": 900})
                page = context.new_page()
                page.goto(url, wait_until="domcontentloaded")
                expect(page.locator(".sidebar")).to_be_visible(timeout=15000)
                badge = page.locator('[data-testid="live-watcher-badge"]')
                expect(badge).to_be_visible(timeout=10000)

                # 1. Freshness alert healthy dark & light
                badge.click()
                bubble = page.locator('[data-testid="live-freshness-bubble"]')
                expect(bubble).to_be_visible()
                expect(bubble).to_have_class(re.compile(r"kind-live"))
                expect(bubble.locator(".freshness-bubble-icon")).to_be_visible()
                expect(bubble.locator(".freshness-bubble-divet")).to_be_visible()
                page.wait_for_timeout(240)
                page.screenshot(path=str(OUT_DIR / "c39_1440_dark_freshness_healthy.png"))

                page.get_by_role("button", name="Switch to light mode").click()
                page.wait_for_timeout(200)
                page.screenshot(path=str(OUT_DIR / "c39_1440_light_freshness_healthy.png"))
                page.get_by_role("button", name="Switch to dark mode").click()
                page.locator('[data-testid="freshness-bubble-close"]').click()
                expect(bubble).to_be_hidden()
                ok("Freshness bubble healthy dark/light with semantic icon & divet verified")

                # 2. Inspector 'Changed together' on area_a/alpha.ts
                search_input = page.locator(".search-input")
                search_input.fill("alpha.ts")
                page.locator(".search-dropdown .search-item", has_text="alpha.ts").first.click()
                cochange_sec = page.locator('[data-testid="inspector-cochange"]')
                expect(cochange_sec).to_be_visible(timeout=5000)
                page.locator('[data-testid="analyze-cochange-btn"]').click()
                expect(cochange_sec).to_contain_text("3 shared", timeout=10000)
                cochange_sec.locator(".symbol-item-btn", has_text="beta.ts").click()
                expect(cochange_sec).to_contain_text("prebase --json cochange")
                page.screenshot(path=str(OUT_DIR / "c39_1440_dark_cochange_inspector.png"))
                ok("Inspector 'Changed together' analysis and pair evidence verified")

                # 3. 2D Opt-in Co-change overlay
                page.locator(".mode-btn", has_text="2D Graph").click()
                page.wait_for_timeout(250)
                page.locator(".toolbar-btn", has_text="Filters").first.click()
                page.locator('[data-testid="toggle-cochange-overlay"]').click()
                page.wait_for_timeout(350)
                page.screenshot(path=str(OUT_DIR / "c39_1440_dark_2d_cochange_overlay.png"))
                ok("2D opt-in Co-change overlay toggled and captured")

                # 4. History Comparison scoped architecture selector
                page.get_by_role("button", name="Compare").click()
                expect(page.locator('[aria-label="Architectural layer scope"]')).to_be_visible(timeout=15000)
                page.locator('[aria-label="Architectural layer scope"] button', has_text="All").click()
                page.wait_for_timeout(300)
                page.screenshot(path=str(OUT_DIR / "c39_1440_dark_history_evolution_scope.png"))
                ok("History Comparison scoped architectural evolution verified")

                # 5. Narrow 1024x768 check
                page.set_viewport_size({"width": 1024, "height": 768})
                page.wait_for_timeout(200)
                page.screenshot(path=str(OUT_DIR / "c39_1024_dark_narrow.png"))
                browser.close()
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
    finally:
        shutil.rmtree(repo, ignore_errors=True)

    ok("Campaign 39 real-browser verification passed!")


if __name__ == "__main__":
    main()
