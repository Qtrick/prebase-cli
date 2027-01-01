#!/usr/bin/env python3
"""
PreBase CLI — Release Binary & Installed Command Smoke Test Suite

Validates that a packaged prebase executable or installed npm shim is fully functional:
  1. Exact CLI --version and --help flags.
  2. Clean --json output and nonzero exit code on invalid input.
  3. Spawns cleanly against a real repository fixture (spaces + unicode in path).
  4. Serves HTTP readiness and health endpoint.
  5. Single-use bootstrap token exchange produces authenticated session.
  6. Indexing transitions to Ready state.
  7. Embedded SPA HTML serves valid asset links.
  8. Embedded JS and CSS assets return correct Content-Type and HTTP 200.
  9. Missing static resources return HTTP 404 (not SPA HTML fallback).
 10. Network Graph and Temporal History APIs return valid structured data.
 11. Clean foreground shutdown releases socket port immediately.
 12. Detached lifecycle (`map --detach`, `status`, `stop`) cleans up cleanly.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

# Enforce supported Python version (3.11 <= ver < 3.14)
if sys.version_info < (3, 11) or sys.version_info >= (3, 14):
    print(
        f"[WARN] PreBase tooling officially targets Python 3.11-3.13. Current Python: {sys.version}",
        file=sys.stderr,
    )

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "scripts"))
from browser_test_helpers import redact_bootstrap_url, stop_server_process, wait_for_bootstrap_url_from_pipe  # noqa: E402


def read_workspace_version() -> str:
    cargo_toml = (ROOT_DIR / "Cargo.toml").read_text(encoding="utf-8")
    m = re.search(r'^version\s*=\s*"([^"]+)"', cargo_toml, flags=re.MULTILINE)
    if not m:
        raise RuntimeError("Could not find package version in Cargo.toml")
    return m.group(1)


def mask_credentials(text: str) -> str:
    return redact_bootstrap_url(text)


def sanitized_excepthook(exc_type, exc_value, exc_traceback):
    import traceback
    tb_str = "".join(traceback.format_exception(exc_type, exc_value, exc_traceback))
    sys.stderr.write(mask_credentials(tb_str))


sys.excepthook = sanitized_excepthook


def log(msg: str) -> None:
    print(f"\x1b[36m[SMOKE]\x1b[0m {mask_credentials(str(msg))}", flush=True)


def success(msg: str) -> None:
    print(f"\x1b[32m[PASS]\x1b[0m {mask_credentials(str(msg))}", flush=True)


def is_port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        return s.connect_ex(("127.0.0.1", port)) == 0


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def http_get(url: str, headers: dict[str, str] | None = None):
    req = urllib.request.Request(url, headers=headers or {})
    with urllib.request.urlopen(req, timeout=5) as resp:
        return resp.status, resp.read().decode("utf-8"), resp.headers


def http_get_raw(url: str, headers: dict[str, str] | None = None):
    req = urllib.request.Request(url, headers=headers or {})
    with urllib.request.urlopen(req, timeout=5) as resp:
        return resp.status, resp.read(), resp.headers


def http_post_json(url: str, data: dict, headers: dict[str, str] | None = None):
    body = json.dumps(data).encode("utf-8")
    h = {"Content-Type": "application/json"}
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, data=body, headers=h)
    with urllib.request.urlopen(req, timeout=5) as resp:
        return resp.status, resp.read().decode("utf-8"), resp.headers


def resolve_command(command_arg: str | None) -> str:
    if command_arg:
        p = Path(command_arg)
        if p.exists():
            return os.path.abspath(str(p))
        found = shutil.which(command_arg)
        if found:
            return os.path.abspath(found)
        raise FileNotFoundError(f"Command or binary not found: {command_arg}")
    default_name = "prebase.exe" if sys.platform == "win32" else "prebase"
    candidate = ROOT_DIR / "target" / "release" / default_name
    if candidate.is_file():
        return str(candidate)
    raise FileNotFoundError(f"Binary not found: {candidate}")


def run_smoke_test(
    command_path: str,
    *,
    expected_version: str,
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
) -> None:
    assert os.path.isfile(command_path), f"Command not found: {command_path}"
    if sys.platform != "win32":
        assert os.access(command_path, os.X_OK), f"Command is not executable: {command_path}"

    run_env = dict(env or os.environ)
    run_cwd = str(cwd) if cwd else None

    log(f"Testing command: {command_path} (expected version: {expected_version})")

    # 1. Exact prebase --version
    ver_res = subprocess.run(
        [command_path, "--version"],
        cwd=run_cwd,
        env=run_env,
        capture_output=True,
        text=False,
        timeout=15,
        check=True,
    )
    out = ver_res.stdout.decode("utf-8", errors="strict").strip()
    expected_out = f"prebase {expected_version}"
    assert out == expected_out, f"Exact --version mismatch: got {out!r}, expected {expected_out!r}"
    success(f"Verified exact --version: {out}")

    # 2. prebase --help
    help_res = subprocess.run(
        [command_path, "--help"],
        cwd=run_cwd,
        env=run_env,
        capture_output=True,
        text=False,
        timeout=15,
        check=True,
    )
    help_out = help_res.stdout.decode("utf-8", errors="strict")
    assert "map" in help_out and "history" in help_out and "status" in help_out and "stop" in help_out, (
        "Help missing expected subcommands"
    )
    success("Verified --help output")

    # 3. Create synthetic test repo (with space and unicode directory name)
    base_tmp = Path(tempfile.mkdtemp(prefix="prebase-smoke-"))
    test_dir = base_tmp / "repo fixture café"
    test_dir.mkdir(parents=True)
    proc = None
    try:
        git = lambda *args: subprocess.check_call(
            ["git", *args], cwd=test_dir, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
        git("init", "-b", "main")
        git("config", "user.name", "Smoke Tester")
        git("config", "user.email", "smoke@prebase.dev")

        src_dir = test_dir / "src"
        src_dir.mkdir(parents=True, exist_ok=True)
        (src_dir / "utils.ts").write_text(
            "export function greet(name: string) { return `Hello ${name}`; }\n",
            encoding="utf-8",
        )
        (src_dir / "index.ts").write_text(
            "import { greet } from './utils';\nconsole.log(greet('PreBase'));\n",
            encoding="utf-8",
        )
        (test_dir / "README.md").write_text("# Smoke Test Repo\n", encoding="utf-8")

        git("add", ".")
        git("commit", "-m", "feat: initial commit for smoke test")

        (src_dir / "utils.ts").write_text(
            "export function greet(name: string) { return `Hi ${name}!`; }\n",
            encoding="utf-8",
        )
        git("add", ".")
        git("commit", "-m", "feat: second commit for history verification")

        # 3b. Verify --json CLI output & nonzero error exit code from unrelated cwd
        inspect_res = subprocess.run(
            [command_path, "--json", "inspect", "src/index.ts", str(test_dir)],
            cwd=str(base_tmp),
            env=run_env,
            capture_output=True,
            text=False,
            timeout=20,
            check=True,
        )
        inspect_json = json.loads(inspect_res.stdout.decode("utf-8", errors="strict"))
        assert inspect_json.get("file", {}).get("path") == "src/index.ts", f"Unexpected inspect file: {inspect_json}"
        assert any(
            "src/utils.ts" in str(dep)
            for dep in inspect_json.get("dependencies", [])
        ), f"Expected src/utils.ts dependency in inspect output: {inspect_json}"
        success("Verified clean --json CLI output and dependency graph from unrelated cwd")

        bad_res = subprocess.run(
            [command_path, "inspect", "does_not_exist_12345.ts", str(test_dir)],
            cwd=str(base_tmp),
            env=run_env,
            capture_output=True,
            text=False,
            timeout=20,
        )
        assert bad_res.returncode != 0, "Expected nonzero exit code on missing target file"
        assert bad_res.stderr.strip(), "Expected diagnostic stderr on failing command"
        success("Verified failing CLI command returns nonzero exit code and stderr")

        port = find_free_port()

        # 4. Spawn foreground server against fixture from unrelated cwd
        log(f"Spawning PreBase foreground server on port {port}...")
        proc = subprocess.Popen(
            [command_path, "--port", str(port), "--no-open", "map", str(test_dir)],
            cwd=str(base_tmp),
            env=run_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )

        base_url = f"http://127.0.0.1:{port}"
        startup_url = wait_for_bootstrap_url_from_pipe(proc, timeout_s=20.0)
        bootstrap_token = startup_url.split("bootstrap=")[1].split("&")[0].split(" ")[0].strip()
        assert bootstrap_token, "Could not extract bootstrap token from startup URL"

        status, body, _ = http_get(f"{base_url}/api/v1/health")
        assert status == 200 and "ok" in body
        success("Server is healthy and serving HTTP 200 on /api/v1/health")

        # 5. Exchange bootstrap token
        status, body, _ = http_post_json(
            f"{base_url}/api/v1/auth/session",
            {"bootstrap_token": bootstrap_token, "expose_token": True},
        )
        assert status == 200, f"Token exchange failed: {status} {body}"
        auth_data = json.loads(body)
        session_token = auth_data.get("session_token")
        assert session_token, "Missing session token in exchange response"
        success("Session token exchanged successfully")

        auth_headers = {"x-prebase-session": session_token}

        # 6. Wait for indexing Ready
        indexing_ready = False
        for _ in range(50):
            try:
                _, body, _ = http_get(f"{base_url}/api/v1/status", auth_headers)
                st = json.loads(body)
                if st.get("indexing_status") == "Ready":
                    indexing_ready = True
                    break
            except Exception:
                pass
            time.sleep(0.1)

        assert indexing_ready, "Indexing did not reach Ready state within timeout"
        success("Indexing reached Ready status")

        # 7. Verify embedded frontend index.html and its embedded asset links
        status, html_content, _ = http_get(f"{base_url}/")
        assert status == 200, f"Root / returned status {status}"
        assert "<!doctype html>" in html_content.lower() or "<html" in html_content.lower()
        success("Embedded frontend root HTML served successfully")

        js_matches = re.findall(r'src="(/assets/[^"]+\.js)"', html_content)
        css_matches = re.findall(r'href="(/assets/[^"]+\.css)"', html_content)
        assert len(js_matches) > 0, "No embedded JS asset referenced in index.html"
        assert len(css_matches) > 0, "No embedded CSS asset referenced in index.html"

        for js_path in js_matches:
            status, raw_bytes, h = http_get_raw(f"{base_url}{js_path}")
            assert status == 200, f"JS asset {js_path} returned {status}"
            content_type = h.get("Content-Type", "")
            assert "javascript" in content_type, f"JS asset {js_path} wrong Content-Type: {content_type}"
            assert len(raw_bytes) > 1000, f"JS asset {js_path} unexpectedly small: {len(raw_bytes)} bytes"
            success(f"Verified embedded JS asset {js_path} (MIME: {content_type}, {len(raw_bytes)} bytes)")

        for css_path in css_matches:
            status, raw_bytes, h = http_get_raw(f"{base_url}{css_path}")
            assert status == 200, f"CSS asset {css_path} returned {status}"
            content_type = h.get("Content-Type", "")
            assert "css" in content_type, f"CSS asset {css_path} wrong Content-Type: {content_type}"
            assert len(raw_bytes) > 500, f"CSS asset {css_path} unexpectedly small: {len(raw_bytes)} bytes"
            success(f"Verified embedded CSS asset {css_path} (MIME: {content_type}, {len(raw_bytes)} bytes)")

        # 8. Missing static asset must return 404
        try:
            http_get(f"{base_url}/assets/non_existent_bundle_12345.js")
            raise AssertionError("Missing asset should have returned 404!")
        except urllib.error.HTTPError as e:
            assert e.code == 404, f"Expected 404 for missing asset, got {e.code}"
            success("Verified 404 response for missing static asset (no HTML fallback leakage)")

        # 9. Verify Network API
        _, net_body, _ = http_get(f"{base_url}/api/v1/network", auth_headers)
        net_data = json.loads(net_body)
        nodes = net_data.get("nodes", [])
        assert len(nodes) >= 2, f"Expected at least 2 nodes, got {len(nodes)}"
        node_ids = {n["id"] for n in nodes}
        assert any("index.ts" in nid for nid in node_ids), "Missing index.ts node"
        assert any("utils.ts" in nid for nid in node_ids), "Missing utils.ts node"
        assert len(net_data.get("edges", [])) >= 1, "Expected dependency edge between index.ts and utils.ts"
        success(f"Verified Network API: {len(nodes)} nodes, {len(net_data.get('edges', []))} edges")

        # 10. Verify Temporal API
        _, hist_body, _ = http_get(f"{base_url}/api/v1/history?limit=10", auth_headers)
        hist_data = json.loads(hist_body)
        commits = hist_data.get("commits", [])
        assert len(commits) >= 2, f"Expected at least 2 commits, got {len(commits)}"
        assert "second commit" in commits[0]["summary"], f"Unexpected commit summary: {commits[0]['summary']}"
        success(f"Verified Temporal API: {len(commits)} commits, HEAD {commits[0]['short_hash']}")

        # 11. Clean foreground shutdown and immediate port release
        if sys.platform == "win32":
            log("Testing graceful shutdown via authenticated /api/v1/server/shutdown...")
            req = urllib.request.Request(
                f"{base_url}/api/v1/server/shutdown",
                data=b"{}",
                headers={**auth_headers, "Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                assert resp.status == 200, f"Unexpected shutdown status: {resp.status}"
        else:
            log("Testing graceful foreground shutdown on SIGTERM...")
            proc.send_signal(signal.SIGTERM)
        proc.wait(timeout=10)
        assert proc.returncode == 0, f"Expected exit code 0, got {proc.returncode}"
        proc = None
        for _ in range(20):
            if not is_port_in_use(port):
                break
            time.sleep(0.05)
        assert not is_port_in_use(port), f"Port {port} still in use after shutdown"
        success("Foreground server shut down cleanly with exit code 0 and released port immediately")

        # 12. Detached lifecycle: prebase map --detach, prebase status, prebase stop
        detach_port = find_free_port()
        detach_res = subprocess.run(
            [command_path, "--no-open", "--port", str(detach_port), "map", "--detach", str(test_dir)],
            cwd=str(base_tmp),
            env=run_env,
            capture_output=True,
            text=False,
            timeout=20,
            check=True,
        )
        assert is_port_in_use(detach_port), f"Detached server failed to listen on port {detach_port}"
        try:
            status_res = subprocess.run(
                [command_path, "--json", "status", str(test_dir)],
                cwd=str(base_tmp),
                env=run_env,
                capture_output=True,
                text=False,
                timeout=15,
                check=True,
            )
            status_json = json.loads(status_res.stdout.decode("utf-8", errors="strict"))
            assert status_json.get("active") is True, f"Expected active detached server: {status_json}"
            assert status_json.get("session", {}).get("port") == detach_port
        finally:
            stop_res = subprocess.run(
                [command_path, "stop", str(test_dir)],
                cwd=str(base_tmp),
                env=run_env,
                capture_output=True,
                text=False,
                timeout=15,
                check=True,
            )
            assert stop_res.returncode == 0
        for _ in range(30):
            if not is_port_in_use(detach_port):
                break
            time.sleep(0.1)
        assert not is_port_in_use(detach_port), f"Port {detach_port} still in use after prebase stop"
        success("Verified detached server lifecycle: map --detach -> status -> stop & port release")

    finally:
        if sys.platform == "win32" and proc is not None and proc.poll() is None:
            subprocess.run(
                [command_path, "stop", str(test_dir)],
                cwd=run_cwd,
                env=run_env,
                capture_output=True,
                timeout=10,
                check=False,
            )
        stop_server_process(proc)
        shutil.rmtree(base_tmp, ignore_errors=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="PreBase CLI Release Binary & Installed Command Smoke Test")
    parser.add_argument("binary_pos", nargs="?", default=None, help="Path to binary or command (positional)")
    parser.add_argument("--command", default=None, help="Binary or installed shim command path")
    parser.add_argument("--expected-version", default=None, help="Expected exact version (defaults to Cargo.toml)")
    args = parser.parse_args()

    cmd = resolve_command(args.command or args.binary_pos)
    expected_version = args.expected_version or read_workspace_version()

    print("=" * 70)
    print("PreBase CLI — Release Binary Smoke Test Suite")
    print("=" * 70)
    run_smoke_test(cmd, expected_version=expected_version)
    print("=" * 70)
    print("\x1b[1;32mALL RELEASE BINARY SMOKE TESTS PASSED!\x1b[0m")
    print("=" * 70)


if __name__ == "__main__":
    main()
