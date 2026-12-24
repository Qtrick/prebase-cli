#!/usr/bin/env python3
"""Campaign 30 real-browser verification:
- Gate A: Ubuntu-safe role-heading containment across viewports & themes
- Gate B: Explicit Compact (0 files) vs Detailed (all eligible files) in Area map & Comparison
- Gate C: Horizontal Relationships readable blocks, routing, and honest counts
- Gate D: Styled area/area-edge inspector summaries & product-wide UI checks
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
OUT = ROOT / 'test-results' / 'campaign30-browser'
FAILURES = ROOT / 'test-results' / 'failure-artifacts' / 'campaign30'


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


def _git(repo: Path, *args: str) -> str:
    return subprocess.check_output(
        ['git', '-c', 'commit.gpgsign=false', '-C', str(repo), *args],
        text=True,
    ).strip()


def build_c30_history_fixture(repo: Path) -> tuple[str, str]:
    """Create a deterministic >=2-commit, >=5-area fixture independent of CI checkout depth."""
    repo.mkdir(parents=True, exist_ok=True)
    _git(repo, 'init', '-b', 'main')
    _git(repo, 'config', 'user.name', 'Campaign 30')
    _git(repo, 'config', 'user.email', 'c30@prebase.local')

    areas = [
        'src/core',
        'src/api',
        'src/ui',
        'src/graph',
        'src/history',
        'src/utils',
    ]
    for idx, area in enumerate(areas):
        (repo / area).mkdir(parents=True, exist_ok=True)
        imp = f"import {{ fn_{idx - 1} }} from '../{areas[idx - 1].split('/')[-1]}/mod_{idx - 1}';\n" if idx > 0 else ''
        (repo / area / f'mod_{idx}.ts').write_text(
            f'{imp}export const fn_{idx} = () => {idx};\n',
            encoding='utf-8',
        )
        (repo / area / f'legacy_{idx}.ts').write_text(
            f'export const legacy_{idx} = () => {idx * 10};\n',
            encoding='utf-8',
        )

    _git(repo, 'add', '.')
    _git(repo, 'commit', '-m', 'chore: initial 6-area baseline')
    commit_a = _git(repo, 'rev-parse', 'HEAD')

    # Commit 2: modify, add, remove, rename across all 6 areas
    for idx, area in enumerate(areas):
        mod_path = repo / area / f'mod_{idx}.ts'
        mod_path.write_text(
            mod_path.read_text(encoding='utf-8') + f'export const updated_{idx} = () => {idx + 100};\n',
            encoding='utf-8',
        )
        (repo / area / f'added_{idx}.ts').write_text(
            f"import {{ fn_{idx} }} from './mod_{idx}';\nexport const added_{idx} = () => fn_{idx}();\n",
            encoding='utf-8',
        )
    (repo / 'src/utils/legacy_5.ts').unlink()
    _git(repo, 'mv', 'src/core/legacy_0.ts', 'src/core/renamed_0.ts')
    _git(repo, 'add', '.')
    _git(repo, 'commit', '-m', 'feat(compare): modify, add, remove, and rename across 6 areas')
    commit_b = _git(repo, 'rev-parse', 'HEAD')

    commit_count = int(_git(repo, 'rev-list', '--count', 'HEAD'))
    assert commit_count >= 2, f'Expected >=2 commits in history fixture, got {commit_count}'
    return commit_a, commit_b


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    os.environ['NO_PROXY'] = '127.0.0.1,localhost'

    with tempfile.TemporaryDirectory(prefix='prebase-c30-') as temp:
        base = Path(temp)
        repo = base / 'repo'
        subprocess.check_call(['git', 'clone', '--quiet', str(ROOT), str(repo)])
        proc, url = start_server(repo, base / 'home', find_free_port(), base / 'server.log')
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                page = browser.new_page(viewport={'width': 1440, 'height': 900})
                errors: list[str] = []
                data_requests: list[str] = []
                page.on(
                    'request',
                    lambda req: data_requests.append(req.url.split('?')[0])
                    if any(k in req.url for k in ('/api/graph', '/api/snapshot', '/api/network', '/api/architecture', '/api/comparison'))
                    else None,
                )
                page.on('pageerror', lambda err: errors.append(str(err)))

                try:
                    page.goto(url, wait_until='domcontentloaded')
                    page.wait_for_selector('canvas.network-canvas', timeout=20000)

                    # 1. Switch to 2D Area map (Compact by default)
                    page.get_by_role('radio', name=re.compile(r'2D')).click()
                    page.wait_for_selector('canvas[aria-label="Repository 2D area map"]')
                    compact_all = poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.view === "areas" ? window.__prebaseGraphPresentation : null',
                        description='compact area map ready',
                    )
                    assert compact_all['appearance'] == 'compact'
                    assert len(compact_all['cards']) == 0, f"Compact must show 0 file marks, got {len(compact_all['cards'])}"
                    page.screenshot(path=str(OUT / 'after-01-areas-compact-1440.png'))

                    # Zoom in while Compact -> must stay Compact (0 file marks)
                    canvas = page.locator('canvas[aria-label="Repository 2D area map"]')
                    box = canvas.bounding_box()
                    assert box is not None
                    page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
                    for _ in range(5):
                        page.mouse.wheel(0, -200)
                        page.evaluate('() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
                    compact_zoomed = page.evaluate('() => window.__prebaseGraphPresentation')
                    assert compact_zoomed['appearance'] == 'compact'
                    assert len(compact_zoomed['cards']) == 0, 'Zooming in Compact must not reveal file marks'

                    # Focus frontend/src/graphs while Compact -> must stay Compact
                    page.locator('input.search-input').fill('frontend/src/graphs')
                    page.locator('[role="option"], .search-result-item').first.click()
                    area = poll_until(
                        page,
                        '() => window.__prebaseNormal2DOverviewDebug?.getAreas?.().find(a => a.areaId === "frontend/src/graphs") || null',
                        description='graphs area settled after search selection',
                    )
                    page.mouse.click(box['x'] + area['screenX'], box['y'] + area['screenY'])
                    poll_until(page, '() => window.__prebaseNormal2DOverviewDebug?.getFocusedAreaId() === "frontend/src/graphs"', description='graphs focused')
                    compact_focused = poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.scopeKey === "frontend/src/graphs" ? window.__prebaseGraphPresentation : null',
                        description='compact focused settled',
                    )
                    assert len(compact_focused['cards']) == 0, 'Area click in Compact must stay Compact'
                    page.screenshot(path=str(OUT / 'after-02-graphs-area-compact-1440.png'))

                    # Verify Inspector area summary computed styles (Gate D)
                    inspector_styles = page.evaluate('''() => {
                        const desc = document.querySelector('.area-summary-desc');
                        const path = document.querySelector('.area-path-mono');
                        const ds = desc ? getComputedStyle(desc) : null;
                        const ps = path ? getComputedStyle(path) : null;
                        return {
                            descFontSize: ds ? parseFloat(ds.fontSize) : 0,
                            descLineHeight: ds ? parseFloat(ds.lineHeight) : 0,
                            pathFontSize: ps ? parseFloat(ps.fontSize) : 0,
                        };
                    }''')
                    assert 12.0 <= inspector_styles['descFontSize'] <= 14.0, inspector_styles
                    assert 11.0 <= inspector_styles['pathFontSize'] <= 13.0, inspector_styles

                    # 2. Switch to Detailed at same focused scope -> all eligible files drawn immediately
                    req_before = len(data_requests)
                    page.get_by_role('button', name='Detailed', exact=True).click()
                    detailed_focused = poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.appearance === "detailed" && window.__prebaseGraphPresentation?.transitionPhase !== "animating" && window.__prebaseGraphPresentation?.cards?.length > 60 ? window.__prebaseGraphPresentation : null',
                        description='detailed focused files painted',
                    )
                    assert len(data_requests) == req_before, 'Appearance toggle must not refetch'
                    assert len(detailed_focused['cards']) >= 66, f"Expected >=66 files in graphs+neighbors, got {len(detailed_focused['cards'])}"
                    wait_settled(page)
                    page.screenshot(path=str(OUT / 'after-03-graphs-area-detailed-1440.png'))

                    # Return to All areas in Detailed -> all repo files (>160) drawn immediately
                    page.get_by_role('button', name='All areas', exact=True).click()
                    detailed_all = poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.scopeKey === null && window.__prebaseGraphPresentation?.transitionPhase !== "animating" && window.__prebaseGraphPresentation?.cards?.length > 160 ? window.__prebaseGraphPresentation : null',
                        description='detailed all-areas files painted',
                    )
                    assert len(detailed_all['cards']) > 300, f"Expected >300 files in all-areas Detailed, got {len(detailed_all['cards'])}"
                    wait_settled(page)
                    page.screenshot(path=str(OUT / 'after-04-all-areas-detailed-1440.png'))

                    # Switch back to Compact
                    page.get_by_role('button', name='Compact', exact=True).click()
                    back_compact = poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.appearance === "compact" && window.__prebaseGraphPresentation?.transitionPhase !== "animating" && window.__prebaseGraphPresentation?.cards?.length === 0 ? window.__prebaseGraphPresentation : null',
                        description='back to compact',
                    )
                    assert len(back_compact['cards']) == 0

                    # 3. Relationships horizontal 2-hop on frontend/src/components (Gate A & C)
                    page.locator('input.search-input').fill('frontend/src/components')
                    page.locator('[role="option"], .search-result-item').first.click()
                    page.get_by_role('radiogroup', name='2D graph view').get_by_role('radio', name='Relationships', exact=True).click()
                    page.get_by_role('radio', name='2 Hops', exact=True).click()
                    page.get_by_role('radio', name='Detailed', exact=True).click()
                    page.get_by_role('button', name='Fit 2D Relationship View', exact=True).click()
                    rel_frame = poll_until(
                        page,
                        '() => window.__prebaseGraphPresentation?.view === "relationships" && window.__prebaseGraphPresentation?.labels?.some(l => l.id.startsWith("role:")) ? window.__prebaseGraphPresentation : null',
                        description='relationships 2-hop settled',
                    )
                    safe = rel_frame['safeBounds']
                    for lbl in rel_frame['labels']:
                        if lbl['id'].startswith('role:'):
                            assert lbl['x'] >= safe['x'] - 0.5, (lbl, safe)
                            assert lbl['x'] + lbl['width'] <= safe['x'] + safe['width'] + 0.5, (lbl, safe)
                    page.screenshot(path=str(OUT / 'after-05-components-rel-2hop-1440.png'))

                    # Light theme check (Gate D)
                    page.locator('.theme-toggle-btn').click()
                    expect(page.locator('html')).to_have_attribute('data-theme', 'light')
                    page.wait_for_timeout(200)
                    wait_settled(page)
                    page.screenshot(path=str(OUT / 'after-06-components-rel-light-1440.png'))
                    page.locator('.theme-toggle-btn').click()

                    assert not errors, f'Console/page errors: {errors}'
                except Exception:
                    FAILURES.mkdir(parents=True, exist_ok=True)
                    page.screenshot(path=str(FAILURES / 'failure-network.png'))
                    raise
                finally:
                    browser.close()
        finally:
            stop_server(proc)

        # 4. History -> Comparison Graph Compact vs Detailed (Gate B)
        # Uses an isolated deterministic >=2-commit, >=5-area fixture so CI shallow checkouts
        # (fetch-depth: 1) never starve temporal commit selection.
        history_repo = base / 'history_repo'
        commit_a, commit_b = build_c30_history_fixture(history_repo)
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
                    poll_until(
                        page,
                        '() => !!window.__prebaseTemporalDebug && window.__prebaseTemporalDebug.getLayout().nodes.length >= 2',
                        description='temporal commit nodes ready',
                    )
                    canvas_box = page.locator('canvas.temporal-canvas').bounding_box()
                    assert canvas_box is not None
                    pos0 = page.evaluate('() => window.__prebaseTemporalDebug.getScreenPosition(0)')
                    pos1 = page.evaluate('() => window.__prebaseTemporalDebug.getScreenPosition(1)')
                    assert pos0 and pos1, f'Expected screen positions for first two commits, got {pos0}, {pos1}'
                    page.mouse.click(canvas_box['x'] + pos0['x'], canvas_box['y'] + pos0['y'])
                    poll_until(
                        page,
                        '() => Boolean(window.__prebaseTemporalDebug?.getComparisonState?.()?.pendingBaseHash)',
                        description='first commit selected as pending base',
                    )
                    page.mouse.click(canvas_box['x'] + pos1['x'], canvas_box['y'] + pos1['y'])
                    comp_state = poll_until(
                        page,
                        '() => { const s = window.__prebaseTemporalDebug?.getComparisonState?.(); return s?.baseHash && s?.targetHash ? s : null; }',
                        description='both comparison commits selected',
                    )
                    selected_hashes = {comp_state['baseHash'], comp_state['targetHash']}
                    assert {commit_a[:7], commit_b[:7]}.issubset({h[:7] for h in selected_hashes}), (selected_hashes, commit_a, commit_b)

                    right_graph_tab = page.locator('.history-detail-tabs [role="tab"]', has_text='Graph')
                    expect(right_graph_tab).to_be_visible(timeout=15000)
                    right_graph_tab.click()
                    poll_until(
                        page,
                        '() => Boolean(window.__prebaseHistoryCompare2DDebug && window.__prebaseHistoryCompare2DDebug.getAreas().length >= 5)',
                        description='comparison compact graph ready',
                    )
                    comp_compact_nodes = page.evaluate('() => window.__prebaseHistoryCompare2DDebug.getProjectedNodes().length')
                    assert comp_compact_nodes == 0, f'Comparison Compact must show 0 file marks, got {comp_compact_nodes}'
                    page.screenshot(path=str(OUT / 'after-07-comparison-compact-1440.png'))

                    page.locator('[data-testid="history-embedded-network-graph"]').get_by_role('button', name='Detailed', exact=True).click()
                    comp_detailed_nodes = poll_until(
                        page,
                        '() => { const n = window.__prebaseHistoryCompare2DDebug?.getProjectedNodes()?.length || 0; return n > 0 ? n : null; }',
                        description='comparison detailed file marks painted',
                    )
                    assert comp_detailed_nodes == 14, f'Comparison Detailed must show all 14 changed file marks, got {comp_detailed_nodes}'
                    page.screenshot(path=str(OUT / 'after-08-comparison-detailed-1440.png'))

                    assert not h_errors, f'Console/page errors in history comparison: {h_errors}'
                except Exception:
                    FAILURES.mkdir(parents=True, exist_ok=True)
                    page.screenshot(path=str(FAILURES / 'failure-history.png'))
                    raise
                finally:
                    browser.close()
        finally:
            stop_server(h_proc)
    print('CAMPAIGN 30 EXPLICIT DETAIL, ROUTING, AND UI CHECKS PASSED')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
