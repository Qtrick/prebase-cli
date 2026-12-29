#!/usr/bin/env python3
"""
Real-browser E2E verification for Campaign 38:
1. CLI `prebase --json checks <file> <repo>` returns structured operational checks and unexecuted suggested_commands.
2. Scope 'operational' ('Tests & workflows') in toolbar & PathExplorer ('Checks').
3. Inspector displays 'Tests & Workflows' (workflow jobs, inline tests, operational edges) and
   'Related Checks' (direct_references, check_invocations, suggested_commands marked 'Not run').
4. Live filesystem edit updates watcher freshness badge and preserves responsive 1024x768 layout.
5. Captures dark (1440x900, 1024x768) and light (1080x760) screenshots in test-results/campaign38-browser/.
"""

import json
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
from browser_test_helpers import redact_bootstrap_url, resolve_prebase_binary  # noqa: E402

BIN = resolve_prebase_binary(ROOT_DIR)
OUT_DIR = ROOT_DIR / "test-results" / "campaign38-browser"


def ok(msg: str) -> None:
    print(f"[PASS] {msg}")


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_git(cwd: Path, *args: str) -> str:
    res = subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)
    return res.stdout


def create_operational_fixture() -> Path:
    repo = Path(tempfile.mkdtemp(prefix="prebase_c38_ops_"))
    run_git(repo, "init", "-b", "main")
    run_git(repo, "config", "user.email", "c38@prebase.local")
    run_git(repo, "config", "user.name", "PreBase C38")

    (repo / "src").mkdir(parents=True, exist_ok=True)
    (repo / "scripts").mkdir(parents=True, exist_ok=True)
    (repo / ".github" / "workflows").mkdir(parents=True, exist_ok=True)

    (repo / "src" / "math.ts").write_text(
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
        encoding="utf-8",
    )
    (repo / "src" / "math.test.ts").write_text(
        """import { add } from './math';

describe('math', () => {
  it('adds two numbers', () => {
    if (add(1, 2) !== 3) throw new Error('bad');
  });
});
""",
        encoding="utf-8",
    )
    (repo / "package.json").write_text(
        json.dumps(
            {
                "name": "c38-ops-fixture",
                "version": "1.0.0",
                "scripts": {
                    "test": "vitest run",
                    "check": "./scripts/run-checks.sh",
                },
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    (repo / "scripts" / "run-checks.sh").write_text(
        "#!/usr/bin/env bash\nset -euo pipefail\nnpx vitest run src/math.test.ts\n",
        encoding="utf-8",
    )
    (repo / ".github" / "workflows" / "ci.yml").write_text(
        """name: CI
on: [push]
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: npm run check
  test:
    needs: [lint]
    runs-on: ubuntu-latest
    steps:
      - run: ./scripts/run-checks.sh
""",
        encoding="utf-8",
    )
    (repo / "docker-compose.yml").write_text(
        """services:
  db:
    image: postgres:16
  api:
    build: .
    depends_on:
      - db
""",
        encoding="utf-8",
    )

    run_git(repo, "add", ".")
    run_git(repo, "commit", "-m", "fixture: operational test workflow compose graph")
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


def verify_cli_checks(repo: Path) -> None:
    res = subprocess.run(
        [str(BIN), "--json", "checks", "src/math.ts", str(repo)],
        capture_output=True,
        text=True,
        check=True,
    )
    data = json.loads(res.stdout)
    assert data["schema_version"] == "1.0.0", f"Unexpected schema_version: {data.get('schema_version')}"
    assert data["coverage"]["operational_available"] is True
    direct_files = [d["test_file"] for d in data["direct_references"]]
    assert "src/math.test.ts" in direct_files, f"Expected src/math.test.ts in direct_references, got {direct_files}"
    assert len(data["suggested_commands"]) > 0, "Expected suggested_commands for src/math.ts"
    for cmd in data["suggested_commands"]:
        assert cmd["executed"] is False and cmd["review_required"] is True
    ok("CLI `prebase --json checks src/math.ts` verified")


def main() -> None:
    if not BIN.exists():
        raise FileNotFoundError(f"PreBase binary not found at {BIN}")
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    repo = create_operational_fixture()
    port = find_free_port()
    try:
        verify_cli_checks(repo)
        proc = subprocess.Popen(
            [str(BIN), "--port", str(port), "--no-open", "map", str(repo)],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        try:
            url = wait_for_bootstrap_url(proc)
            ok(f"Server started for C38 browser verification on port {port}")
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(viewport={"width": 1440, "height": 900})
                page = context.new_page()
                page.goto(url, wait_until="domcontentloaded")
                expect(page.locator(".sidebar")).to_be_visible(timeout=15000)
                expect(page.locator('[data-testid="live-watcher-badge"]')).to_be_visible(timeout=10000)
                ok("App shell & live watcher badge mounted")

                # 1. Switch scope to Tests & workflows
                scope_trigger = page.locator("#relationship-scope-select")
                expect(scope_trigger).to_be_visible()
                scope_trigger.click()
                page.locator('[role="option"]', has_text="Tests & workflows").click()
                expect(scope_trigger).to_contain_text("Tests & workflows")
                ok("Switched relationship scope to Tests & workflows")

                # 2. Select src/math.ts and verify Related Checks panel + suggested command
                search_input = page.locator(".search-input")
                search_input.fill("math.ts")
                page.locator(".search-dropdown .search-item", has_text="math.ts").first.click()
                expect(page.locator(".inspector-panel")).to_be_visible(timeout=5000)
                related_checks = page.locator('[data-testid="inspector-related-checks"]')
                expect(related_checks).to_be_visible(timeout=8000)
                expect(related_checks).to_contain_text("math.test.ts", timeout=8000)
                expect(related_checks).to_contain_text("Not run", timeout=8000)
                ok("Inspector Related Checks displays math.test.ts and Not run command")

                # Switch to 2D Graph and capture wide dark screenshot
                page.locator(".mode-btn", has_text="2D Graph").click()
                page.wait_for_timeout(300)
                page.screenshot(path=str(OUT_DIR / "c38_1440_dark_math_checks.png"))

                # 3. Select .github/workflows/ci.yml and verify Workflow Jobs in Tests & Workflows
                search_input.fill("ci.yml")
                page.locator(".search-dropdown .search-item", has_text="ci.yml").first.click()
                ops_section = page.locator('[data-testid="inspector-operational-connections"]')
                expect(ops_section).to_be_visible(timeout=8000)
                expect(ops_section).to_contain_text("job: test")
                expect(ops_section).to_contain_text("needs: lint")
                ok("Inspector Tests & Workflows displays workflow jobs and needs")

                # 4. PathExplorer Checks scope
                search_input.fill("math.test.ts")
                page.locator(".search-dropdown .search-item", has_text="math.test.ts").first.click()
                expect(page.locator('[data-testid="inspector-operational-connections"]')).to_be_visible(timeout=5000)
                page.get_by_role("button", name="Trace Path").click()
                path_panel = page.get_by_label("Dependency Path Explorer")
                expect(path_panel).to_be_visible(timeout=5000)
                path_panel.get_by_role("radio", name="Checks").click()
                target_input = path_panel.get_by_role("combobox").nth(1)
                target_input.fill("src/math.ts")
                target_input.press("Enter")
                expect(path_panel).to_contain_text("src/math.ts", timeout=10000)
                ok("PathExplorer Checks scope resolved src/math.test.ts -> src/math.ts")
                path_panel.get_by_role("button", name="Close").click()

                # 5. Live filesystem update -> freshness badge updates revision
                badge = page.locator('[data-testid="live-watcher-badge"]')
                initial_badge_text = badge.inner_text()
                (repo / "src" / "math.ts").write_text(
                    "export function add(a: number, b: number): number {\n  return a + b + 0;\n}\n",
                    encoding="utf-8",
                )
                expect(badge).not_to_have_text(initial_badge_text, timeout=10000)
                ok(f"Live watcher updated badge ({initial_badge_text!r} -> {badge.inner_text()!r})")

                # 6. Narrow 1024x768 layout compatibility + light mode 1080x760
                page.set_viewport_size({"width": 1024, "height": 768})
                page.wait_for_timeout(250)
                box = search_input.bounding_box()
                assert box is not None and box["width"] >= 160.0, f"Narrow search width {box}"
                page.screenshot(path=str(OUT_DIR / "c38_1024_dark_narrow.png"))
                ok(f"1024x768 narrow layout verified (.search-input={box['width']:.1f}px >= 160px)")

                page.set_viewport_size({"width": 1080, "height": 760})
                page.get_by_role("button", name="Switch to light mode").click()
                page.wait_for_timeout(250)
                page.screenshot(path=str(OUT_DIR / "c38_1080_light_operational.png"))
                ok("1080x760 light mode operational screenshot captured")

                browser.close()
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
    finally:
        shutil.rmtree(repo, ignore_errors=True)

    ok("Campaign 38 real-browser verification passed!")


if __name__ == "__main__":
    main()
