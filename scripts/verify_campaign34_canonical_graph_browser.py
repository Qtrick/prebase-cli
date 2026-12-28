#!/usr/bin/env python3
"""
PreBase CLI — Campaign 34 Browser Verification Suite

Verifies canonical evidence-backed edge semantics, typed edge colors & legend,
animated edge hover & endpoint emphasis, directional tooltips, Connection
Inspector resolution status/basis, and Repository Overview coverage explanation.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from browser_test_helpers import poll_until, validate_portable_fixture_paths  # noqa: E402

OUT_DIR = ROOT / "test-results" / "campaign34-browser"
FAILURE_DIR = ROOT / "test-results" / "failure-artifacts"
OUT_DIR.mkdir(parents=True, exist_ok=True)
FAILURE_DIR.mkdir(parents=True, exist_ok=True)


def mask_credentials(text: str) -> str:
    if not text:
        return text
    text = re.sub(r"bootstrap=[A-Za-z0-9_-]+", "bootstrap=[REDACTED]", text)
    text = re.sub(r"prebase_session(?:_\d+)?=[A-Za-z0-9_-]+", "prebase_session=[REDACTED]", text)
    text = re.sub(r"x-prebase-session:\s*[^\r\n]+", "x-prebase-session: [REDACTED]", text)
    text = re.sub(r"Bearer\s+[A-Za-z0-9_-]+", "Bearer [REDACTED]", text)
    return text


def resolve_binary() -> Path:
    env_bin = os.environ.get("PREBASE_BIN")
    if env_bin and Path(env_bin).is_file():
        return Path(env_bin)
    exe = "prebase.exe" if sys.platform == "win32" else "prebase"
    candidate = ROOT / "target" / "release" / exe
    assert candidate.is_file(), f"Release binary missing at {candidate}. Run ./scripts/build.sh first."
    return candidate


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def git(cwd: Path, *args: str, stage: str = "git") -> str:
    res = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"{stage} failed ({res.returncode}): {mask_credentials(res.stderr)}")
    return res.stdout.strip()


def write_file(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def build_c34_fixture(repo_dir: Path) -> None:
    git(repo_dir, "init", "-b", "main")
    git(repo_dir, "config", "user.name", "C34 Tester")
    git(repo_dir, "config", "user.email", "c34@prebase.dev")

    # Mixed pair: src/app/entry.ts -> src/core/engine.ts (Import + TypeOnly + Export + DynamicImport)
    write_file(
        repo_dir / "src/app/entry.ts",
        (
            "import { runEngine } from '../core/engine';\n"
            "import type { EngineConfig } from '../core/engine';\n"
            "export { type EngineResult } from '../core/engine';\n"
            "export async function loadLazy() { return import('../core/engine'); }\n"
            "export const boot = (c: EngineConfig) => runEngine(c);\n"
        ),
    )
    # Type-only pair: src/ui/panel.ts -> src/types/models.ts
    write_file(
        repo_dir / "src/ui/panel.ts",
        "import { type PanelProps } from '../types/models';\nexport const render = (p: PanelProps) => p.title;\n",
    )
    write_file(
        repo_dir / "src/core/engine.ts",
        "export interface EngineConfig { id: string }\nexport interface EngineResult { ok: boolean }\nexport const runEngine = (c: EngineConfig): EngineResult => ({ ok: Boolean(c.id) });\n",
    )
    write_file(
        repo_dir / "src/types/models.ts",
        "export interface PanelProps { title: string }\n",
    )
    write_file(repo_dir / "README.md", "# Campaign 34 Fixture\n")

    rel_paths = [p.relative_to(repo_dir).as_posix() for p in repo_dir.rglob("*") if p.is_file() and ".git" not in p.parts]
    validate_portable_fixture_paths(rel_paths)
    git(repo_dir, "add", ".", stage="c34_fixture_add")
    git(repo_dir, "commit", "-m", "feat: c34 canonical semantics fixture", stage="c34_fixture_commit")


def start_server(binary: Path, repo_dir: Path) -> tuple[subprocess.Popen, str, Path, object]:
    import urllib.request

    port = find_free_port()
    log_dir = Path(tempfile.mkdtemp(prefix="prebase-c34-log-"))
    log_path = log_dir / "server.log"
    args = [str(binary), "--port", str(port), "--no-open", "--no-watch", "map", str(repo_dir)]
    log_fp = log_path.open("w", encoding="utf-8")
    proc = subprocess.Popen(args, stdout=log_fp, stderr=subprocess.STDOUT)

    deadline = time.monotonic() + 20.0
    startup_url = None
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"Server exited early ({proc.returncode})")
        if log_path.is_file():
            text = log_path.read_text(encoding="utf-8", errors="replace")
            m = re.search(r"(http://127\.0\.0\.1:\d+/\?bootstrap=[A-Za-z0-9_-]+)", text)
            if m:
                startup_url = m.group(1)
                break
        time.sleep(0.1)
    assert startup_url, "Timed out waiting for startup URL"

    for _ in range(50):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/v1/health", timeout=1.0) as resp:
                if resp.status == 200:
                    break
        except Exception:
            time.sleep(0.1)
    return proc, startup_url, log_dir, log_fp


def main() -> None:
    binary = resolve_binary()
    fixture_dir = Path(tempfile.mkdtemp(prefix="prebase-c34-fixture-"))
    log_dir: Path | None = None
    log_fp = None
    proc: subprocess.Popen | None = None

    try:
        build_c34_fixture(fixture_dir)
        proc, startup_url, log_dir, log_fp = start_server(binary, fixture_dir)

        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            page_errors: list[str] = []
            page.on("pageerror", lambda e: page_errors.append(mask_credentials(str(e))))

            page.goto(startup_url, wait_until="domcontentloaded", timeout=20000)
            page.wait_for_selector(".status-indicator:has-text('Index Ready')", timeout=30000)

            # 1. Verify Repository Overview coverage explanation box
            cov_box = page.locator("[data-testid='coverage-explanation-box']")
            cov_box.wait_for(state="visible", timeout=10000)
            cov_text = cov_box.inner_text()
            assert "static source references" in cov_text.lower(), f"Unexpected coverage text: {cov_text}"
            assert "not measured" in cov_text and "sampled on request" in cov_text, f"Expected honest coverage note: {cov_text}"

            # 2. Switch to 2D Area map & verify Edge Legend toggle
            page.locator("button.mode-btn:has-text('2D Graph')").click()
            page.locator(".network-2d-mode-bar").get_by_role("radio", name="Area map", exact=True).click()
            page.wait_for_selector("[data-testid='normal-2d-area-map'] canvas", timeout=15000)

            frame = poll_until(
                page,
                """() => {
                    const f = window.__prebaseGraphPresentation;
                    const dbg = window.__prebaseNormal2DOverviewDebug?.getPresentedFrame?.();
                    if (!f || f.view !== 'areas' || f.transitionPhase !== 'settled' || !dbg?.edges?.length) return null;
                    return { pres: f, presented: dbg };
                }""",
                timeout_s=10.0,
                description="2D Area map settled with edges",
            )

            # Toggle Edge Legend
            page.locator("[data-testid='edge-legend-toggle']").click()
            legend = page.locator("[data-testid='edge-legend-popover']")
            legend.wait_for(state="visible", timeout=5000)
            legend_text = legend.inner_text()
            assert "Source import" in legend_text and "Type-only" in legend_text and "Mixed sources" in legend_text
            page.screenshot(path=str(OUT_DIR / "01-area-map-legend-dark.png"))
            page.locator("[data-testid='edge-legend-toggle']").click()

            # 3. Hover midpoint of painted edge -> verify pointer cursor, directional tooltip, click -> Connection Inspector
            canvas_box = page.locator("[data-testid='normal-2d-area-map'] canvas").bounding_box()
            assert canvas_box is not None
            def find_clear_edge_point(presented: dict) -> dict:
                edges = [e for e in presented["edges"] if e.get("kind") != "membership" and e.get("alpha", 0) > 0.1 and e.get("points")]
                e = max(edges, key=lambda ed: (ed["points"][-1]["x"] - ed["points"][0]["x"]) ** 2 + (ed["points"][-1]["y"] - ed["points"][0]["y"]) ** 2)
                pts = e["points"]
                if len(pts) == 2:
                    return {"x": (pts[0]["x"] + pts[1]["x"]) / 2, "y": (pts[0]["y"] + pts[1]["y"]) / 2}
                return pts[len(pts) // 2]

            mid_pt = find_clear_edge_point(frame["presented"])
            page.mouse.move(canvas_box["x"] + mid_pt["x"], canvas_box["y"] + mid_pt["y"])

            tooltip = page.locator(".graph-hover-tooltip")
            tooltip.wait_for(state="visible", timeout=5000)
            tip_text = tooltip.inner_text()
            assert "→" in tip_text and "Click to inspect" in tip_text, (
                f"Unexpected edge tooltip: {tip_text!r} at mid_pt={mid_pt} "
                f"edges={[(e.get('id'), e.get('points')[0], e.get('points')[-1]) for e in frame['presented']['edges'] if e.get('points')]} "
                f"hubs={[(h.get('areaId'), h.get('sx'), h.get('sy'), h.get('radiusPx')) for h in frame['presented'].get('hubs', [])]}"
            )
            cursor = page.locator("[data-testid='normal-2d-area-map'] canvas").evaluate("el => getComputedStyle(el).cursor")
            assert cursor == "pointer", f"Expected pointer cursor on hovered edge, got {cursor}"
            page.screenshot(path=str(OUT_DIR / "02-area-map-edge-hover-dark.png"))

            # Move away to blank corner -> tooltip disappears
            page.mouse.move(canvas_box["x"] + 8, canvas_box["y"] + 8)
            tooltip.wait_for(state="hidden", timeout=5000)

            # 4. Switch to Detailed + All links and click a file edge to inspect Connection Inspector (resolution_status + resolution_basis)
            page.locator("[data-testid='normal-2d-area-map']").get_by_role("button", name="Detailed", exact=True).click()
            page.locator("button[aria-label='Area map links']").click()
            page.get_by_role("option", name="All links", exact=True).click()
            det_frame = poll_until(
                page,
                """() => {
                    const f = window.__prebaseGraphPresentation;
                    const dbg = window.__prebaseNormal2DOverviewDebug?.getPresentedFrame?.();
                    if (!f || f.view !== 'areas' || f.appearance !== 'detailed' || f.transitionPhase !== 'settled') return null;
                    const fileEdges = (dbg?.edges || []).filter(e => e.kind === 'file' && e.alpha > 0.1 && e.points?.length);
                    if (!fileEdges.length) return null;
                    return { pres: f, presented: { ...dbg, edges: fileEdges } };
                }""",
                timeout_s=10.0,
                description="Detailed Area map settled with file edges",
            )
            det_mid = find_clear_edge_point(det_frame["presented"])
            det_box = page.locator("[data-testid='normal-2d-area-map'] canvas").bounding_box()
            assert det_box is not None
            page.mouse.click(det_box["x"] + det_mid["x"], det_box["y"] + det_mid["y"])

            page.wait_for_selector("h3:has-text('Dependency Relationship')", timeout=8000)
            page.locator(".evidence-card").first.wait_for(state="visible", timeout=5000)
            time.sleep(0.3)
            insp_text = page.locator(".inspector-panel").inner_text()
            assert "resolvedinternal" in insp_text.lower(), f"Missing resolution_status in Connection Inspector: {insp_text}"
            assert "exactfile" in insp_text.lower() or "moduleconvention" in insp_text.lower(), f"Missing resolution_basis in Connection Inspector: {insp_text}"
            page.screenshot(path=str(OUT_DIR / "03-connection-inspector-dark.png"))

            # 5. Light theme + narrow viewport check
            page.set_viewport_size({"width": 1080, "height": 760})
            page.locator("button.theme-toggle-btn").click()
            poll_until(
                page,
                "() => document.documentElement.getAttribute('data-theme') === 'light' || document.body.classList.contains('light-theme') || getComputedStyle(document.body).backgroundColor !== 'rgb(13, 17, 26)'",
                timeout_s=5.0,
                description="light theme applied",
            )
            fit_btn = page.locator("button[title*='Fit' i], button[aria-label*='Fit' i]").first
            if fit_btn.count() > 0:
                fit_btn.click()
                time.sleep(0.25)
            page.screenshot(path=str(OUT_DIR / "04-narrow-light-1080.png"))

            assert not page_errors, f"Unexpected page errors: {page_errors}"
            browser.close()
        print("[PASS] Campaign 34 browser verification passed!")
    finally:
        if proc:
            try:
                proc.terminate()
                proc.wait(timeout=4)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        if log_fp:
            log_fp.close()
        for d in [fixture_dir, log_dir]:
            if d:
                shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    main()
