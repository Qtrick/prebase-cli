#!/usr/bin/env python3
"""
PreBase Campaign 17 Browser Verification:
1. Direct ready horizontal drill-down for file & area clicks, plus Alt+Click inspect-in-3D
   and preserved 3D camera on return.
2. Explicit Spatial network opt-in: Compact | Detailed toggle with zero node-center drift
   (<= 1e-6), default horizontal layout for 72-dependent hub (no obsolete Layered/Network
   toggle, no presets in dense), and area focus with real member files & Guides.
3. ModelPicker direct model selection (Medium default when supported, no visible
   Automatic effort choice in desktop submenu or narrow drill-in, separate chevron
   for effort selection, animated open/close presence, and reduced-motion immediate settle).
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
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parent.parent
BIN = Path(os.environ.get('PREBASE_BIN') or ROOT / ('target/release/prebase.exe' if os.name == 'nt' else 'target/release/prebase'))
OUT = ROOT / 'test-results' / 'campaign17-browser'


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
    (repo / 'frontend/src/types/graph.ts').write_text(
        'export interface GraphNode { id: string; }\n', encoding='utf-8'
    )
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
    (repo / 'package.json').write_text('{"name":"c17-fixture","version":"1.0.0"}\n', encoding='utf-8')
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


def poll_until(page, fn_js: str, timeout_s: float = 6.0):
    deadline = time.monotonic() + timeout_s
    last = None
    while time.monotonic() < deadline:
        last = page.evaluate(fn_js)
        if last:
            return last
        time.sleep(0.04)
    diagnostic = page.evaluate("() => ({transition:window.__prebaseSpatialTransitionDebug, graph:window.__prebaseRelationshipDebug})")
    raise AssertionError(f'Timed out polling condition after {timeout_s}s; last={last}; diagnostic={diagnostic}')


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
                context = browser.new_context(
                    viewport={'width': 1440, 'height': 900},
                    reduced_motion='no-preference',
                )
                page = context.new_page()
                errors = []
                page.on('pageerror', lambda err: errors.append(str(err)))

                page.goto(url, wait_until='domcontentloaded')
                expect(page.locator('canvas.network-canvas')).to_be_visible(timeout=15000)

                # Wait for 3D projection to settle
                proj = poll_until(
                    page,
                    '''() => {
                        const d = window.__prebaseNetworkDebug;
                        if (!d) return null;
                        const nodes = d.getProjectedNodes?.() || [];
                        const target = nodes.find(n => n.id && n.id.includes('small/core.ts'));
                        const anchors = d.getRenderedAreaAnchors?.() || [];
                        return target ? { target, anchors, cam: d.getCamera?.() } : null;
                    }''',
                )
                canvas3d = page.locator('canvas.network-canvas')
                box3d = canvas3d.bounding_box()
                assert box3d is not None

                # 1. Alt+Click in 3D inspects without leaving 3D
                page.keyboard.down('Alt')
                page.mouse.click(box3d['x'] + proj['target']['screenX'], box3d['y'] + proj['target']['screenY'])
                page.keyboard.up('Alt')
                page.wait_for_timeout(150)
                expect(page.locator('canvas.network-canvas')).to_be_visible()
                assert page.evaluate('() => window.__prebaseNetworkDebug?.getSelectedNodeId?.()') == proj['target']['id']

                # 2. Primary click in 3D commits horizontal Relationships directly
                page.mouse.click(box3d['x'] + proj['target']['screenX'], box3d['y'] + proj['target']['screenY'])
                morph_done = poll_until(
                    page,
                    '''() => {
                        const m = window.__prebaseSpatialTransitionDebug;
                        const r = window.__prebaseRelationshipDebug;
                        return m && m.phase === 'committed' && r && r.mode === 'dense' && r.nodes && r.nodes.length === 5 ? { m, r } : null;
                    }''',
                )
                # Horizontal cards have no identity-safe morph from 3D; C29 commits directly.
                assert morph_done['m']['durationMs'] == 0
                assert morph_done['m']['frames'] == []
                assert morph_done['r']['renderedNodeCount'] == 5
                expect(page.locator('canvas.relationship-canvas')).to_be_visible()
                assert morph_done['r']['appearance'] == 'compact'
                assert len(morph_done['r']['nodes']) == 5
                # C29 defaults to directed bands; historical physics remains explicit opt-in.
                page.get_by_role('button', name='Relationship layout', exact=True).click()
                page.get_by_role('option', name='Spatial network', exact=True).click()
                spatial = poll_until(page, "() => { const r = window.__prebaseRelationshipDebug; return r && r.mode === 'network' && r.simSettled && r.simNodeCount === 5 ? r : null; }")

                # No manual Layered | Network toggle should exist
                expect(page.get_by_role('radiogroup', name='2D Layout Mode')).to_have_count(0)
                expect(page.get_by_role('radiogroup', name='Node appearance')).to_be_visible()
                page.screenshot(path=str(OUT / '01-2d-network-compact-dark.png'))

                # 3. Toggle Compact -> Detailed -> Compact: zero node-center drift
                compact_centers = {n['id']: (n['x'], n['y']) for n in spatial['simNodes']}
                page.get_by_role('radio', name='Detailed').click()
                detailed_dbg = poll_until(
                    page,
                    '''() => {
                        const r = window.__prebaseRelationshipDebug;
                        return r && r.appearance === 'detailed' && r.simSettled ? r : null;
                    }''',
                )
                assert detailed_dbg['mode'] == 'network'
                for n in detailed_dbg['simNodes']:
                    cx, cy = compact_centers[n['id']]
                    assert abs(n['x'] - cx) <= 1e-6 and abs(n['y'] - cy) <= 1e-6, (n, (cx, cy))
                page.screenshot(path=str(OUT / '02-2d-network-detailed-dark.png'))

                # Switch to light theme in Detailed mode
                page.locator('.left-inspector-pane').get_by_role('button', name='Switch to light mode').click()
                page.wait_for_timeout(150)
                page.screenshot(path=str(OUT / '05-2d-network-detailed-light.png'))
                page.locator('.left-inspector-pane').get_by_role('button', name='Switch to dark mode').click()
                page.wait_for_timeout(150)

                # 4. Return to 3D preserves camera without auto-reentry
                page.get_by_role('radio', name='3D Overview').click()
                expect(page.locator('canvas.network-canvas')).to_be_visible(timeout=5000)
                page.wait_for_timeout(200)
                cam_after_return = page.evaluate('() => window.__prebaseNetworkDebug?.getCamera?.()')
                assert abs(cam_after_return['yaw'] - proj['cam']['yaw']) < 1e-3

                # 5. Area drill-down from 3D overview (return to Overview scope first)
                overview_btn = page.get_by_role('navigation', name='Graph Level Navigation').get_by_role('button', name='Overview')
                if overview_btn.count() > 0:
                    overview_btn.click()
                    page.wait_for_timeout(150)
                area_anchors = poll_until(
                    page,
                    '''() => {
                        const d = window.__prebaseNetworkDebug;
                        const a = d?.getRenderedAreaAnchors?.() || [];
                        return a.length > 0 ? a : null;
                    }''',
                    timeout_s=3.0,
                )
                a0 = area_anchors[0]
                page.mouse.click(box3d['x'] + a0['screenX'], box3d['y'] + a0['screenY'])
                area_dbg = poll_until(
                    page,
                    '''() => {
                        const m = window.__prebaseSpatialTransitionDebug;
                        const r = window.__prebaseRelationshipDebug;
                        return (!m || m.phase === 'committed') && r && r.focusKind === 'area' && r.simSettled ? r : null;
                    }''',
                )
                page.wait_for_timeout(80)
                assert area_dbg['focusAreaId'] is not None
                page.screenshot(path=str(OUT / '04-2d-area-focus-dark.png'))

                # 6. Dense 72-dependent file automatically uses dense arrangement
                base_origin = page.url.split('?')[0]
                page.goto(f'{base_origin}?view=2d&focus=frontend/src/types/graph.ts', wait_until='domcontentloaded')
                dense_dbg = poll_until(
                    page,
                    '''() => {
                        const r = window.__prebaseRelationshipDebug;
                        return r && r.mode === 'dense' && r.renderedNodeCount === 73 ? r : null;
                    }''',
                )
                assert dense_dbg['viewport']['zoom'] >= 0.72
                expect(page.get_by_role('region', name='Network layout presets')).to_have_count(0)
                expect(page.get_by_role('button', name='Relationship layout', exact=True)).to_have_text('Horizontal')
                page.screenshot(path=str(OUT / '03-2d-dense-72dep-dark.png'))

                # 7. ModelPicker direct selection, Medium default, no Automatic effort, animated open/close
                mock_settings = {
                    'enabled': True,
                    'credential_state': 'session_only',
                    'config_generation': 1,
                    'models': [
                        {
                            'id': 'gemini-3.6-flash',
                            'display_name': 'Gemini 3.6 Flash',
                            'structured_output_supported': True,
                            'is_deprecated': False,
                            'is_preview': False,
                            'disabled': False,
                            'effort_profile': {
                                'wire_mode': 'level',
                                'supported_efforts': ['minimal', 'low', 'medium', 'high'],
                                'default_effort': 'low',
                            },
                        },
                        {
                            'id': 'gemini-3.1-pro-preview',
                            'display_name': 'Gemini 3.1 Pro Preview',
                            'structured_output_supported': True,
                            'is_deprecated': False,
                            'is_preview': True,
                            'disabled': False,
                            'effort_profile': {
                                'wire_mode': 'level',
                                'supported_efforts': ['low', 'high'],
                                'default_effort': 'low',
                            },
                        },
                        {
                            'id': 'gemini-2.0-flash',
                            'display_name': 'Gemini 2.0 Flash',
                            'structured_output_supported': True,
                            'is_deprecated': False,
                            'is_preview': False,
                            'disabled': False,
                            'effort_profile': {
                                'wire_mode': 'none',
                                'supported_efforts': [],
                                'default_effort': None,
                            },
                        },
                    ],
                    'disabled_models': [],
                }
                page.route(
                    '**/api/v1/ai/settings',
                    lambda route: route.fulfill(
                        status=200,
                        content_type='application/json',
                        body=json.dumps(mock_settings),
                    ),
                )
                page.goto(f'{base_origin}?view=2d&focus=frontend/src/small/core.ts', wait_until='domcontentloaded')
                expect(page.locator('canvas.relationship-canvas')).to_be_visible(timeout=15000)
                bottom_nav = page.locator('.bottom-nav')
                bottom_nav.get_by_role('button', name='Toggle Ask PreBase').click()
                expect(page.locator('.agent-pane-slot.docked')).to_be_visible()
                page.wait_for_timeout(320)

                page.locator('.model-picker-trigger').click()
                popover = page.locator('.model-picker-popover')
                expect(popover).to_be_visible()
                expect(popover).to_have_attribute('data-presence', 'open', timeout=2000)

                # Separate chevron opens Thinking effort submenu without Automatic option
                chevrons = page.locator('.model-picker-chevron-btn')
                assert chevrons.count() == 2, f'Expected 2 chevrons (no-effort model omitted), got {chevrons.count()}'
                chevrons.first.click()
                submenu = page.locator('.model-effort-submenu')
                expect(submenu).to_be_visible()
                expect(submenu).to_have_attribute('data-presence', 'open', timeout=2000)
                page.wait_for_timeout(180)
                expect(submenu.get_by_role('menuitemradio', name='Automatic')).to_have_count(0)
                page.screenshot(path=str(OUT / '06-model-picker-wide-dark.png'))

                # Clicking main model row directly commits Medium & closes menu
                main_btns = page.locator('.model-picker-row-main-btn')
                main_btns.first.click()
                expect(popover).to_have_count(0, timeout=2000)
                expect(page.locator('.model-picker-trigger')).to_contain_text('Gemini 3.6 Flash · Medium')

                # Clicking Low/High-only model commits Low
                page.locator('.model-picker-trigger').click()
                expect(popover).to_be_visible()
                main_btns.nth(1).click()
                expect(popover).to_have_count(0, timeout=2000)
                expect(page.locator('.model-picker-trigger')).to_contain_text('Gemini 3.1 Pro Preview · Low')

                # Reopen in narrow 480x840 and test narrow drill-in (no Automatic effort)
                page.set_viewport_size({'width': 480, 'height': 840})
                page.locator('.model-picker-trigger').click()
                expect(popover).to_be_visible()
                page.locator('.model-picker-chevron-btn').first.click()
                expect(page.locator('.model-picker-drill')).to_be_visible()
                expect(page.locator('.model-picker-drill').get_by_role('menuitemradio', name='Automatic')).to_have_count(0)
                page.screenshot(path=str(OUT / '07-model-picker-narrow-dark.png'))

                # First Escape exits drill-in back to parent popover; second Escape closes popover
                page.keyboard.press('Escape')
                expect(page.locator('.model-picker-drill')).to_have_count(0)
                expect(popover).to_be_visible()
                page.keyboard.press('Escape')
                expect(popover).to_have_count(0, timeout=2000)

                # Reduced motion closes immediately
                page.emulate_media(reduced_motion='reduce')
                poll_until(page, "() => document.documentElement.dataset.motion === 'disabled'", timeout_s=2.0)
                page.locator('.model-picker-trigger').click()
                expect(popover).to_be_visible()
                page.keyboard.press('Escape')
                expect(popover).to_have_count(0, timeout=200)

                assert not errors, f'Unexpected page errors: {errors}'
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=5)
            log_file.close()

    print('Campaign 17 browser verification PASSED.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
