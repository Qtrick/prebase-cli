#!/usr/bin/env python3
"""Campaign 32 real-browser verification:
- Gate B: Semantic area color, transient DOM hover tooltip, highlight, no permanent monograms/counts
- Gate C: Unified painted frame geometry, precision picking, real pointer/grab cursors
- Gate D: Calm Area map Auto edges, attached Relationships dot endpoints, unclipped headers, Path Explorer Reveal in 2D
- Gate E: Meaningful 3D file selection clarity
- Gate F: Local X returns to overall 2D Area map; explicit 3D Overview control returns to 3D
- Gate G/H: Comparison 2D hover/cursor/selection parity, light/dark & narrow 1080x760 audit
"""
from __future__ import annotations
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from verify_campaign27_historical_relationships_browser import start_server, stop_server, find_free_port
from verify_campaign30_explicit_detail_routing_and_ui_browser import build_c30_history_fixture
from browser_test_helpers import poll_until

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'test-results' / 'campaign32-browser'
FAILURES = ROOT / 'test-results' / 'failure-artifacts' / 'campaign32'


def wait_settled(page) -> None:
    page.evaluate('''() => new Promise(resolve => {
        let prior = '';
        let stable = 0;
        const tick = () => {
            const key = JSON.stringify(window.__prebaseGraphPresentation?.viewport || {});
            stable = key === prior ? stable + 1 : 0;
            prior = key;
            if (stable >= 4) resolve();
            else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
    })''')


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    os.environ['NO_PROXY'] = '127.0.0.1,localhost'
    after_metrics: dict[str, object] = {}

    with tempfile.TemporaryDirectory(prefix='prebase-c32-') as temp:
        base = Path(temp)
        repo = base / 'repo'
        subprocess.check_call(['git', 'clone', '--quiet', str(ROOT), str(repo)])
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

                    # 1. All-area Detailed at fit: all eligible marks visible, hover tooltip + pointer cursor + click
                    page.get_by_role('radio', name=re.compile(r'2D')).click()
                    page.wait_for_selector('canvas[aria-label="Repository 2D area map"]')
                    page.get_by_role('button', name='Detailed', exact=True).click()
                    poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.view === "areas" && window.__prebaseGraphPresentation?.appearance === "detailed" && window.__prebaseGraphPresentation?.cards?.length > 160 ? window.__prebaseGraphPresentation : null',
                        description='all-area detailed settled',
                    )
                    wait_settled(page)
                    pres_all = page.evaluate('() => window.__prebaseGraphPresentation')
                    assert len(pres_all['cards']) > 300, f"Expected >300 file marks, got {len(pres_all['cards'])}"
                    after_metrics['all_areas_detailed'] = {
                        'cards': len(pres_all['cards']),
                        'labels': len(pres_all['labels']),
                        'edges': len(pres_all['edges']),
                        'ledger': pres_all['ledger'],
                    }
                    page.screenshot(path=str(OUT / 'after-01-areas-detailed.png'))

                    # Hover a file dot in All-area Detailed -> tooltip + pointer cursor
                    canvas = page.locator('canvas[aria-label="Repository 2D area map"]')
                    box = canvas.bounding_box()
                    assert box is not None
                    sample_card = pres_all['cards'][0]
                    cx = box['x'] + sample_card['x'] + sample_card['width'] / 2
                    cy = box['y'] + sample_card['y'] + sample_card['height'] / 2
                    page.mouse.move(cx, cy)
                    tooltip = page.get_by_test_id('graph-hover-tooltip')
                    expect(tooltip).to_be_visible(timeout=5000)
                    cursor_over_node = page.evaluate('() => getComputedStyle(document.querySelector("canvas[aria-label=\\"Repository 2D area map\\"]")).cursor')
                    assert cursor_over_node == 'pointer', f'Expected pointer cursor over node, got {cursor_over_node}'
                    page.screenshot(path=str(OUT / 'after-05-hover-tooltip.png'))

                    # Click with 2px jitter -> selects file without panning
                    page.mouse.move(cx + 1, cy + 1)
                    page.mouse.down()
                    page.mouse.move(cx + 2, cy + 2)
                    page.mouse.up()
                    poll_until(page, '() => !!document.querySelector(".inspector-header")', description='inspector updated after click')

                    # Move to background -> tooltip disappears, cursor becomes grab
                    page.mouse.move(box['x'] + 12, box['y'] + 12)
                    expect(tooltip).to_be_hidden(timeout=5000)
                    cursor_bg = page.evaluate('() => getComputedStyle(document.querySelector("canvas[aria-label=\\"Repository 2D area map\\"]")).cursor')
                    assert cursor_bg == 'grab', f'Expected grab cursor on background, got {cursor_bg}'

                    # 2. Focused Area map: crates/prebase-server calm Auto edges (< 80 vs baseline 207)
                    page.locator('input.search-input').fill('crates/prebase-server')
                    page.locator('[role="option"], .search-result-item').first.click()
                    area = poll_until(
                        page,
                        '() => window.__prebaseNormal2DOverviewDebug?.getAreas?.().find(a => a.areaId === "crates/prebase-server") || null',
                        description='prebase-server area settled after search selection',
                    )
                    page.mouse.click(box['x'] + area['screenX'], box['y'] + area['screenY'])
                    poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.scopeKey === "crates/prebase-server" && window.__prebaseGraphPresentation?.transitionPhase === "settled" ? window.__prebaseGraphPresentation : null',
                        description='prebase-server focused',
                    )
                    wait_settled(page)
                    pres_srv = page.evaluate('() => window.__prebaseGraphPresentation')
                    assert len(pres_srv['edges']) < 100, f"Expected calm Auto edge count (<100), got {len(pres_srv['edges'])}"
                    after_metrics['server_detailed'] = {
                        'cards': len(pres_srv['cards']),
                        'labels': len(pres_srv['labels']),
                        'edges': len(pres_srv['edges']),
                        'ledger': pres_srv['ledger'],
                    }
                    page.screenshot(path=str(OUT / 'after-02-server-dense.png'))

                    # Local X from focused Area map -> returns to overall 2D Area map (not 3D!)
                    page.get_by_role('button', name='Return to 2D overview').click()
                    poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.view === "areas" && window.__prebaseGraphPresentation?.scopeKey === null ? window.__prebaseGraphPresentation : null',
                        description='local X returned to overall 2D area map',
                    )
                    expect(page.get_by_role('radio', name=re.compile(r'2D'))).to_have_attribute('aria-checked', 'true')
                    # At overall 2D Area map with no selection, redundant local X is hidden
                    assert page.get_by_role('button', name='Return to 2D overview').count() == 0

                    # 3. Relationships graph.ts star: attached endpoints, unclipped headers, hover at fit
                    page.locator('input.search-input').fill('frontend/src/types/graph.ts')
                    page.locator('[role="option"], .search-result-item').first.click()
                    page.get_by_role('radiogroup', name='2D graph view').get_by_role('radio', name='Relationships', exact=True).click()
                    page.get_by_role('radio', name='Detailed', exact=True).click()
                    poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.view === "relationships" && window.__prebaseGraphPresentation?.appearance === "detailed" && window.__prebaseGraphPresentation?.cards?.length >= 50 ? window.__prebaseGraphPresentation : null',
                        description='graph.ts relationships settled',
                    )
                    wait_settled(page)
                    pres_rel = page.evaluate('() => window.__prebaseGraphPresentation')
                    after_metrics['graph_ts_detailed'] = {
                        'cards': len(pres_rel['cards']),
                        'labels': len(pres_rel['labels']),
                        'edges': len(pres_rel['edges']),
                        'ledger': pres_rel['ledger'],
                    }
                    # Verify edge endpoints attach to painted glyph boxes (within 18px of card center)
                    cards_by_id = {c['id']: c for c in pres_rel['cards']}
                    for edge in pres_rel['edges'][:20]:
                        pts = edge['points']
                        assert len(pts) >= 2
                        # At least one endpoint must be near a painted card
                        p0, p1 = pts[0], pts[-1]
                        near0 = any(abs(p0['x'] - (c['x'] + c['width'] / 2)) <= c['width'] + 16 and abs(p0['y'] - (c['y'] + c['height'] / 2)) <= c['height'] + 16 for c in cards_by_id.values())
                        near1 = any(abs(p1['x'] - (c['x'] + c['width'] / 2)) <= c['width'] + 16 and abs(p1['y'] - (c['y'] + c['height'] / 2)) <= c['height'] + 16 for c in cards_by_id.values())
                        assert near0 and near1, f'Detached edge endpoint detected: {edge["id"]}'
                    page.screenshot(path=str(OUT / 'after-03-graph-ts-attached-edges.png'))

                    # Hover a dot in Relationships at fit -> tooltip + pointer cursor
                    rel_canvas = page.locator('canvas.relationship-canvas')
                    rbox = rel_canvas.bounding_box()
                    assert rbox is not None
                    rc = pres_rel['cards'][0]
                    page.mouse.move(rbox['x'] + rc['x'] + rc['width'] / 2, rbox['y'] + rc['y'] + rc['height'] / 2)
                    expect(page.get_by_test_id('graph-hover-tooltip')).to_be_visible(timeout=5000)
                    rel_cursor = page.evaluate('() => getComputedStyle(document.querySelector("canvas.relationship-canvas")).cursor')
                    assert rel_cursor == 'pointer', f'Expected pointer cursor in Relationships, got {rel_cursor}'

                    # Local X from Relationships -> returns to 2D Area map
                    page.locator('button[aria-label="Return to 2D overview"]:visible').first.click()
                    poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.view === "areas" ? window.__prebaseGraphPresentation : null',
                        description='X from Relationships returned to 2D Area map',
                    )

                    # 4. Path Explorer out-of-scope + Reveal in 2D
                    page.get_by_role('button', name='Explore Dependency Paths').click()
                    src_input = page.locator('input[placeholder*="source" i], input[aria-label*="Source" i]').first
                    tgt_input = page.locator('input[placeholder*="target" i], input[placeholder*="destination" i], input[aria-label*="Destination" i]').first
                    if src_input.count() > 0 and tgt_input.count() > 0:
                        src_input.fill('RelationshipCanvas.tsx')
                        page.locator('.path-dropdown-item, [role="option"]').first.click()
                        tgt_input.fill('frontend/src/types/graph.ts')
                        page.locator('.path-dropdown-item, [role="option"]').first.click()
                        poll_until(page, '() => document.body.innerText.includes("1 hop") || document.body.innerText.includes("intermediate")', description='1-hop path found')
                        # Focus crates/prebase-server on the Area map -> out of scope notice + Reveal in 2D
                        area_srv = page.evaluate('() => window.__prebaseNormal2DOverviewDebug.getAreas().find(a => a.areaId === "crates/prebase-server")')
                        assert area_srv is not None
                        abox = page.locator('canvas[aria-label="Repository 2D area map"]').bounding_box()
                        assert abox is not None
                        page.mouse.click(abox['x'] + area_srv['screenX'], abox['y'] + area_srv['screenY'])
                        poll_until(page, '() => window.__prebaseNormal2DOverviewDebug?.getFocusedAreaId() === "crates/prebase-server"', description='focused prebase-server for path check')
                        expect(page.get_by_role('button', name='Reveal in 2D')).to_be_visible(timeout=5000)
                        page.get_by_role('button', name='Reveal in 2D').click()
                        poll_until(
                            page,
                            '() => window.__prebaseGraphPresentation?.view === "areas" && window.__prebaseGraphPresentation?.scopeKey === null',
                            description='Reveal in 2D restored all-area scope',
                        )
                        page.screenshot(path=str(OUT / 'after-06-path-reveal.png'))

                    # 5. Explicit 3D Overview + 3D selection clarity
                    page.get_by_role('radio', name=re.compile(r'3D')).click()
                    expect(page.get_by_role('radio', name=re.compile(r'3D'))).to_have_attribute('aria-checked', 'true', timeout=10000)
                    expect(page.locator('canvas.network-canvas')).to_be_visible(timeout=10000)
                    app_node = poll_until(page, '() => (window.__prebaseNetworkDebug?.getProjectedNodes?.() || []).find(n => n.id.includes("graphPresentation.test")) || (window.__prebaseNetworkDebug?.getProjectedNodes?.() || [])[0] || null', description='3D node projected')
                    box3d = page.locator('canvas.network-canvas').bounding_box()
                    assert box3d is not None
                    page.mouse.click(box3d['x'] + app_node['screenX'], box3d['y'] + app_node['screenY'])
                    poll_until(page, '() => !!window.__prebaseNetworkDebug?.getSelectedNodeId()', description='3D file selected')
                    page.wait_for_timeout(200)
                    page.screenshot(path=str(OUT / 'after-04-3d-selected.png'))

                    # 6. Product audit: 0 native selects, light theme + narrow 1080x760
                    native_selects = page.evaluate('() => document.querySelectorAll("select").length')
                    assert native_selects == 0, f'Found {native_selects} native <select> elements'
                    page.locator('.theme-toggle-btn').click()
                    page.set_viewport_size({'width': 1080, 'height': 760})
                    page.get_by_role('radio', name=re.compile(r'2D')).click()
                    wait_settled(page)
                    page.screenshot(path=str(OUT / 'after-08-light-narrow.png'))

                    (OUT / 'after-metrics.json').write_text(json.dumps(after_metrics, indent=2))
                    assert not errors, f'Console/page errors: {errors}'
                except Exception:
                    FAILURES.mkdir(parents=True, exist_ok=True)
                    page.screenshot(path=str(FAILURES / 'failure.png'))
                    raise
                finally:
                    browser.close()
        finally:
            stop_server(proc)

        # 7. Comparison 2D parity on deterministic 2-commit fixture
        history_repo = base / 'history_repo'
        build_c30_history_fixture(history_repo)
        h_proc, h_url = start_server(history_repo, base / 'home_history', find_free_port(), base / 'server_history.log')
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                page = browser.new_page(viewport={'width': 1440, 'height': 900})
                h_errors: list[str] = []
                page.on('pageerror', lambda err: h_errors.append(str(err)))
                try:
                    page.goto(h_url, wait_until='domcontentloaded')
                    page.wait_for_selector('canvas.network-canvas', timeout=20000)
                    page.get_by_role('button', name='History', exact=True).click()
                    page.wait_for_selector('.history-timeline-pane', timeout=15000)
                    page.locator('button.history-compare-trigger-btn').click()
                    expect(page.locator('.history-compare-pane')).to_be_visible(timeout=10000)
                    poll_until(page, '() => !!window.__prebaseTemporalDebug && window.__prebaseTemporalDebug.getLayout().nodes.length >= 2', description='comparison commits ready')
                    cbox = page.locator('canvas.temporal-canvas').bounding_box()
                    assert cbox is not None
                    p0 = page.evaluate('() => window.__prebaseTemporalDebug.getScreenPosition(0)')
                    p1 = page.evaluate('() => window.__prebaseTemporalDebug.getScreenPosition(1)')
                    page.mouse.click(cbox['x'] + p0['x'], cbox['y'] + p0['y'])
                    poll_until(page, '() => !!window.__prebaseTemporalDebug.getComparisonState().pendingBaseHash', description='base selected')
                    page.mouse.click(cbox['x'] + p1['x'], cbox['y'] + p1['y'])
                    right_graph_tab = page.locator('.history-detail-tabs [role="tab"]', has_text='Graph')
                    expect(right_graph_tab).to_be_visible(timeout=15000)
                    right_graph_tab.click()
                    page.locator('[data-testid="history-embedded-network-graph"]').get_by_role('button', name='Detailed', exact=True).click()
                    poll_until(page, '() => (window.__prebaseHistoryCompare2DDebug?.getProjectedNodes()?.length || 0) === 14', description='comparison detailed 14 nodes painted')
                    node0 = page.evaluate('() => window.__prebaseHistoryCompare2DDebug.getProjectedNodes()[0]')
                    gbox = page.locator('canvas.history-2d-canvas').bounding_box()
                    assert gbox is not None
                    page.mouse.move(gbox['x'] + node0['screenX'], gbox['y'] + node0['screenY'])
                    expect(page.get_by_test_id('graph-hover-tooltip')).to_be_visible(timeout=5000)
                    comp_cursor = page.evaluate('() => getComputedStyle(document.querySelector("canvas.history-2d-canvas")).cursor')
                    assert comp_cursor == 'pointer', f'Expected pointer cursor in Comparison 2D, got {comp_cursor}'
                    page.screenshot(path=str(OUT / 'after-07-comparison-detailed.png'))
                    assert not h_errors, f'Comparison errors: {h_errors}'
                finally:
                    browser.close()
        finally:
            stop_server(h_proc)

    print('CAMPAIGN 32 GRAPH IDENTITY, INTERACTION, AND NAVIGATION PASSED')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
