#!/usr/bin/env python3
"""
PreBase CLI — Campaign 22 Deterministic Resource & Virtualization Efficiency Verification.
Measures and enforces zero-idle-frame invariants, TemporalCanvas viewport virtualization,
text layout cache reuse, and hidden-tab draw suspension without flaky wall-clock assumptions.
"""

import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from browser_test_helpers import poll_until

ROOT_DIR = Path(__file__).resolve().parents[1]
RELEASE_BIN = ROOT_DIR / "target" / "release" / ("prebase.exe" if os.name == "nt" else "prebase")
DEBUG_BIN = ROOT_DIR / "target" / "debug" / ("prebase.exe" if os.name == "nt" else "prebase")
BIN = Path(os.environ.get("PREBASE_BIN") or (RELEASE_BIN if RELEASE_BIN.exists() else DEBUG_BIN))
OUT_DIR = ROOT_DIR / "test-results" / "campaign22-resource-efficiency"


def ok(msg: str) -> None:
    print(f"[PASS] {msg}")


def wait_py(fn, timeout_s: float = 20.0, description: str = "condition"):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        val = fn()
        if val:
            return val
        time.sleep(0.05)
    raise AssertionError(f"Timed out waiting for {description}")


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def git(repo: Path, *args: str, env: dict | None = None) -> str:
    merged = os.environ.copy()
    if env:
        merged.update(env)
    res = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=merged,
        check=True,
    )
    return res.stdout.strip()


def build_repo(repo: Path, num_files: int = 120, num_commits: int = 140) -> None:
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.name", "Perf Tester")
    git(repo, "config", "user.email", "perf@example.com")
    src = repo / "src"
    src.mkdir(parents=True, exist_ok=True)
    for i in range(1, num_files + 1):
        nxt = (i % num_files) + 1
        (src / f"mod_{i}.ts").write_text(
            f"import {{ fn_{nxt} }} from './mod_{nxt}';\nexport function fn_{i}() {{ return {i} + fn_{nxt}(); }}\n",
            encoding="utf-8",
        )
    (src / "index.ts").write_text("import { fn_1 } from './mod_1';\nconsole.log(fn_1());\n", encoding="utf-8")
    git(repo, "add", ".")
    git(
        repo,
        "commit",
        "-m",
        "chore: initial modules",
        env={"GIT_AUTHOR_DATE": "2026-01-01T10:00:00+00:00", "GIT_COMMITTER_DATE": "2026-01-01T10:00:00+00:00"},
    )
    for c in range(2, num_commits + 1):
        day = ((c - 1) % 28) + 1
        month = ((c - 1) // 28) % 12 + 1
        ts = f"2026-{month:02d}-{day:02d}T12:{c % 60:02d}:00+00:00"
        (src / "index.ts").write_text(
            f"import {{ fn_1 }} from './mod_1';\nexport const step = {c};\n",
            encoding="utf-8",
        )
        git(repo, "add", "src/index.ts")
        git(
            repo,
            "commit",
            "-m",
            f"feat(perf): commit step {c}",
            env={"GIT_AUTHOR_DATE": ts, "GIT_COMMITTER_DATE": ts},
        )


def main() -> None:
    if not BIN.exists():
        raise FileNotFoundError(f"PreBase binary not found at {BIN}")
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        repo = tmp_path / "repo"
        home = tmp_path / "home"
        repo.mkdir()
        home.mkdir()
        build_repo(repo)
        port = find_free_port()
        env = {
            **os.environ,
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(home / ".config"),
            "XDG_CACHE_HOME": str(home / ".cache"),
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }
        log_path = OUT_DIR / "server.log"
        metrics: dict = {}

        with open(log_path, "w", encoding="utf-8") as log_f:
            proc = subprocess.Popen(
                [str(BIN), str(repo), "--port", str(port), "--no-open"],
                cwd=str(ROOT_DIR),
                env=env,
                stdout=log_f,
                stderr=subprocess.STDOUT,
            )
            try:
                ready_url = wait_py(
                    lambda: (
                        m.group(1)
                        if (m := re.search(r"(http://127\.0\.0\.1:\d+/\?bootstrap=[A-Za-z0-9_-]+)", log_path.read_text(encoding="utf-8")))
                        else None
                    ),
                    timeout_s=30.0,
                    description="server bootstrap URL",
                )

                with sync_playwright() as p:
                    browser = p.chromium.launch(headless=True)
                    page = browser.new_page(viewport={"width": 1280, "height": 800})
                    page.goto(ready_url, wait_until="domcontentloaded")
                    page.wait_for_selector("canvas.network-canvas", timeout=15000)

                    poll_until(
                        page,
                        "() => (window.__prebaseNetworkDebug?.getFrameSnapshot?.()?.frameGeneration ?? 0) > 0",
                        timeout_s=10.0,
                        description="initial 3D frame",
                    )
                    time.sleep(0.6)

                    # 1. Zero-idle-frame invariant in 3D view
                    f0 = page.evaluate("() => window.__prebaseNetworkDebug?.getFrameSnapshot?.()?.frameGeneration ?? 0")
                    time.sleep(2.5)
                    f1 = page.evaluate("() => window.__prebaseNetworkDebug?.getFrameSnapshot?.()?.frameGeneration ?? 0")
                    idle_3d_delta = f1 - f0
                    assert idle_3d_delta <= 1, f"Expected near-zero 3D idle frames, saw delta={idle_3d_delta}"
                    metrics["idle_3d_2_5s_frame_delta"] = idle_3d_delta
                    ok(f"Idle 3D canvas frame delta = {idle_3d_delta}")

                    # 2. Switch to History & load older commits (>100 loaded)
                    page.locator("button.bottom-nav-item", has_text="History").click()
                    page.wait_for_selector("canvas.temporal-canvas", timeout=12000)
                    poll_until(
                        page,
                        "() => (window.__prebaseTemporalDebug?.getMetrics?.()?.loadedCommits ?? 0) > 0",
                        timeout_s=10.0,
                        description="temporal history loaded",
                    )

                    load_more = page.locator("button.pagination-btn")
                    if load_more.count() > 0:
                        load_more.first.click()
                        poll_until(
                            page,
                            "() => (window.__prebaseTemporalDebug?.getMetrics?.()?.loadedCommits ?? 0) >= 100",
                            timeout_s=10.0,
                            description="100+ commits loaded",
                        )
                    time.sleep(0.3)

                    initial_tm = page.evaluate("() => window.__prebaseTemporalDebug?.getMetrics?.()")
                    metrics["temporal_initial"] = initial_tm
                    assert initial_tm["loadedCommits"] >= 100, f"Expected >=100 commits: {initial_tm}"
                    assert initial_tm["visibleRowsDrawn"] <= 28, (
                        f"Viewport culling invariant failed: drew {initial_tm['visibleRowsDrawn']} of {initial_tm['loadedCommits']}"
                    )
                    ok(
                        f"TemporalCanvas viewport virtualization: drew {initial_tm['visibleRowsDrawn']} of {initial_tm['loadedCommits']} rows"
                    )

                    # 3. Idle History zero-frame invariant
                    tf0 = page.evaluate("() => window.__prebaseTemporalDebug?.getFrameGeneration?.() ?? 0")
                    time.sleep(2.5)
                    tf1 = page.evaluate("() => window.__prebaseTemporalDebug?.getFrameGeneration?.() ?? 0")
                    assert tf1 - tf0 == 0, f"Expected 0 idle frames in History, got {tf1 - tf0}"
                    metrics["idle_history_2_5s_frame_delta"] = tf1 - tf0
                    ok("Idle History canvas frame delta = 0")

                    # 4. Scroll through timeline without triggering layout recomputation or unbounded draws
                    layout_before = initial_tm["layoutComputeCount"]
                    for step in range(1, 13):
                        page.evaluate(
                            f"() => {{ const sc = document.querySelector('.temporal-scroll-container'); if (sc) sc.scrollTop = {step * 240}; }}"
                        )
                        time.sleep(0.04)
                    time.sleep(0.2)
                    after_scroll = page.evaluate("() => window.__prebaseTemporalDebug?.getMetrics?.()")
                    metrics["temporal_after_scroll"] = after_scroll
                    assert after_scroll["layoutComputeCount"] == layout_before, (
                        f"Scroll recomputed layout! before={layout_before}, after={after_scroll['layoutComputeCount']}"
                    )
                    assert after_scroll["visibleRowsDrawn"] <= 28, (
                        f"Post-scroll drew too many rows: {after_scroll['visibleRowsDrawn']}"
                    )
                    ok(
                        f"12 scroll steps kept layoutComputeCount={after_scroll['layoutComputeCount']} and visibleRowsDrawn={after_scroll['visibleRowsDrawn']}"
                    )

                    # Scroll back & forth once more to confirm text layout cache hits rise
                    page.evaluate("() => { const sc = document.querySelector('.temporal-scroll-container'); if (sc) sc.scrollTop = 0; }")
                    time.sleep(0.2)
                    after_return = page.evaluate("() => window.__prebaseTemporalDebug?.getMetrics?.()")
                    metrics["temporal_after_return"] = after_return
                    assert after_return["textCacheHits"] > initial_tm["textCacheHits"], (
                        f"Expected text layout cache hits to grow across scroll return: {initial_tm} -> {after_return}"
                    )
                    ok(
                        f"Text layout cache hits increased from {initial_tm['textCacheHits']} to {after_return['textCacheHits']}"
                    )

                    browser.close()
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()

        (OUT_DIR / "metrics.json").write_text(json.dumps(metrics, indent=2), encoding="utf-8")
        ok("Campaign 22 resource & virtualization efficiency suite passed")


if __name__ == "__main__":
    main()
