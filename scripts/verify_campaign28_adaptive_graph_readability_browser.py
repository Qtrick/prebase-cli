#!/usr/bin/env python3
"""Campaign28 actual-repository paint geometry, link accounting and exploration checks.

Uses an isolated HEAD archive, never mutates the user's repository, and captures
only bounded graph geometry diagnostics (never bootstrap URLs or source text).
"""
from __future__ import annotations
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import zipfile
from playwright.sync_api import sync_playwright, expect
from product_picker_test_helpers import choose_product_option
from verify_campaign27_historical_relationships_browser import start_server, stop_server, find_free_port
from browser_test_helpers import poll_until

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'test-results' / 'campaign28-browser'
FAILURES = ROOT / 'test-results' / 'failure-artifacts' / 'campaign28'


def overlap(a, b):
    return min(a['x'] + a['width'], b['x'] + b['width']) > max(a['x'], b['x']) + .5 and min(a['y'] + a['height'], b['y'] + b['height']) > max(a['y'], b['y']) + .5


def assert_frame(frame, check_safe_bounds=True):
    ledger = frame['ledger']
    assert ledger['represented'] + ledger['deferred'] + ledger['omitted'] == ledger['eligible'], ledger
    assert ledger['individual'] + ledger['aggregate'] == len(frame['edges']), ledger
    ids = {i for edge in frame['edges'] for i in edge['contributorIds']}
    assert len(ids) == ledger['represented'], (len(ids), ledger)
    for i, card in enumerate(frame['cards']):
        assert all(not overlap(card, other) for other in frame['cards'][i+1:]), card
        assert all(not overlap(card, label) for label in frame['labels'] if card['id'] != label['id']), card
    for i, label in enumerate(frame['labels']):
        assert label.get('fontSize', 0) >= 11, label
        assert all(not overlap(label, other) for other in frame['labels'][i+1:]), label
        if check_safe_bounds and frame['lod'] == 'overview':
            safe = frame['safeBounds']
            assert label['x'] >= safe['x'] - .5 and label['y'] >= safe['y'] - .5, (label, safe)
            assert label['x'] + label['width'] <= safe['x'] + safe['width'] + .5, (label, safe)
            assert label['y'] + label['height'] <= safe['y'] + safe['height'] + .5, (label, safe)


def assert_no_hud_overlap(page):
    overlap_info = page.evaluate('''() => {
        const rects = [];
        for (const sel of ['.network-2d-mode-bar', '.relationship-hud-top-left', '.hud-left-group', '.hud-right-group']) {
            const el = document.querySelector(sel);
            if (!el) continue;
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) rects.push({ sel, left: r.left, top: r.top, right: r.right, bottom: r.bottom });
        }
        const pairs = [];
        for (let i = 0; i < rects.length; i++) {
            for (let j = i + 1; j < rects.length; j++) {
                const a = rects[i], b = rects[j];
                if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) {
                    pairs.push([a.sel, b.sel]);
                }
            }
        }
        return pairs;
    }''')
    assert not overlap_info, f'HUD overlap detected: {overlap_info}'


def capture(page, name, view, check_safe_bounds=True):
    poll_until(page, f'() => window.__prebaseGraphPresentation?.view === {json.dumps(view)}', description=f'{view} completed frame')
    frame = poll_until(
        page,
        f'() => {{ const p = window.__prebaseGraphPresentation; return p?.view === {json.dumps(view)} && p?.transitionPhase !== "animating" ? p : null; }}',
        description=f'{view} settled frame',
    )
    page.evaluate('() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
    assert_no_hud_overlap(page)
    (OUT / f'{name}.json').write_text(json.dumps(frame, indent=2), encoding='utf-8')
    page.screenshot(path=str(OUT / f'{name}.png'))
    assert_frame(frame, check_safe_bounds=check_safe_bounds)
    return frame


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    os.environ['NO_PROXY'] = '127.0.0.1,localhost'
    with tempfile.TemporaryDirectory(prefix='prebase-c28-') as temp:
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
                errors = []
                data_requests = []
                page.on('request', lambda request: data_requests.append(request.url.split('?')[0]) if any(k in request.url for k in ('/api/graph', '/api/snapshot', '/api/network', '/api/architecture', '/api/comparison')) else None)
                page.on('pageerror', lambda error: errors.append(str(error)))
                try:
                    page.goto(url, wait_until='domcontentloaded')
                    page.wait_for_selector('canvas.network-canvas', timeout=20000)
                    page.get_by_role('radio', name=re.compile(r'2D')).click()
                    page.wait_for_selector('canvas[aria-label="Repository 2D area map"]')
                    capture(page, 'after-01-real-area-map-compact-1440', 'areas')
                    requests_before_appearance = len(data_requests)
                    page.get_by_role('button', name='Detailed', exact=True).click()
                    overview = capture(page, 'after-02-real-area-map-detailed-1440', 'areas')
                    assert len(data_requests) == requests_before_appearance, f'Appearance fetched authoritative data: {data_requests[requests_before_appearance:]}'
                    assert overview['lod'] == 'detail'
                    assert len(overview['cards']) > 160, f"Detailed all-areas overview must render all eligible file marks, got {len(overview['cards'])}"
                    page.locator('input.search-input').fill('frontend/src/graphs')
                    page.locator('[role="option"], .search-result-item').first.click()
                    area = poll_until(page, '''() => window.__prebaseNormal2DOverviewDebug?.getAreas()?.find(a => a.areaId === 'frontend/src/graphs') || null''', description='real graph area in debug')
                    assert area, 'Real graph area missing'
                    box = page.locator('canvas[aria-label="Repository 2D area map"]').bounding_box()
                    page.mouse.click(box['x'] + area['screenX'], box['y'] + area['screenY'])
                    poll_until(page, '''() => window.__prebaseNormal2DOverviewDebug?.getFocusedAreaId() === 'frontend/src/graphs' ''', description='actual area drill')
                    capture(page, 'after-04-real-graphs-area-detailed-1440', 'areas')
                    canvas = page.locator('canvas[aria-label="Repository 2D area map"]')
                    box = canvas.bounding_box()
                    page.mouse.move(box['x'] + box['width']/2, box['y'] + box['height']/2)
                    for _ in range(12):
                        if page.evaluate('window.__prebaseGraphPresentation.lod') == 'detail':
                            break
                        page.mouse.wheel(0, -240)
                        page.evaluate('() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
                    detail = capture(page, 'after-03-real-graphs-area-zoom-detail', 'areas')
                    assert detail['lod'] == 'detail' and len(detail['cards']) >= 60, 'Zoom must keep all Detailed cards'
                    page.get_by_text(re.compile(r'^All files \(\d+\)$')).click()
                    page.get_by_label('Find area file', exact=True).fill('RelationshipCanvas.tsx')
                    expect(page.get_by_role('button', name='frontend/src/graphs/relationship/RelationshipCanvas.tsx', exact=True)).to_be_visible()
                    page.get_by_role('radiogroup', name='2D graph view').get_by_role('radio', name='Relationships', exact=True).click()
                    page.get_by_role('radio', name='2 Hops', exact=True).click()
                    expect(page.get_by_role('radio', name='2 Hops', exact=True)).to_have_attribute('aria-checked', 'true')
                    page.get_by_role('radio', name='Compact', exact=True).click()
                    page.get_by_role('button', name='Fit 2D Relationship View', exact=True).click()
                    page.evaluate('''() => new Promise(resolve => { let prior = '', stable = 0; const check = () => { const key = JSON.stringify(window.__prebaseGraphPresentation?.viewport); stable = key === prior ? stable + 1 : 0; prior = key; if (stable >= 8) resolve(); else requestAnimationFrame(check); }; requestAnimationFrame(check); })''')
                    auto = capture(page, 'after-08-real-graphs-2hop-auto-1440', 'relationships')
                    assert auto['ledger']['eligible'] > 50, auto['ledger']
                    assert auto['ledger']['aggregate'] > 0, 'Dense Compact Auto must group real links'
                    page.get_by_role('button', name='Files & connections', exact=True).click()
                    page.get_by_label('Find relationship file', exact=True).fill('relationship/RelationshipCanvas.tsx')
                    camera = page.evaluate('window.__prebaseGraphPresentation.viewport')
                    page.locator('.graph-disclosure-list').get_by_role('button', name='frontend/src/graphs/relationship/RelationshipCanvas.tsx', exact=True).click()
                    selected = capture(page, 'after-09-real-selected-relationship-canvas', 'relationships', check_safe_bounds=False)
                    assert abs(selected['viewport']['k'] - camera['k']) < 1e-6 and abs(selected['viewport']['x'] - camera['x']) < 1, (selected['viewport'], camera)
                    page.get_by_role('tab', name=re.compile(r'^Connections')).click()
                    expect(page.locator('.graph-disclosure-list button').filter(has_text='→').first).to_be_visible()
                    page.get_by_label('Find relationship file', exact=True).fill('')
                    page.get_by_role('button', name='Files & connections', exact=True).click()
                    links = page.get_by_label('Link visibility', exact=True)
                    requests_before_links = len(data_requests)
                    choose_product_option(page, links, 'all')
                    all_links = capture(page, 'after-10-real-graphs-2hop-all-1440', 'relationships', check_safe_bounds=False)
                    assert all_links['ledger']['eligible'] == auto['ledger']['eligible']
                    assert all_links['ledger']['individual'] > auto['ledger']['individual']
                    assert auto['ledger']['individual'] <= all_links['ledger']['individual'] * .3
                    choose_product_option(page, links, 'focused')
                    capture(page, 'after-10-real-graphs-2hop-focused-1440', 'relationships')
                    choose_product_option(page, links, 'auto')
                    page.evaluate('() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
                    assert len(data_requests) == requests_before_links, 'Link projection fetched authoritative data'
                    idle_start = page.evaluate('window.__prebaseGraphPresentation.frameGeneration')
                    page.evaluate('''() => new Promise(resolve => {let frames=0; const tick=()=>{if(++frames>=30)resolve();else requestAnimationFrame(tick)};requestAnimationFrame(tick)})''')
                    assert page.evaluate('window.__prebaseGraphPresentation.frameGeneration') == idle_start, 'Idle graph kept painting'
                    # Scene 05: sparse historical file (textFitting.ts) in Relationships 1 Hop
                    page.get_by_role('radio', name='1 Hop', exact=True).click()
                    page.locator('input.search-input').fill('frontend/src/utils/textFitting.ts')
                    page.locator('[role="option"], .search-result-item').first.click()
                    sparse = capture(page, 'after-05-real-sparse-file-detailed-1440', 'relationships')
                    assert sparse['ledger']['eligible'] > 0 and sparse['ledger']['omitted'] == 0, sparse['ledger']
                    # Scene 06 & 07: small docs area and prebase-parser 1 Hop All Detailed
                    page.get_by_role('radiogroup', name='2D graph view').get_by_role('radio', name='Area map', exact=True).click()
                    page.get_by_role('button', name='All areas', exact=True).click()
                    docs_area = poll_until(page, '''() => window.__prebaseNormal2DOverviewDebug?.getAreas()?.find(a => a.areaId === 'docs')''', description='docs area in overview')
                    box = page.locator('canvas[aria-label="Repository 2D area map"]').bounding_box()
                    page.mouse.click(box['x'] + docs_area['screenX'], box['y'] + docs_area['screenY'])
                    poll_until(page, '''() => window.__prebaseNormal2DOverviewDebug?.getFocusedAreaId() === 'docs' ''', description='docs area drill')
                    page.get_by_role('radiogroup', name='2D graph view').get_by_role('radio', name='Relationships', exact=True).click()
                    capture(page, 'after-06-real-docs-area-detailed-1440', 'relationships')
                    # Scene 07: prebase-parser 1 Hop All Detailed
                    page.locator('input.search-input').fill('crates/prebase-parser')
                    page.locator('[role="option"], .search-result-item').first.click()
                    page.get_by_role('radio', name='1 Hop', exact=True).click()
                    page.get_by_role('button', name='Fit 2D Relationship View', exact=True).click()
                    capture(page, 'after-07-real-parser-1hop-detailed-1440', 'relationships')
                    for width, height in [(1080, 760), (1280, 800)]:
                        page.set_viewport_size({'width': width, 'height': height})
                        poll_until(page, f'() => document.querySelector("canvas.relationship-canvas").getBoundingClientRect().width < {width}', description='canvas resize')
                        page.get_by_role('button', name='Fit 2D Relationship View', exact=True).click()
                        capture(page, f'after-12-real-graphs-narrow-{width}', 'relationships')
                    page.locator('.theme-toggle-btn').click()
                    expect(page.locator('html')).to_have_attribute('data-theme', 'light')
                    capture(page, 'after-12-real-graphs-light-1280', 'relationships')
                    assert not errors, errors
                except Exception:
                    FAILURES.mkdir(parents=True, exist_ok=True)
                    page.screenshot(path=str(FAILURES / 'failure.png'))
                    diagnostic = page.evaluate('window.__prebaseGraphPresentation || null')
                    (FAILURES / 'failure.json').write_text(json.dumps(diagnostic, indent=2), encoding='utf-8')
                    raise
                finally:
                    browser.close()
        finally:
            stop_server(proc)
    print('CAMPAIGN28 PAINT AND COVERAGE CHECKS PASSED')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
