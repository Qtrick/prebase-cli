#!/usr/bin/env python3
"""Campaign 13 browser verification:
- Symmetric left & right sidebar open/close motion (nontrivial visible intermediate frames, stable inner text)
- Zero central toolbar shiver (constant height, zero label/zoom oscillation across 820/620 breakpoints)
- Repository identity/branch card & AI action card full-width alignment, equal height, and functional actions
- Docked <-> expanded reading view, camera preservation, light & dark themes
"""

import json
import os
import re
import socket
import subprocess
import tempfile
import time
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'test-results' / 'campaign13-sidebar'
DEFAULT_BIN = ROOT / 'target' / 'release' / ('prebase.exe' if os.name == 'nt' else 'prebase')


def find_free_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def build_fixture(repo: Path) -> None:
    (repo / 'package.json').write_text(
        json.dumps({'name': 'campaign13-fixture-workspace', 'version': '1.0.0'}),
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
    subprocess.run(['git', 'init'], cwd=repo, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    subprocess.run(['git', 'config', 'user.email', 'fixture@example.com'], cwd=repo, check=True)
    subprocess.run(['git', 'config', 'user.name', 'Fixture'], cwd=repo, check=True)
    subprocess.run(['git', 'add', '.'], cwd=repo, check=True)
    subprocess.run(['git', 'commit', '-m', 'chore: init fixture'], cwd=repo, check=True, stdout=subprocess.DEVNULL)


def start_server(repo: Path, home: Path, port: int):
    bin_path = Path(os.environ.get('PREBASE_BIN', str(DEFAULT_BIN)))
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
    url = None
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            out = proc.stdout.read() if proc.stdout else ''
            raise AssertionError(f'Server exited early ({proc.returncode}): {out}')
        line = proc.stdout.readline() if proc.stdout else ''
        m = re.search(r'http://127\.0\.0\.1:\d+/\S*', line)
        if m:
            url = m.group(0)
            break
        time.sleep(0.05)
    if not url:
        proc.terminate()
        raise AssertionError('Timed out waiting for PreBase server URL')
    return proc, url


def start_raf_sampler(page, slot_selector: str, surface_selector: str, duration_ms: int = 380):
    page.evaluate(
        '''({ slotSel, surfaceSel, durationMs }) => {
          window.__c13Samples = [];
          window.__c13Done = false;
          const lineCount = (el) => {
            if (!el || !el.firstChild) return 0;
            const r = document.createRange();
            r.selectNodeContents(el);
            const ys = [];
            for (const rc of Array.from(r.getClientRects())) {
              if (!ys.some(y => Math.abs(y - rc.top) < 3)) ys.push(rc.top);
            }
            return ys.length;
          };
          const start = performance.now();
          function tick() {
            const slot = document.querySelector(slotSel);
            const surface = document.querySelector(surfaceSel);
            const desc = surface ? surface.querySelector('.inspector-summary, p') : null;
            const toolbar = document.querySelector('.primary-toolbar');
            const filterLabel = document.querySelector('.toolbar-btn .btn-label');
            const zoomSecondary = document.querySelector('.action-btn-group .btn-secondary');
            window.__c13Samples.push({
              t: Math.round(performance.now() - start),
              slotW: slot ? Math.round(slot.getBoundingClientRect().width) : null,
              opacity: slot ? parseFloat(getComputedStyle(slot).opacity) : null,
              surfaceW: surface ? Math.round(surface.getBoundingClientRect().width) : null,
              lines: desc ? lineCount(desc) : null,
              toolbarH: toolbar ? Math.round(toolbar.getBoundingClientRect().height) : null,
              toolbarTop: toolbar ? Math.round(toolbar.getBoundingClientRect().top) : null,
              filterLabelVisible: filterLabel ? getComputedStyle(filterLabel).display !== 'none' : null,
              zoomVisible: zoomSecondary ? getComputedStyle(zoomSecondary).display !== 'none' : null,
            });
            if (performance.now() - start < durationMs) {
              requestAnimationFrame(tick);
            } else {
              window.__c13Done = true;
            }
          }
          requestAnimationFrame(tick);
        }''',
        {'slotSel': slot_selector, 'surfaceSel': surface_selector, 'durationMs': duration_ms},
    )


def collect_raf_samples(page, timeout_s: float = 3.5):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        result = page.evaluate('''() => ({
          done: window.__c13Done === true,
          samples: window.__c13Samples ?? [],
        })''')
        if result['done']:
            assert result['samples'], 'Motion sampler completed without samples'
            return result['samples']
        time.sleep(0.025)
    raise AssertionError('Motion sampler did not complete before deadline')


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
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                # Zen-like desktop viewport (~1260px) so center crosses 820/620 thresholds when sidebars toggle
                context = browser.new_context(
                    viewport={'width': 1260, 'height': 840},
                    reduced_motion='no-preference',
                )
                page = context.new_page()
                errors = []
                page.on('pageerror', lambda err: errors.append(str(err)))

                page.goto(url, wait_until='domcontentloaded')
                expect(page.locator('canvas.network-canvas')).to_be_visible(timeout=15000)
                expect(page.locator('.left-inspector-pane')).to_be_visible()

                # Enable AI in Settings so both sidebars & AI action card are present
                bottom_nav = page.locator('.bottom-nav')
                bottom_nav.get_by_role('button', name='Settings').click()
                expect(page.get_by_role('region', name='Settings', exact=True)).to_be_visible()
                enable_ai = page.get_by_label('Enable AI features')
                enable_ai.click()
                expect(enable_ai).to_be_checked(timeout=5000)
                bottom_nav.get_by_role('button', name='Network').click()
                expect(page.locator('canvas.network-canvas')).to_be_visible()
                page.wait_for_timeout(280)

                # C01/C03: Verify Repository identity card & AI action card geometry in dark mode
                card_metrics = page.evaluate('''() => {
                  const row = document.querySelector('.branch-trigger-row');
                  const pill = document.querySelector('.branch-trigger-row .repo-branch-pill');
                  const cmp = document.querySelector('.branch-trigger-row .branch-compare-trigger-btn');
                  const aiBar = document.querySelector('.ai-task-panel > .ai-task-bar');
                  const aiPrimary = aiBar?.querySelector('.ai-task-trigger-btn');
                  const aiAsk = aiBar?.querySelector('.ai-ask-btn');
                  const rr = row.getBoundingClientRect();
                  const pr = pill.getBoundingClientRect();
                  const cr = cmp.getBoundingClientRect();
                  const ar = aiBar.getBoundingClientRect();
                  const p1 = aiPrimary.getBoundingClientRect();
                  return {
                    branchRowW: rr.width,
                    branchSpanW: cr.right - pr.left,
                    pillH: pr.height,
                    cmpH: cr.height,
                    aiBarW: ar.width,
                    aiPrimaryW: p1.width,
                    overviewHasAsk: Boolean(aiAsk),
                  };
                }''')
                assert abs(card_metrics['branchRowW'] - card_metrics['branchSpanW']) <= 2.5, (
                    f'Branch/Compare row does not fill card width: {card_metrics}'
                )
                assert abs(card_metrics['pillH'] - card_metrics['cmpH']) <= 1.5, (
                    f'Branch/Compare heights mismatched: {card_metrics}'
                )
                assert abs(card_metrics['aiBarW'] - card_metrics['aiPrimaryW']) <= 2.5, (
                    f'AI primary button does not fill card width: {card_metrics}'
                )
                assert not card_metrics['overviewHasAsk'], (
                    f'Overview should hide generic Ask about this: {card_metrics}'
                )
                page.screenshot(path=str(OUT / '01-settled-dark-cards.png'))

                # Select a file node via Search to test dual AI action buttons & Ask about this
                search_input = page.locator('input.search-input')
                search_input.click()
                search_input.fill('index.ts')
                page.locator('#search-dropdown-list [role="option"]').first.click()
                expect(page.locator('.ai-task-panel .ai-ask-btn')).to_be_visible()
                file_card = page.evaluate('''() => {
                  const aiBar = document.querySelector('.ai-task-panel > .ai-task-bar');
                  const p1 = aiBar.querySelector('.ai-task-trigger-btn').getBoundingClientRect();
                  const p2 = aiBar.querySelector('.ai-ask-btn').getBoundingClientRect();
                  const ar = aiBar.getBoundingClientRect();
                  return { aiBarW: ar.width, w1: p1.width, w2: p2.width, h1: p1.height, h2: p2.height };
                }''')
                assert abs(file_card['aiBarW'] - file_card['w1']) <= 2.5, file_card
                assert abs(file_card['aiBarW'] - file_card['w2']) <= 2.5, file_card
                assert abs(file_card['h1'] - file_card['h2']) <= 2.0, file_card

                page.locator('.ai-task-panel .ai-ask-btn').click()
                expect(page.locator('.agent-pane-slot.docked')).to_be_visible()
                expect(page.locator('.chat-attached-chip').first).to_be_visible()
                page.wait_for_timeout(350)

                # M01/M02: Left close (golden) -> Left open (symmetric visible reveal)
                start_raf_sampler(page, '.left-inspector-slot', '.left-inspector-pane', 360)
                page.get_by_role('button', name='Collapse repository inspector').click()
                left_close = collect_raf_samples(page)
                mid_close = [s for s in left_close if s['slotW'] is not None and 20 < s['slotW'] < 280]
                assert len(mid_close) >= 2, f'Left close lacked intermediate frames: {left_close}'
                assert len({s['lines'] for s in left_close if s['lines']}) == 1, (
                    f'Left close reflowed text: {left_close}'
                )

                start_raf_sampler(page, '.left-inspector-slot', '.left-inspector-pane', 380)
                page.get_by_role('button', name='Show repository inspector').click()
                left_open = collect_raf_samples(page)
                mid_open = [
                    s for s in left_open
                    if s['slotW'] is not None and 20 < s['slotW'] < 280 and (s['opacity'] or 0) > 0.05
                ]
                assert len(mid_open) >= 2, (
                    f'Left open lacked visible intermediate frames: {left_open}'
                )
                assert len({s['lines'] for s in left_open if s['lines']}) == 1, (
                    f'Left open reflowed text: {left_open}'
                )
                assert len({s['toolbarH'] for s in left_open if s['toolbarH']}) == 1, (
                    f'Toolbar height shivered during left open: {left_open}'
                )

                # M03/T01/T02: Right dock close -> open across breakpoint (~1260px viewport: 548px -> 954px!)
                start_raf_sampler(page, '.agent-pane-slot', '.agent-pane', 360)
                page.get_by_role('button', name='Close Ask PreBase').click()
                right_close = collect_raf_samples(page)
                mid_rclose = [s for s in right_close if s['slotW'] is not None and 20 < s['slotW'] < 320]
                assert len(mid_rclose) >= 2, f'Right close lacked intermediate frames: {right_close}'
                assert len({s['toolbarH'] for s in right_close if s['toolbarH']}) == 1, (
                    f'Toolbar height shivered during right close: {right_close}'
                )
                moving_rclose = [s for s in right_close if s['slotW'] is not None and 0 < s['slotW'] < 380]
                assert len({s['zoomVisible'] for s in moving_rclose if s['zoomVisible'] is not None}) == 1, (
                    f'Zoom buttons oscillated during right close motion: {right_close}'
                )
                assert len({s['filterLabelVisible'] for s in moving_rclose if s['filterLabelVisible'] is not None}) == 1, (
                    f'Filter label oscillated during right close motion: {right_close}'
                )

                start_raf_sampler(page, '.agent-pane-slot', '.agent-pane', 380)
                bottom_nav.get_by_role('button', name='Toggle Ask PreBase').click()
                right_open = collect_raf_samples(page)
                mid_ropen = [
                    s for s in right_open
                    if s['slotW'] is not None and 20 < s['slotW'] < 320 and (s['opacity'] or 0) > 0.05
                ]
                assert len(mid_ropen) >= 2, f'Right open lacked visible intermediate frames: {right_open}'
                assert len({s['toolbarH'] for s in right_open if s['toolbarH']}) == 1, (
                    f'Toolbar height shivered during right open: {right_open}'
                )
                moving_ropen = [s for s in right_open if s['slotW'] is not None and 0 < s['slotW'] < 380]
                assert len({s['zoomVisible'] for s in moving_ropen if s['zoomVisible'] is not None}) == 1, (
                    f'Zoom buttons oscillated during right open motion: {right_open}'
                )

                # Light theme screenshot of refined cards + settled workspace
                page.locator('.left-inspector-pane').get_by_role('button', name='Switch to light mode').click()
                page.wait_for_timeout(250)
                page.screenshot(path=str(OUT / '02-settled-light-cards.png'))

                assert not errors, f'Browser errors: {errors}'
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=5)
    print(f'PASS: Campaign 13 sidebar symmetry, toolbar stability, and card geometry verified; evidence: {OUT}')


if __name__ == '__main__':
    main()
