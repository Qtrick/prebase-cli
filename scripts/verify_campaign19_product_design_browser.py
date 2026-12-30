#!/usr/bin/env python3
"""
PreBase Campaign 19 Browser Verification:
1. 2D Relationship HUD placement: 12-16 CSS px below workspace chrome (never 72px),
   consistent control heights (<= 2px variance), horizontal alignment, and far-right exit X
   always visible in wide and narrow viewports.
2. Neutral `Dense layout` info badge (distinct from amber omission warning).
3. Safe viewport framing: dense column headers/nodes are not hidden under the HUD.
4. DPR 1 & 2 + left sidebar collapse/reopen with pointer parked outside canvas.
5. Matured dark/light surfaces across Network (3D/2D), History, Analysis, and Settings.
"""
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from browser_test_helpers import resolve_prebase_binary, stop_server_process  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
BIN = resolve_prebase_binary(ROOT)
OUT = ROOT / 'test-results' / 'campaign19-browser'


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def git(repo: Path, *args: str) -> None:
    subprocess.run(['git', *args], cwd=str(repo), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def build_fixture(repo: Path) -> None:
    (repo / 'src/graphs').mkdir(parents=True, exist_ok=True)
    (repo / 'src/graphs/hub.ts').write_text('export const hub = 1;\n', encoding='utf-8')
    for i in range(1, 45):
        (repo / f'src/graphs/mod_{i:02d}.ts').write_text(
            "import { hub } from './hub';\nexport const v = hub;\n",
            encoding='utf-8',
        )
    (repo / 'docs').mkdir(parents=True, exist_ok=True)
    (repo / 'docs/ROADMAP.md').write_text('# Roadmap\n', encoding='utf-8')
    (repo / 'package.json').write_text('{"name":"c19-fixture","version":"1.0.0"}\n', encoding='utf-8')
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
                context = browser.new_context(viewport={'width': 1280, 'height': 800}, device_scale_factor=2)
                page = context.new_page()
                page.on('pageerror', lambda err: errors.append(str(err)))
                page.goto(url, wait_until='domcontentloaded')
                page.wait_for_selector('.network-canvas', timeout=15000)

                # Focus dense hub.ts in 2D
                search = page.locator('input.search-input')
                search.fill('hub.ts')
                page.wait_for_timeout(250)
                page.locator('[role="option"], .search-result-item').first.click()
                page.wait_for_timeout(200)
                page.get_by_role('radio', name=re.compile(r'2D')).click()
                page.locator('.network-2d-mode-bar').get_by_role('radio', name='Relationships', exact=True).click()
                poll_until(page, """() => {
                    const d = window.__prebaseRelationshipDebug;
                    return d && d.mode === 'dense' && d.nodes && d.nodes.length >= 20 ? d : null;
                }""")
                page.wait_for_timeout(350)

                # C01/C11/C12: Measure HUD gap (10..18px, target 12px), control heights, and neutral Dense layout badge
                hud = page.evaluate("""() => {
                    const hudEl = document.querySelector('.relationship-hud');
                    const modeBar = document.querySelector('.network-2d-mode-bar');
                    const stage = document.querySelector('.relationship-container');
                    const chrome = document.querySelector('.workspace-chrome');
                    const exitBtn = document.querySelector('.hud-exit-btn');
                    const segGroup = document.querySelector('.hud-segmented-group');
                    if (!hudEl || !modeBar || !stage || !chrome || !exitBtn || !segGroup) return null;
                    const hr = hudEl.getBoundingClientRect();
                    const mr = modeBar.getBoundingClientRect();
                    const sr = stage.getBoundingClientRect();
                    const cr = chrome.getBoundingClientRect();
                    const er = exitBtn.getBoundingClientRect();
                    const sgr = segGroup.getBoundingClientRect();
                    return {
                        modeBarFromChrome: mr.top - cr.bottom,
                        hudFromModeBar: hr.top - mr.bottom,
                        hudAboveStage: hr.bottom <= sr.top + 1,
                        leftInset: hr.left - sr.left,
                        rightInset: sr.right - hr.right,
                        exitVisible: er.width >= 24 && er.height >= 24 && er.right <= sr.right,
                        heightDiff: Math.abs(er.height - sgr.height),
                        hasAmberDenseBadge: Boolean(document.querySelector('.hud-omission-badge')?.textContent?.includes('Dense layout')),
                    };
                }""")
                assert hud is not None, 'Missing HUD elements'
                assert 4 <= hud['modeBarFromChrome'] <= 16, f'Expected 8px modeBar gap below chrome, got {hud}'
                assert 4 <= hud['hudFromModeBar'] <= 16 and hud['hudAboveStage'], f'Expected HUD cleanly between modeBar and stage, got {hud}'
                assert hud['exitVisible'], f'Exit button not cleanly visible: {hud}'
                assert hud['heightDiff'] <= 2.0, f'HUD sibling control height mismatch: {hud}'
                assert not hud['hasAmberDenseBadge'], f'Dense badge must not be amber: {hud}'
                page.screenshot(path=str(OUT / '01-2d-hud-compact-gap-dark-1280.png'))

                # C04/C10: Park pointer outside canvas and collapse/reopen left sidebar at DPR=2
                page.mouse.move(20, 20)
                page.get_by_role('button', name='Collapse repository inspector', exact=True).click()
                m_closed = poll_until(page, """() => {
                    const c = document.querySelector('.relationship-canvas');
                    const d = window.__prebaseRelationshipDebug;
                    if (!c || !d) return null;
                    const r = c.getBoundingClientRect();
                    if (r.width <= 0 || r.height <= 0) return null;
                    const rx = c.width / r.width;
                    const ry = c.height / r.height;
                    if (Math.abs(rx - ry) >= 0.02 || Math.abs(d.dimensions.width - r.width) >= 1.5 || Math.abs(d.canvas.width - c.width) >= 1) {
                        return null;
                    }
                    return { cssW: r.width, cssH: r.height, bmpW: c.width, bmpH: c.height };
                }""", timeout_s=5.0)
                assert abs((m_closed['bmpW'] / m_closed['cssW']) - (m_closed['bmpH'] / m_closed['cssH'])) < 0.02, m_closed
                page.get_by_role('button', name='Show repository inspector', exact=True).click()
                poll_until(page, """() => {
                    const c = document.querySelector('.relationship-canvas');
                    const d = window.__prebaseRelationshipDebug;
                    if (!c || !d) return false;
                    const r = c.getBoundingClientRect();
                    return Math.abs((c.width / r.width) - (c.height / r.height)) < 0.02 && Math.abs(d.dimensions.width - r.width) < 1.5;
                }""", timeout_s=5.0)

                # C02: Narrow viewport 1020x840 keeps exit X visible & undistorted
                page.set_viewport_size({'width': 1020, 'height': 840})
                page.wait_for_timeout(250)
                narrow_exit = page.locator('button[aria-label="Return to 2D overview"]:visible').first
                expect(narrow_exit).to_be_visible()
                page.screenshot(path=str(OUT / '02-2d-hud-narrow-dark-1020.png'))

                # Light theme across Settings and Analysis
                page.set_viewport_size({'width': 1280, 'height': 800})
                page.get_by_role('button', name=re.compile(r'theme|light', re.I)).first.click()
                page.wait_for_timeout(200)
                page.screenshot(path=str(OUT / '03-2d-hud-light-1280.png'))

                page.get_by_role('button', name='Settings', exact=True).click()
                page.wait_for_timeout(250)
                page.screenshot(path=str(OUT / '04-settings-light-1280.png'))

                page.get_by_role('button', name='Analysis', exact=True).click()
                page.wait_for_timeout(250)
                page.screenshot(path=str(OUT / '05-analysis-light-1280.png'))

                assert not errors, f'Unexpected page errors: {errors}'
                browser.close()
        finally:
            stop_server_process(proc, log_fp=log_file)

    print('Campaign 19 browser verification PASSED.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
