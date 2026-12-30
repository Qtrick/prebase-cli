#!/usr/bin/env python3
"""Real-binary Playwright verification for Campaign 11 workspace layout, composer, settings typography, and motion."""
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
from browser_test_helpers import resolve_prebase_binary  # noqa: E402

BIN = resolve_prebase_binary(ROOT)
OUT = ROOT / 'test-results' / 'campaign11-workspace'


def pick_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def init_fixture_repo(repo: Path):
    (repo / 'src').mkdir(parents=True, exist_ok=True)
    (repo / 'src' / 'index.ts').write_text("import { helper } from './helper';\nexport const v = helper();\n")
    (repo / 'src' / 'helper.ts').write_text('export function helper() { return 1; }\n')
    (repo / 'README.md').write_text('# Fixture Repo\n')
    subprocess.run(['git', 'init', '-b', 'main'], cwd=repo, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    subprocess.run(['git', 'config', 'user.name', 'PreBase Test'], cwd=repo, check=True)
    subprocess.run(['git', 'config', 'user.email', 'test@prebase.local'], cwd=repo, check=True)
    subprocess.run(['git', 'add', '.'], cwd=repo, check=True)
    subprocess.run(['git', 'commit', '-m', 'init'], cwd=repo, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def assert_bottom_nav_centered(page, label: str):
    metrics = page.evaluate("""() => {
      const nav = document.querySelector('.bottom-nav');
      const dest = document.querySelector('.bottom-nav-destinations');
      if (!nav || !dest) return null;
      const nb = nav.getBoundingClientRect();
      const db = dest.getBoundingClientRect();
      const navCenter = nb.left + nb.width / 2;
      const destCenter = db.left + db.width / 2;
      const leftEl = document.querySelector('.bottom-nav-left');
      const rightEl = document.querySelector('.bottom-nav-utilities');
      const lb = leftEl ? leftEl.getBoundingClientRect() : null;
      const rb = rightEl ? rightEl.getBoundingClientRect() : null;
      return {
        diff: Math.abs(destCenter - navCenter),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        leftCollision: lb && lb.width > 0 ? lb.right > db.left + 1 : false,
        rightCollision: rb && rb.width > 0 ? rb.left < db.right - 1 : false,
      };
    }""")
    assert metrics is not None, f'[{label}] Missing bottom nav elements'
    assert metrics['diff'] <= 2.0, f'[{label}] Bottom nav not centered: diff={metrics["diff"]}px'
    assert metrics['overflow'] <= 1, f'[{label}] Horizontal overflow: {metrics["overflow"]}px'
    assert not metrics['leftCollision'], f'[{label}] Left utility collided with destinations'
    assert not metrics['rightCollision'], f'[{label}] Right utility collided with destinations'


def main():
    assert BIN.exists(), f'Release binary missing: {BIN}'
    OUT.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix='pb_c11_'))
    try:
        repo = tmp / 'repo'
        home = tmp / 'home'
        home.mkdir(parents=True, exist_ok=True)
        init_fixture_repo(repo)
        port = pick_port()
        env = {
            **os.environ,
            'HOME': str(home),
            'XDG_CONFIG_HOME': str(home),
            'APPDATA': str(home),
            'LOCALAPPDATA': str(home),
            'USERPROFILE': str(home),
        }
        proc = subprocess.Popen(
            [str(BIN), 'map', str(repo), '--port', str(port), '--no-open', '--no-watch'],
            cwd=ROOT,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        try:
            url = None
            deadline = time.monotonic() + 25
            while time.monotonic() < deadline:
                line = proc.stdout.readline()
                if not line:
                    if proc.poll() is not None:
                        break
                    continue
                m = re.search(rf'(http://127\.0\.0\.1:{port}/\?bootstrap=[A-Za-z0-9_-]+(?:&view=\w+)?)', line)
                if m:
                    url = m.group(1)
                    break
            assert url, 'Bootstrap URL not emitted'

            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(viewport={'width': 1440, 'height': 900})
                page = context.new_page()
                errors = []
                page.on('pageerror', lambda e: errors.append(str(e)))
                page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)

                page.goto(url, wait_until='domcontentloaded')
                expect(page.locator('canvas.network-canvas')).to_be_visible(timeout=15000)

                # P1: Bottom nav centering across viewports with AI off
                for vw, vh in [(1024, 768), (1280, 800), (1440, 900), (1920, 1080)]:
                    page.set_viewport_size({'width': vw, 'height': vh})
                    page.wait_for_timeout(80)
                    assert_bottom_nav_centered(page, f'ai-off-{vw}x{vh}')

                page.set_viewport_size({'width': 1440, 'height': 900})

                # P2: Settings typography (.ai-help-text) & Models section (no native model select)
                bottom_nav = page.locator('.bottom-nav')
                bottom_nav.get_by_role('button', name='Settings').click()
                settings_region = page.get_by_role('region', name='Settings', exact=True)
                expect(settings_region).to_be_visible()
                expect(settings_region.locator('select[aria-label="Selected Gemini model"]')).to_have_count(0)
                help_style = page.evaluate("""() => {
                  const p = document.querySelector('.ai-help-text');
                  const h3 = document.querySelector('.ai-section-head h3');
                  if (!p || !h3) return null;
                  const ps = getComputedStyle(p);
                  const hs = getComputedStyle(h3);
                  return {
                    fontSize: parseFloat(ps.fontSize),
                    headingSize: parseFloat(hs.fontSize),
                    color: ps.color,
                    headingColor: hs.color,
                  };
                }""")
                assert help_style is not None, 'Missing .ai-help-text or h3'
                assert 11.5 <= help_style['fontSize'] <= 13.5, f'Unexpected .ai-help-text size: {help_style}'
                assert help_style['fontSize'] < help_style['headingSize'], f'Help text >= heading: {help_style}'
                assert help_style['color'] != help_style['headingColor'], 'Help text color must be muted relative to heading'

                # Enable AI features
                enable_checkbox = settings_region.get_by_label('Enable AI features')
                enable_checkbox.click()
                expect(enable_checkbox).to_be_checked(timeout=5000)
                page.screenshot(path=str(OUT / '01-settings-dark.png'))

                # Return to Network, open Ask PreBase, resize to 300px minimum width
                bottom_nav.get_by_role('button', name='Network').click()
                expect(page.locator('canvas.network-canvas')).to_be_visible()
                bottom_nav.get_by_role('button', name='Toggle Ask PreBase').click()
                expect(page.locator('.agent-pane')).to_be_visible()

                splitter = page.get_by_role('separator', name='Resize Ask PreBase pane')
                splitter.focus()
                for _ in range(8):
                    page.keyboard.press('ArrowRight')
                page.wait_for_timeout(220)
                pane_w = page.locator('.agent-pane').bounding_box()['width']
                assert abs(pane_w - 300) <= 2, f'Expected 300px min right pane width, got {pane_w}'

                # P1 again with 3 panes & collapsed left pane
                assert_bottom_nav_centered(page, 'three-panes-docked')
                page.get_by_role('button', name='Collapse repository inspector').click()
                page.wait_for_timeout(240)
                assert_bottom_nav_centered(page, 'left-collapsed-with-agent')
                bottom_nav.get_by_role('button', name='Show repository inspector').click()
                page.wait_for_timeout(240)

                # P3: 300px composer geometry + '+' file attachment + ModelPicker popover
                comp_metrics = page.evaluate("""() => {
                  const pane = document.querySelector('.agent-pane');
                  const shell = document.querySelector('.chat-composer-shell');
                  const ta = document.querySelector('.chat-composer-input');
                  const plus = document.querySelector('.chat-attach-btn');
                  const picker = document.querySelector('.model-picker-trigger');
                  const send = document.querySelector('.chat-send-btn');
                  if (!pane || !shell || !ta || !plus || !picker || !send) return null;
                  const pb = pane.getBoundingClientRect();
                  const sb = shell.getBoundingClientRect();
                  const tb = ta.getBoundingClientRect();
                  const ab = plus.getBoundingClientRect();
                  const mb = picker.getBoundingClientRect();
                  const sdb = send.getBoundingClientRect();
                  return {
                    paneRight: pb.right,
                    shellRight: sb.right,
                    sendRight: sdb.right,
                    sendWidth: sdb.width,
                    plusVisible: ab.width > 0 && ab.height > 0,
                    pickerVisible: mb.width > 0 && mb.height > 0,
                    taOverflow: ta.scrollWidth - ta.clientWidth,
                    paneOverflow: pane.scrollWidth - pane.clientWidth,
                  };
                }""")
                assert comp_metrics is not None, 'Missing composer controls at 300px'
                assert comp_metrics['sendRight'] <= comp_metrics['paneRight'] + 1, f'Send button clipped: {comp_metrics}'
                assert comp_metrics['plusVisible'] and comp_metrics['pickerVisible'], f'Action row controls missing: {comp_metrics}'
                assert comp_metrics['paneOverflow'] <= 1, f'Agent pane overflow at 300px: {comp_metrics}'

                # Attach repository file via '+' popover
                page.locator('.chat-attach-btn').click()
                expect(page.locator('.chat-attach-popover')).to_be_visible()
                page.locator('.chat-attach-item', has_text='src/index.ts').click()
                expect(page.locator('.chat-attached-chip')).to_contain_text('index.ts')

                # Open themed ModelPicker popover & verify within viewport
                page.locator('.model-picker-trigger').click()
                popover = page.locator('.model-picker-popover')
                expect(popover).to_be_visible()
                pop_box = popover.bounding_box()
                assert pop_box['x'] >= 900 and pop_box['x'] + pop_box['width'] <= 1440, f'Popover not anchored above right pane: {pop_box}'
                assert pop_box['y'] >= 0 and pop_box['y'] + pop_box['height'] <= 900, f'Popover clipped vertically: {pop_box}'
                page.screenshot(path=str(OUT / '02-300px-composer-picker-dark.png'))
                page.keyboard.press('Escape')
                expect(popover).to_have_count(0)

                # Switch to light theme and capture 300px + Settings
                page.get_by_role('button', name='Switch to light mode').click()
                page.wait_for_timeout(300)
                page.screenshot(path=str(OUT / '03-300px-workspace-light.png'))

                # P4: Draft & graph camera preservation across Analysis/Settings/Network + rapid toggles + reduced motion
                page.locator('.chat-composer-input').fill('Draft question preserved across transitions')
                cam_before = page.evaluate('() => window.__prebaseNetworkDebug?.getCamera?.() ?? null')
                assert cam_before is not None, 'Expected __prebaseNetworkDebug.getCamera() before nav'
                bottom_nav.get_by_role('button', name='Analysis').click()
                expect(page.get_by_role('region', name='Analysis', exact=True)).to_be_visible()
                bottom_nav.get_by_role('button', name='Settings').click()
                expect(page.get_by_role('region', name='Settings', exact=True)).to_be_visible()
                bottom_nav.get_by_role('button', name='Network').click()
                expect(page.locator('canvas.network-canvas')).to_be_visible()
                assert page.locator('.chat-composer-input').input_value() == 'Draft question preserved across transitions'
                cam_after = page.evaluate('() => window.__prebaseNetworkDebug?.getCamera?.() ?? null')
                assert cam_after is not None, 'Expected __prebaseNetworkDebug.getCamera() after nav'
                assert abs(cam_before['yaw'] - cam_after['yaw']) < 1e-4, f'Camera yaw drifted: {cam_before} vs {cam_after}'

                # Reduced motion + 10 rapid pane toggles
                page.emulate_media(reduced_motion='reduce')
                toggle_btn = bottom_nav.get_by_role('button', name='Toggle Ask PreBase')
                for _ in range(10):
                    toggle_btn.click()
                page.wait_for_timeout(100)
                assert page.locator('.chat-composer-input').input_value() == 'Draft question preserved across transitions'

                assert not errors, f'Browser console/page errors: {errors}'
                browser.close()
        finally:
            if os.name == 'nt':
                proc.terminate()
            else:
                proc.send_signal(signal.SIGTERM)
            proc.wait(timeout=10)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    print('PASS: Campaign 11 bottom-nav centering, Settings typography, 300px composer, ModelPicker, and motion checks')


if __name__ == '__main__':
    main()
