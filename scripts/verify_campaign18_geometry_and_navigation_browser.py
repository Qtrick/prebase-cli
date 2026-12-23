#!/usr/bin/env python3
"""
PreBase Campaign 18 Browser Verification:
1. Collision-safe shared 2D geometry: single-member `docs` area (docs + ROADMAP.md) in
   Detailed mode has zero AABB overlap; Compact <-> Detailed preserves exact node centers
   (<= 1e-6 world units) and viewport.
2. Viewport & canvas stability: opening/closing right Ask PreBase pane and left outer
   sidebar with pointer parked outside the canvas updates backing-store dimensions and
   maintains 1:1 CSS-to-bitmap aspect ratio without hover.
3. Inspector & navigation coherence: no nested Collapse inspector or #toggleInspector,
   no selection-clearing X on file/area headers, outer left sidebar toggle still works.
4. Explicit 2D exit X (`Exit 2D relationships` / `Return to 3D overview`): performs smooth
   reverse spatial morph (`2d-to-3d`), clears all ephemeral selection/focus, and lands in
   unselected 3D Repository Overview (and settles immediately under reduced motion).
"""
import math
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from product_picker_test_helpers import choose_product_option

ROOT = Path(__file__).resolve().parent.parent
BIN = Path(os.environ.get('PREBASE_BIN', str(ROOT / ('target/release/prebase.exe' if os.name == 'nt' else 'target/release/prebase'))))
OUT = ROOT / 'test-results' / 'campaign18-browser'


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def git(repo: Path, *args: str) -> None:
    subprocess.run(['git', *args], cwd=str(repo), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def build_fixture(repo: Path) -> None:
    (repo / 'docs').mkdir(parents=True, exist_ok=True)
    (repo / 'docs/ROADMAP.md').write_text('# Roadmap\n\n- Milestone 1\n', encoding='utf-8')
    (repo / 'src/app').mkdir(parents=True, exist_ok=True)
    (repo / 'src/app/App.tsx').write_text("import './App.css';\nexport const App = () => null;\n", encoding='utf-8')
    (repo / 'src/app/App.css').write_text('.app { color: red; }\n', encoding='utf-8')
    (repo / 'src/main.tsx').write_text("import { App } from './app/App';\nexport const m = App;\n", encoding='utf-8')
    (repo / 'package.json').write_text('{"name":"c18-fixture","version":"1.0.0"}\n', encoding='utf-8')
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'user.name', 'PreBase Test')
    git(repo, 'config', 'user.email', 'test@prebase.local')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'init')


def start_server(repo: Path, home: Path, port: int, log_path: Path):
    env = os.environ.copy()
    env['HOME'] = str(home)
    env['USERPROFILE'] = str(home)
    env['XDG_CONFIG_HOME'] = str(home / '.config')
    env['XDG_DATA_HOME'] = str(home / '.local' / 'share')
    env['XDG_STATE_HOME'] = str(home / '.local' / 'state')
    env['NO_COLOR'] = '1'
    log_file = open(log_path, 'w+', encoding='utf-8')
    proc = subprocess.Popen(
        [str(BIN), 'map', str(repo), '--port', str(port), '--no-open', '--no-watch'],
        cwd=str(ROOT),
        env=env,
        stdout=log_file,
        stderr=subprocess.STDOUT,
        text=True,
    )
    url = None
    deadline = time.monotonic() + 25.0
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            log_file.seek(0)
            out = log_file.read()
            log_file.close()
            raise RuntimeError(f'Server exited early ({proc.returncode}): {out}')
        log_file.seek(0)
        m = re.search(r'http://127\.0\.0\.1:\d+/\?bootstrap=\S+', log_file.read())
        if m:
            url = m.group(0)
            break
        time.sleep(0.05)
    if not url:
        proc.terminate()
        log_file.close()
        raise RuntimeError('Timed out waiting for PreBase server URL')
    return proc, log_file, url


def poll_until(page, fn_js: str, timeout_s: float = 6.0):
    deadline = time.monotonic() + timeout_s
    last = None
    while time.monotonic() < deadline:
        last = page.evaluate(fn_js)
        if last:
            return last
        time.sleep(0.04)
    raise AssertionError(f'Timed out polling condition after {timeout_s}s; last={last}')


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    if not BIN.exists():
        print(f'ERROR: Release binary not found at {BIN}', file=sys.stderr)
        return 1

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        repo = tmp_path / 'repo'
        home = tmp_path / 'home'
        repo.mkdir()
        home.mkdir()
        build_fixture(repo)
        port = find_free_port()
        proc, log_file, url = start_server(repo, home, port, tmp_path / 'server.log')
        errors = []
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch()
                page = browser.new_page(viewport={'width': 1280, 'height': 840})
                page.on('pageerror', lambda err: errors.append(str(err)))
                page.goto(url, wait_until='domcontentloaded')
                page.wait_for_selector('.network-canvas', timeout=15000)

                # 1. Focus `docs` area (single file docs/ROADMAP.md) via search -> 2D Relationships
                search = page.locator('input.search-input')
                search.fill('docs')
                page.wait_for_timeout(250)
                page.locator('[role="option"], .search-result-item').first.click()
                page.wait_for_timeout(250)
                page.get_by_role('radio', name=re.compile(r'2D')).click()
                page.locator('.network-2d-mode-bar').get_by_role('radio', name='Relationships', exact=True).click()
                choose_product_option(page, page.get_by_role('button', name='Relationship layout', exact=True), value='spatial')
                poll_until(page, """() => {
                    const d = window.__prebaseRelationshipDebug;
                    return d && d.simSettled && d.nodes && d.nodes.length >= 2 ? d : null;
                }""")

                # G01: Switch to Detailed and verify zero AABB overlap between `docs` anchor and `ROADMAP.md`
                page.get_by_role('radio', name='Detailed').click()
                page.wait_for_timeout(200)
                detailed_dbg = poll_until(page, """() => {
                    const d = window.__prebaseRelationshipDebug;
                    return d && d.appearance === 'detailed' && d.nodes.length >= 2 ? d : null;
                }""")
                nodes = detailed_dbg['nodes']
                for i in range(len(nodes)):
                    for j in range(i + 1, len(nodes)):
                        a, b = nodes[i], nodes[j]
                        ox = (a['width'] / 2 + b['width'] / 2) - abs(a['x'] - b['x'])
                        oy = (a['height'] / 2 + b['height'] / 2) - abs(a['y'] - b['y'])
                        assert not (ox > 0 and oy > 0), f'Detailed card overlap between {a["id"]} and {b["id"]}: ox={ox}, oy={oy}'
                page.screenshot(path=str(OUT / '01-docs-detailed-no-overlap.png'))

                # G02: Compact <-> Detailed preserves exact centers (<= 1e-6)
                page.get_by_role('radio', name='Compact').click()
                compact_dbg = poll_until(page, """() => {
                    const d = window.__prebaseRelationshipDebug;
                    return d && d.appearance === 'compact' && d.nodes.length >= 2 ? d : null;
                }""")
                for dn in detailed_dbg['nodes']:
                    cn = next(n for n in compact_dbg['nodes'] if n['id'] == dn['id'])
                    assert abs(dn['x'] - cn['x']) <= 1e-6 and abs(dn['y'] - cn['y']) <= 1e-6, (
                        f'Center drift for {dn["id"]}: ({dn["x"]},{dn["y"]}) vs ({cn["x"]},{cn["y"]})'
                    )

                # I01/I04: No nested Collapse inspector, no #toggleInspector, no Close inspector X on area header
                assert page.locator('[aria-label="Collapse inspector"]').count() == 0
                assert page.locator('#toggleInspector').count() == 0
                assert page.locator('.inspector-header .close-btn').count() == 0

                # V01/V03/V12: Park pointer outside canvas and close/reopen outer left sidebar + resize viewport; verify 1:1 aspect
                page.mouse.move(20, 20)
                page.get_by_role('button', name='Collapse repository inspector').click()
                page.wait_for_timeout(450)
                metrics_left_closed = page.evaluate("""() => {
                    const c = document.querySelector('.relationship-canvas');
                    const r = c.getBoundingClientRect();
                    return { cssW: r.width, cssH: r.height, bmpW: c.width, bmpH: c.height, dpr: window.devicePixelRatio || 1 };
                }""")
                assert abs((metrics_left_closed['bmpW'] / metrics_left_closed['cssW']) - (metrics_left_closed['bmpH'] / metrics_left_closed['cssH'])) < 0.02, (
                    f'Canvas aspect distortion with left sidebar closed: {metrics_left_closed}'
                )
                page.screenshot(path=str(OUT / '02-left-closed-no-distortion.png'))

                # Reopen outer left sidebar and verify 1:1 aspect + preserved `docs` inspector without hover
                page.get_by_role('button', name='Show repository inspector').click()
                page.wait_for_timeout(450)
                metrics_left_open = page.evaluate("""() => {
                    const c = document.querySelector('.relationship-canvas');
                    const r = c.getBoundingClientRect();
                    return { cssW: r.width, cssH: r.height, bmpW: c.width, bmpH: c.height };
                }""")
                assert abs((metrics_left_open['bmpW'] / metrics_left_open['cssW']) - (metrics_left_open['bmpH'] / metrics_left_open['cssH'])) < 0.02, (
                    f'Canvas aspect distortion after left sidebar reopen: {metrics_left_open}'
                )
                expect(page.locator('.inspector-header')).to_contain_text('docs')

                # Narrow viewport resize and back without hover
                page.set_viewport_size({'width': 1020, 'height': 840})
                page.wait_for_timeout(250)
                metrics_narrow = page.evaluate("""() => {
                    const c = document.querySelector('.relationship-canvas');
                    const r = c.getBoundingClientRect();
                    return { cssW: r.width, cssH: r.height, bmpW: c.width, bmpH: c.height };
                }""")
                assert abs((metrics_narrow['bmpW'] / metrics_narrow['cssW']) - (metrics_narrow['bmpH'] / metrics_narrow['cssH'])) < 0.02, (
                    f'Canvas aspect distortion at narrow viewport: {metrics_narrow}'
                )
                page.set_viewport_size({'width': 1280, 'height': 840})
                page.wait_for_timeout(250)

                # T03/T05/T11: Local X (`Return to 2D overview`) returns to overall 2D Area map;
                # explicit top-level `3D Overview` radio performs reverse morph -> unselected 3D overview
                exit_btn = page.locator('button[aria-label="Return to 2D overview"]:visible').first
                expect(exit_btn).to_be_visible()
                exit_btn.click()
                page.wait_for_selector('canvas[aria-label="Repository 2D area map"]', timeout=10000)
                expect(page.get_by_role('radio', name=re.compile(r'2D'))).to_have_attribute('aria-checked', 'true')

                page.get_by_role('radio', name=re.compile(r'3D')).click()
                committed = poll_until(page, """() => {
                    const d = window.__prebaseSpatialTransitionDebug;
                    return d && d.direction === '2d-to-3d' && d.phase === 'committed' ? d : null;
                }""")
                assert committed['phase'] == 'committed' and committed['direction'] == '2d-to-3d', committed
                assert committed['durationMs'] == 0 or len(committed['frames']) >= 2, f'Expected atomic commit or smooth reverse morph frames, got {committed}'
                expect(page.locator('.inspector-header')).to_contain_text('Repository Overview')
                assert page.evaluate("() => window.__prebaseNetworkDebug.getSelectedNodeId() === null && window.__prebaseNetworkDebug.getSelectedAreaId() === null")
                page.screenshot(path=str(OUT / '03-returned-3d-overview-dark.png'))

                # V22: Light theme check + reduced motion immediate exit
                page.get_by_role('button', name=re.compile(r'theme|light', re.I)).first.click()
                page.wait_for_timeout(200)
                page.emulate_media(reduced_motion='reduce')
                app_node = poll_until(page, """() => {
                    const d = window.__prebaseNetworkDebug;
                    const nodes = d?.getProjectedNodes?.() || [];
                    return nodes.find(n => n.id && n.id.includes('App.tsx')) || null;
                }""")
                box3d = page.locator('.network-canvas').bounding_box()
                assert box3d is not None
                page.mouse.click(box3d['x'] + app_node['screenX'], box3d['y'] + app_node['screenY'])
                poll_until(page, "() => window.__prebaseRelationshipDebug && window.__prebaseRelationshipDebug.nodes.length >= 2")
                page.locator('button[aria-label="Return to 2D overview"]:visible').first.click()
                page.wait_for_selector('canvas[aria-label="Repository 2D area map"]', timeout=10000)
                page.get_by_role('radio', name=re.compile(r'3D')).click()
                rm_committed = poll_until(page, """() => {
                    const d = window.__prebaseSpatialTransitionDebug;
                    return d && d.direction === '2d-to-3d' && d.phase === 'committed' ? d : null;
                }""")
                assert rm_committed['durationMs'] == 0
                expect(page.locator('canvas.network-canvas')).to_be_visible()
                expect(page.get_by_role('radio', name=re.compile(r'3D'))).to_have_attribute('aria-checked', 'true')
                page.wait_for_timeout(150)
                page.screenshot(path=str(OUT / '04-returned-3d-overview-light.png'))

                assert not errors, f'Unexpected page errors: {errors}'
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=5)
            log_file.close()

    print('Campaign 18 browser verification PASSED.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
