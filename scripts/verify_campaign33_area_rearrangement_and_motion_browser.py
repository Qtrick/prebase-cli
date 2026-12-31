#!/usr/bin/env python3
"""
PreBase CLI — Campaign 33 Browser Verification Suite

Verifies continuity-preserving 2D Area map collection rearrangement,
interruption safety, midpoint picking, reduced motion, live revision
invalidation, Comparison 2D parity, performance/quiescence, and real-repo
app -> graphs -> app reproduction.
"""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from browser_test_helpers import poll_until, validate_portable_fixture_paths  # noqa: E402

OUT_DIR = ROOT / "test-results" / "campaign33-browser"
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


def git(cwd: Path, *args: str, env: dict[str, str] | None = None, stage: str = "git") -> str:
    full_env = os.environ.copy()
    if env:
        full_env.update(env)
    res = subprocess.run(
        ["git", *args],
        cwd=cwd,
        env=full_env,
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        stdout_s = mask_credentials((res.stdout or "")[-2000:])
        stderr_s = mask_credentials((res.stderr or "")[-2000:])
        diag = {
            "stage": stage,
            "command": ["git", *[mask_credentials(a) for a in args]],
            "returncode": res.returncode,
            "stdout": stdout_s,
            "stderr": stderr_s,
        }
        try:
            (FAILURE_DIR / "c33_fixture_git_failure.json").write_text(
                json.dumps(diag, indent=2), encoding="utf-8"
            )
        except Exception:
            pass
        raise RuntimeError(
            f"{stage} failed (exit {res.returncode}): git {' '.join(args)}\n"
            f"stderr: {stderr_s}\nstdout: {stdout_s}"
        )
    return res.stdout.strip()


def write_file(path: Path, content: str, written_rel: list[str] | None = None, root: Path | None = None) -> None:
    if written_rel is not None and root is not None:
        written_rel.append(path.relative_to(root).as_posix())
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def build_c33_fixture(repo_dir: Path, dense: bool = True) -> None:
    """Builds a real multi-area TypeScript/Markdown repo parsed by tree-sitter."""
    git(repo_dir, "init", "-b", "main")
    git(repo_dir, "config", "user.name", "C33 Tester")
    git(repo_dir, "config", "user.email", "c33@prebase.dev")

    # src/alpha <-> src/beta, src/alpha -> src/gamma & src/gamma -> src/alpha, src/alpha -> src/delta
    write_file(repo_dir / "src/alpha/index.ts", (
        "import { betaEntry } from '../beta/index';\n"
        "import { gammaHelper } from '../gamma/core';\n"
        "import { deltaOnly } from '../delta/only';\n"
        "export const alphaMain = () => betaEntry() + gammaHelper() + deltaOnly();\n"
    ))
    write_file(repo_dir / "src/alpha/nested/index.ts", "export const nestedAlpha = () => 'nested';\n")
    write_file(repo_dir / "src/alpha/extra.ts", "import { nestedAlpha } from './nested/index'; export const ex = () => nestedAlpha();\n")

    # src/beta <-> src/alpha, src/beta -> src/gamma, src/beta <-> src/epsilon
    write_file(repo_dir / "src/beta/index.ts", (
        "import { alphaMain } from '../alpha/index';\n"
        "import { gammaHelper } from '../gamma/core';\n"
        "import { epsilonWorker } from '../epsilon/worker';\n"
        "export const betaEntry = () => gammaHelper() + epsilonWorker();\n"
        "export const callAlpha = () => alphaMain();\n"
    ))
    write_file(repo_dir / "src/beta/helper.ts", "export const betaHelper = () => 42;\n")

    # src/gamma -> src/alpha (reciprocal with alpha->gamma), plus internal file
    write_file(repo_dir / "src/gamma/core.ts", (
        "import { nestedAlpha } from '../alpha/nested/index';\n"
        "export const gammaHelper = () => nestedAlpha().length;\n"
    ))
    write_file(repo_dir / "src/gamma/sub.ts", "import { gammaHelper } from './core'; export const g2 = () => gammaHelper();\n")

    # src/delta (alpha-only neighbor)
    write_file(repo_dir / "src/delta/only.ts", "export const deltaOnly = () => 7;\n")
    write_file(repo_dir / "src/delta/delta_helper.ts", "import { deltaOnly } from './only'; export const deltaAux = () => deltaOnly() + 1;\n")

    # src/epsilon -> src/beta (beta-only neighbor, bidirectional with beta)
    write_file(repo_dir / "src/epsilon/worker.ts", (
        "import { betaHelper } from '../beta/helper';\n"
        "export const epsilonWorker = () => betaHelper() + 1;\n"
    ))
    write_file(repo_dir / "src/epsilon/support.ts", "export const epsSup = () => 3;\n")

    # Standalone area src/zeta + isolated file + unsupported doc
    write_file(repo_dir / "src/zeta/standalone.ts", "export const zeta = () => 99;\n")
    write_file(repo_dir / "src/iso/alone.ts", "export const alone = () => 0;\n")
    write_file(repo_dir / "README.md", "# Campaign 33 Fixture\n")

    if dense:
        # 52-node dense area connected to beta so Detailed + narrow layout can be verified
        lines = ["import { betaHelper } from '../beta/helper';\n"]
        for i in range(52):
            imp = "import { d0 } from './d0';\n" if i > 0 else ""
            write_file(repo_dir / f"src/dense/d{i}.ts", f"{imp}export const d{i} = () => {i};\n")
            lines.append(f"export const ref{i} = () => {i} + betaHelper();\n")
        write_file(repo_dir / "src/dense/hub.ts", "".join(lines))

    written_c1 = [
        p.relative_to(repo_dir).as_posix()
        for p in repo_dir.rglob("*")
        if p.is_file() and ".git" not in p.parts
    ]
    validate_portable_fixture_paths(written_c1)
    git(repo_dir, "add", ".", stage="c33_fixture_commit_1_add")
    git(
        repo_dir,
        "commit",
        "-m",
        "feat: initial multi-area c33 fixture",
        env={"GIT_AUTHOR_DATE": "2026-01-10T10:00:00Z", "GIT_COMMITTER_DATE": "2026-01-10T10:00:00Z"},
    )

    # Second commit for Comparison 2D parity test (changes in alpha, beta, gamma, delta, epsilon)
    write_file(repo_dir / "src/alpha/added_in_c2.ts", "import { betaHelper } from '../beta/helper'; export const a2 = () => betaHelper();\n")
    write_file(repo_dir / "src/beta/helper.ts", "export const betaHelper = () => 84;\n")
    write_file(repo_dir / "src/gamma/sub.ts", "import { gammaHelper } from './core'; export const g2 = () => gammaHelper() + 2;\n")
    write_file(repo_dir / "src/delta/delta_helper.ts", "import { deltaOnly } from './only'; export const deltaAux = () => deltaOnly() + 9;\n")
    write_file(repo_dir / "src/epsilon/support.ts", "import { betaHelper } from '../beta/helper'; export const epsSup = () => betaHelper();\n")
    written_c2 = [
        p.relative_to(repo_dir).as_posix()
        for p in repo_dir.rglob("*")
        if p.is_file() and ".git" not in p.parts
    ]
    validate_portable_fixture_paths(written_c2)
    git(repo_dir, "add", ".", stage="c33_fixture_commit_2_add")
    git(
        repo_dir,
        "commit",
        "-m",
        "feat: second commit across areas for comparison parity",
        env={"GIT_AUTHOR_DATE": "2026-01-11T10:00:00Z", "GIT_COMMITTER_DATE": "2026-01-11T10:00:00Z"},
    )


def start_server(binary: Path, repo_dir: Path, no_watch: bool = False) -> tuple[subprocess.Popen, str, Path, object]:
    import urllib.request

    port = find_free_port()
    log_dir = Path(tempfile.mkdtemp(prefix="prebase-c33-log-"))
    log_path = log_dir / "server.log"
    args = [str(binary), "--port", str(port), "--no-open"]
    if no_watch:
        args.append("--no-watch")
    args.extend(["map", str(repo_dir)])

    log_fp = log_path.open("w", encoding="utf-8")
    proc = subprocess.Popen(args, stdout=log_fp, stderr=subprocess.STDOUT)

    deadline = time.monotonic() + 20.0
    startup_url = None
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/v1/health", timeout=2) as resp:
                if resp.status == 200:
                    txt = log_path.read_text(encoding="utf-8", errors="replace")
                    if "Server running at:" in txt:
                        raw = txt.split("Server running at:")[1].splitlines()[0].strip()
                        startup_url = re.sub(r"\x1b\[[0-9;]*[a-zA-Z]", "", raw)
                        break
        except Exception:
            pass
        time.sleep(0.1)

    if not startup_url:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except Exception:
            proc.kill()
        log_fp.close()
        raise RuntimeError(f"Server failed to start; log: {mask_credentials(log_path.read_text())}")
    return proc, startup_url, log_dir, log_fp


def start_raf_recorder(page) -> None:
    page.evaluate(
        """() => {
            window.__c33Frames = [];
            window.__c33Recording = true;
            let lastGen = -1;
            const tick = () => {
                if (!window.__c33Recording) return;
                const f = window.__prebaseNormal2DOverviewDebug?.getPresentedFrame?.();
                if (f && f.frameGeneration !== lastGen) {
                    lastGen = f.frameGeneration;
                    window.__c33Frames.push({ t: performance.now(), frame: f });
                }
                if (window.__c33Frames.length < 180) {
                    requestAnimationFrame(tick);
                }
            };
            requestAnimationFrame(tick);
        }"""
    )


def stop_raf_recorder(page) -> list[dict]:
    return page.evaluate(
        """() => {
            window.__c33Recording = false;
            return window.__c33Frames || [];
        }"""
    )


def wait_area_settled(page, timeout_s: float = 6.0) -> dict:
    return poll_until(
        page,
        """() => {
            const dbg = window.__prebaseNormal2DOverviewDebug;
            const gp = window.__prebaseGraphPresentation;
            const f = dbg?.getPresentedFrame?.();
            if (!dbg || !gp || !f) return null;
            if (f.phase !== 'settled' || gp.transitionPhase !== 'settled') return null;
            if ((dbg.getAreas?.() || []).length === 0) return null;
            return f;
        }""",
        timeout_s=timeout_s,
        interval_s=0.04,
        description="area map settled",
    )


def canvas_rect(page, selector: str = "[data-testid='normal-2d-area-map'] canvas") -> dict:
    return page.evaluate(
        """(sel) => {
            const c = document.querySelector(sel);
            const r = c?.getBoundingClientRect();
            return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
        }""",
        selector,
    )


def hub_by_area(frame: dict, area_id: str) -> dict | None:
    return next((h for h in frame["hubs"] if h["areaId"] == area_id), None)


def edge_by_id(frame: dict, edge_id: str) -> dict | None:
    return next((e for e in frame["edges"] if e["id"] == edge_id), None)


def assert_point_on_circle_boundary(px: float, py: float, cx: float, cy: float, r: float, tol: float = 1.5) -> None:
    dist = math.hypot(px - cx, py - cy)
    assert abs(dist - r) <= tol, f"Expected boundary attachment dist={dist:.2f} near r={r:.2f} (±{tol})"


def point_to_segment_distance(px: float, py: float, x1: float, y1: float, x2: float, y2: float) -> float:
    dx = x2 - x1
    dy = y2 - y1
    len_sq = dx * dx + dy * dy
    if len_sq == 0.0:
        return math.hypot(px - x1, py - y1)
    t = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / len_sq))
    return math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))


def is_point_clear_of_pickable_targets(px: float, py: float, frame: dict, margin: float = 1.5) -> bool:
    for h in frame.get("hubs", []):
        if not h.get("pickable"):
            continue
        hit_r = max(float(h["radiusPx"]) + 6.0, 11.0) + margin
        if math.hypot(px - float(h["sx"]), py - float(h["sy"])) <= hit_r:
            return False
    for n in frame.get("nodes", []):
        if not n.get("pickable"):
            continue
        if n.get("shape") == "circle":
            hit_r = max(float(n["widthPx"]) / 2.0 + 6.0, 11.0) + margin
            if math.hypot(px - float(n["sx"]), py - float(n["sy"])) <= hit_r:
                return False
        else:
            dx = max(0.0, abs(px - float(n["sx"])) - float(n["widthPx"]) / 2.0)
            dy = max(0.0, abs(py - float(n["sy"])) - float(n["heightPx"]) / 2.0)
            if math.hypot(dx, dy) <= 6.0 + margin:
                return False
    for e in frame.get("edges", []):
        if not e.get("pickable"):
            continue
        pts = e.get("points") or []
        for idx in range(1, len(pts)):
            d = point_to_segment_distance(
                px,
                py,
                float(pts[idx - 1]["x"]),
                float(pts[idx - 1]["y"]),
                float(pts[idx]["x"]),
                float(pts[idx]["y"]),
            )
            if d <= 7.0 + margin:
                return False
    return True


def find_ghost_only_canvas_point(page, frame: dict, ghost_hub: dict, rect: dict) -> tuple[float, float] | None:
    gx = float(ghost_hub["sx"])
    gy = float(ghost_hub["sy"])
    r = float(ghost_hub["radiusPx"])
    candidates: list[tuple[float, float]] = [(gx, gy)]
    for frac in (0.35, 0.65, 0.85):
        for step in range(12):
            ang = (2.0 * math.pi * step) / 12.0
            candidates.append((gx + frac * r * math.cos(ang), gy + frac * r * math.sin(ang)))

    w = float(rect["width"])
    h = float(rect["height"])
    rx = float(rect["x"])
    ry = float(rect["y"])
    for cx, cy in candidates:
        if cx < 2.0 or cx > w - 2.0 or cy < 2.0 or cy > h - 2.0:
            continue
        if not is_point_clear_of_pickable_targets(cx, cy, frame, margin=1.5):
            continue
        is_canvas_top = page.evaluate(
            """([vx, vy]) => {
                const canvas = document.querySelector("[data-testid='normal-2d-area-map'] canvas");
                const el = document.elementFromPoint(vx, vy);
                return Boolean(canvas && el === canvas);
            }""",
            [rx + cx, ry + cy],
        )
        if is_canvas_top:
            return (cx, cy)
    return None


def main() -> None:
    binary = resolve_binary()
    fixture_dir = Path(tempfile.mkdtemp(prefix="prebase-c33-fixture-"))
    real_clone_dir = Path(tempfile.mkdtemp(prefix="prebase-c33-real-"))
    log_dirs: list[Path] = []
    log_fps: list = []
    procs: list[subprocess.Popen] = []
    metrics_report: dict[str, object] = {}

    def dump_failure(page, name: str, exc: Exception, errors: list[str]) -> None:
        try:
            page.screenshot(path=str(FAILURE_DIR / f"c33_{name}_failure.png"))
        except Exception:
            pass
        try:
            payload = {
                "stage": name,
                "error": mask_credentials(str(exc)),
                "pageerrors": [mask_credentials(e) for e in errors[-20:]],
            }
            (FAILURE_DIR / f"c33_{name}_diagnostics.json").write_text(
                json.dumps(payload, indent=2), encoding="utf-8"
            )
        except Exception:
            pass

    try:
        build_c33_fixture(fixture_dir, dense=True)
        proc, startup_url, log_dir, log_fp = start_server(binary, fixture_dir, no_watch=False)
        procs.append(proc)
        log_dirs.append(log_dir)
        log_fps.append(log_fp)

        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            console_errors: list[str] = []
            page.on("pageerror", lambda e: console_errors.append(mask_credentials(str(e))))

            try:
                page.goto(startup_url, wait_until="domcontentloaded", timeout=20000)
                page.wait_for_selector(".status-indicator:has-text('Index Ready')", timeout=30000)

                # Switch to 2D Area map (Compact, Auto)
                page.locator("button.mode-btn:has-text('2D Graph')").click()
                page.locator(".network-2d-mode-bar").get_by_role("radio", name="Area map", exact=True).click()
                page.wait_for_selector("[data-testid='normal-2d-area-map'] canvas", timeout=15000)
                f_overview = wait_area_settled(page)
                page.screenshot(path=str(OUT_DIR / "01-fixture-overview-compact.png"))

                # Case 4a: Overview -> src/alpha
                rect = canvas_rect(page)
                alpha_ov = hub_by_area(f_overview, "src/alpha")
                assert alpha_ov is not None
                start_raf_recorder(page)
                page.mouse.click(rect["x"] + alpha_ov["sx"], rect["y"] + alpha_ov["sy"])
                f_alpha = wait_area_settled(page)
                ov_to_a_frames = stop_raf_recorder(page)
                assert any(r["frame"]["phase"] == "animating" for r in ov_to_a_frames), (
                    "Overview -> alpha must animate smoothly"
                )
                assert hub_by_area(f_alpha, "src/zeta") is None
                assert hub_by_area(f_alpha, "src/delta") is not None
                page.screenshot(path=str(OUT_DIR / "02-fixture-alpha-compact.png"))

                # Case 1: src/alpha -> src/beta (Compact, Auto)
                beta_in_a = hub_by_area(f_alpha, "src/beta")
                delta_in_a = hub_by_area(f_alpha, "src/delta")
                gamma_in_a = hub_by_area(f_alpha, "src/gamma")
                assert beta_in_a and delta_in_a and gamma_in_a

                start_raf_recorder(page)
                page.mouse.click(rect["x"] + beta_in_a["sx"], rect["y"] + beta_in_a["sy"])
                f_beta = wait_area_settled(page)
                a_to_b_frames = stop_raf_recorder(page)

                anim_ab = [r["frame"] for r in a_to_b_frames if r["frame"]["phase"] == "animating"]
                assert len(anim_ab) >= 2, f"Expected >=2 animating frames in A->B, got {len(anim_ab)}"
                # First animating frame must preserve source coordinates within 1 CSS px (or small dt move)
                first_ab = anim_ab[0]
                if first_ab["progress"] < 0.08:
                    assert math.hypot(
                        hub_by_area(first_ab, "src/alpha")["sx"] - hub_by_area(f_alpha, "src/alpha")["sx"],
                        hub_by_area(first_ab, "src/alpha")["sy"] - hub_by_area(f_alpha, "src/alpha")["sy"],
                    ) <= 1.2
                # Exiting src/delta must stay stationary <= 0.75 CSS px and be non-pickable
                exiting_delta_frames = [hub_by_area(fr, "src/delta") for fr in anim_ab if hub_by_area(fr, "src/delta")]
                assert len(exiting_delta_frames) >= 1, "Exiting delta should be observed fading"
                for d_fr in exiting_delta_frames:
                    assert d_fr["phase"] == "exiting"
                    assert d_fr["pickable"] is False
                    assert math.hypot(d_fr["sx"] - delta_in_a["sx"], d_fr["sy"] - delta_in_a["sy"]) <= 0.75
                    assert math.hypot(d_fr["labelAnchorX"] - delta_in_a["labelAnchorX"], d_fr["labelAnchorY"] - delta_in_a["labelAnchorY"]) <= 0.75
                assert hub_by_area(f_beta, "src/delta") is None

                # Entering src/epsilon must stay stationary at target <= 0.75 CSS px
                eps_target = hub_by_area(f_beta, "src/epsilon")
                assert eps_target is not None
                entering_eps_frames = [hub_by_area(fr, "src/epsilon") for fr in anim_ab if hub_by_area(fr, "src/epsilon")]
                assert len(entering_eps_frames) >= 1
                for e_fr in entering_eps_frames:
                    assert e_fr["phase"] == "entering"
                    assert math.hypot(e_fr["sx"] - eps_target["sx"], e_fr["sy"] - eps_target["sy"]) <= 0.75
                    assert e_fr["pickable"] == (e_fr["alpha"] >= 0.5)

                # Edge boundary attachment & classification during A->B
                for fr in anim_ab:
                    a_h = hub_by_area(fr, "src/alpha")
                    b_h = hub_by_area(fr, "src/beta")
                    g_h = hub_by_area(fr, "src/gamma")
                    # Shared edge alpha->beta attached at both moving endpoints
                    sh_e = next((e for e in fr["edges"] if e["sourceAreaId"] == "src/alpha" and e["targetAreaId"] == "src/beta"), None)
                    if sh_e and a_h and b_h:
                        assert sh_e["classKind"] == "shared"
                        assert_point_on_circle_boundary(sh_e["points"][0]["x"], sh_e["points"][0]["y"], a_h["sx"], a_h["sy"], a_h["radiusPx"], 1.5)
                        assert_point_on_circle_boundary(sh_e["points"][-1]["x"], sh_e["points"][-1]["y"], b_h["sx"], b_h["sy"], b_h["radiusPx"], 1.5)
                    # Retracting edge alpha->delta attached to surviving alpha
                    ret_e = next((e for e in fr["edges"] if e["sourceAreaId"] == "src/alpha" and e["targetAreaId"] == "src/delta"), None)
                    if ret_e and a_h:
                        assert ret_e["classKind"] == "retract_to_source"
                        assert ret_e["trimStart"] == 0
                        assert_point_on_circle_boundary(ret_e["points"][0]["x"], ret_e["points"][0]["y"], a_h["sx"], a_h["sy"], a_h["radiusPx"], 1.5)
                    # Fade-tracking edge alpha->gamma (both survive, removed by beta scope)
                    ft_e = next((e for e in fr["edges"] if e["sourceAreaId"] == "src/alpha" and e["targetAreaId"] == "src/gamma"), None)
                    if ft_e and a_h and g_h:
                        assert ft_e["classKind"] == "fade_tracking"
                        assert_point_on_circle_boundary(ft_e["points"][0]["x"], ft_e["points"][0]["y"], a_h["sx"], a_h["sy"], a_h["radiusPx"], 1.5)
                        assert_point_on_circle_boundary(ft_e["points"][-1]["x"], ft_e["points"][-1]["y"], g_h["sx"], g_h["sy"], g_h["radiusPx"], 1.5)
                    # Extending edge beta->epsilon attached to surviving beta
                    ext_e = next((e for e in fr["edges"] if e["sourceAreaId"] == "src/beta" and e["targetAreaId"] == "src/epsilon"), None)
                    if ext_e and b_h:
                        assert ext_e["classKind"] == "extend_from_source"
                        assert ext_e["trimStart"] == 0
                        assert_point_on_circle_boundary(ext_e["points"][0]["x"], ext_e["points"][0]["y"], b_h["sx"], b_h["sy"], b_h["radiusPx"], 1.5)

                # Save midpoint screenshot during B->A (Case 2)
                alpha_in_b = hub_by_area(f_beta, "src/alpha")
                assert alpha_in_b
                start_raf_recorder(page)
                page.mouse.click(rect["x"] + alpha_in_b["sx"], rect["y"] + alpha_in_b["sy"])
                time.sleep(0.24)
                page.screenshot(path=str(OUT_DIR / "03-fixture-midpoint-b-to-a.png"))
                f_alpha_2 = wait_area_settled(page)
                b_to_a_frames = stop_raf_recorder(page)
                anim_ba = [r["frame"] for r in b_to_a_frames if r["frame"]["phase"] == "animating"]
                assert len(anim_ba) >= 1
                assert hub_by_area(f_alpha_2, "src/epsilon") is None
                assert hub_by_area(f_alpha_2, "src/delta") is not None

                # Case 3: Clicking already-focused src/alpha starts NO transition; Inspector & Search switch area smoothly
                alpha_same = hub_by_area(f_alpha_2, "src/alpha")
                page.mouse.click(rect["x"] + alpha_same["sx"], rect["y"] + alpha_same["sy"])
                time.sleep(0.15)
                f_same = wait_area_settled(page)
                assert f_same["transitionGeneration"] == f_alpha_2["transitionGeneration"], "Same-area click must not restart transition"

                # Inspector Back to all areas -> Overview, then Inspector Area pill -> src/beta
                start_raf_recorder(page)
                page.locator(".inspector-panel .area-back-btn").click()
                f_via_insp_back = wait_area_settled(page)
                insp_back_frames = stop_raf_recorder(page)
                assert f_via_insp_back["toScopeKey"].startswith("__all__:")
                assert any(r["frame"]["phase"] == "animating" for r in insp_back_frames)

                start_raf_recorder(page)
                page.locator(".inspector-panel .area-pill-card", has_text="beta").first.click()
                f_via_insp = wait_area_settled(page)
                insp_frames = stop_raf_recorder(page)
                assert f_via_insp["toScopeKey"].startswith("src/beta:")
                assert any(r["frame"]["phase"] == "animating" for r in insp_frames)

                # Search -> select src/alpha area result smoothly
                search_input = page.locator(".search-input")
                search_input.fill("alpha")
                page.wait_for_selector("#search-dropdown-list", timeout=5000)
                start_raf_recorder(page)
                page.locator("#search-dropdown-list .search-item", has_text="alpha").first.click()
                f_via_search = wait_area_settled(page)
                search_frames = stop_raf_recorder(page)
                assert f_via_search["toScopeKey"].startswith("src/alpha:")
                assert any(r["frame"]["phase"] == "animating" for r in search_frames)

                # Case 4b: Return to All areas via local X and verify 2D stays active and overview camera restored
                start_raf_recorder(page)
                page.get_by_role("button", name="Return to 2D overview", exact=True).click()
                f_ret_ov = wait_area_settled(page)
                stop_raf_recorder(page)
                assert f_ret_ov["toScopeKey"].startswith("__all__:")
                assert page.locator("[data-testid='normal-2d-area-map'] canvas").is_visible()
                assert abs(f_ret_ov["viewport"]["k"] - f_overview["viewport"]["k"]) < 1e-3

                # Case 5 & 6: Detailed mode + 52-node dense area + narrow 1080x760 light/dark
                page.get_by_role("button", name="Detailed", exact=True).click()
                f_det_all = wait_area_settled(page)
                assert len(f_det_all["logicalTargetFileIds"]) >= 64, f"Expected >=64 files, got {len(f_det_all['logicalTargetFileIds'])}"
                beta_det = hub_by_area(f_det_all, "src/beta")
                assert beta_det
                start_raf_recorder(page)
                page.mouse.click(rect["x"] + beta_det["sx"], rect["y"] + beta_det["sy"])
                f_det_beta = wait_area_settled(page)
                det_frames = stop_raf_recorder(page)
                frame_times_ms = [
                    det_frames[i]["t"] - det_frames[i - 1]["t"]
                    for i in range(1, len(det_frames))
                ]
                metrics_report["dense_detailed_frame_dt_p50"] = round(statistics.median(frame_times_ms), 2) if frame_times_ms else 0
                page.screenshot(path=str(OUT_DIR / "04-fixture-detailed-beta-dense-dark-1440.png"))

                # Narrow 1080x760 light theme
                page.set_viewport_size({"width": 1080, "height": 760})
                page.locator("button.theme-toggle-btn").click()
                time.sleep(0.4)
                f_det_narrow = wait_area_settled(page)
                assert len(f_det_narrow["logicalTargetFileIds"]) >= 60
                page.screenshot(path=str(OUT_DIR / "05-fixture-detailed-beta-light-1080.png"))

                # Restore dark 1440x900 Compact
                page.locator("button.theme-toggle-btn").click()
                time.sleep(0.4)
                page.set_viewport_size({"width": 1440, "height": 900})
                page.get_by_role("button", name="Compact", exact=True).click()
                wait_area_settled(page)
                page.get_by_role("button", name="Return to 2D overview", exact=True).click()
                f_ov2 = wait_area_settled(page)
                rect = canvas_rect(page)

                # Case 7: Midpoint hover & click (shared pickable; exiting non-pickable)
                # Run in an isolated browser context with Playwright Clock installed before page load so
                # the short 520ms rearrangement window can be observed deterministically at an explicit
                # exiting-ghost frame without altering production animation timings or other real-time cases.
                # Reuse the authenticated session cookie via storage_state because the single-use bootstrap
                # URL was already redeemed by the primary context.
                base_app_url = startup_url.split("?", 1)[0]
                clock_context = browser.new_context(
                    viewport={"width": 1440, "height": 900},
                    storage_state=context.storage_state(),
                )
                clock_page = clock_context.new_page()
                clock_page.on("pageerror", lambda e: console_errors.append(mask_credentials(str(e))))
                try:
                    clock_page.clock.install()
                    clock_page.goto(base_app_url, wait_until="domcontentloaded", timeout=20000)
                    clock_page.wait_for_selector(".status-indicator:has-text('Index Ready')", timeout=30000)
                    clock_page.locator("button.mode-btn:has-text('2D Graph')").click()
                    clock_page.locator(".network-2d-mode-bar").get_by_role("radio", name="Area map", exact=True).click()
                    clock_page.wait_for_selector("[data-testid='normal-2d-area-map'] canvas", timeout=15000)
                    f_ov_c7 = wait_area_settled(clock_page)
                    assert f_ov_c7["toScopeKey"].startswith("__all__:")
                    c7_rect = canvas_rect(clock_page)
                    alpha_ov_c7 = hub_by_area(f_ov_c7, "src/alpha")
                    assert alpha_ov_c7 is not None
                    clock_page.mouse.click(c7_rect["x"] + alpha_ov_c7["sx"], c7_rect["y"] + alpha_ov_c7["sy"])
                    f_a3 = wait_area_settled(clock_page)
                    assert f_a3["toScopeKey"].startswith("src/alpha:compact"), f"Expected alpha compact scope, got {f_a3['toScopeKey']}"
                    beta_a3 = hub_by_area(f_a3, "src/beta")
                    delta_a3 = hub_by_area(f_a3, "src/delta")
                    assert beta_a3 is not None and delta_a3 is not None
                    gen_a3 = f_a3["transitionGeneration"]

                    now_s = clock_page.evaluate("() => Date.now() / 1000.0")
                    clock_page.clock.pause_at(now_s + 0.05)
                    c7_rect = canvas_rect(clock_page)
                    clock_page.mouse.click(c7_rect["x"] + beta_a3["sx"], c7_rect["y"] + beta_a3["sy"])

                    mid_snap = None
                    delta_mid = None
                    ghost_pt = None
                    for elapsed_ms in range(100, 281, 20):
                        step_ms = 100 if elapsed_ms == 100 else 20
                        clock_page.clock.run_for(step_ms)
                        cand = clock_page.evaluate("() => window.__prebaseNormal2DOverviewDebug.getPresentedFrame()")
                        if (
                            cand
                            and cand["transitionGeneration"] == gen_a3 + 1
                            and cand["fromScopeKey"].startswith("src/alpha:")
                            and cand["toScopeKey"].startswith("src/beta:")
                            and cand["phase"] == "animating"
                        ):
                            d_cand = hub_by_area(cand, "src/delta")
                            if (
                                d_cand
                                and d_cand["phase"] == "exiting"
                                and d_cand["pickable"] is False
                                and d_cand["alpha"] >= 0.25
                            ):
                                c7_rect = canvas_rect(clock_page)
                                pt = find_ghost_only_canvas_point(clock_page, cand, d_cand, c7_rect)
                                if pt is not None:
                                    mid_snap = cand
                                    delta_mid = d_cand
                                    ghost_pt = pt
                                    break

                    assert mid_snap is not None and delta_mid is not None and ghost_pt is not None, (
                        "Failed to observe deterministic A->B mid-transition with visible non-pickable exiting src/delta "
                        f"(last frame={clock_page.evaluate('() => window.__prebaseNormal2DOverviewDebug.getPresentedFrame()')})"
                    )
                    assert math.hypot(delta_mid["sx"] - delta_a3["sx"], delta_mid["sy"] - delta_a3["sy"]) <= 0.75

                    clock_page.evaluate(
                        """() => {
                            const canvas = document.querySelector("[data-testid='normal-2d-area-map'] canvas");
                            window.__c33Case7Events = [];
                            const rec = (kind) => (e) => {
                                const fr = window.__prebaseNormal2DOverviewDebug?.getPresentedFrame?.();
                                window.__c33Case7Events.push({
                                    kind,
                                    targetIsCanvas: e.target === canvas,
                                    clientX: e.clientX,
                                    clientY: e.clientY,
                                    frameGen: fr?.frameGeneration ?? null,
                                    transGen: fr?.transitionGeneration ?? null,
                                });
                            };
                            canvas.addEventListener("pointermove", rec("pointermove"), { capture: true });
                            canvas.addEventListener("pointerdown", rec("pointerdown"), { capture: true });
                        }"""
                    )

                    gx, gy = ghost_pt
                    clock_page.mouse.move(c7_rect["x"] + gx, c7_rect["y"] + gy)
                    clock_page.clock.run_for(16)
                    events_after_move = clock_page.evaluate("() => window.__c33Case7Events || []")
                    assert any(
                        ev["kind"] == "pointermove"
                        and ev["targetIsCanvas"] is True
                        and ev["transGen"] == gen_a3 + 1
                        for ev in events_after_move
                    ), f"Ghost pointermove did not hit canvas during transition gen {gen_a3 + 1}: {events_after_move}"

                    mid_after_move = clock_page.evaluate("() => window.__prebaseNormal2DOverviewDebug.getPresentedFrame()")
                    assert mid_after_move["transitionGeneration"] == gen_a3 + 1
                    assert mid_after_move["phase"] == "animating"
                    delta_after_move = hub_by_area(mid_after_move, "src/delta")
                    assert delta_after_move is not None and delta_after_move["phase"] == "exiting"
                    assert delta_after_move["pickable"] is False
                    assert is_point_clear_of_pickable_targets(gx, gy, mid_after_move, margin=0.5), (
                        "Active pickable target overlapped ghost sample before cursor read"
                    )

                    cur_ghost = clock_page.evaluate(
                        "() => document.querySelector('[data-testid=\"normal-2d-area-map\"] canvas')?.style.cursor"
                    )
                    assert cur_ghost != "pointer", f"Exiting ghost must not expose pointer cursor (got {cur_ghost!r})"
                    assert clock_page.locator(".graph-hover-tooltip").count() == 0, (
                        "Exiting ghost must not open a hover tooltip"
                    )

                    # Click exiting ghost -> must NOT select src/delta
                    clock_page.mouse.click(c7_rect["x"] + gx, c7_rect["y"] + gy)
                    clock_page.clock.run_for(16)
                    events_after_click = clock_page.evaluate("() => window.__c33Case7Events || []")
                    assert any(
                        ev["kind"] == "pointerdown"
                        and ev["targetIsCanvas"] is True
                        and ev["transGen"] == gen_a3 + 1
                        for ev in events_after_click
                    ), f"Ghost pointerdown did not hit canvas during transition gen {gen_a3 + 1}: {events_after_click}"
                    mid_after_click = clock_page.evaluate("() => window.__prebaseNormal2DOverviewDebug.getPresentedFrame()")
                    assert mid_after_click["transitionGeneration"] == gen_a3 + 1, (
                        f"Clicking exiting ghost unexpectedly changed transitionGeneration to {mid_after_click['transitionGeneration']}"
                    )
                    assert mid_after_click["toScopeKey"].startswith("src/beta:"), (
                        f"Clicking exiting ghost unexpectedly changed scope to {mid_after_click['toScopeKey']}"
                    )

                    # Hover & click shared src/gamma at its current live coordinate during the same transition -> retargets to gamma
                    c7_rect = canvas_rect(clock_page)
                    gamma_mid = hub_by_area(mid_after_click, "src/gamma")
                    assert gamma_mid is not None and gamma_mid["phase"] == "shared" and gamma_mid["pickable"] is True
                    clock_page.mouse.move(c7_rect["x"] + gamma_mid["sx"], c7_rect["y"] + gamma_mid["sy"])
                    clock_page.clock.run_for(16)
                    cur_gamma = clock_page.evaluate(
                        "() => document.querySelector('[data-testid=\"normal-2d-area-map\"] canvas')?.style.cursor"
                    )
                    assert cur_gamma == "pointer", f"Shared pickable gamma must expose pointer cursor (got {cur_gamma!r})"
                    clock_page.mouse.click(c7_rect["x"] + gamma_mid["sx"], c7_rect["y"] + gamma_mid["sy"])
                    clock_page.clock.resume()
                    f_post_mid = wait_area_settled(clock_page)
                    assert f_post_mid["toScopeKey"].startswith("src/gamma:"), (
                        f"Expected midpoint gamma click to retarget to src/gamma, got {f_post_mid['toScopeKey']}"
                    )
                    assert f_post_mid["transitionGeneration"] > gen_a3 + 1
                    metrics_report["case7_delta_mid_alpha"] = round(float(delta_mid["alpha"]), 3)
                    metrics_report["case7_mid_progress"] = round(float(mid_snap["progress"]), 3)
                    metrics_report["case7_ghost_cursor"] = cur_ghost
                    metrics_report["case7_gamma_cursor"] = cur_gamma
                except Exception as exc:
                    dump_failure(clock_page, "case7", exc, console_errors)
                    raise
                finally:
                    clock_context.close()

                # Case 8: Rapid A -> B -> C -> A interruption & quiescence
                all_areas_c8 = page.get_by_role("button", name="All areas", exact=True)
                if all_areas_c8.count() > 0 and all_areas_c8.first.is_visible():
                    all_areas_c8.first.click()
                f_ov3 = wait_area_settled(page)
                rect = canvas_rect(page)
                a3 = hub_by_area(f_ov3, "src/alpha")
                page.mouse.click(rect["x"] + a3["sx"], rect["y"] + a3["sy"])
                time.sleep(0.10)
                mid1 = page.evaluate("() => window.__prebaseNormal2DOverviewDebug.getPresentedFrame()")
                b_m1 = hub_by_area(mid1, "src/beta")
                if b_m1 and b_m1["pickable"]:
                    page.mouse.click(rect["x"] + b_m1["sx"], rect["y"] + b_m1["sy"])
                    time.sleep(0.10)
                mid2 = page.evaluate("() => window.__prebaseNormal2DOverviewDebug.getPresentedFrame()")
                g_m2 = hub_by_area(mid2, "src/gamma")
                if g_m2 and g_m2["pickable"]:
                    page.mouse.click(rect["x"] + g_m2["sx"], rect["y"] + g_m2["sy"])
                    time.sleep(0.08)
                # Return back to alpha via inspector/canvas
                mid3 = page.evaluate("() => window.__prebaseNormal2DOverviewDebug.getPresentedFrame()")
                a_m3 = hub_by_area(mid3, "src/alpha")
                if a_m3 and a_m3["pickable"]:
                    page.mouse.click(rect["x"] + a_m3["sx"], rect["y"] + a_m3["sy"])
                f_rapid_final = wait_area_settled(page)
                # Verify quiescence (generation stops advancing)
                gen0 = f_rapid_final["frameGeneration"]
                time.sleep(0.25)
                gen1 = page.evaluate("() => window.__prebaseNormal2DOverviewDebug.getFrameGeneration()")
                assert gen1 == gen0, f"RAF must quiesce after settlement (gen0={gen0}, gen1={gen1})"

                # Case 9: Direct user wheel/pan/zoom/fit during rearrangement
                b_in_r = hub_by_area(f_rapid_final, "src/beta")
                if b_in_r:
                    page.mouse.click(rect["x"] + b_in_r["sx"], rect["y"] + b_in_r["sy"])
                    time.sleep(0.12)
                    page.mouse.move(rect["x"] + rect["width"] / 2, rect["y"] + rect["height"] / 2)
                    page.mouse.wheel(0, -180)
                    f_after_wheel = wait_area_settled(page)
                    assert f_after_wheel["phase"] == "settled"
                page.locator("#fitView").click()
                wait_area_settled(page)

                # Case 10: Reduced motion (Playwright emulate_media reduced_motion='reduce')
                page.emulate_media(reduced_motion="reduce")
                page.get_by_role("button", name="All areas", exact=True).click()
                f_rm_ov = wait_area_settled(page)
                a_rm = hub_by_area(f_rm_ov, "src/alpha")
                start_raf_recorder(page)
                page.mouse.click(rect["x"] + a_rm["sx"], rect["y"] + a_rm["sy"])
                f_rm_a = wait_area_settled(page)
                rm_frames = stop_raf_recorder(page)
                assert not any(r["frame"]["phase"] == "animating" for r in rm_frames), (
                    "Reduced motion must commit immediately without animation frames"
                )
                assert f_rm_a["toScopeKey"].startswith("src/alpha:")
                page.emulate_media(reduced_motion="no-preference")

                # Case 11: Navigation 3D <-> 2D and Live filesystem revision update clears ghosts
                page.locator("button.mode-btn:has-text('3D Overview')").click()
                time.sleep(0.25)
                page.locator("button.mode-btn:has-text('2D Graph')").click()
                f_back2d = wait_area_settled(page)
                # Write a new file to trigger live watcher revision bump
                write_file(fixture_dir / "src/live_added/mod.ts", "export const liveMod = () => 123;\n")
                all_areas_btn = page.get_by_role("button", name="All areas", exact=True)
                if all_areas_btn.count() > 0 and all_areas_btn.first.is_visible():
                    all_areas_btn.first.click()
                f_live = poll_until(
                    page,
                    """() => {
                        const f = window.__prebaseNormal2DOverviewDebug?.getPresentedFrame?.();
                        if (!f || f.phase !== 'settled') return null;
                        return f.hubs.some(h => h.areaId === 'src/live_added') ? f : null;
                    }""",
                    timeout_s=15.0,
                    description="live watcher updated Area map with src/live_added",
                )
                assert hub_by_area(f_live, "src/live_added") is not None

                # Case 12: Comparison 2D parity (History -> Compare commits -> switch area focus)
                page.locator(".bottom-nav-item:has-text('History')").click()
                page.wait_for_selector(".temporal-canvas-container canvas", timeout=15000)
                poll_until(
                    page,
                    "() => !!window.__prebaseTemporalDebug && window.__prebaseTemporalDebug.getLayout().nodes.length >= 2",
                    timeout_s=10.0,
                    description="history commits loaded",
                )
                page.locator("button.history-compare-trigger-btn").click()
                page.wait_for_selector(".history-compare-pane", timeout=10000)
                t_pos0 = page.evaluate("() => window.__prebaseTemporalDebug.getScreenPosition(0)")
                t_pos1 = page.evaluate("() => window.__prebaseTemporalDebug.getScreenPosition(1)")
                t_rect = canvas_rect(page, ".temporal-canvas-container canvas")
                page.mouse.click(t_rect["x"] + t_pos0["x"], t_rect["y"] + t_pos0["y"])
                time.sleep(0.12)
                page.mouse.click(t_rect["x"] + t_pos1["x"], t_rect["y"] + t_pos1["y"])
                right_graph_tab = page.locator(".history-detail-tabs [role='tab']", has_text="Graph")
                right_graph_tab.wait_for(state="visible", timeout=15000)
                right_graph_tab.click()
                page.wait_for_selector("[data-testid='history-embedded-network-graph']", timeout=15000)
                f_comp0 = poll_until(
                    page,
                    """() => {
                        const f = window.__prebaseHistoryCompare2DDebug?.getPresentedFrame?.();
                        return f && f.phase === 'settled' && f.hubs.length >= 2 ? f : null;
                    }""",
                    timeout_s=10.0,
                    description="comparison 2D settled",
                )
                alpha_cmp = hub_by_area(f_comp0, "src/alpha")
                assert alpha_cmp is not None
                c_rect = canvas_rect(page, ".history-2d-canvas")
                page.mouse.click(c_rect["x"] + alpha_cmp["sx"], c_rect["y"] + alpha_cmp["sy"])
                f_comp_a = poll_until(
                    page,
                    """() => {
                        const f = window.__prebaseHistoryCompare2DDebug?.getPresentedFrame?.();
                        return f && f.phase === 'settled' && f.toScopeKey.startsWith('src/alpha:') ? f : null;
                    }""",
                    timeout_s=10.0,
                    description="comparison 2D focused on src/alpha",
                )
                beta_cmp = hub_by_area(f_comp_a, "src/beta")
                assert beta_cmp is not None
                page.mouse.click(c_rect["x"] + beta_cmp["sx"], c_rect["y"] + beta_cmp["sy"])
                poll_until(
                    page,
                    """() => {
                        const f = window.__prebaseHistoryCompare2DDebug?.getPresentedFrame?.();
                        return f && f.phase === 'settled' && f.toScopeKey.startsWith('src/beta:') ? f : null;
                    }""",
                    timeout_s=10.0,
                    description="comparison 2D switched focus alpha -> beta",
                )
                page.screenshot(path=str(OUT_DIR / "06-comparison-2d-area-focus.png"))

                assert not console_errors, f"Unexpected page errors: {console_errors}"
            except Exception as exc:
                dump_failure(page, "fixture", exc, console_errors)
                raise
            finally:
                browser.close()

        # Case 13: Real repository app -> graphs -> app on isolated clone
        subprocess.check_call(["git", "clone", ".", str(real_clone_dir)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        proc2, startup_url2, log_dir2, log_fp2 = start_server(binary, real_clone_dir, no_watch=True)
        procs.append(proc2)
        log_dirs.append(log_dir2)
        log_fps.append(log_fp2)

        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            real_errors: list[str] = []
            page.on("pageerror", lambda e: real_errors.append(mask_credentials(str(e))))
            try:
                page.goto(startup_url2, wait_until="domcontentloaded", timeout=20000)
                page.wait_for_selector(".status-indicator:has-text('Index Ready')", timeout=30000)
                page.locator("button.mode-btn:has-text('2D Graph')").click()
                page.locator(".network-2d-mode-bar").get_by_role("radio", name="Area map", exact=True).click()
                page.wait_for_selector("[data-testid='normal-2d-area-map'] canvas", timeout=15000)
                f_real_ov = wait_area_settled(page)
                r_rect = canvas_rect(page)

                app_h = hub_by_area(f_real_ov, "frontend/src/app")
                assert app_h
                page.mouse.click(r_rect["x"] + app_h["sx"], r_rect["y"] + app_h["sy"])
                f_real_app = wait_area_settled(page)
                app_hint = page.locator(".graph-context-hint").text_content() or ""
                assert "of" in app_hint and "areas" in app_hint, f"Expected scoped area caption, got: {app_hint!r}"
                page.screenshot(path=str(OUT_DIR / "07-real-repo-app-before.png"))

                # app -> graphs
                graphs_in_app = hub_by_area(f_real_app, "frontend/src/graphs")
                src_in_app = hub_by_area(f_real_app, "src")
                assert graphs_in_app is not None
                start_raf_recorder(page)
                page.mouse.click(r_rect["x"] + graphs_in_app["sx"], r_rect["y"] + graphs_in_app["sy"])
                time.sleep(0.24)
                page.screenshot(path=str(OUT_DIR / "08-real-repo-app-to-graphs-midpoint.png"))
                f_real_graphs = wait_area_settled(page)
                real_ab_frames = stop_raf_recorder(page)
                page.screenshot(path=str(OUT_DIR / "09-real-repo-graphs-after.png"))

                real_anim = [r["frame"] for r in real_ab_frames if r["frame"]["phase"] == "animating"]
                assert len(real_anim) >= 2, f"Expected real-repo app->graphs animation frames, got {len(real_anim)}"
                if src_in_app:
                    for fr in real_anim:
                        src_fr = hub_by_area(fr, "src")
                        if src_fr:
                            assert src_fr["phase"] == "exiting"
                            assert math.hypot(src_fr["sx"] - src_in_app["sx"], src_fr["sy"] - src_in_app["sy"]) <= 0.75

                # graphs -> app
                app_in_graphs = hub_by_area(f_real_graphs, "frontend/src/app")
                assert app_in_graphs
                start_raf_recorder(page)
                page.mouse.click(r_rect["x"] + app_in_graphs["sx"], r_rect["y"] + app_in_graphs["sy"])
                f_real_app_back = wait_area_settled(page)
                real_ba_frames = stop_raf_recorder(page)
                real_ba_anim = [r["frame"] for r in real_ba_frames if r["frame"]["phase"] == "animating"]
                assert len(real_ba_anim) >= 2
                src_target_back = hub_by_area(f_real_app_back, "src")
                if src_target_back:
                    for fr in real_ba_anim:
                        src_fr = hub_by_area(fr, "src")
                        if src_fr:
                            assert src_fr["phase"] == "entering"
                            assert math.hypot(src_fr["sx"] - src_target_back["sx"], src_fr["sy"] - src_target_back["sy"]) <= 0.75
                page.screenshot(path=str(OUT_DIR / "10-real-repo-app-returned.png"))

                assert not real_errors, f"Unexpected page errors on real repo: {real_errors}"
                metrics_report["real_repo_app_to_graphs_anim_frames"] = len(real_anim)
                metrics_report["real_repo_graphs_to_app_anim_frames"] = len(real_ba_anim)
                metrics_report["real_repo_app_hint"] = app_hint
            except Exception as exc:
                dump_failure(page, "real_repo", exc, real_errors)
                raise
            finally:
                browser.close()

        (OUT_DIR / "metrics.json").write_text(json.dumps(metrics_report, indent=2), encoding="utf-8")
        print(f"[PASS] Campaign 33 browser verification passed: {json.dumps(metrics_report)}")
    finally:
        for p in procs:
            try:
                p.terminate()
                p.wait(timeout=4)
            except Exception:
                try:
                    p.kill()
                except Exception:
                    pass
        for fp in log_fps:
            try:
                fp.close()
            except Exception:
                pass
        for d in [fixture_dir, real_clone_dir, *log_dirs]:
            shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    main()
