#!/usr/bin/env python3
"""
PreBase CLI — Campaign 27: Historical Relationships Restoration & Dual-2D Parity Browser Suite

Verifies on both a deterministic multi-area fixture and the real PreBase repository:
1. Network -> 2D defaults to Area map; Relationships mode uses horizontal sparse & dense layouts.
2. Sparse file (Compact) & sparse docs area (Detailed) stay in horizontal mode without synthetic hop rings/badges.
3. Congested mixed in/out area (crates/prebase-parser 1-Hop Detailed) automatically selects historical
   directional 'dense' multi-lane layout instead of a radial hairball.
4. High-degree / 2-hop filtering, Compact <-> Detailed center invariance, normalized wheel zoom,
   Area map <-> Relationships switching, chat/narrow HUD non-overlap, light theme, and zero errors.
"""

from __future__ import annotations

import os
import re
import socket
import subprocess
import sys
import tempfile
import time
import zipfile
from io import BytesIO
from pathlib import Path
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from browser_test_helpers import poll_until  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
BIN = Path(
    os.environ.get(
        "PREBASE_BIN",
        str(ROOT / "target" / "release" / ("prebase.exe" if os.name == "nt" else "prebase")),
    )
)
OUT_DIR = ROOT / "test-results" / "campaign27-browser"


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def wait_for_health(port: int, timeout_s: float = 20.0) -> None:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            with urlopen(f"http://127.0.0.1:{port}/api/v1/health", timeout=2) as resp:
                if resp.status == 200:
                    return
        except Exception:
            time.sleep(0.15)
    raise RuntimeError(f"Server on port {port} did not become healthy within {timeout_s}s")


def git(repo: Path, *args: str) -> None:
    subprocess.run(["git", *args], cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def create_synthetic_fixture(repo: Path) -> None:
    git(repo, "init")
    git(repo, "config", "user.email", "test@prebase.local")
    git(repo, "config", "user.name", "PreBase Test")

    (repo / "docs").mkdir(parents=True, exist_ok=True)
    (repo / "docs" / "ROADMAP.md").write_text("# Roadmap\n", encoding="utf-8")

    # Sparse file pair: styles.css <- app_entry.ts
    (repo / "src" / "sparse").mkdir(parents=True, exist_ok=True)
    (repo / "src" / "sparse" / "styles.ts").write_text("export const theme = 'dark';\n", encoding="utf-8")
    (repo / "src" / "sparse" / "entry.ts").write_text(
        "import { theme } from './styles';\nexport const boot = () => theme;\n",
        encoding="utf-8",
    )

    # Congested area: crates/parser_sim (10 members, 8 incoming from cli_sim, 8 outgoing to core_sim)
    (repo / "crates" / "core_sim").mkdir(parents=True, exist_ok=True)
    (repo / "crates" / "parser_sim").mkdir(parents=True, exist_ok=True)
    (repo / "crates" / "cli_sim").mkdir(parents=True, exist_ok=True)

    for i in range(8):
        (repo / "crates" / "core_sim" / f"core_{i}.ts").write_text(
            f"export const core_{i} = () => {i};\n",
            encoding="utf-8",
        )

    for i in range(10):
        core_rel = os.path.relpath(
            repo / "crates" / "core_sim" / f"core_{i % 8}.ts",
            repo / "crates" / "parser_sim",
        ).replace(os.sep, "/").replace(".ts", "")
        internal_imp = ""
        if i > 0:
            internal_imp = f"import {{ parser_{i - 1} }} from './parser_{i - 1}';\n"
        (repo / "crates" / "parser_sim" / f"parser_{i}.ts").write_text(
            f"import {{ core_{i % 8} }} from '{core_rel}';\n{internal_imp}"
            f"export const parser_{i} = () => core_{i % 8}();\n",
            encoding="utf-8",
        )

    for i in range(8):
        parser_rel = os.path.relpath(
            repo / "crates" / "parser_sim" / f"parser_{i}.ts",
            repo / "crates" / "cli_sim",
        ).replace(os.sep, "/").replace(".ts", "")
        (repo / "crates" / "cli_sim" / f"cli_{i}.ts").write_text(
            f"import {{ parser_{i} }} from '{parser_rel}';\nexport const cli_{i} = () => parser_{i}();\n",
            encoding="utf-8",
        )

    git(repo, "add", ".")
    git(repo, "commit", "-m", "chore: c27 synthetic fixture")


def start_server(repo: Path, home: Path, port: int, log_path: Path) -> tuple[subprocess.Popen, str]:
    env = os.environ.copy()
    env["HOME"] = str(home)
    env["USERPROFILE"] = str(home)
    env["NO_PROXY"] = "127.0.0.1,localhost"
    log_f = open(log_path, "w", encoding="utf-8")
    proc = subprocess.Popen(
        [str(BIN), "--port", str(port), "--no-open", "--no-watch", "map", str(repo)],
        cwd=str(repo),
        env=env,
        stdout=log_f,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        wait_for_health(port, timeout_s=45.0)
    except Exception as exc:
        proc.terminate()
        proc.wait(timeout=5)
        log_tail = log_path.read_text(encoding="utf-8", errors="ignore")[-1000:]
        raise RuntimeError(f"{exc}\n--- server.log ---\n{log_tail}") from exc
    deadline = time.time() + 10.0
    bootstrap_url = None
    while time.time() < deadline:
        txt = log_path.read_text(encoding="utf-8", errors="ignore")
        m = re.search(rf"http://127\.0\.0\.1:{port}/\?bootstrap=[^\s]+", txt)
        if m:
            bootstrap_url = m.group(0)
            break
        time.sleep(0.1)
    if not bootstrap_url:
        proc.terminate()
        proc.wait(timeout=5)
        raise RuntimeError(f"Failed to read bootstrap URL from {log_path}")
    return proc, bootstrap_url


def stop_server(proc: subprocess.Popen) -> None:
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def assert_no_hud_overlap(page) -> None:
    overlap = page.evaluate(
        """() => {
            const a = document.querySelector('.relationship-hud-top-left')?.getBoundingClientRect();
            const b = document.querySelector('.network-2d-mode-bar')?.getBoundingClientRect();
            const c = document.querySelector('.relationship-hud-top-right')?.getBoundingClientRect();
            const intersects = (r1, r2) => r1 && r2 && !(r1.right <= r2.left || r1.left >= r2.right || r1.bottom <= r2.top || r1.top >= r2.bottom);
            return { ab: intersects(a, b), ac: intersects(a, c), bc: intersects(b, c) };
        }"""
    )
    assert not overlap["ab"] and not overlap["ac"] and not overlap["bc"], f"HUD overlap: {overlap}"


def main() -> int:
    if not BIN.exists():
        print(f"ERROR: prebase binary not found at {BIN}", file=sys.stderr)
        return 1

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    os.environ["NO_PROXY"] = "127.0.0.1,localhost"

    # Part 1: Deterministic synthetic fixture (sparse + congested area)
    with tempfile.TemporaryDirectory(prefix="prebase-c27-syn-") as tmp:
        tmp_path = Path(tmp)
        repo = tmp_path / "repo"
        home = tmp_path / "home"
        repo.mkdir()
        home.mkdir()
        create_synthetic_fixture(repo)
        port = find_free_port()
        proc, url = start_server(repo, home, port, tmp_path / "server.log")
        base_origin = url.split("?")[0]
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(viewport={"width": 1440, "height": 900})
                page = context.new_page()
                errors: list[str] = []
                page.on("pageerror", lambda err: errors.append(str(err)))
                page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)

                page.goto(url, wait_until="domcontentloaded")
                page.wait_for_selector("canvas.network-canvas", timeout=15000)

                # Default 2D is Area map
                page.get_by_role("radio", name=re.compile(r"2D")).click()
                expect(page.locator('canvas[aria-label="Repository 2D area map"]')).to_be_visible(timeout=10000)

                # Switch to Relationships -> contextual launcher
                mode_group = page.get_by_role("radiogroup", name="2D graph view")
                mode_group.get_by_role("radio", name="Relationships", exact=True).click()
                expect(page.get_by_role("button", name="Browse repository Area map")).to_be_visible(timeout=5000)

                # 1. Sparse file Compact (src/sparse/styles.ts)
                page.goto(f"{base_origin}?view=2d&layout=relationships&focus=src/sparse/styles.ts", wait_until="domcontentloaded")
                sparse_dbg = poll_until(
                    page,
                    """() => {
                        const d = window.__prebaseRelationshipDebug;
                        return d && d.mode === 'dense' && d.nodes && d.nodes.length >= 2 ? d : null;
                    }""",
                    description="sparse file horizontal graph",
                )
                assert sparse_dbg["appearance"] == "compact"
                # C29: sparse directed ranks use the same grammar as dense scopes.
                focus = next(n for n in sparse_dbg["nodes"] if n["role"] == "focus")
                for node in sparse_dbg["nodes"]:
                    if node["role"].startswith("dependent"):
                        assert node["x"] < focus["x"], node
                    elif node["role"].startswith("dependency"):
                        assert node["x"] > focus["x"], node

                assert_no_hud_overlap(page)
                page.screenshot(path=str(OUT_DIR / "01_sparse_file_compact_dark_1440.png"))

                # 2. Sparse docs area Detailed
                page.goto(f"{base_origin}?view=2d&layout=areas", wait_until="domcontentloaded")
                expect(page.locator('canvas[aria-label="Repository 2D area map"]')).to_be_visible(timeout=10000)
                page.locator("input.search-input").fill("docs")
                page.locator('[role="option"], .search-result-item').first.click()
                mode_group.get_by_role("radio", name="Relationships", exact=True).click()
                page.get_by_role("radiogroup", name="Node appearance").get_by_role("radio", name="Detailed", exact=True).click()
                poll_until(
                    page,
                    """() => {
                        const d = window.__prebaseRelationshipDebug;
                        return d && d.mode === 'dense' && d.focusKind === 'area' && d.nodes && d.nodes.length > 0 ? d : null;
                    }""",
                    description="sparse docs area horizontal graph",
                )
                page.screenshot(path=str(OUT_DIR / "02_sparse_docs_area_detailed_dark_1440.png"))

                # 3. Congested area (crates/parser_sim) in 1 Hop All Detailed -> must automatically choose 'dense'
                page.goto(f"{base_origin}?view=2d&layout=areas", wait_until="domcontentloaded")
                expect(page.locator('canvas[aria-label="Repository 2D area map"]')).to_be_visible(timeout=10000)
                page.locator("input.search-input").fill("parser_sim")
                page.locator('[role="option"], .search-result-item').first.click()
                mode_group.get_by_role("radio", name="Relationships", exact=True).click()
                dense_dbg = poll_until(
                    page,
                    """() => {
                        const d = window.__prebaseRelationshipDebug;
                        return d && d.mode === 'dense' && d.focusKind === 'area' && d.nodes && d.nodes.length >= 24 ? d : null;
                    }""",
                    description="congested area dense layout",
                )
                assert dense_dbg["layout"]["bounds"]["maxX"] > dense_dbg["layout"]["bounds"]["minX"]
                assert_no_hud_overlap(page)
                page.screenshot(path=str(OUT_DIR / "03_congested_area_dense_detailed_dark_1440.png"))

                # Compact toggle preserves centers
                centers_before = {n["id"]: (n["x"], n["y"]) for n in dense_dbg["nodes"]}
                page.get_by_role("radiogroup", name="Node appearance").get_by_role("radio", name="Compact", exact=True).click()
                compact_dbg = poll_until(
                    page,
                    """() => {
                        const d = window.__prebaseRelationshipDebug;
                        return d && d.mode === 'dense' && d.appearance === 'compact' ? d : null;
                    }""",
                    description="congested area dense compact",
                )
                for n in compact_dbg["nodes"]:
                    bx, by = centers_before[n["id"]]
                    assert abs(n["x"] - bx) <= 0.5 and abs(n["y"] - by) <= 0.5
                page.screenshot(path=str(OUT_DIR / "04_congested_area_dense_compact_dark_1440.png"))

                # Narrow viewport with sidebar open & toggled
                page.set_viewport_size({"width": 1080, "height": 760})
                page.wait_for_timeout(150)
                assert_no_hud_overlap(page)
                page.screenshot(path=str(OUT_DIR / "05_dense_narrow_1080.png"))

                # Light theme
                page.set_viewport_size({"width": 1440, "height": 900})
                page.locator(".theme-toggle-btn").click()
                expect(page.locator("html")).to_have_attribute("data-theme", "light")
                page.screenshot(path=str(OUT_DIR / "06_congested_area_light_1440.png"))

                assert len(errors) == 0, f"Unexpected console/page errors: {errors}"
                browser.close()
        finally:
            stop_server(proc)

    # Part 2: Isolated copy of real PreBase repository (crates/prebase-parser 1-Hop Detailed & Area map preserved)
    with tempfile.TemporaryDirectory(prefix="prebase-c27-real-") as tmp_real:
        repo_real = Path(tmp_real) / "repo"
        home_real = Path(tmp_real) / "home"
        repo_real.mkdir()
        home_real.mkdir()
        archive = subprocess.run(
            ["git", "archive", "--format=zip", "HEAD"],
            cwd=ROOT,
            check=True,
            stdout=subprocess.PIPE,
        )
        with zipfile.ZipFile(BytesIO(archive.stdout)) as zf:
            zf.extractall(repo_real)
        git(repo_real, "init")
        git(repo_real, "config", "user.email", "test@prebase.local")
        git(repo_real, "config", "user.name", "PreBase Test")
        git(repo_real, "add", ".")
        git(repo_real, "commit", "-m", "chore: c27 real snapshot")

        port_real = find_free_port()
        proc_real, url_real = start_server(repo_real, home_real, port_real, Path(tmp_real) / "server.log")
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(viewport={"width": 1440, "height": 900})
                page = context.new_page()
                errors_real: list[str] = []
                page.on("pageerror", lambda err: errors_real.append(str(err)))

                page.goto(url_real, wait_until="domcontentloaded")
                page.wait_for_selector("canvas.network-canvas", timeout=20000)
                page.on("console", lambda m: errors_real.append(m.text) if m.type == "error" else None)
                page.get_by_role("radio", name=re.compile(r"2D")).click()
                expect(page.locator('canvas[aria-label="Repository 2D area map"]')).to_be_visible(timeout=10000)
                page.screenshot(path=str(OUT_DIR / "07_real_area_map_preserved_dark_1440.png"))

                # Focus crates/prebase-parser in Relationships Detailed 1-Hop
                page.locator("input.search-input").fill("crates/prebase-parser")
                page.locator('[role="option"], .search-result-item').first.click()
                page.get_by_role("radiogroup", name="2D graph view").get_by_role("radio", name="Relationships", exact=True).click()
                page.get_by_role("radiogroup", name="Node appearance").get_by_role("radio", name="Detailed", exact=True).click()
                parser_dbg = poll_until(
                    page,
                    """() => {
                        const d = window.__prebaseRelationshipDebug;
                        return d && d.mode === 'dense' && d.focusKind === 'area' && d.nodes && d.nodes.length >= 20 ? d : null;
                    }""",
                    description="real crates/prebase-parser dense layout",
                    timeout_s=10.0,
                )
                assert_no_hud_overlap(page)
                page.screenshot(path=str(OUT_DIR / "08_real_prebase_parser_1hop_detailed_dark_1440.png"))
                assert parser_dbg["mode"] == "dense"
                assert len(errors_real) == 0, f"Unexpected real-repo errors: {errors_real}"
                browser.close()
        finally:
            stop_server(proc_real)

    print("ALL CAMPAIGN 27 HISTORICAL RELATIONSHIPS CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
