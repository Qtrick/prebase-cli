#!/usr/bin/env python3
"""Real authenticated API + production frontend + injected test-only provider; never uses a live key."""
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import time
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
from browser_test_helpers import stop_server_process  # noqa: E402
OUT = ROOT / 'test-results' / 'campaign07-ai-lifecycle'


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    env = {**os.environ, 'PREBASE_AI_BROWSER_PORT': str(port)}
    command = ['cargo', 'test', '-p', 'prebase-server', '--test', 'ai_infrastructure_tests', '--locked',
               'campaign07_ai_browser_fixture_server', '--', '--ignored', '--nocapture']
    log = open(OUT / 'fixture-server.log', 'w')
    kwargs = {'start_new_session': True} if os.name != 'nt' else {}
    proc = subprocess.Popen(command, cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT, **kwargs)
    base = f'http://127.0.0.1:{port}'
    try:
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise AssertionError('Fixture server exited; inspect fixture-server.log')
            if 'CAMPAIGN07_AI_BROWSER_READY' in (OUT / 'fixture-server.log').read_text():
                break
            time.sleep(0.1)
        else:
            raise AssertionError('Fixture server did not become ready')
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            context = browser.new_context(viewport={'width': 1440, 'height': 900})
            page = context.new_page()
            errors = []
            requests = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.on('request', lambda request: requests.append(request.url) if request.url.startswith('http') and not request.url.startswith(base) else None)
            page.goto(base + '/?bootstrap=campaign07-synthetic-browser-bootstrap', wait_until='domcontentloaded')
            expect(page.locator('canvas.network-canvas')).to_be_visible(timeout=15000)
            panel = page.locator('.inspector-panel .ai-task-panel').first
            expect(panel.get_by_role('button', name='Understand repository', exact=True)).to_be_visible()

            def prepare_and_confirm():
                panel.get_by_role('button', name='Understand repository', exact=True).click()
                expect(panel.get_by_role('region', name='Prepared AI request preview')).to_be_visible()
                expect(panel.get_by_role('checkbox')).not_to_be_checked()
                panel.get_by_role('button', name='Send to Gemini').click()
                expect(panel.locator('.ai-operation-status')).to_contain_text(re.compile(r'Waiting for Gemini|Receiving response from Gemini|Generating explanation'))

            prepare_and_confirm()
            # Settings is a benign layout change, while the genuine server publishes a new revision.
            page.locator('.bottom-nav').get_by_role('button', name='Settings').click()
            expect(page.get_by_role('region', name='Settings', exact=True)).to_be_visible()
            page.keyboard.press('Escape')
            expect(panel.get_by_role('region', name='AI explanation result')).to_contain_text('Deterministic repository overview', timeout=15000)
            expect(panel.locator('.ai-captured-context')).to_be_visible()
            expect(panel.locator('.ai-result-box > div[hidden]')).to_have_count(0)
            expect(panel).to_contain_text('Documented package intent.')
            page.screenshot(path=str(OUT / '01-review-success-captured.png'))
            panel.get_by_role('button', name='Toggle AI summary details').click()
            expect(panel.locator('.ai-result-box > div[hidden]')).to_have_count(1)
            page.screenshot(path=str(OUT / '02-result-details.png'))

            def policy(auto):
                payload = {'transmission_policy': {'mode': 'send_on_requested_action', 'repo_id': 'repo-ai-test'} if auto else {'mode': 'review_each_request'}}
                response = page.evaluate('''async (payload) => { const response = await fetch('/api/v1/ai/settings', {
                    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload)}); return response.status; }''', payload)
                assert response == 200, response
                page.reload(wait_until='domcontentloaded')
                expect(panel.get_by_role('button', name='Understand repository', exact=True)).to_be_visible(timeout=10000)

            policy(True)
            panel.get_by_role('button', name='Understand repository', exact=True).click()
            expect(panel.get_by_role('region', name='AI explanation result')).to_contain_text('Deterministic repository overview', timeout=15000)
            expect(panel.locator('.ai-captured-context')).to_be_visible()
            expect(panel.get_by_role('checkbox')).to_have_count(0)
            page.screenshot(path=str(OUT / '03-one-click-success.png'))
            policy(False)
            prepare_and_confirm()
            expect(panel.get_by_role('alert')).to_contain_text('Deterministic delayed fixture failure.', timeout=15000)
            expect(panel.locator('.ai-operation-status')).to_have_count(0)
            page.screenshot(path=str(OUT / '04-delayed-failure.png'))
            policy(True)
            panel.get_by_role('button', name='Understand repository', exact=True).click()
            expect(panel.locator('.ai-operation-status')).to_contain_text(re.compile(r'Waiting for Gemini|Receiving response from Gemini|Generating explanation'))
            panel.get_by_role('button', name='Cancel', exact=True).click()
            expect(panel.get_by_role('alert')).to_contain_text('Canceled locally')
            expect(panel.get_by_role('region', name='AI explanation result')).to_have_count(0)
            page.screenshot(path=str(OUT / '05-canceled.png'))
            assert not errors, errors
            assert not requests, requests
            (OUT / 'results.json').write_text(json.dumps({'provider': 'injected test transport; no live inference',
                'checks': ['review success survives actual SSE and Settings', 'captured provenance visible', 'summary visible/details collapsed',
                           'one-click success survives SSE', 'delayed typed failure persists', 'explicit cancellation', 'no browser errors', 'no external requests'],
                'status': 'passed'}, indent=2))
            browser.close()
    finally:
        # Terminate only the process group / owned process created above, never an existing PreBase daemon.
        if os.name != 'nt' and proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except Exception:
                pass
        stop_server_process(proc, timeout_s=10.0, log_fp=log)
    print(f'PASS: real API AI lifecycle browser checks; evidence: {OUT}')


if __name__ == '__main__':
    main()
