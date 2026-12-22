#!/usr/bin/env python3
"""Campaign 31 real-browser verification:
- Explicit Compact/Detailed appearance invariant in Relationships across wheel zoom
- Detailed + Links:Auto non-empty prioritized projection
- Atomic Area map Compact <-> Detailed transitions (first-frame safe bounds & settled filmstrip)
- Redesigned bottom Relationships dock (Files/Connections tabs, styled search, dark/light)
"""
from __future__ import annotations
import io
import json
import os
import re
import subprocess
import tempfile
import zipfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from verify_campaign27_historical_relationships_browser import start_server, stop_server, find_free_port
from browser_test_helpers import poll_until

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'test-results' / 'campaign31-browser'
FAILURES = ROOT / 'test-results' / 'failure-artifacts' / 'campaign31'


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    os.environ['NO_PROXY'] = '127.0.0.1,localhost'

    with tempfile.TemporaryDirectory(prefix='prebase-c31-') as temp:
        base = Path(temp)
        repo = base / 'repo'
        repo.mkdir()
        archive = subprocess.check_output(['git', 'archive', '--format=zip', 'HEAD'], cwd=ROOT)
        zipfile.ZipFile(io.BytesIO(archive)).extractall(repo)
        proc, url = start_server(repo, base / 'home', find_free_port(), base / 'server.log')
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                page = browser.new_page(viewport={'width': 1440, 'height': 900})
                errors: list[str] = []
                page.on('pageerror', lambda err: errors.append(str(err)))
                try:
                    page.goto(url, wait_until='domcontentloaded')
                    page.wait_for_selector('canvas.network-canvas', timeout=20000)

                    # 1. Area map Compact -> Detailed atomic transition proof
                    page.get_by_role('radio', name=re.compile(r'2D')).click()
                    page.wait_for_selector('canvas[aria-label="Repository 2D area map"]')
                    poll_until(page, '() => window.__prebaseGraphPresentation?.view === "areas" && window.__prebaseGraphPresentation?.transitionPhase === "settled"', description='area map compact settled')

                    page.get_by_role('button', name='Detailed', exact=True).click()
                    first_detailed = poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.appearance === "detailed" ? window.__prebaseGraphPresentation : null',
                        description='first detailed frame',
                    )
                    safe = first_detailed['safeBounds']
                    assert len(first_detailed['cards']) > 300, f"First Detailed frame must show all eligible marks, got {len(first_detailed['cards'])}"
                    for c in first_detailed['cards']:
                        assert c['x'] >= safe['x'] - 20 and c['x'] + c['width'] <= safe['x'] + safe['width'] + 20, ('First frame card out of safe bounds', c, safe)
                    page.screenshot(path=str(OUT / 'c31-areas-transition-first-frame.png'))

                    settled_detailed = poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.appearance === "detailed" && window.__prebaseGraphPresentation?.transitionPhase === "settled" ? window.__prebaseGraphPresentation : null',
                        description='detailed settled',
                    )
                    assert len(settled_detailed['cards']) > 300
                    page.screenshot(path=str(OUT / 'c31-areas-transition-settled.png'))

                    # Rapid toggle stress (Compact <-> Detailed x10)
                    for _ in range(5):
                        page.get_by_role('button', name='Compact', exact=True).click()
                        page.get_by_role('button', name='Detailed', exact=True).click()
                    final_detailed = poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.appearance === "detailed" && window.__prebaseGraphPresentation?.transitionPhase === "settled" ? window.__prebaseGraphPresentation : null',
                        description='rapid toggle settled',
                    )
                    assert len(final_detailed['cards']) > 300

                    # 2. Relationships explicit Detailed invariant across wheel zoom
                    page.locator('input.search-input').fill('frontend/src/graphs')
                    page.locator('[role="option"], .search-result-item').first.click()
                    page.get_by_role('radiogroup', name='2D graph view').get_by_role('radio', name='Relationships', exact=True).click()
                    rel_detailed = poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.view === "relationships" && window.__prebaseGraphPresentation?.appearance === "detailed" ? window.__prebaseGraphPresentation : null',
                        description='relationships detailed ready',
                    )
                    assert rel_detailed['ledger']['individual'] > 0, f"Detailed+Auto must show real links, got {rel_detailed['ledger']}"
                    assert rel_detailed['ledger']['aggregate'] == 0, 'Detailed must never group into aggregate links'
                    initial_card_ids = {c['id'] for c in rel_detailed['cards']}
                    assert len(initial_card_ids) >= 50, len(initial_card_ids)

                    # Wheel zoom out & in across former 1.0/1.12 thresholds: IDs must remain literal files!
                    rel_canvas = page.locator('canvas.relationship-canvas')
                    rbox = rel_canvas.bounding_box()
                    assert rbox is not None
                    page.mouse.move(rbox['x'] + rbox['width'] / 2, rbox['y'] + rbox['height'] / 2)
                    for delta in [240, 240, -240, -240, -240]:
                        page.mouse.wheel(0, delta)
                        page.evaluate('() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
                        cur = page.evaluate('() => window.__prebaseGraphPresentation')
                        assert cur['appearance'] == 'detailed'
                        assert {c['id'] for c in cur['cards']} == initial_card_ids, 'Zoom silently changed Relationships node set!'

                    # Switch to Compact: must group and stay grouped on wheel zoom
                    page.get_by_role('radio', name='Compact', exact=True).click()
                    rel_compact = poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.appearance === "compact" ? window.__prebaseGraphPresentation : null',
                        description='relationships compact ready',
                    )
                    compact_ids = {c['id'] for c in rel_compact['cards']}
                    assert len(compact_ids) < len(initial_card_ids), 'Compact must group dense files'
                    page.mouse.wheel(0, -240)
                    page.evaluate('() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
                    after_zoom_compact = page.evaluate('() => window.__prebaseGraphPresentation')
                    assert {c['id'] for c in after_zoom_compact['cards']} == compact_ids, 'Zoom silently expanded Compact groups!'

                    # 3. Redesigned Bottom Dock (Files & Connections tabs, search, dark & light)
                    dock_btn = page.get_by_role('button', name='Files & connections', exact=True)
                    dock_btn.click()
                    expect(page.locator('#relationship-dock-panel')).to_be_visible()
                    search_box = page.get_by_label('Find relationship file', exact=True)
                    s_rect = search_box.bounding_box()
                    assert s_rect is not None and s_rect['height'] >= 28, f'Dock search input too small: {s_rect}'
                    search_box.fill('RelationshipCanvas.tsx')
                    expect(page.locator('.graph-dock-row').first).to_be_visible()
                    page.get_by_role('tab', name=re.compile(r'^Connections')).click()
                    expect(page.locator('.graph-dock-edge-row').first).to_be_visible()
                    page.screenshot(path=str(OUT / 'c31-dock-expanded-dark.png'))

                    page.locator('.theme-toggle-btn').click()
                    expect(page.locator('html')).to_have_attribute('data-theme', 'light')
                    page.wait_for_timeout(200)
                    page.screenshot(path=str(OUT / 'c31-dock-expanded-light.png'))

                    assert not errors, f'Page errors: {errors}'
                except Exception:
                    FAILURES.mkdir(parents=True, exist_ok=True)
                    page.screenshot(path=str(FAILURES / 'failure.png'))
                    raise
                finally:
                    browser.close()
        finally:
            stop_server(proc)
    print('CAMPAIGN 31 EXPLICIT APPEARANCE, MOTION, AND DOCK CHECKS PASSED')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
