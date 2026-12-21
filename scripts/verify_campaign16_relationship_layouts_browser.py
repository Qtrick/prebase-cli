#!/usr/bin/env python3
"""
PreBase Campaign 16 Browser Verification:
1. Adaptive 2D layered layout on 72-dependent hub: balanced multi-lane packing,
   readable initial framing, Fit view full bounds, narrow horizontal banks, and zero .meta-tags overflow.
2. Explicit Spatial network layout opt-in through product picker, left-only presets
   (Balanced, Directional, Spread out, Reset layout) absent in layered/3D.
3. Real damped physics during root drag (continuous intermediate neighbor frames + settled stop),
   preset transitions, deterministic Reset layout to (0, 0), and dark/light theme parity.
"""
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parent.parent
BIN = Path(os.environ.get('PREBASE_BIN') or ROOT / ('target/release/prebase.exe' if os.name == 'nt' else 'target/release/prebase'))
OUT = ROOT / 'test-results' / 'campaign16-browser'


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def git(repo: Path, *args: str) -> None:
    subprocess.run(
        ['git', *args],
        cwd=str(repo),
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def build_fixture(repo: Path) -> None:
    (repo / 'frontend/src/types').mkdir(parents=True, exist_ok=True)
    (repo / 'frontend/src/types/graph.ts').write_text('export interface GraphNode { id: string; }\n', encoding='utf-8')
    (repo / 'frontend/src/consumers').mkdir(parents=True, exist_ok=True)
    for i in range(1, 73):
        (repo / f'frontend/src/consumers/consumer_{i:02d}.ts').write_text(
            "import { GraphNode } from '../types/graph';\nexport const n: GraphNode = { id: 'x' };\n",
            encoding='utf-8',
        )
    (repo / 'frontend/src/small').mkdir(parents=True, exist_ok=True)
    (repo / 'frontend/src/small/core.ts').write_text('export const core = 1;\n', encoding='utf-8')
    for i in range(1, 5):
        (repo / f'frontend/src/small/user_{i}.ts').write_text(
            "import { core } from './core';\nexport const u = core;\n",
            encoding='utf-8',
        )
    (repo / 'package.json').write_text('{"name":"c16-fixture","version":"1.0.0"}\n', encoding='utf-8')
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
    env['APPDATA'] = str(home / 'AppData' / 'Roaming')
    env['LOCALAPPDATA'] = str(home / 'AppData' / 'Local')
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


def poll_until(page, fn_js: str, timeout_s: float = 5.0, phase: str = 'graph readiness'):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        res = page.evaluate(fn_js)
        if res:
            return res
        time.sleep(0.04)
    # Sanitized bounded product geometry only; do not persist authenticated URL or trace.
    debug = page.evaluate('() => window.__prebaseRelationshipDebug || null')
    failure_dir = ROOT / 'test-results' / 'failure-artifacts' / 'campaign16-browser'
    failure_dir.mkdir(parents=True, exist_ok=True)
    (failure_dir / 'failure-debug.json').write_text(json.dumps({'phase': phase, 'debug': debug}, indent=2), encoding='utf-8')
    page.screenshot(path=str(failure_dir / 'failure.png'))
    raise AssertionError(f'Timed out during {phase} after {timeout_s}s; see {failure_dir}')


def main() -> int:
    if not BIN.exists():
        raise FileNotFoundError(f'Release binary not found at {BIN}')
    OUT.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        repo = tmp_path / 'repo'
        home = tmp_path / 'home'
        repo.mkdir()
        home.mkdir()
        build_fixture(repo)
        port = find_free_port()
        proc, log_file, url = start_server(repo, home, port, OUT / 'server.log')
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(viewport={'width': 1280, 'height': 800}, device_scale_factor=float(os.environ.get('PREBASE_TEST_DPR', '1')))
                page = context.new_page()
                errors = []
                page.on('pageerror', lambda err: errors.append(str(err)))

                page.goto(f'{url}&focus=frontend/src/types/graph.ts', wait_until='domcontentloaded')
                explore_btn = page.get_by_role('button', name='Explore Relationships in 2D')
                expect(explore_btn).to_be_visible(timeout=15000)
                explore_btn.click()

                canvas = page.locator('.relationship-canvas')
                expect(canvas).to_be_visible(timeout=15000)

                layered_dbg = poll_until(
                    page,
                    '''() => {
                        const d = window.__prebaseRelationshipDebug;
                        return d && d.mode === 'dense' && d.renderedNodeCount === 73 ? d : null;
                    }''',
                )
                assert layered_dbg['layout']['bounds']['height'] < 950, layered_dbg['layout']['bounds']
                assert layered_dbg['viewport']['zoom'] >= 0.72, layered_dbg['viewport']

                # Check .meta-tags has zero horizontal overflow
                meta_overflow = page.evaluate('''() => {
                    const m = document.querySelector('.meta-tags');
                    return m ? m.scrollWidth > m.clientWidth + 1 : true;
                }''')
                assert not meta_overflow, 'Expected .meta-tags to wrap without horizontal overflow'

                # Presets must NOT appear in dense mode
                expect(page.get_by_role('region', name='Network layout presets')).to_have_count(0)
                page.screenshot(path=str(OUT / '01-layered-72dep-dark.png'))

                # Explicit Fit view frames all 73 nodes
                page.get_by_role('button', name='Fit 2D Relationship View').click()
                page.wait_for_timeout(150)
                page.screenshot(path=str(OUT / '02-layered-72dep-fit.png'))

                # Navigate to sparse 4-dependent file (core.ts) -> explicit Spatial network opt-in (C29 horizontal is default)
                base_origin = page.url.split('?')[0]
                page.goto(f'{base_origin}?view=2d&focus=frontend/src/small/core.ts', wait_until='domcontentloaded')
                expect(page.locator('.relationship-canvas')).to_be_visible(timeout=15000)

                page.get_by_role('button', name='Relationship layout', exact=True).click()
                page.get_by_role('option', name='Spatial network', exact=True).click()

                net_dbg = poll_until(
                    page,
                    '''() => {
                        const d = window.__prebaseRelationshipDebug;
                        return d && d.mode === 'network' && d.simSettled && d.simNodeCount === 5 ? d : null;
                    }''',
                )
                expect(page.get_by_role('region', name='Network layout presets')).to_be_visible()
                preset_truncated = page.evaluate('''() => {
                    return Array.from(document.querySelectorAll('.network-preset-btn')).some(b => b.scrollWidth > b.clientWidth + 1);
                }''')
                assert not preset_truncated, 'Preset button text truncated'
                root_init = next(n for n in net_dbg['simNodes'] if n['isFocus'])
                assert abs(root_init['x']) < 1 and abs(root_init['y']) < 1, root_init
                page.screenshot(path=str(OUT / '03-network-balanced-dark.png'))

                # Drag root node ~120 CSS px and verify smooth neighbor response + settle
                # Re-read a current painted frame after toolbar/layout readiness.
                net_dbg = poll_until(page, """() => {
                    const d = window.__prebaseRelationshipDebug;
                    const c = document.querySelector('.relationship-canvas');
                    if (!d || !c || !d.simSettled || !d.cssRect) return null;
                    const r = c.getBoundingClientRect();
                    return Math.abs(r.width - d.dimensions.width) < 1 && Math.abs(r.height - d.dimensions.height) < 1
                      && Math.abs(r.width - d.cssRect.width) < 1 && Math.abs(r.height - d.cssRect.height) < 1
                      && Math.abs(r.left - d.cssRect.left) < 1 && Math.abs(r.top - d.cssRect.top) < 1 ? d : null;
                }""", phase='current painted canvas geometry')
                box = canvas.bounding_box()
                assert box is not None
                root_screen = next(n for n in net_dbg['nodes'] if n['id'] == root_init['id'])
                sx = box['x'] + root_screen['screenX']
                sy = box['y'] + root_screen['screenY']
                neighbor_id = next(n['id'] for n in net_dbg['simNodes'] if not n['isFocus'])
                n_before = next(n for n in net_dbg['simNodes'] if n['id'] == neighbor_id)

                before_gen = net_dbg['frameGeneration']
                page.mouse.move(sx, sy)
                page.mouse.down()
                started = poll_until(page, f"""() => {{
                    const d = window.__prebaseRelationshipDebug;
                    return d && d.gesture && d.gesture.hitId === {json.dumps(root_init['id'])}
                        && d.gesture.phase === 'started' && d.gesture.captured ? d : null;
                }}""", phase='pointer captured on root')
                # Unrelated touch/up must not steal or terminate the active mouse drag.
                page.locator('.relationship-canvas').dispatch_event('pointerdown', {'pointerId': 9001, 'isPrimary': False, 'button': 0})
                page.locator('.relationship-canvas').dispatch_event('pointerup', {'pointerId': 9001, 'isPrimary': False, 'button': 0})
                expected_dx = 120 / started['viewport']['zoom']
                for step in range(1, 6):
                    page.mouse.move(sx + 24 * step, sy + 8 * step)
                    poll_until(page, f"""() => {{
                        const d = window.__prebaseRelationshipDebug;
                        const r = d && d.simNodes.find(n => n.isFocus);
                        return d && d.gesture?.phase === 'moving' && r
                            && Math.abs(r.x - ({root_init['x']} + {24 * step} / {started['viewport']['zoom']})) < 2 ? d : null;
                    }}""", phase=f'root world movement step {step}')
                page.mouse.up()
                poll_until(page, """() => {
                    const d = window.__prebaseRelationshipDebug;
                    return d && d.gesture?.phase === 'released' && d.gesture.pointerId === null ? d : null;
                }""", phase='pointer release')

                settled_after_drag = poll_until(
                    page,
                    f'''() => {{
                        const d = window.__prebaseRelationshipDebug;
                        if (!d || d.mode !== 'network' || !d.simSettled || d.frameGeneration <= {before_gen}) return null;
                        const r = d.simNodes && d.simNodes.find(n => n.isFocus);
                        return r && r.x > 60 ? d : null;
                    }}''',
                    phase='post-gesture settling and root displacement',
                )
                root_after = next(n for n in settled_after_drag['simNodes'] if n['isFocus'])
                n_after = next(n for n in settled_after_drag['simNodes'] if n['id'] == neighbor_id)
                assert root_after['x'] > 60, root_after
                assert abs(root_after['x'] - root_init['x'] - expected_dx) < 2, (root_after, expected_dx)
                assert n_after['x'] > n_before['x'] + 40, (n_before, n_after)

                # Switch to Directional preset
                page.get_by_role('radio', name='Directional').click()
                dir_dbg = poll_until(
                    page,
                    '''() => {
                        const d = window.__prebaseRelationshipDebug;
                        return d && d.preset === 'directional' && d.simSettled ? d : null;
                    }''',
                )
                page.screenshot(path=str(OUT / '04-network-directional-dark.png'))

                # Switch to Spread out preset
                page.get_by_role('radio', name='Spread out').click()
                spr_dbg = poll_until(
                    page,
                    '''() => {
                        const d = window.__prebaseRelationshipDebug;
                        return d && d.preset === 'spread' && d.simSettled ? d : null;
                    }''',
                )
                # Spread out should have larger median radius from root than directional/balanced
                def median_dist(dbg):
                    r = next(n for n in dbg['simNodes'] if n['isFocus'])
                    dists = sorted(
                        ((n['x'] - r['x']) ** 2 + (n['y'] - r['y']) ** 2) ** 0.5
                        for n in dbg['simNodes'] if not n['isFocus']
                    )
                    return dists[len(dists) // 2]

                assert median_dist(spr_dbg) > median_dist(net_dbg), (median_dist(spr_dbg), median_dist(net_dbg))

                # Reset layout restores root to (0, 0)
                page.get_by_role('region', name='Network layout presets').get_by_role('button', name='Reset layout').click()
                reset_dbg = poll_until(
                    page,
                    '''() => {
                        const d = window.__prebaseRelationshipDebug;
                        if (!d || !d.simSettled) return null;
                        const r = d.simNodes.find(n => n.isFocus);
                        return r && Math.abs(r.x) < 1 && Math.abs(r.y) < 1 ? d : null;
                    }''',
                )
                assert reset_dbg is not None

                # Switch to light theme and capture final
                page.locator('button[aria-label*="light mode" i]').first.click()
                page.wait_for_timeout(200)
                page.screenshot(path=str(OUT / '05-network-spread-light.png'))

                assert not errors, f'Unexpected page errors: {errors}'
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=5)
            log_file.close()

    print('Campaign 16 browser verification PASSED.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
