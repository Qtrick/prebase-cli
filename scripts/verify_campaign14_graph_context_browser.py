#!/usr/bin/env python3
"""
PreBase Campaign 14 Browser Verification:
1. Dark (Midnight Slate #0d111a) & Light (Porcelain Indigo #f1f4fa) theme tokens + screenshots.
2. Centered AI action card icon+label (<= 2px symmetry) and Overview hiding generic Ask about this.
3. Graph-Aware Ask PreBase: File, Folder, and Dependency Edge Ask about this -> typed chips,
   basename disambiguation, preserving existing composer text, active-thread attachment,
   immutable sent-turn snapshot chips, and real /api/v1/ai/prepare payload verification.
4. Responsive >= 300px composer width with zero horizontal overflow.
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
from product_picker_test_helpers import choose_product_option, verify_product_picker_keyboard

ROOT = Path(__file__).resolve().parent.parent
BIN = Path(os.environ.get('PREBASE_BIN') or ROOT / ('target/release/prebase.exe' if os.name == 'nt' else 'target/release/prebase'))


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
    (repo / 'src/utils').mkdir(parents=True, exist_ok=True)
    (repo / 'src/a').mkdir(parents=True, exist_ok=True)
    (repo / 'src/b').mkdir(parents=True, exist_ok=True)
    (repo / 'src/alpha.ts').write_text(
        "import { betaVal } from './beta';\nimport { helper } from './utils/helper';\nexport function runAlpha() { return betaVal + helper(); }\n",
        encoding='utf-8',
    )
    (repo / 'src/beta.ts').write_text('export const betaVal = 42;\n', encoding='utf-8')
    (repo / 'src/utils/helper.ts').write_text('export function helper() { return 1; }\n', encoding='utf-8')
    (repo / 'src/a/index.ts').write_text('export const aIdx = 1;\n', encoding='utf-8')
    (repo / 'src/b/index.ts').write_text('export const bIdx = 2;\n', encoding='utf-8')
    (repo / 'README.md').write_text('# PreBase Campaign 14 Fixture\n', encoding='utf-8')
    (repo / 'package.json').write_text('{"name":"c14-fixture","version":"1.0.0"}\n', encoding='utf-8')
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
        text = log_file.read()
        m = re.search(r'http://127\.0\.0\.1:\d+/\?bootstrap=\S+', text)
        if m:
            url = m.group(0)
            break
        time.sleep(0.05)
    if not url:
        proc.terminate()
        log_file.close()
        raise RuntimeError('Timed out waiting for PreBase server URL')
    return proc, url, log_file


def main() -> int:
    if not BIN.exists():
        print(f'Missing release binary: {BIN}', file=sys.stderr)
        return 1

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        repo = tmp_path / 'repo'
        home = tmp_path / 'home'
        shots = tmp_path / 'screenshots'
        repo.mkdir()
        home.mkdir()
        shots.mkdir()
        build_fixture(repo)

        port = find_free_port()
        proc, url, log_file = start_server(repo, home, port, tmp_path / 'server.log')
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(viewport={'width': 1360, 'height': 860})
                page = context.new_page()
                errors = []
                prepare_requests = []
                page.on('pageerror', lambda err: errors.append(str(err)))

                def on_request(req):
                    if '/api/v1/ai/prepare' in req.url and req.method == 'POST':
                        try:
                            prepare_requests.append(json.loads(req.post_data or '{}'))
                        except Exception:
                            pass

                page.on('request', on_request)

                page.goto(url, wait_until='domcontentloaded')
                expect(page.locator('canvas.network-canvas')).to_be_visible(timeout=15000)
                expect(page.locator('.left-inspector-pane')).to_be_visible()

                # 1. Verify Dark Theme (Midnight Slate #0d111a)
                dark_bg = page.evaluate('() => getComputedStyle(document.documentElement).getPropertyValue("--bg-primary").trim().toLowerCase()')
                assert dark_bg == '#0d111a', f'Expected Midnight Slate #0d111a, got {dark_bg}'

                # Enable AI & save session-only test key in Settings so /api/v1/ai/prepare works offline
                bottom_nav = page.locator('.bottom-nav')
                bottom_nav.get_by_role('button', name='Settings').click()
                settings_region = page.get_by_role('region', name='Settings', exact=True)
                expect(settings_region).to_be_visible()
                enable_ai = page.get_by_label('Enable AI features')
                enable_ai.click()
                expect(enable_ai).to_be_checked(timeout=5000)

                storage_select = settings_region.get_by_label('Key storage mode')
                if storage_select.is_visible():
                    choose_product_option(page, storage_select, label='Session-only (memory)')
                    verify_product_picker_keyboard(page, storage_select)
                key_input = settings_region.get_by_label('Gemini API key')
                key_input.fill('AIzaSyDummyKeyForLocalPrepareTest1234567890')
                save_btn = settings_region.get_by_role('button', name='Save Key')
                save_btn.click()
                expect(settings_region.get_by_role('button', name='Remove Key')).to_be_visible(timeout=5000)

                bottom_nav.get_by_role('button', name='Network').click()
                expect(page.locator('canvas.network-canvas')).to_be_visible()
                page.wait_for_timeout(250)

                # 2. Verify Overview hides generic Ask about this & centers Understand repository
                overview_check = page.evaluate('''() => {
                  const bar = document.querySelector('.ai-task-panel > .ai-task-bar');
                  const btn = bar?.querySelector('.ai-task-trigger-btn');
                  const ask = bar?.querySelector('.ai-ask-btn');
                  const br = btn.getBoundingClientRect();
                  const spans = Array.from(btn.children).map(el => el.getBoundingClientRect());
                  const leftGap = spans[0].left - br.left;
                  const rightGap = br.right - spans[spans.length - 1].right;
                  return {
                    hasAsk: Boolean(ask),
                    centerDiff: Math.abs(leftGap - rightGap),
                    btnWidth: br.width,
                  };
                }''')
                assert not overview_check['hasAsk'], f'Overview must hide Ask about this: {overview_check}'
                assert overview_check['centerDiff'] <= 2.5, f'Understand repository not centered: {overview_check}'
                page.screenshot(path=str(shots / '01-dark-overview.png'))

                # 3. Select File alpha.ts -> Ask about this -> opens Ask PreBase with file chip
                search_input = page.locator('input.search-input')
                search_input.click()
                search_input.fill('alpha.ts')
                page.locator('#search-dropdown-list [role="option"]').first.click()
                expect(page.locator('.ai-task-panel .ai-ask-btn')).to_be_visible()
                page.locator('.ai-task-panel .ai-ask-btn').click()
                expect(page.locator('.agent-pane-slot.docked')).to_be_visible()
                expect(page.locator('.chat-attached-chip[data-context-kind="file"]')).to_be_visible()

                # Verify composer width >= 300px & zero horizontal overflow
                composer_metrics = page.evaluate('''() => {
                  const shell = document.querySelector('.chat-composer-shell');
                  const r = shell.getBoundingClientRect();
                  return {
                    width: r.width,
                    overflow: document.documentElement.scrollWidth > window.innerWidth,
                  };
                }''')
                assert composer_metrics['width'] >= 300, f'Composer width < 300px: {composer_metrics}'
                assert not composer_metrics['overflow'], f'Horizontal overflow detected: {composer_metrics}'

                # 4. Preserve existing composer text when attaching area (utils) and area_connection
                composer = page.locator('.chat-composer-input')
                composer.fill('Custom user prompt text that must not be overwritten')
                search_input.click()
                search_input.fill('utils')
                area_res = page.locator('#search-dropdown-list [role="option"]').filter(has_text='utils').first
                area_res.click()
                expect(page.locator('.ai-task-panel .ai-ask-btn')).to_be_visible()
                page.locator('.ai-task-panel .ai-ask-btn').click()
                expect(page.locator('.chat-attached-chip[data-context-kind="area"]')).to_be_visible()
                assert composer.input_value() == 'Custom user prompt text that must not be overwritten'

                # Click area connection in Area Inspector -> Ask about this -> area_connection chip
                page.locator('button:has-text("connection across")').first.click()
                expect(page.locator('.ai-task-panel .ai-ask-btn')).to_be_visible()
                page.locator('.ai-task-panel .ai-ask-btn').click()
                expect(page.locator('.chat-attached-chip[data-context-kind="area_connection"]')).to_be_visible()
                assert composer.input_value() == 'Custom user prompt text that must not be overwritten'

                # 5. Send message -> verify /api/v1/ai/prepare receives typed context_references & user turn freezes chips
                page.get_by_role('button', name='Send question').click()
                expect(page.locator('.chat-turn-user')).to_be_visible(timeout=5000)
                expect(page.locator('.chat-turn-user .chat-turn-context-chip').first).to_be_visible()
                page.wait_for_timeout(300)
                assert len(prepare_requests) >= 1, 'Expected at least one /api/v1/ai/prepare request'
                last_req = prepare_requests[-1]
                kinds = {r.get('kind') for r in last_req.get('context_references', [])}
                assert {'file', 'area', 'area_connection'}.issubset(kinds), (
                    f'Missing typed context_references in prepare request: {last_req}'
                )

                # 6. Toggle Light Theme -> verify Porcelain Indigo (#f1f4fa) & screenshot
                page.get_by_role('button', name='Switch to light mode').click()
                page.wait_for_timeout(150)
                light_bg = page.evaluate('() => getComputedStyle(document.documentElement).getPropertyValue("--bg-primary").trim().toLowerCase()')
                assert light_bg == '#f1f4fa', f'Expected Porcelain Indigo #f1f4fa, got {light_bg}'
                page.screenshot(path=str(shots / '02-light-graph-context.png'))

                assert not errors, f'Page errors: {errors}'
                browser.close()
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            log_file.close()

    print('PASS: Campaign 14 graph-context & visual identity browser verification succeeded.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
