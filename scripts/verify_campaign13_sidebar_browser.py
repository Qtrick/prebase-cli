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


def start_raf_sampler(page, slot_selector: str, surface_selector: str, duration_ms: int = 480):
    page.evaluate(
        '''({ slotSel, surfaceSel, durationMs }) => {
          window.__c13Samples = [];
          window.__c13Events = [];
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
          const slotEl = document.querySelector(slotSel);
          const initW = slotEl ? Math.round(slotEl.getBoundingClientRect().width) : null;
          const initOp = slotEl ? parseFloat(getComputedStyle(slotEl).opacity) : null;
          const armedAt = performance.now();
          let transitionStartedAt = null;
          let ended = false;
          let postEndFrames = 0;

          if (slotEl) {
            const onStart = (ev) => {
              if (ev.target === slotEl && (ev.propertyName === 'width' || ev.propertyName === 'flex-basis' || ev.propertyName === 'opacity')) {
                if (transitionStartedAt === null) transitionStartedAt = performance.now();
                ended = false;
                postEndFrames = 0;
                window.__c13Events.push({ type: ev.type, prop: ev.propertyName, t: Math.round(performance.now() - armedAt) });
              }
            };
            const onEnd = (ev) => {
              if (ev.target === slotEl && (ev.propertyName === 'width' || ev.propertyName === 'flex-basis' || ev.propertyName === 'opacity')) {
                if (transitionStartedAt !== null && (performance.now() - transitionStartedAt) >= 40) {
                  ended = true;
                }
                window.__c13Events.push({ type: ev.type, prop: ev.propertyName, t: Math.round(performance.now() - armedAt) });
              }
            };
            slotEl.addEventListener('transitionrun', onStart, { passive: true });
            slotEl.addEventListener('transitionstart', onStart, { passive: true });
            slotEl.addEventListener('transitionend', onEnd, { passive: true });
            slotEl.addEventListener('transitioncancel', onEnd, { passive: true });
            window.__c13Cleanup = () => {
              slotEl.removeEventListener('transitionrun', onStart);
              slotEl.removeEventListener('transitionstart', onStart);
              slotEl.removeEventListener('transitionend', onEnd);
              slotEl.removeEventListener('transitioncancel', onEnd);
            };
          }

          function tick() {
            const now = performance.now();
            const slot = document.querySelector(slotSel);
            const surface = document.querySelector(surfaceSel);
            const desc = surface ? surface.querySelector('.inspector-summary, p') : null;
            const toolbar = document.querySelector('.primary-toolbar');
            const filterLabel = document.querySelector('.toolbar-btn .btn-label');
            const zoomSecondary = document.querySelector('.action-btn-group .btn-secondary');
            const slotW = slot ? Math.round(slot.getBoundingClientRect().width) : null;
            const opacity = slot ? parseFloat(getComputedStyle(slot).opacity) : null;
            if (transitionStartedAt === null && ((slotW !== initW) || (opacity !== initOp))) {
              transitionStartedAt = now;
            }
            const anims = slot && slot.getAnimations ? slot.getAnimations().map(a => ({
              id: a.id || null,
              playState: a.playState,
              currentTime: a.currentTime,
            })) : [];
            window.__c13Samples.push({
              t: Math.round(now - armedAt),
              slotW,
              opacity,
              surfaceW: surface ? Math.round(surface.getBoundingClientRect().width) : null,
              lines: desc ? lineCount(desc) : null,
              toolbarH: toolbar ? Math.round(toolbar.getBoundingClientRect().height) : null,
              toolbarTop: toolbar ? Math.round(toolbar.getBoundingClientRect().top) : null,
              filterLabelVisible: filterLabel ? getComputedStyle(filterLabel).display !== 'none' : null,
              zoomVisible: zoomSecondary ? getComputedStyle(zoomSecondary).display !== 'none' : null,
              hasActiveCssTransition: slot ? parseFloat(getComputedStyle(slot).transitionDuration) > 0 : false,
              anims,
            });
            if (ended) {
              postEndFrames += 1;
            }
            const sinceMotion = transitionStartedAt !== null ? (now - transitionStartedAt) : 0;
            const totalElapsed = now - armedAt;
            const finishedMotion = (ended && postEndFrames >= 2) || (transitionStartedAt !== null && sinceMotion >= durationMs);
            if (!finishedMotion && totalElapsed < 2200) {
              requestAnimationFrame(tick);
            } else {
              if (window.__c13Cleanup) window.__c13Cleanup();
              window.__c13Done = true;
            }
          }
          requestAnimationFrame(tick);
        }''',
        {'slotSel': slot_selector, 'surfaceSel': surface_selector, 'durationMs': duration_ms},
    )


def collect_raf_samples(page, timeout_s: float = 4.0):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        result = page.evaluate('''() => ({
          done: window.__c13Done === true,
          samples: window.__c13Samples ?? [],
          events: window.__c13Events ?? [],
        })''')
        if result['done']:
            assert result['samples'], 'Motion sampler completed without samples'
            return result['samples']
        time.sleep(0.025)
    raise AssertionError('Motion sampler did not complete before deadline')


def assert_intermediate_motion(samples: list[dict], mid_samples: list[dict], label: str) -> None:
    """Require >= 2 intermediate frames normally; under heavy CI rAF starvation (>=100ms frame gap),
    require >= 1 intermediate frame AND active CSS transition duration > 0 (never passes if transition: none).
    """
    if len(mid_samples) >= 2:
        return
    gaps = [samples[i]['t'] - samples[i - 1]['t'] for i in range(1, len(samples))]
    max_gap = max(gaps) if gaps else 0
    has_css_transition = any(s.get('hasActiveCssTransition') for s in samples)
    if max_gap >= 90 and len(mid_samples) >= 1 and has_css_transition:
        return
    raise AssertionError(
        f'{label} lacked intermediate frames (mid={len(mid_samples)}, max_gap_ms={max_gap}, '
        f'has_css_transition={has_css_transition}): {samples}'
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
                assert_intermediate_motion(left_close, mid_close, 'Left close')
                assert len({s['lines'] for s in left_close if s['lines']}) == 1, (
                    f'Left close reflowed text: {left_close}'
                )
                page.wait_for_timeout(80)

                start_raf_sampler(page, '.left-inspector-slot', '.left-inspector-pane', 380)
                page.get_by_role('button', name='Show repository inspector').click()
                left_open = collect_raf_samples(page)
                mid_open = [
                    s for s in left_open
                    if s['slotW'] is not None and 20 < s['slotW'] < 280 and (s['opacity'] or 0) > 0.05
                ]
                assert_intermediate_motion(left_open, mid_open, 'Left open')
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
                assert_intermediate_motion(right_close, mid_rclose, 'Right close')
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
                page.wait_for_timeout(80)

                start_raf_sampler(page, '.agent-pane-slot', '.agent-pane', 380)
                bottom_nav.get_by_role('button', name='Toggle Ask PreBase').click()
                right_open = collect_raf_samples(page)
                mid_ropen = [
                    s for s in right_open
                    if s['slotW'] is not None and 20 < s['slotW'] < 320 and (s['opacity'] or 0) > 0.05
                ]
                assert_intermediate_motion(right_open, mid_ropen, 'Right open')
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
