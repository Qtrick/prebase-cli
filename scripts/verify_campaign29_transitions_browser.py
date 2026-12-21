#!/usr/bin/env python3
"""Sample completed canvas frames throughout repeated local graph switches."""
import io
import json
import re
import subprocess
import tempfile
import zipfile
from pathlib import Path
from playwright.sync_api import sync_playwright
from browser_test_helpers import poll_until
from verify_campaign27_historical_relationships_browser import start_server, stop_server, find_free_port

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'test-results/campaign29-browser/transitions'


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='prebase-c29-transitions-') as tmp:
        base = Path(tmp)
        repo = base / 'repo'
        repo.mkdir()
        zipfile.ZipFile(io.BytesIO(subprocess.check_output(
            ['git', 'archive', '--format=zip', 'HEAD'], cwd=ROOT))).extractall(repo)
        proc, url = start_server(repo, base / 'home', find_free_port(), base / 'server.log')
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                page = browser.new_page(viewport={'width': 1440, 'height': 900})
                page.goto(url)
                page.wait_for_selector('canvas.network-canvas')
                page.get_by_role('radio', name=re.compile('2D')).click()
                poll_until(page, "() => window.__prebaseGraphPresentation?.view === 'areas'", description="painted area overview")
                page.locator('input.search-input').fill('crates/prebase-cli')
                page.locator('[role="option"], .search-result-item').first.click()
                area = poll_until(page, "() => window.__prebaseNormal2DOverviewDebug?.getAreas().find(a => a.areaId === 'crates/prebase-cli')", description='requested area hub')
                box = page.locator('canvas[aria-label="Repository 2D area map"]').bounding_box()
                page.mouse.click(box['x'] + area['screenX'], box['y'] + area['screenY'])
                poll_until(page, "() => window.__prebaseGraphPresentation?.scopeKey === 'crates/prebase-cli'", description='painted requested area scope')
                results = []
                for reduced in ['no-preference', 'reduce']:
                    page.emulate_media(reduced_motion=reduced)
                    for repeat in range(20):
                        target = 'relationships' if repeat % 2 == 0 else 'areas'
                        result = page.evaluate('''target => new Promise((resolve,reject) => {
                          const start=performance.now(), samples=[];
                          const source=window.__prebaseGraphPresentation?.view;
                          const group=document.querySelector('[role="radiogroup"][aria-label="2D graph view"]');
                          const name=target==='areas'?'Area map':'Relationships';
                          [...group.querySelectorAll('[role="radio"]')].find(b=>b.textContent.trim()===name).click();
                          function sample() {
                            const f=window.__prebaseGraphPresentation;
                            const canvases=[...document.querySelectorAll('canvas.relationship-canvas')].filter(c=>c.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
                            const c=canvases[0];
                            const canvasView=c?.getAttribute('aria-label')==='Repository 2D area map'?'areas':'relationships';
                            samples.push({ms:performance.now()-start,view:f?.view??null,generation:f?.frameGeneration??null,scope:f?.scopeKey??null,revision:f?.revisionKey??null,
                              visibleCanvases:canvases.length,canvasView,width:c?.width??0,height:c?.height??0,
                              marks:(f?.cards?.length??0)+(f?.labels?.length??0)});
                            if(f?.view===target && samples.at(-1).marks>0) return resolve({source,target,ms:performance.now()-start,samples});
                            if(performance.now()-start>10000) return reject(new Error(JSON.stringify(samples)));
                            requestAnimationFrame(sample);
                          }
                          requestAnimationFrame(sample);
                        })''', target)
                        assert all(s['view'] in [result['source'], target] and s['marks'] > 0
                                   and s['visibleCanvases'] == 1 and s['canvasView'] == s['view']
                                   and s['width'] > 0 and s['height'] > 0 and s['generation'] > 0
                                   and s['scope'] == ('area:crates/prebase-cli' if s['view'] == 'relationships' else 'crates/prebase-cli')
                                   and bool(s['revision'])
                                   for s in result['samples']), result
                        results.append({'reducedMotion': reduced, **result})
                    # Four intents dispatched in successive RAFs interrupt pending paint.
                    for burst in range(10):
                        rapid = page.evaluate("""() => new Promise((resolve,reject) => {
                          const sequence=['relationships','areas','relationships','areas'];
                          const samples=[]; let index=0; const start=performance.now();
                          function tick() {
                            const f=window.__prebaseGraphPresentation;
                            const canvases=[...document.querySelectorAll('canvas.relationship-canvas')].filter(c=>c.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
                            const c=canvases[0];
                            samples.push({view:f?.view??null,generation:f?.frameGeneration??null,scope:f?.scopeKey??null,revision:f?.revisionKey??null,
                              marks:(f?.cards?.length??0)+(f?.labels?.length??0),visibleCanvases:canvases.length,
                              canvasView:c?.getAttribute('aria-label')==='Repository 2D area map'?'areas':'relationships'});
                            if(index<sequence.length) {
                              const name=sequence[index++]==='areas'?'Area map':'Relationships';
                              const group=document.querySelector('[role="radiogroup"][aria-label="2D graph view"]');
                              [...group.querySelectorAll('[role="radio"]')].find(b=>b.textContent.trim()===name).click();
                            } else if(f?.view==='areas' && (f.labels?.length??0)>0) return resolve(samples);
                            if(performance.now()-start>10000) return reject(new Error(JSON.stringify(samples)));
                            requestAnimationFrame(tick);
                          } requestAnimationFrame(tick);
                        })""")
                        assert all(s['view'] in ['areas', 'relationships'] and s['marks'] > 0 and s['visibleCanvases'] == 1 and s['canvasView'] == s['view'] and s['scope'] == ('area:crates/prebase-cli' if s['view'] == 'relationships' else 'crates/prebase-cli') and bool(s['revision']) for s in rapid), rapid
                        (OUT / f'{reduced}-rapid-{burst}.json').write_text(json.dumps(rapid))
                    page.screenshot(path=str(OUT / f'{reduced}-final.png'))
                times = sorted(r['ms'] for r in results)
                (OUT / 'frames.json').write_text(json.dumps({'runs': results,
                    'p50Ms': times[len(times)//2], 'p95Ms': times[int(len(times)*.95)-1]}, indent=2))
                browser.close()
        except Exception:
            try:
                page.screenshot(path=str(OUT / 'failure.png'))
                (OUT / 'failure.json').write_text(json.dumps({
                    'result': locals().get('result'), 'rapid': locals().get('rapid')}, indent=2))
            except Exception:
                pass
            raise
        finally:
            stop_server(proc)
    print(f'PASS: 40 completed-frame switches; evidence {OUT}')


if __name__ == '__main__':
    main()
