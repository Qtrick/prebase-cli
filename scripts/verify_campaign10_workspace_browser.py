#!/usr/bin/env python3
"""Campaign 10 production browser verification:
- AI-off master switch hides all AI UI while preserving Network, History, Analysis, Settings
- Bottom navigation semantics, contextual left inspector, docked/expanded Ask PreBase
- Resizable pane splitters, theme color-scheme inheritance, and zero horizontal overflow
"""
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'test-results' / 'campaign10-workspace'


def free_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return int(s.getsockname()[1])


def resolve_binary() -> str:
    env_bin = os.environ.get('PREBASE_BIN')
    if env_bin:
        return env_bin
    exe = 'prebase.exe' if os.name == 'nt' else 'prebase'
    return str(ROOT / 'target' / 'release' / exe)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    binary = resolve_binary()
    assert Path(binary).exists(), f'Missing binary: {binary}'

    tmp = Path(tempfile.mkdtemp(prefix='pb_c10_'))
    try:
        (tmp / 'package.json').write_text('{"name":"c10-fixture","version":"1.0.0"}\n')
        (tmp / 'src').mkdir()
        (tmp / 'src' / 'index.ts').write_text(
            "import { helper } from './helper';\nexport const main = () => helper();\n"
        )
        (tmp / 'src' / 'helper.ts').write_text("export const helper = () => 'ok';\n")

        port = free_port()
        home_dir = tmp / 'isolated_home'
        home_dir.mkdir()
        env = os.environ.copy()
        env['HOME'] = str(home_dir)
        env['XDG_CONFIG_HOME'] = str(home_dir / '.config')
        env['APPDATA'] = str(home_dir / 'AppData' / 'Roaming')
        env['USERPROFILE'] = str(home_dir)
        proc = subprocess.Popen(
            [binary, 'map', str(tmp), '--port', str(port), '--no-open', '--no-watch'],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )
        try:
            url = None
            deadline = time.time() + 20
            while time.time() < deadline:
                line = proc.stdout.readline() if proc.stdout else ''
                if 'http://127.0.0.1:' in line:
                    start = line.index('http://127.0.0.1:')
                    url = line[start:].strip().split()[0]
                    break
                if proc.poll() is not None:
                    raise RuntimeError(f'Server exited early: {proc.stderr.read() if proc.stderr else ""}')
            assert url, 'Failed to read server URL from stdout'

            with sync_playwright() as p:
                browser = p.chromium.launch()
                page = browser.new_page(viewport={'width': 1440, 'height': 900})
                errors = []
                page.on('pageerror', lambda e: errors.append(str(e)))
                page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)

                page.goto(url, wait_until='domcontentloaded')
                expect(page.locator('canvas.network-canvas')).to_be_visible(timeout=15000)

                # 1. Verify bottom navigation & True AI-Off Mode (default disabled)
                bottom_nav = page.locator('nav.bottom-nav')
                expect(bottom_nav).to_be_visible()
                expect(bottom_nav.get_by_role('button', name='Network')).to_have_attribute('aria-current', 'page')
                expect(bottom_nav.get_by_role('button', name='Toggle Ask PreBase')).to_have_count(0)
                expect(page.locator('.agent-pane')).to_have_count(0)
                expect(page.locator('.ai-task-panel')).to_have_count(0)
                expect(page.locator('.left-inspector-pane')).to_be_visible()

                # 2. Verify Analysis opens inside main-content without AI
                bottom_nav.get_by_role('button', name='Analysis').click()
                expect(page.get_by_role('region', name='Analysis')).to_be_visible()
                expect(page.locator('.left-inspector-pane')).to_be_visible()
                bottom_nav.get_by_role('button', name='Network').click()
                expect(page.locator('canvas.network-canvas')).to_be_visible()

                # 3. Verify Settings opens inside main-content & Enable AI features toggle works
                bottom_nav.get_by_role('button', name='Settings').click()
                expect(page.get_by_role('region', name='Settings')).to_be_visible()
                enable_checkbox = page.get_by_label('Enable AI features')
                expect(enable_checkbox).not_to_be_checked()
                page.screenshot(path=str(OUT / '01-ai-off-settings.png'))
                enable_checkbox.click()
                expect(enable_checkbox).to_be_checked(timeout=5000)

                # Toggle Ask PreBase in bottom nav while keeping graph visible
                bottom_nav.get_by_role('button', name='Network').click()
                agent_toggle = bottom_nav.get_by_role('button', name='Toggle Ask PreBase')
                expect(agent_toggle).to_be_visible(timeout=5000)
                agent_toggle.click()
                expect(agent_toggle).to_have_attribute('aria-expanded', 'true')
                expect(page.locator('.agent-pane')).to_be_visible()
                expect(page.locator('canvas.network-canvas')).to_be_visible()

                # 4. Verify zero horizontal overflow & keyboard splitter resize
                overflow = page.evaluate('document.documentElement.scrollWidth > window.innerWidth')
                assert not overflow, 'Horizontal overflow detected at 1440x900'
                right_splitter = page.get_by_role('separator', name='Resize Ask PreBase pane')
                expect(right_splitter).to_be_visible()
                page.wait_for_timeout(260)
                before_w = page.locator('.agent-pane').bounding_box()['width']
                right_splitter.focus()
                page.keyboard.press('ArrowLeft')
                page.wait_for_timeout(260)
                after_w = page.locator('.agent-pane').bounding_box()['width']
                assert after_w > before_w, f'Expected width to grow on ArrowLeft: {before_w} -> {after_w}'

                # 5. Verify color-scheme in dark & light themes
                assert page.evaluate('document.documentElement.style.colorScheme') == 'dark'
                page.screenshot(path=str(OUT / '02-integrated-dark.png'))
                page.locator('.left-inspector-pane').get_by_role('button', name='Switch to light mode').click()
                assert page.evaluate('document.documentElement.style.colorScheme') == 'light'
                page.wait_for_timeout(350)
                page.screenshot(path=str(OUT / '03-integrated-light.png'))

                # 6. Disable AI again -> agent pane closes immediately
                bottom_nav.get_by_role('button', name='Settings').click()
                disable_checkbox = page.get_by_label('Enable AI features')
                disable_checkbox.click()
                expect(disable_checkbox).not_to_be_checked(timeout=5000)
                expect(page.locator('.agent-pane')).to_have_count(0)
                expect(bottom_nav.get_by_role('button', name='Toggle Ask PreBase')).to_have_count(0)

                assert not errors, f'Browser errors: {errors}'
                browser.close()
        finally:
            if os.name == 'nt':
                proc.terminate()
            else:
                proc.send_signal(signal.SIGTERM)
            proc.wait(timeout=10)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    print('PASS: Campaign 10 integrated workspace, AI-off, splitter, and theme checks')


if __name__ == '__main__':
    main()
