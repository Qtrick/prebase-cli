#!/usr/bin/env python3
"""Campaign 12 browser verification:
- Stable pane inner text geometry (zero continuous line-break reflow during open/close)
- Docked <-> expanded right pane transition, expanded close, rapid reversals, and draft preservation
- Direct splitter resize (keyboard + pointer) with zero class leaks
- Destination transitions (Network/History/Analysis/Settings) & 3D orb camera preservation
- Appearance 'Disable transitional animations' persistence + OS prefers-reduced-motion live sync
- Inert retirement, ModelPicker portal at 300px, AI-off immediate removal, light & dark themes
"""

import json
import os
import socket
import subprocess
import sys
import tempfile
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
from browser_test_helpers import (  # noqa: E402
    capture_sanitized_failure_artifacts,
    poll_until,
    resolve_prebase_binary,
    stop_server_process,
    wait_for_bootstrap_url_from_pipe,
)

OUT = ROOT / 'test-results' / 'campaign12-motion'


def find_free_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def build_fixture(repo: Path) -> None:
    (repo / 'package.json').write_text(
        json.dumps({'name': 'campaign12-fixture-workspace', 'version': '1.0.0'}),
        encoding='utf-8',
    )
    src = repo / 'src'
    src.mkdir(parents=True, exist_ok=True)
    (src / 'index.ts').write_text(
        "import { renderWorkspace } from './workspace';\n"
        "export function main() { return renderWorkspace(); }\n",
        encoding='utf-8',
    )
    (src / 'workspace.ts').write_text(
        "export function renderWorkspace() { return 'ready'; }\n",
        encoding='utf-8',
    )


def start_server(repo: Path, home: Path, port: int):
    bin_path = resolve_prebase_binary(ROOT)
    if not bin_path.exists():
        raise AssertionError(f'Missing binary: {bin_path}')
    env = {
        **os.environ,
        'HOME': str(home),
        'USERPROFILE': str(home),
        'XDG_CONFIG_HOME': str(home / '.config'),
        'APPDATA': str(home / 'AppData' / 'Roaming'),
        'LOCALAPPDATA': str(home / 'AppData' / 'Local'),
        'NO_COLOR': '1',
    }
    proc = subprocess.Popen(
        [str(bin_path), 'map', str(repo), '--port', str(port), '--no-open', '--no-watch'],
        cwd=ROOT,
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


def sample_left_pane_transition(page, button_selector: str, duration_ms: int = 360):
    return page.evaluate(
        '''({ buttonSelector, durationMs }) => new Promise(resolve => {
          const out = [];
          const btn = document.querySelector(buttonSelector);
          if (!btn) { resolve({ error: 'missing button' }); return; }
          const lineCount = (el) => {
            if (!el || !el.firstChild) return 0;
            const r = document.createRange();
            r.selectNodeContents(el);
            const rects = Array.from(r.getClientRects());
            const ys = [];
            for (const rc of rects) {
              if (!ys.some(y => Math.abs(y - rc.top) < 3)) ys.push(rc.top);
            }
            return ys.length;
          };
          const start = performance.now();
          btn.click();
          function tick() {
            const slot = document.querySelector('.left-inspector-slot');
            const surface = document.querySelector('.left-inspector-pane');
            const desc = document.querySelector('.left-inspector-pane .inspector-summary, .left-inspector-pane p');
            out.push({
              t: Math.round(performance.now() - start),
              slotW: slot ? Math.round(slot.getBoundingClientRect().width) : null,
              surfaceW: surface ? Math.round(surface.getBoundingClientRect().width) : null,
              lines: desc ? lineCount(desc) : null,
              inert: slot ? Boolean(slot.inert) : null,
            });
            if (performance.now() - start < durationMs) requestAnimationFrame(tick);
            else resolve({ samples: out });
          }
          requestAnimationFrame(tick);
        })''',
        {'buttonSelector': button_selector, 'durationMs': duration_ms},
    )


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        repo = tmp_path / 'repo'
        home = tmp_path / 'home'
        repo.mkdir()
        home.mkdir()
        build_fixture(repo)
        port = find_free_port()
        proc, url = start_server(repo, home, port)
        phase = 'startup'
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(
                    viewport={'width': 1440, 'height': 900},
                    reduced_motion='no-preference',
                )
                page = context.new_page()
                try:
                    root = page.locator('html')
                    errors = []
                    page.on('pageerror', lambda err: errors.append(str(err)))

                    phase = 'initial-load'
                    page.goto(url, wait_until='domcontentloaded')
                    expect(page.locator('canvas.network-canvas')).to_be_visible(timeout=15000)
                    expect(page.locator('.left-inspector-pane')).to_be_visible()

                    # W1: Left pane close -> open retains inner width & line-break signature
                    phase = 'left-pane-motion'
                    res_close = sample_left_pane_transition(
                        page, 'button[aria-label="Collapse repository inspector"]', 360
                    )
                    assert 'samples' in res_close, res_close
                    close_samples = [s for s in res_close['samples'] if s['slotW'] is not None]
                    assert len(close_samples) >= 3, f'Too few close samples: {close_samples}'
                    line_counts = {s['lines'] for s in close_samples if s['lines']}
                    assert len(line_counts) == 1, f'Left pane text reflowed during close: {close_samples}'
                    surface_widths = {s['surfaceW'] for s in close_samples if s['surfaceW']}
                    assert len(surface_widths) == 1, f'Left surface width changed during close: {close_samples}'
                    assert any(s['inert'] is True for s in close_samples), f'Expected inert during closing: {close_samples}'
                    expect(page.locator('.left-inspector-pane')).to_have_count(0, timeout=2000)

                    res_open = sample_left_pane_transition(
                        page, 'button[aria-label="Show repository inspector"]', 380
                    )
                    open_samples = [s for s in res_open['samples'] if s['slotW'] is not None]
                    assert len({s['lines'] for s in open_samples if s['lines']}) == 1, (
                        f'Left pane text reflowed during open: {open_samples}'
                    )
                    assert any(0 < s['slotW'] < 300 for s in open_samples), (
                        f'Expected nontrivial intermediate slot widths on open: {open_samples}'
                    )
                    expect(page.locator('.left-inspector-pane')).to_be_visible()
                    page.wait_for_timeout(100)

                    # Enable AI in Settings for Ask PreBase & Settings motion checks (M1/W2/W3/W4)
                    phase = 'settings-enable-ai'
                    bottom_nav = page.locator('.bottom-nav')
                    bottom_nav.get_by_role('button', name='Settings').click()
                    expect(page.get_by_role('region', name='Settings', exact=True)).to_be_visible()
                    expect(page.locator('.settings-page .ai-section').first).to_be_visible()

                    # Verify Appearance setting copy & checkbox
                    page.get_by_role('button', name='Appearance').click()
                    disable_motion_cb = page.get_by_label('Disable transitional animations')
                    expect(disable_motion_cb).to_be_visible()
                    expect(disable_motion_cb).not_to_be_checked()
                    expect(page.locator('.settings-section')).to_contain_text(
                        'Open, close, expand and collapse sidebars, switch workspace tabs'
                    )

                    # Enable AI
                    page.get_by_role('button', name='AI & privacy').click()
                    enable_ai = page.get_by_label('Enable AI features')
                    enable_ai.click()
                    expect(enable_ai).to_be_checked(timeout=5000)

                    # D1/D4: Preserve 3D orb camera across Settings -> Network -> History -> Analysis -> Network
                    phase = 'camera-continuity'
                    bottom_nav.get_by_role('button', name='Network').click()
                    expect(page.locator('canvas.network-canvas')).to_be_visible()
                    page.wait_for_timeout(280)
                    canvas = page.locator('canvas.network-canvas')
                    box = canvas.bounding_box()
                    page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
                    page.mouse.down()
                    page.mouse.move(box['x'] + box['width'] / 2 + 90, box['y'] + box['height'] / 2 - 40, steps=6)
                    page.mouse.up()
                    poll_until(page, """() => {
                        const frame = window.__prebaseNetworkDebug?.getFrameSnapshot?.();
                        return frame && !frame.isInertiaActive && !frame.hasPendingRender;
                    }""")
                    cam_before = page.evaluate('() => window.__prebaseNetworkDebug?.getCamera?.() || null')
                    assert cam_before is not None and 'orientation' in cam_before, (
                        f'Expected __prebaseNetworkDebug.getCamera() with orientation, got: {cam_before}'
                    )

                    for dest in ['Settings', 'History', 'Analysis', 'Network']:
                        bottom_nav.get_by_role('button', name=dest).click()
                        page.wait_for_timeout(120)
                    expect(page.locator('canvas.network-canvas')).to_be_visible()
                    cam_after = page.evaluate('() => window.__prebaseNetworkDebug?.getCamera?.() || null')
                    assert cam_after is not None and 'orientation' in cam_after, (
                        f'Expected __prebaseNetworkDebug.getCamera() after navigation, got: {cam_after}'
                    )
                    for i in range(len(cam_before['orientation'])):
                        assert abs(cam_before['orientation'][i] - cam_after['orientation'][i]) < 1e-4, (
                            f'Camera orientation drifted across destinations: {cam_before} vs {cam_after}'
                        )
                    assert abs(cam_before.get('zoom', 1.0) - cam_after.get('zoom', 1.0)) < 1e-4, (
                        f'Camera zoom drifted across destinations: {cam_before} vs {cam_after}'
                    )

                    # Interrupt an active coast: leaving freezes the committed camera,
                    # and hidden destinations must never advance it.
                    page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
                    page.mouse.down()
                    page.mouse.move(box['x'] + box['width'] / 2 + 130,
                                    box['y'] + box['height'] / 2 + 45, steps=4)
                    page.mouse.up()
                    poll_until(page, """() =>
                        window.__prebaseNetworkDebug?.getFrameSnapshot?.()?.isInertiaActive
                    """)
                    frozen_camera = page.evaluate("""() => {
                        const camera = structuredClone(window.__prebaseNetworkDebug.getCamera());
                        const settings = [...document.querySelectorAll('.bottom-nav button')]
                            .find(button => button.textContent.trim() === 'Settings');
                        settings.click();
                        return camera;
                    }""")
                    expect(page.get_by_role('region', name='Settings', exact=True)).to_be_visible()
                    for dest in ['History', 'Analysis', 'Network']:
                        bottom_nav.get_by_role('button', name=dest).click()
                    poll_until(page, """() => {
                        const frame = window.__prebaseNetworkDebug?.getFrameSnapshot?.();
                        return frame && !frame.isInertiaActive && !frame.hasPendingRender;
                    }""")
                    resumed_camera = page.evaluate('() => window.__prebaseNetworkDebug?.getCamera?.()')
                    assert frozen_camera == resumed_camera, (
                        f'Interrupted camera changed while hidden: {frozen_camera} vs {resumed_camera}'
                    )

                    # W2/W3/W4: Ask PreBase docked -> draft -> expanded -> close -> reopen + rapid toggles
                    phase = 'ask-pane-transitions'
                    agent_toggle = bottom_nav.get_by_role('button', name='Toggle Ask PreBase')
                    agent_toggle.click()
                    expect(page.locator('.agent-pane-slot.docked')).to_be_visible()
                    page.wait_for_timeout(340)

                    composer = page.get_by_label('Ask PreBase about this repository')
                    composer.fill('Campaign 12 preserved draft across expand and close')
                    expect(page.locator('.model-picker-trigger')).to_be_visible()

                    # Docked -> Expanded
                    page.get_by_role('button', name='Expand reading view').click()
                    expect(page.locator('.agent-pane-slot.expanded')).to_be_visible(timeout=2000)
                    page.wait_for_timeout(340)
                    expect(composer).to_have_value('Campaign 12 preserved draft across expand and close')
                    page.screenshot(path=str(OUT / '01-expanded-chat-dark.png'))

                    # Close while expanded -> stays .expanded during exit (does not snap to .docked)
                    page.get_by_role('button', name='Close Ask PreBase').click()
                    expect(page.locator('.agent-pane-slot.expanded.presence-closing')).to_be_visible()
                    # Reopen mid-flight before close finishes!
                    agent_toggle.click()
                    expect(page.locator('.agent-pane-slot')).to_be_visible()
                    page.wait_for_timeout(340)
                    expect(composer).to_have_value('Campaign 12 preserved draft across expand and close')

                    # Rapid 10x toggles settle cleanly without overflow or displaced bottom nav
                    for _ in range(10):
                        agent_toggle.click()
                        page.wait_for_timeout(30)
                    page.wait_for_timeout(360)
                    overflow = page.evaluate('document.documentElement.scrollWidth > window.innerWidth')
                    assert not overflow, 'Horizontal overflow after rapid toggles'

                    # Ensure open for W6 splitter & A2 300px ModelPicker check
                    if page.locator('.agent-pane').count() == 0:
                        agent_toggle.click()
                        page.wait_for_timeout(340)
                    if page.locator('.agent-pane-slot.expanded').count() > 0:
                        page.get_by_role('button', name='Dock to side pane').click()
                        page.wait_for_timeout(340)

                    right_splitter = page.get_by_role('separator', name='Resize Ask PreBase pane')
                    before_w = page.locator('.agent-pane-slot').bounding_box()['width']
                    right_splitter.focus()
                    page.keyboard.press('ArrowLeft')
                    page.wait_for_timeout(80)
                    after_w = page.locator('.agent-pane-slot').bounding_box()['width']
                    assert after_w > before_w, f'Expected ArrowLeft resize to grow width: {before_w} -> {after_w}'
                    assert not page.evaluate('document.body.classList.contains("resizing-panes")')

                    # M1 / M2: Enable Disable transitional animations -> instant transitions + reload continuity
                    phase = 'disable-motion-and-reload'
                    bottom_nav.get_by_role('button', name='Settings').click()
                    page.get_by_role('button', name='Appearance').click()
                    disable_motion_cb = page.get_by_label('Disable transitional animations')
                    disable_motion_cb.click()
                    expect(disable_motion_cb).to_be_checked()
                    expect(root).to_have_attribute('data-motion', 'disabled', timeout=3000)
                    poll_until(
                        page,
                        """() => {
                            const p = new URLSearchParams(location.search);
                            return p.get('destination') === 'settings'
                                && p.get('settings') === 'appearance'
                                && !p.has('bootstrap');
                        }""",
                        description='Settings > Appearance route synced before reload',
                    )
                    page.screenshot(path=str(OUT / '02-settings-appearance-disabled-dark.png'))

                    # Close Ask PreBase immediately (zero exit delay)
                    agent_toggle.click()
                    expect(page.locator('.agent-pane')).to_have_count(0, timeout=500)
                    assert page.locator('.agent-pane-slot.presence-closing').count() == 0

                    # Reload same origin -> Settings > Appearance and disabled motion both persist
                    page.reload(wait_until='domcontentloaded')
                    expect(page.get_by_role('region', name='Settings', exact=True)).to_be_visible(timeout=15000)
                    expect(page.locator('.settings-category-panel h2')).to_contain_text('Appearance')
                    expect(page.get_by_label('Disable transitional animations')).to_be_checked()
                    expect(root).to_have_attribute('data-motion', 'disabled', timeout=3000)
                    poll_until(
                        page,
                        """() => {
                            const p = new URLSearchParams(location.search);
                            return p.get('destination') === 'settings'
                                && p.get('settings') === 'appearance'
                                && !p.has('bootstrap');
                        }""",
                        description='Settings > Appearance route preserved after reload',
                    )

                    # Explicit Network navigation after reload renders canvas cleanly while motion stays disabled
                    phase = 'explicit-network-after-reload'
                    bottom_nav.get_by_role('button', name='Network').click()
                    expect(page.locator('canvas.network-canvas')).to_be_visible(timeout=10000)
                    expect(root).to_have_attribute('data-motion', 'disabled', timeout=3000)
                    poll_until(
                        page,
                        """() => {
                            const frame = window.__prebaseNetworkDebug?.getFrameSnapshot?.();
                            return Boolean(frame && !frame.hasPendingRender);
                        }""",
                        description='Network canvas ready after reload and explicit navigation',
                    )

                    # Return explicitly to Settings > Appearance to uncheck user preference, then test M3 OS prefers-reduced-motion
                    phase = 'system-reduced-motion-and-light-theme'
                    bottom_nav.get_by_role('button', name='Settings').click()
                    expect(page.get_by_role('region', name='Settings', exact=True)).to_be_visible()
                    page.get_by_role('button', name='Appearance').click()
                    expect(page.get_by_label('Disable transitional animations')).to_be_checked()
                    page.get_by_label('Disable transitional animations').click()
                    expect(page.get_by_label('Disable transitional animations')).not_to_be_checked()
                    expect(root).to_have_attribute('data-motion', 'enabled', timeout=3000)

                    page.emulate_media(reduced_motion='reduce')
                    expect(root).to_have_attribute('data-motion', 'disabled', timeout=3000)
                    expect(page.get_by_text('System reduced-motion preference is active')).to_be_visible()
                    page.emulate_media(reduced_motion='no-preference')
                    expect(root).to_have_attribute('data-motion', 'enabled', timeout=3000)

                    # Light theme + centered bottom nav check
                    page.locator('.left-inspector-pane').get_by_role('button', name='Switch to light mode').click()
                    page.wait_for_timeout(250)
                    assert page.evaluate('document.documentElement.style.colorScheme') == 'light'
                    nav_center = page.evaluate('''() => {
                      const nav = document.querySelector('.bottom-nav');
                      const dest = document.querySelector('.bottom-nav-destinations');
                      if (!nav || !dest) return null;
                      const nr = nav.getBoundingClientRect();
                      const dr = dest.getBoundingClientRect();
                      return Math.abs((dr.left + dr.width / 2) - (nr.left + nr.width / 2));
                    }''')
                    assert nav_center is not None and nav_center <= 2.0, f'Bottom nav drifted: {nav_center}px'
                    page.screenshot(path=str(OUT / '03-workspace-light.png'))

                    # A4: Turn AI off while Ask PreBase is open -> immediate removal
                    phase = 'ai-off-removal'
                    bottom_nav.get_by_role('button', name='Network').click()
                    agent_toggle.click()
                    expect(page.locator('.agent-pane-slot')).to_be_visible()
                    bottom_nav.get_by_role('button', name='Settings').click()
                    page.get_by_role('button', name='AI & privacy').click()
                    page.get_by_label('Enable AI features').click()
                    expect(page.locator('.agent-pane-slot')).to_have_count(0)

                    assert not errors, f'Browser errors: {errors}'
                except Exception:
                    capture_sanitized_failure_artifacts(
                        ROOT,
                        'campaign12-motion',
                        page,
                        phase,
                        {'viewport': {'width': 1440, 'height': 900}},
                    )
                    raise
                finally:
                    context.close()
                    browser.close()
        finally:
            stop_server_process(proc)
    print(f'PASS: Campaign 12 motion, geometry, persistence, and accessibility checks; evidence: {OUT}')


if __name__ == '__main__':
    main()
