#!/usr/bin/env python3
"""
Real-browser verification for Campaign 41 (Release-Blocking Stabilization):
- R41.3 / R41.4 / R41.5: Compound route reload continuity (2D relationships -> History -> Settings -> reload,
  2D areas -> History -> Analysis -> reload, 3D -> Settings Graph -> reload -> return)
- R41.8 / R41.9 / R41.10: Unicode/space relative paths, unsafe/traversal/double-encoded normalization,
  and window.history.state preservation across auth bootstrap and route updates
- R41.11 / R41.12 / R41.13: Immutable committed revision URL pinning when mutable branch HEAD moves,
  historical-only file focus without working-tree validation race, working-tree return, unknown rev alert,
  and latest-wins rapid revision switch
- R41.16 / R41.17: Ordinary server stop/restart lifecycle on same/changed port without stale auth or AI enablement
- V41 / XSS / Accessibility: Inert synthetic markup in commit subject/filename, narrow 1024x768 & 1440x900 dark/light
"""

from __future__ import annotations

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
import urllib.error
import urllib.request
from urllib.parse import quote

from playwright.sync_api import expect, sync_playwright

ROOT_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT_DIR / "scripts"))
from browser_test_helpers import (  # noqa: E402
    capture_sanitized_failure_artifacts,
    poll_until,
    resolve_prebase_binary,
    stop_server_process,
    wait_for_bootstrap_url_from_pipe,
)

BIN = resolve_prebase_binary(ROOT_DIR)
OUT_DIR = ROOT_DIR / "test-results" / "campaign41-browser"


def ok(msg: str) -> None:
    print(f"[PASS] {msg}", flush=True)


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_git(cwd: Path, *args: str) -> str:
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE")
    }
    res = subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True)
    return res.stdout.strip()


def parse_strict_utf8_json(raw_stdout: bytes, *, context: str) -> dict:
    try:
        decoded = raw_stdout.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise AssertionError(
            f"{context}: stdout is not valid UTF-8 ({exc}; preview={ascii(raw_stdout[:120])})"
        ) from exc
    try:
        return json.loads(decoded)
    except json.JSONDecodeError as exc:
        raise AssertionError(
            f"{context}: invalid JSON ({exc}; preview={ascii(decoded[:120])})"
        ) from exc


def run_cli_utf8_json(
    args: list[str],
    *,
    cwd: Path,
    env: dict[str, str],
    context: str,
) -> dict:
    res = subprocess.run(
        args,
        cwd=cwd,
        env=env,
        capture_output=True,
        text=False,
    )
    if res.returncode != 0:
        err_preview = ascii(res.stderr.decode("utf-8", errors="replace")[:300])
        out_preview = ascii(res.stdout.decode("utf-8", errors="replace")[:300])
        raise AssertionError(
            f"{context}: CLI exited with {res.returncode} (stdout={out_preview}, stderr={err_preview})"
        )
    return parse_strict_utf8_json(res.stdout, context=context)


def create_c41_fixture() -> dict:
    repo = Path(tempfile.mkdtemp(prefix="prebase_c41_"))
    run_git(repo, "init", "-b", "main")
    run_git(repo, "config", "user.email", "c41@prebase.local")
    run_git(repo, "config", "user.name", "PreBase C41")

    (repo / "src" / "legacy").mkdir(parents=True, exist_ok=True)
    (repo / "src" / "nested dir").mkdir(parents=True, exist_ok=True)
    (repo / "src" / "core").mkdir(parents=True, exist_ok=True)

    (repo / "src" / "core" / "base.ts").write_text("export const baseVal = 1;\n", encoding="utf-8")
    (repo / "src" / "legacy" / "historical_only.ts").write_text(
        "import { baseVal } from '../core/base';\nexport const oldOnly = () => baseVal;\n",
        encoding="utf-8",
    )
    (repo / "src" / "nested dir" / "café file.ts").write_text(
        "import { baseVal } from '../core/base';\nexport const cafe = () => baseVal;\n",
        encoding="utf-8",
    )
    run_git(repo, "add", ".")
    # Inert markup in commit subject to test HTML escaping
    run_git(repo, "commit", "-m", "feat: initial <img src=x onerror=window.__xss=1> snapshot")
    c1 = run_git(repo, "rev-parse", "HEAD")

    # Create mutable branch pointing at c1
    run_git(repo, "branch", "feature/moving", c1)

    # Commit 2 on main: delete historical_only.ts and add current_only.ts (working tree no longer has historical_only.ts!)
    (repo / "src" / "legacy" / "historical_only.ts").unlink()
    (repo / "src" / "core" / "current_only.ts").write_text(
        "import { baseVal } from './base';\nexport const curOnly = () => baseVal;\n",
        encoding="utf-8",
    )
    run_git(repo, "add", "-A")
    run_git(repo, "commit", "-m", "feat: remove legacy historical_only and add current_only")
    c2 = run_git(repo, "rev-parse", "HEAD")

    return {"repo": repo, "c1": c1, "c2": c2}


def launch_server(repo: Path, home: Path, port: int, *, watch: bool = True) -> tuple[subprocess.Popen, str]:
    env = dict(os.environ)
    env["HOME"] = str(home)
    env["USERPROFILE"] = str(home)
    env["XDG_CONFIG_HOME"] = str(home / ".config")
    env["APPDATA"] = str(home / "AppData" / "Roaming")
    env["LOCALAPPDATA"] = str(home / "AppData" / "Local")
    env["NO_COLOR"] = "1"
    args = [str(BIN), str(repo), "map", "--no-open", "--port", str(port)]
    if not watch:
        args.append("--no-watch")
    proc = subprocess.Popen(
        args,
        cwd=str(ROOT_DIR),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        url = wait_for_bootstrap_url_from_pipe(proc, timeout_s=25.0)
    except Exception:
        stop_server_process(proc)
        raise
    return proc, url


def main() -> None:
    if not BIN.exists():
        raise AssertionError(f"Missing binary: {BIN}")
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    fixture = create_c41_fixture()
    repo: Path = fixture["repo"]
    c1: str = fixture["c1"]
    c2: str = fixture["c2"]
    home = Path(tempfile.mkdtemp(prefix="prebase_c41_home_"))

    try:
        port1 = find_free_port()
        proc, bootstrap_url = launch_server(repo, home, port1, watch=True)
        phase = "startup"
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(viewport={"width": 1440, "height": 900})
                page = context.new_page()
                errors: list[str] = []
                page.on("pageerror", lambda err: errors.append(str(err)))
                try:
                    # 1. R41.1 & R41.10: Fresh launch + history.state preservation
                    phase = "fresh-launch-and-history-state"
                    page.goto(bootstrap_url, wait_until="domcontentloaded")
                    poll_until(
                        page,
                        "() => !!document.querySelector('canvas.network-canvas') && !location.search.includes('bootstrap=')",
                        timeout_s=20,
                        description="initial session & bootstrap scrub",
                    )
                    assert page.evaluate("() => window.__xss === undefined"), "XSS payload executed!"
                    page.evaluate("() => history.replaceState({ c41Marker: 'preserved' }, '')")

                    # Verify AI is off by default (G41.11)
                    assert page.locator("button[aria-label='Toggle Ask PreBase']").count() == 0
                    ok("R41.1: Fresh launch defaults to 3D Network with AI off and bootstrap scrubbed")

                    # 2. R41.3: 2D Relationships -> History -> Settings > Appearance -> reload -> Back -> Network (restores 2D Relationships)
                    phase = "compound-route-relationships"
                    page.get_by_role("radio", name=re.compile(r"2D")).first.click()
                    page.locator(".network-2d-mode-bar").get_by_role("radio", name="Relationships", exact=True).click()
                    page.locator(".empty-candidate-list .candidate-item").first.click()
                    expect(page.locator("canvas.relationship-canvas")).to_be_visible(timeout=10000)
                    poll_until(page, "() => location.search.includes('view=2d') && location.search.includes('layout=relationships')")

                    bottom_nav = page.locator(".bottom-nav")
                    bottom_nav.get_by_role("button", name="History", exact=True).click()
                    expect(page.locator("canvas.temporal-canvas")).to_be_visible(timeout=10000)

                    bottom_nav.get_by_role("button", name="Settings", exact=True).click()
                    page.get_by_role("button", name="Appearance", exact=True).click()
                    poll_until(
                        page,
                        """() => {
                            const p = new URLSearchParams(location.search);
                            return p.get('view') === 'temporal' && p.get('net') === '2d'
                                && p.get('destination') === 'settings' && p.get('layout') === 'relationships'
                                && p.get('settings') === 'appearance';
                        }""",
                        description="compound route encoded before reload",
                    )
                    assert page.evaluate("() => history.state?.c41Marker === 'preserved'"), "history.state was clobbered!"

                    page.reload(wait_until="domcontentloaded")
                    expect(page.get_by_role("region", name="Settings", exact=True)).to_be_visible(timeout=15000)
                    expect(page.locator(".settings-category-panel h2")).to_contain_text("Appearance")

                    # Back to workspace restores History (lastCenter)
                    page.get_by_role("button", name="Back to workspace", exact=True).click()
                    expect(page.locator("canvas.temporal-canvas")).to_be_visible(timeout=10000)

                    # Explicit Network restores 2D Relationships (not 3D!)
                    bottom_nav.get_by_role("button", name="Network", exact=True).click()
                    expect(page.locator("canvas.relationship-canvas")).to_be_visible(timeout=10000)
                    expect(
                        page.locator(".network-2d-mode-bar").get_by_role("radio", name="Relationships", exact=True)
                    ).to_have_attribute("aria-checked", "true")
                    ok("R41.3 / R41.10: Compound 2D Relationships -> History -> Settings reload & history.state verified")

                    # 3. R41.4: 2D Areas -> History -> Analysis -> reload -> Back -> Network (restores 2D Areas)
                    phase = "compound-route-areas"
                    page.locator(".network-2d-mode-bar").get_by_role("radio", name="Area map", exact=True).click()
                    poll_until(page, "() => location.search.includes('layout=areas')")
                    bottom_nav.get_by_role("button", name="History", exact=True).click()
                    expect(page.locator("canvas.temporal-canvas")).to_be_visible(timeout=10000)
                    bottom_nav.get_by_role("button", name="Analysis", exact=True).click()
                    expect(page.locator(".analysis-page")).to_be_visible()
                    page.reload(wait_until="domcontentloaded")
                    expect(page.locator(".analysis-page")).to_be_visible(timeout=15000)
                    page.get_by_role("button", name="Back to workspace", exact=True).click()
                    expect(page.locator("canvas.temporal-canvas")).to_be_visible(timeout=10000)
                    bottom_nav.get_by_role("button", name="Network", exact=True).click()
                    expect(page.locator("canvas[aria-label='Repository 2D area map']")).to_be_visible(timeout=10000)
                    ok("R41.4: Compound 2D Areas -> History -> Analysis reload verified")

                    # 3b. D1: Conflicting route canonicalizes deterministically & 3D -> Settings > Graph -> reload -> Back -> 3D
                    phase = "route-contradiction-and-3d-settings"
                    base_origin_url = page.url.split("?")[0]
                    page.goto(
                        f"{base_origin_url}?view=temporal&destination=network&net=2d&layout=areas",
                        wait_until="domcontentloaded",
                    )
                    expect(page.locator("canvas[aria-label='Repository 2D area map']")).to_be_visible(timeout=15000)
                    poll_until(
                        page,
                        "() => { const p = new URLSearchParams(location.search); return p.get('view') === '2d' && p.get('layout') === 'areas' && !p.has('destination') && !p.has('net'); }",
                        timeout_s=10,
                        description="conflicting route normalized cleanly to 2D areas",
                    )
                    page.reload(wait_until="domcontentloaded")
                    expect(page.locator("canvas[aria-label='Repository 2D area map']")).to_be_visible(timeout=15000)

                    # 3D -> Settings > Graph -> reload -> Back -> 3D
                    page.get_by_role("radio", name=re.compile(r"3D")).first.click()
                    expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=10000)
                    bottom_nav.get_by_role("button", name="Settings", exact=True).click()
                    page.get_by_role("button", name="Graph behavior", exact=True).click()
                    poll_until(page, "() => new URLSearchParams(location.search).get('settings') === 'graph'")
                    page.reload(wait_until="domcontentloaded")
                    expect(page.locator(".settings-category-panel h2")).to_contain_text("Graph behavior", timeout=15000)
                    page.get_by_role("button", name="Back to workspace", exact=True).click()
                    expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=10000)
                    ok("R41.5 / D1: Route contradiction canonicalization & 3D -> Settings > Graph reload verified")

                    # 4. R41.8 & R41.9: Unicode/spaces focus path & invalid traversal normalization
                    phase = "unicode-and-unsafe-route-params"
                    base_origin_url = page.url.split("?")[0]
                    unicode_focus = quote("src/nested dir/café file.ts", safe="")
                    page.goto(f"{base_origin_url}?view=2d&layout=relationships&focus={unicode_focus}", wait_until="domcontentloaded")
                    poll_until(
                        page,
                        "() => (window.__prebaseRelationshipDebug?.layout?.focusNodeId || '').includes('café file.ts')",
                        timeout_s=15,
                        description="Unicode/space focus resolved",
                    )
                    page.reload(wait_until="domcontentloaded")
                    poll_until(
                        page,
                        "() => (window.__prebaseRelationshipDebug?.layout?.focusNodeId || '').includes('café file.ts')",
                        timeout_s=15,
                        description="Unicode/space focus preserved across reload",
                    )

                    # Invalid / traversal / double-encoded parameters safely normalized
                    page.goto(
                        f"{base_origin_url}?destination=bogus&layout=bogus&settings=bogus&focus=..%252Fetc%252Fpasswd&area=%2Fabs&rev=--upload-pack=bad",
                        wait_until="domcontentloaded",
                    )
                    expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=15000)
                    poll_until(
                        page,
                        """() => {
                            const p = new URLSearchParams(location.search);
                            return !p.has('focus') && !p.has('area') && !p.has('rev') && !p.has('layout');
                        }""",
                        description="invalid/unsafe parameters stripped safely",
                    )
                    ok("R41.8 / R41.9: Unicode/spaces focus and unsafe route param sanitization verified")

                    # 5. R41.11 & R41.12: Immutable committed revision pinning across branch move & historical-only focus
                    phase = "immutable-revision-pinning"
                    hist_focus = quote("src/legacy/historical_only.ts", safe="")
                    page.goto(
                        f"{base_origin_url}?view=2d&layout=relationships&rev=feature/moving&focus={hist_focus}",
                        wait_until="domcontentloaded",
                    )
                    poll_until(
                        page,
                        """(args) => {
                            const p = new URLSearchParams(location.search);
                            const dbg = window.__prebaseRelationshipDebug;
                            const insp = document.querySelector('.left-inspector-body')?.innerText || '';
                            return p.get('rev') === args.c1
                                && dbg?.layout?.focusNodeId === 'src/legacy/historical_only.ts'
                                && !insp.includes('Analyzing relationships...');
                        }""",
                        {"c1": c1},
                        timeout_s=15,
                        description="historical-only focus restored on c1 and URL pinned to immutable SHA",
                    )
                    page.screenshot(path=str(OUT_DIR / "01-historical-only-pinned-dark.png"))

                    # Move mutable branch feature/moving forward to c2 (where historical_only.ts does not exist!)
                    run_git(repo, "branch", "-f", "feature/moving", c2)
                    page.reload(wait_until="domcontentloaded")
                    poll_until(
                        page,
                        """(args) => {
                            const p = new URLSearchParams(location.search);
                            const dbg = window.__prebaseRelationshipDebug;
                            const text = document.body.innerText || '';
                            return p.get('rev') === args.c1
                                && dbg?.layout?.focusNodeId === 'src/legacy/historical_only.ts'
                                && text.includes(args.c1.slice(0, 7));
                        }""",
                        {"c1": c1},
                        timeout_s=15,
                        description="reload remains pinned to c1 and historical_only.ts even after feature/moving moved",
                    )
                    ok("R41.11 / R41.12: Branch movement did not alter pinned immutable commit or historical-only focus")

                    # 6. R41.13: Return to working tree + unknown revision alert + partial co-change UI check + 1024x768 light screenshot
                    phase = "working-tree-return-and-missing-rev"
                    page.get_by_role("button", name="Live", exact=True).click()
                    poll_until(
                        page,
                        "() => !new URLSearchParams(location.search).has('rev') && !!(document.querySelector('.relationship-empty-state') || (document.body.innerText || '').includes('Live'))",
                        timeout_s=10,
                        description="return to live working tree clears committed rev and stale historical selection",
                    )

                    # Work Item E in real Chromium Inspector: mock partial_truncated cochange response
                    def _mock_partial_cochange(route):
                        payload = {
                            "schema_version": "1.0.0",
                            "repository_id": repo.name,
                            "query": {
                                "entity_kind": "file",
                                "canonical_entity_id": "src/nested dir/café file.ts",
                                "requested_commits": 200,
                                "min_support": 2,
                                "limit": 25,
                            },
                            "sample": {
                                "anchor_commit": c2,
                                "traversal_policy": "first_parent",
                                "policy_version": "v1",
                                "max_changed_paths": 50,
                                "requested_commits": 200,
                                "visited_commits": 2,
                                "included_commits": 2,
                                "skipped_roots": 0,
                                "skipped_merges": 0,
                                "skipped_bulk": 0,
                                "skipped_empty": 0,
                                "skipped_unavailable": 0,
                                "excluded_path_count": 0,
                                "unresolved_lineage_count": 0,
                                "shallow": False,
                                "scan_truncated": True,
                                "result_completeness": "partial_truncated",
                                "coverage_summary": "2 usable of 2 visited commits",
                            },
                            "entity_touch_count": 1,
                            "status": "available",
                            "associations": [],
                            "total_matching": 0,
                            "returned": 0,
                            "result_truncated": False,
                            "limitations": ["Work budget stopped pair aggregation after 1 of 2 usable commits."],
                        }
                        route.fulfill(status=200, content_type="application/json", body=json.dumps(payload))

                    page.route("**/api/v1/cochange*", _mock_partial_cochange)
                    page.goto(f"{base_origin_url}?view=2d&layout=relationships&focus={quote('src/nested dir/café file.ts', safe='')}", wait_until="domcontentloaded")
                    expect(page.locator("[data-testid='analyze-cochange-btn']")).to_be_visible(timeout=15000)
                    page.locator("[data-testid='analyze-cochange-btn']").click()
                    expect(page.locator("[data-testid='cochange-completeness-notice']")).to_contain_text("Partial result", timeout=10000)
                    expect(page.locator("[data-testid='cochange-empty-message']")).to_contain_text("in the analyzed portion")
                    page.unroute("**/api/v1/cochange*", _mock_partial_cochange)
                    ok("E: Inspector renders explicit partial-result notice and qualified empty message in browser")

                    # Unknown revision shows honest error alert without committed masquerade
                    page.goto(f"{base_origin_url}?rev=nonexistent-ref-41", wait_until="domcontentloaded")
                    expect(page.locator(".branch-switch-error[role='alert']")).to_be_visible(timeout=15000)
                    assert c1[:7] not in (page.locator(".repo-branch-pill").inner_text()), "Should not show historical label on failed rev"
                    ok("R41.13: Working-tree return and unknown-revision honest error alert verified")

                    # Light 1024x768 check
                    page.set_viewport_size({"width": 1024, "height": 768})
                    page.get_by_role("button", name="Switch to light mode", exact=True).click()
                    poll_until(
                        page,
                        "() => document.documentElement.getAttribute('data-theme') === 'light' && getComputedStyle(document.querySelector('.sidebar') || document.body).backgroundColor === 'rgb(250, 251, 254)'",
                        timeout_s=5,
                        description="light theme surface transition settle",
                    )
                    page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
                    assert not page.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth"), "Horizontal overflow at 1024x768"
                    page.screenshot(path=str(OUT_DIR / "02-narrow-1024-light.png"))
                    assert not errors, f"Unexpected page errors: {errors}"
                except Exception:
                    capture_sanitized_failure_artifacts(ROOT_DIR, "campaign41", page, phase)
                    raise
                finally:
                    context.close()
                    browser.close()
        finally:
            stop_server_process(proc)

        # 7. R41.16 / R41.17: Ordinary restart on SAME port & changed port + isolated outside-repo CLI usage
        # Restart server on the SAME port (port1) against a second synthetic repo (repo2), preserving browser context cookies
        repo2 = Path(tempfile.mkdtemp(prefix="prebase_c41_repo2_"))
        try:
            (repo2 / "src").mkdir(parents=True, exist_ok=True)
            (repo2 / "src" / "repo2_unique.ts").write_text("export const repoTwoOnly = 42;\n", encoding="utf-8")
            run_git(repo2, "init", "-b", "main")
            run_git(repo2, "config", "user.email", "c41@prebase.local")
            run_git(repo2, "config", "user.name", "PreBase C41")
            run_git(repo2, "add", ".")
            run_git(repo2, "commit", "-m", "feat: repo2 init")

            # Outside-repo isolated CLI invocation check (version, help, checks -- <file>, cochange -- <file>)
            outside_dir = Path(tempfile.mkdtemp(prefix="prebase_c41_outside_"))
            try:
                iso_env = {**os.environ, "HOME": str(home), "USERPROFILE": str(home), "NO_COLOR": "1"}
                v_out = subprocess.run([str(BIN), "--version"], cwd=outside_dir, env=iso_env, check=True, capture_output=True, text=True, encoding="utf-8", errors="replace")
                assert "prebase" in v_out.stdout.lower()
                h_out = subprocess.run([str(BIN), "--help"], cwd=outside_dir, env=iso_env, check=True, capture_output=True, text=True, encoding="utf-8", errors="replace")
                assert "cochange" in h_out.stdout

                expected_unicode_file = "src/nested dir/café file.ts"
                c_data = run_cli_utf8_json(
                    [str(BIN), "--json", "checks", "--", expected_unicode_file, str(repo)],
                    cwd=outside_dir,
                    env=iso_env,
                    context="outside-repo checks",
                )
                observed_check_file = c_data.get("query", {}).get("file")
                assert observed_check_file == expected_unicode_file, (
                    f"checks query.file mismatch: expected={ascii(expected_unicode_file)} observed={ascii(observed_check_file)}"
                )

                cc_data = run_cli_utf8_json(
                    [str(BIN), "--json", "cochange", "--repo", str(repo), "--rev", c2, "--", expected_unicode_file],
                    cwd=outside_dir,
                    env=iso_env,
                    context="outside-repo cochange",
                )
                observed_cc_file = cc_data.get("query", {}).get("canonical_entity_id")
                assert observed_cc_file == expected_unicode_file, (
                    f"cochange canonical_entity_id mismatch: expected={ascii(expected_unicode_file)} observed={ascii(observed_cc_file)}"
                )
                observed_anchor = cc_data.get("sample", {}).get("anchor_commit")
                assert observed_anchor == c2, (
                    f"cochange anchor_commit mismatch: expected={ascii(c2)} observed={ascii(observed_anchor)}"
                )
                ok("D / F: Isolated outside-repo CLI checks & cochange '--' literal UTF-8 JSON parsing verified")
            finally:
                shutil.rmtree(outside_dir, ignore_errors=True)

            # Wait briefly for port1 release after proc stop
            for _ in range(40):
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                    if s.connect_ex(("127.0.0.1", port1)) != 0:
                        break
                time.sleep(0.1)

            proc_same, bootstrap_same = launch_server(repo2, home, port1, watch=False)
            try:
                with sync_playwright() as p:
                    browser = p.chromium.launch(headless=True)
                    ctx = browser.new_context(viewport={"width": 1280, "height": 800})
                    # Plant an invalid/stale session cookie for port1 before connecting without bootstrap
                    ctx.add_cookies([{"name": f"prebase_session_{port1}", "value": "stale-old-session", "url": f"http://127.0.0.1:{port1}"}])
                    pg = ctx.new_page()
                    pg.goto(f"http://127.0.0.1:{port1}/", wait_until="domcontentloaded")
                    status_code = pg.evaluate("() => fetch('/api/v1/network').then(r => r.status)")
                    assert status_code == 401, f"Stale session cookie on same port was accepted! status={status_code}"

                    # Now load valid new bootstrap URL -> clean repo2 + AI still off
                    pg.goto(bootstrap_same, wait_until="domcontentloaded")
                    expect(pg.locator("canvas.network-canvas")).to_be_visible(timeout=15000)
                    poll_until(pg, "() => (document.body.innerText || '').includes('prebase_c41_repo2_')")
                    assert pg.locator("button[aria-label='Toggle Ask PreBase']").count() == 0
                    ctx.close()
                    browser.close()
                ok("R41.16 / R41.17: Same-port restart rejected stale cookie, served repo2 cleanly, and kept AI off")
            finally:
                stop_server_process(proc_same)
        finally:
            shutil.rmtree(repo2, ignore_errors=True)

        port2 = find_free_port()
        while port2 == port1:
            port2 = find_free_port()
        proc2, bootstrap_url2 = launch_server(repo, home, port2, watch=False)
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                page = browser.new_page(viewport={"width": 1280, "height": 800})
                page.goto(bootstrap_url2, wait_until="domcontentloaded")
                expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=15000)
                assert page.locator("button[aria-label='Toggle Ask PreBase']").count() == 0
                browser.close()
            ok("R41.16 / R41.17: Restart on changed port established fresh auth and kept AI off")
        finally:
            stop_server_process(proc2)
    finally:
        shutil.rmtree(repo, ignore_errors=True)
        shutil.rmtree(home, ignore_errors=True)

    print("PASS: Campaign 41 release-blocking route, immutable revision, and stabilization checks")


if __name__ == "__main__":
    main()
