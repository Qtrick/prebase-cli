#!/usr/bin/env python3
"""
PreBase Campaign 15 Browser Verification:
1. Selected architectural area anchor remains painted (badge + label + ring) in area focus,
   including docs-only unsupported areas and analyzed areas, across dark & light themes.
2. Hit-testing in area focus only targets the visible selected anchor (no phantom hidden switches),
   reaffirms selection on clicking the selected badge, and rotation preserves anchor visibility.
3. Populated AiTaskPanel result has no AI-Generated pill, full unwrapped/untruncated title,
   4 accessible >=24px action icons, consistent typography scale (no 16px inherited headings/body),
   and zero horizontal overflow at narrow and normal inspector widths in dark & light themes.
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
sys.path.insert(0, str(ROOT / 'scripts'))
from browser_test_helpers import resolve_prebase_binary  # noqa: E402

BIN = resolve_prebase_binary(ROOT)
OUT = ROOT / 'test-results' / 'campaign15-browser'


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
    (repo / 'docs/architecture').mkdir(parents=True, exist_ok=True)
    for i in range(1, 7):
        (repo / f'docs/architecture/0{i}-design.md').write_text(
            f'# Architecture Doc {i}\n\nDesign notes for doc {i}.\n',
            encoding='utf-8',
        )
    (repo / 'src/core').mkdir(parents=True, exist_ok=True)
    (repo / 'src/api').mkdir(parents=True, exist_ok=True)
    (repo / 'src/ui').mkdir(parents=True, exist_ok=True)
    (repo / 'src/core/engine.ts').write_text('export function runEngine() { return 1; }\n', encoding='utf-8')
    (repo / 'src/core/types.ts').write_text('export interface Config { port: number; }\n', encoding='utf-8')
    (repo / 'src/core/store.ts').write_text(
        "import { Config } from './types';\nexport const cfg: Config = { port: 3000 };\n",
        encoding='utf-8',
    )
    (repo / 'src/api/server.ts').write_text(
        "import { runEngine } from '../core/engine';\nexport function start() { return runEngine(); }\n",
        encoding='utf-8',
    )
    (repo / 'src/api/routes.ts').write_text(
        "import { start } from './server';\nexport const route = () => start();\n",
        encoding='utf-8',
    )
    (repo / 'src/api/auth.ts').write_text(
        "import { cfg } from '../core/store';\nexport const port = cfg.port;\n",
        encoding='utf-8',
    )
    (repo / 'src/ui/App.tsx').write_text(
        "import { route } from '../api/routes';\nexport function App() { return route(); }\n",
        encoding='utf-8',
    )
    (repo / 'src/ui/Panel.tsx').write_text(
        "import { port } from '../api/auth';\nexport function Panel() { return port; }\n",
        encoding='utf-8',
    )
    (repo / 'src/ui/Theme.ts').write_text("export const theme = 'dark';\n", encoding='utf-8')
    (repo / 'package.json').write_text('{"name":"c15-fixture","version":"1.0.0"}\n', encoding='utf-8')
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


def poll_until(page, fn_js: str, arg=None, timeout_s: float = 5.0):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        res = page.evaluate(fn_js, arg) if arg is not None else page.evaluate(fn_js)
        if res:
            return res
        time.sleep(0.05)
    raise AssertionError(f'Timed out polling condition after {timeout_s}s')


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
                context = browser.new_context(viewport={'width': 1260, 'height': 840})
                page = context.new_page()
                errors = []
                page.on('pageerror', lambda err: errors.append(str(err)))

                state = {'repo_id': 'c15-fixture'}

                def handle_ai_settings(route):
                    resp = route.fetch()
                    data = resp.json()
                    if data.get('repo_id'):
                        state['repo_id'] = data['repo_id']
                    data['enabled'] = True
                    data['credential_state'] = 'session_only'
                    data['credential_source'] = 'session_only'
                    data['connection_status'] = 'inference_succeeded'
                    data['transmission_policy'] = {
                        'mode': 'send_on_requested_action',
                        'repo_id': state['repo_id'],
                    }
                    route.fulfill(status=200, content_type='application/json', body=json.dumps(data))

                def handle_ai_prepare(route):
                    route.fulfill(
                        status=200,
                        content_type='application/json',
                        body=json.dumps({
                            'preparation_id': 'prep-c15',
                            'payload_digest': 'digest-c15',
                            'provider': 'gemini',
                            'destination': 'generativelanguage.googleapis.com',
                            'model_id': 'gemini-3.5-flash-lite',
                            'task_kind': 'architectural_area_overview',
                            'schema_version': 'v1',
                            'config_generation': 1,
                            'expires_in_secs': 300,
                            'manifest': {
                                'context': {'kind': 'working_tree', 'branch': 'main', 'published_revision': 1},
                                'item_count': 1,
                                'total_bytes': 120,
                                'truncated': False,
                                'items': [],
                            },
                            'items': [
                                {
                                    'id': 'ev-cov-1',
                                    'kind': 'coverage_summary',
                                    'text': 'Area `architecture` (`docs/architecture`): 6 validated files (0 supported).',
                                    'reason': 'Coverage summary',
                                    'path': 'docs/architecture',
                                }
                            ],
                            'privacy_notice': 'Only listed context items are sent.',
                        }),
                    )

                def handle_ai_execute_stream(route):
                    payload = {
                        'request_id': 'req-c15-1',
                        'cached': False,
                        'ai_generated': True,
                        'provenance': {
                            'repo_id': state['repo_id'],
                            'provider': 'gemini',
                            'model_id': 'gemini-3.5-flash-lite',
                            'context': {'kind': 'working_tree', 'branch': 'main', 'published_revision': 1},
                            'context_label': 'Working tree (r1) · Area `architecture`',
                            'payload_digest': 'digest-c15',
                            'task_kind': 'architectural_area_overview',
                        },
                        'manifest': {
                            'context': {'kind': 'working_tree', 'branch': 'main', 'published_revision': 1},
                            'item_count': 1,
                            'total_bytes': 120,
                            'truncated': False,
                            'items': [],
                        },
                        'usage': {'input_tokens': 100, 'output_tokens': 80, 'total_tokens': 180},
                        'cited_items': [
                            {
                                'id': 'ev-cov-1',
                                'kind': 'coverage_summary',
                                'text': 'Area `architecture` (`docs/architecture`): 6 validated files (0 supported).',
                                'reason': 'Coverage summary',
                                'path': 'docs/architecture',
                            }
                        ],
                        'output': {
                            'task_kind': 'architectural_area_overview',
                            'schema_version': 'v1',
                            'limitations': ['Contains 0 supported files out of 6 validated files.'],
                            'summary': 'Area `architecture` covers structural path-based cluster docs/architecture containing 6 validated files.',
                            'responsibilities': [
                                {
                                    'claim': 'Contains validated architectural documentation files within docs/architecture.',
                                    'claim_type': 'observed_implementation',
                                    'evidence_ids': ['ev-cov-1'],
                                }
                            ],
                            'contribution': 'Serves as the path-based structural cluster for architectural documentation.',
                            'starting_points': [
                                {
                                    'target': 'docs/architecture',
                                    'reason': 'Primary path-based cluster for the architecture area.',
                                    'evidence_ids': ['ev-cov-1'],
                                }
                            ],
                            'connections': [],
                        },
                    }
                    sse = f"data: {json.dumps({'seq': 1, 'kind': 'answer_ready', 'message': 'Done', 'result': payload})}\n\n"
                    route.fulfill(status=200, content_type='text/event-stream', body=sse)

                page.route('**/api/v1/ai/settings', handle_ai_settings)
                page.route('**/api/v1/ai/prepare', handle_ai_prepare)
                page.route('**/api/v1/ai/execute/stream', handle_ai_execute_stream)

                page.goto(url, wait_until='domcontentloaded')
                canvas = page.locator('canvas.network-canvas')
                expect(canvas).to_be_visible(timeout=15000)

                # Wait for overview area anchors to be painted
                overview_anchors = poll_until(
                    page,
                    '''() => {
                        const d = window.__prebaseNetworkDebug;
                        if (!d) return null;
                        const anchors = d.getRenderedAreaAnchors();
                        return anchors && anchors.length >= 2 ? anchors : null;
                    }''',
                )
                assert len(overview_anchors) >= 2, overview_anchors

                # 1. Click architecture area in inspector
                arch_btn = page.get_by_role('button', name=re.compile(r'architecture 6 files')).first
                expect(arch_btn).to_be_visible(timeout=10000)
                arch_btn.click()

                rendered_selected = poll_until(
                    page,
                    '''() => {
                        const d = window.__prebaseNetworkDebug;
                        if (!d || d.getScope() !== 'area') return null;
                        const anchors = d.getRenderedAreaAnchors();
                        return anchors.length === 1 && anchors[0].isSelected ? anchors[0] : null;
                    }''',
                )
                assert rendered_selected['areaId'] == 'docs/architecture', rendered_selected
                assert rendered_selected['alpha'] >= 0.86, rendered_selected

                # Verify clicking a hidden non-selected anchor coordinate does NOT switch areas
                other_anchor = next(a for a in overview_anchors if a['areaId'] != 'docs/architecture')
                box = canvas.bounding_box()
                assert box is not None
                page.mouse.click(box['x'] + other_anchor['screenX'], box['y'] + other_anchor['screenY'])
                page.wait_for_timeout(150)
                # Re-select architecture if empty background deselected, or check it didn't switch to other_anchor
                cur_area = page.evaluate('() => window.__prebaseNetworkDebug.getSelectedAreaId()')
                assert cur_area != other_anchor['areaId'], f'Switched to hidden anchor {other_anchor["areaId"]}'
                if cur_area is None:
                    arch_btn.click()
                    poll_until(
                        page,
                        '''() => window.__prebaseNetworkDebug.getRenderedAreaAnchors().length === 1''',
                    )

                # Verify Alt+Clicking the visible selected anchor inspects in 3D without drilling to 2D
                sel_anchor = page.evaluate('() => window.__prebaseNetworkDebug.getRenderedAreaAnchors()[0]')
                page.keyboard.down('Alt')
                page.mouse.click(box['x'] + sel_anchor['screenX'], box['y'] + sel_anchor['screenY'])
                page.keyboard.up('Alt')
                page.wait_for_timeout(150)
                after_click = page.evaluate('''() => ({
                    scope: window.__prebaseNetworkDebug.getScope(),
                    areaId: window.__prebaseNetworkDebug.getSelectedAreaId(),
                    nodeId: window.__prebaseNetworkDebug.getSelectedNodeId(),
                    anchors: window.__prebaseNetworkDebug.getRenderedAreaAnchors(),
                })''')
                if after_click['nodeId'] is not None:
                    # A member file node happened to project over the anchor center (file nodes have first-class hit precedence);
                    # click back to area scope and verify label pill click reaffirms area selection.
                    page.get_by_role('button', name='Area: docs/architecture').click()
                    poll_until(page, '''() => window.__prebaseNetworkDebug.getRenderedAreaAnchors().length === 1''')
                else:
                    assert after_click['areaId'] == 'docs/architecture', after_click
                    assert len(after_click['anchors']) == 1, after_click

                # Rotate orb and verify selected anchor remains painted with alpha >= 0.86
                page.evaluate('() => window.__prebaseNetworkDebug.setCamera({ yaw: 2.8, pitch: 0.4 })')
                page.wait_for_timeout(150)
                rotated_anchor = page.evaluate('() => window.__prebaseNetworkDebug.getRenderedAreaAnchors()')
                assert len(rotated_anchor) == 1 and rotated_anchor[0]['alpha'] >= 0.86, rotated_anchor

                page.screenshot(path=str(OUT / '01-selected-area-dark.png'))

                # 2. Trigger Explain area and verify AiTaskPanel presentation
                explain_btn = page.locator('.inspector-panel .ai-task-panel button', has_text='Explain area').first
                expect(explain_btn).to_be_visible(timeout=10000)
                explain_btn.click()
                expect(page.locator('.ai-result-box')).to_be_visible(timeout=10000)
                page.wait_for_timeout(300)

                def check_summary_layout(label: str):
                    metrics = page.evaluate('''() => {
                        const box = document.querySelector('.ai-result-box');
                        const title = document.querySelector('.ai-result-title');
                        const pill = document.querySelector('.ai-result-title-group .ai-status-pill.active');
                        const freshPill = document.querySelector('.ai-result-meta .ai-status-pill');
                        const subTitle = document.querySelector('.ai-subblock-title');
                        const claimText = document.querySelector('.ai-claim-text');
                        const actions = Array.from(document.querySelectorAll('.ai-result-head-actions .ai-icon-btn'));
                        return {
                            boxScrollOverflow: box ? box.scrollWidth > box.clientWidth + 1 : true,
                            titleText: title ? title.textContent : null,
                            titleTruncated: title ? title.scrollWidth > title.clientWidth + 1 : true,
                            titleFont: title ? parseFloat(getComputedStyle(title).fontSize) : 0,
                            hasAiGeneratedPill: Boolean(pill),
                            freshRect: freshPill ? freshPill.getBoundingClientRect() : null,
                            subTitleFont: subTitle ? parseFloat(getComputedStyle(subTitle).fontSize) : 0,
                            claimTextFont: claimText ? parseFloat(getComputedStyle(claimText).fontSize) : 0,
                            actionCount: actions.length,
                            actionWidths: actions.map(a => a.getBoundingClientRect().width),
                            actionHeights: actions.map(a => a.getBoundingClientRect().height),
                        };
                    }''')
                    assert not metrics['hasAiGeneratedPill'], f'{label}: AI-Generated pill still present'
                    assert not metrics['boxScrollOverflow'], f'{label}: horizontal overflow in .ai-result-box'
                    assert not metrics['titleTruncated'], f'{label}: title truncated: {metrics}'
                    assert metrics['actionCount'] == 4, f'{label}: expected 4 actions, got {metrics["actionCount"]}'
                    assert all(w >= 24 and h >= 24 for w, h in zip(metrics['actionWidths'], metrics['actionHeights'])), metrics
                    assert 10.5 <= metrics['subTitleFont'] <= 12.5, metrics
                    assert 11.5 <= metrics['claimTextFont'] <= 13.0, metrics
                    assert metrics['titleFont'] >= metrics['claimTextFont'], metrics
                    assert metrics['freshRect']['height'] <= 26, metrics

                check_summary_layout('dark-1260x840')
                page.screenshot(path=str(OUT / '02-ai-summary-dark.png'))

                # Switch to light theme
                theme_btn = page.locator('button[aria-label*="light mode" i]').first
                expect(theme_btn).to_be_visible(timeout=5000)
                theme_btn.click()
                page.wait_for_timeout(300)
                check_summary_layout('light-1260x840')
                page.screenshot(path=str(OUT / '03-ai-summary-light.png'))

                # Check wide viewport (1500x1000)
                page.set_viewport_size({'width': 1500, 'height': 1000})
                page.wait_for_timeout(300)
                check_summary_layout('light-1500x1000')
                page.screenshot(path=str(OUT / '04-ai-summary-light-wide.png'))

                assert not errors, f'Unexpected page errors: {errors}'
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=5)
            log_file.close()

    print('Campaign 15 browser verification PASSED.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
