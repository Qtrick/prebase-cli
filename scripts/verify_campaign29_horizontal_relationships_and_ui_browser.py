#!/usr/bin/env python3
"""C29: actual-repository directed ranks, painted controls, and bounded discovery.

Source fixture is a read-only HEAD archive; never stages or commits the user's tree.
Only synthetic/repository graph geometry is written to failure artifacts.
"""
from __future__ import annotations
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from playwright.sync_api import sync_playwright, expect
from browser_test_helpers import poll_until, stop_server_process
from product_picker_test_helpers import choose_product_option
from verify_campaign27_historical_relationships_browser import start_server, find_free_port

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'test-results' / 'campaign29-browser'


def build_c29_fixture(repo: Path) -> None:
    """Create a deterministic repository with an exact 15-file focus area and 0 dependents."""
    (repo / 'crates' / 'prebase-cli' / 'src' / 'commands').mkdir(parents=True, exist_ok=True)
    (repo / 'crates' / 'prebase-core' / 'src').mkdir(parents=True, exist_ok=True)
    (repo / 'crates' / 'prebase-core' / 'src' / 'lib.rs').write_text(
        'pub fn core_helper() -> usize { 42 }\n',
        encoding='utf-8',
    )
    (repo / 'crates' / 'prebase-cli' / 'src' / 'main.rs').write_text(
        "mod commands;\nfn main() { let _ = commands::analyze::run(); }\n",
        encoding='utf-8',
    )
    (repo / 'crates' / 'prebase-cli' / 'src' / 'commands' / 'mod.rs').write_text(
        'pub mod analyze;\npub mod inspect;\n',
        encoding='utf-8',
    )
    (repo / 'crates' / 'prebase-cli' / 'src' / 'commands' / 'analyze.rs').write_text(
        'pub fn run() -> usize { 1 }\n',
        encoding='utf-8',
    )
    (repo / 'crates' / 'prebase-cli' / 'src' / 'commands' / 'inspect.rs').write_text(
        'pub fn inspect() -> usize { 2 }\n',
        encoding='utf-8',
    )
    for idx in range(1, 12):
        (repo / 'crates' / 'prebase-cli' / 'src' / f'mod_{idx:02d}.rs').write_text(
            f'pub fn m_{idx:02d}() -> usize {{ {idx} }}\n',
            encoding='utf-8',
        )
    (repo / 'Cargo.toml').write_text(
        '[workspace]\nmembers = ["crates/prebase-cli", "crates/prebase-core"]\n',
        encoding='utf-8',
    )
    for args in (
        ['init', '-b', 'main'],
        ['config', 'user.name', 'PreBase C29'],
        ['config', 'user.email', 'c29@prebase.local'],
        ['add', '.'],
        ['commit', '-m', 'fixture: exact 15-member area with zero dependents'],
    ):
        subprocess.run(['git', *args], cwd=str(repo), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def ready(page):
    poll_until(page, """() => {
      const d=window.__prebaseRelationshipDebug,f=window.__prebaseGraphPresentation;
      if(!d||d.mode!=='dense'||!f||f.view!=='relationships'||!f.cards.length)return false;
      const appearance=document.querySelector('[aria-label="Node appearance"] [aria-checked="true"]')?.textContent.trim().toLowerCase();
      const hops=document.querySelector('[aria-label="Traversal Depth"] [aria-checked="true"]')?.textContent.trim();
      if(f.appearance!==appearance||f.depth!==(hops==='2 Hops'?2:1))return false;
      const c=document.querySelector('.relationship-container canvas');
      const r=c?.getBoundingClientRect();
      return r&&Math.abs(r.width-d.dimensions.width)<2&&Math.abs(r.height-d.dimensions.height)<2;
    }""", description='current horizontal painted stage')
    page.evaluate('() => new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))')
    return page.evaluate('({debug:window.__prebaseRelationshipDebug,paint:window.__prebaseGraphPresentation})')


def assert_ranks(state):
    nodes = state['debug']['nodes']
    for n in nodes:
        if n['role'] in ('focus', 'area-member'):
            center = [c for c in nodes if c['role'] in ('focus', 'area-member')]
            for other in nodes:
                if other['role'].startswith('dependent'):
                    assert other['x'] < min(c['x'] for c in center), other
                elif other['role'].startswith('dependency'):
                    assert other['x'] > max(c['x'] for c in center), other
            break
    p = state['paint']
    assert p['ledger']['represented'] + p['ledger']['deferred'] + p['ledger']['omitted'] == p['ledger']['eligible']
    for mark in p['labels']:
        assert mark['fontSize'] >= 11, mark
    for i, card in enumerate(p['cards']):
        for other in p['cards'][i+1:]:
            assert min(card['x']+card['width'],other['x']+other['width']) <= max(card['x'],other['x'])+.5 or min(card['y']+card['height'],other['y']+other['height']) <= max(card['y'],other['y'])+.5, (card,other)


def capture(page, name):
    state = ready(page)
    assert_ranks(state)
    page.screenshot(path=str(OUT / f'{name}.png'))
    (OUT / f'{name}.json').write_text(json.dumps(state,indent=2),encoding='utf-8')
    return state


def main():
    OUT.mkdir(parents=True,exist_ok=True)
    os.environ['NO_PROXY']='127.0.0.1,localhost'
    with tempfile.TemporaryDirectory(prefix='prebase-c29-') as temp:
        base=Path(temp); repo=base/'repo';repo.mkdir()
        build_c29_fixture(repo)
        proc,url=start_server(repo,base/'home',find_free_port(),base/'server.log')
        try:
            with sync_playwright() as p:
                browser=p.chromium.launch(headless=True)
                page=browser.new_page(viewport={'width':1440,'height':900})
                errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
                try:
                    page.goto(url,wait_until='domcontentloaded')
                    page.wait_for_selector('canvas.network-canvas')
                    page.get_by_role('radio',name=re.compile('2D')).click()
                    page.wait_for_selector('canvas[aria-label="Repository 2D area map"]')
                    page.locator('input.search-input').fill('crates/prebase-cli')
                    page.locator('[role="option"], .search-result-item').first.click()
                    page.get_by_role('radiogroup',name='2D graph view').get_by_role('radio',name='Relationships',exact=True).click()
                    page.get_by_role('radio',name='Detailed',exact=True).click()
                    one=capture(page,'after-prebase-cli-1hop-detailed-1440')
                    assert len([n for n in one['debug']['nodes'] if n['role']=='area-member'])==15
                    assert not [n for n in one['debug']['nodes'] if n['role'].startswith('dependent')]
                    page.get_by_role('radio',name='2 Hops',exact=True).click()
                    capture(page,'after-prebase-cli-2hops-detailed-1440')
                    page.get_by_role('radio',name='Compact',exact=True).click()
                    compact=capture(page,'after-prebase-cli-2hops-compact-1440')
                    page.get_by_role('radio',name='Detailed',exact=True).click()
                    detailed=ready(page)
                    assert [(n['id'],n['x'],n['y']) for n in compact['debug']['nodes']]==[(n['id'],n['x'],n['y']) for n in detailed['debug']['nodes']]
                    links=page.get_by_role('button',name='Link visibility',exact=True)
                    links.focus();page.keyboard.press('ArrowDown')
                    expect(page.get_by_role('listbox',name='Link visibility')).to_be_visible()
                    expect(page.get_by_role('option',name='Auto',exact=True)).to_be_focused()
                    page.keyboard.press('End');page.keyboard.press('Enter')
                    expect(links).to_contain_text('All links')
                    choose_product_option(page,links,value='auto')
                    links.click()
                    expect(page.get_by_role('listbox')).to_be_visible()
                    page.screenshot(path=str(OUT/'links-open-dark.png'))
                    page.keyboard.press('Escape');expect(links).to_be_focused()
                    assert page.locator('select').count()==0
                    for width,height in [(1080,760),(1280,800),(1440,900)]:
                        page.set_viewport_size({'width':width,'height':height})
                        page.get_by_role('button',name='Fit 2D Relationship View',exact=True).click()
                        capture(page,f'after-prebase-cli-2hops-dark-{width}')
                    page.locator('.theme-toggle-btn').click()
                    expect(page.locator('html')).to_have_attribute('data-theme','light')
                    capture(page,'after-prebase-cli-2hops-light-1440')
                    links.click();page.screenshot(path=str(OUT/'links-open-light.png'));page.keyboard.press('Escape')
                    page.get_by_role('radiogroup',name='2D graph view').get_by_role('radio',name='Area map',exact=True).click()
                    poll_until(page,"() => window.__prebaseNormal2DOverviewDebug?.getAreas().length>0",description='painted area map')
                    page.get_by_role('button',name=re.compile(r'^All files \(')).click()
                    search=page.get_by_role('textbox',name='Find area file',exact=True)
                    expect(search).to_be_visible();search.fill('commands/analyze.rs')
                    row=page.get_by_role('button',name='crates/prebase-cli/src/commands/analyze.rs',exact=True)
                    expect(row).to_be_visible();row.click()
                    expect(page.get_by_role('radio',name='Area map',exact=True)).to_have_attribute('aria-checked','true')
                    assert not errors,errors
                    print('PASS: C29 horizontal real prebase-cli1/2hop, ranks, appearance centers, themes/narrow, keyboard picker and Inspector discovery')
                except Exception:
                    failure=ROOT/'test-results'/'failure-artifacts'/'campaign29';failure.mkdir(parents=True,exist_ok=True)
                    page.screenshot(path=str(failure/'failure.png'))
                    state=page.evaluate('window.__prebaseGraphPresentation ?? null')
                    (failure/'geometry.json').write_text(json.dumps(state,indent=2),encoding='utf-8')
                    raise
                finally:browser.close()
        finally:
            stop_server_process(proc)

if __name__=='__main__':main()
