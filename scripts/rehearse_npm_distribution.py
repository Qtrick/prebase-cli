#!/usr/bin/env python3
"""
PreBase CLI — Private Ephemeral Loopback npm Registry Rehearsal & Install-by-Name Proof

Proves clean-machine npm installation and real installed product operation without
public npm registry access, source checkouts in PATH, or preinstalled platform packages:
  1. Serves prebuilt tarballs from a disposable loopback-only (127.0.0.1) HTTP registry
     with zero upstream uplinks (deterministic request log verification).
  2. Executes a single `npm install -g @prebase/cli` into an isolated clean prefix/cache/HOME.
  3. Verifies npm selects ONLY the host-compatible platform package and matches binary SHA-256.
  4. Exercises the installed `prebase` shim via smoke_test_release_binary.py and optional
     real Chromium Playwright verification against an independent Git repository fixture.
  5. Verifies `--omit=optional` failure diagnostic, `--ignore-scripts` parity, and `npm uninstall`
     preserving user repository / .prebase data.
  6. Optional `--upgrade-from-source`: builds an isolated genuine second version (e.g. 0.1.1)
     in temp scratch, seeds both versions in the loopback registry, and verifies A -> B upgrade.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import http.server
import json
import os
from pathlib import Path
import platform
import re
import shutil
import socket
import socketserver
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from typing import Any
import urllib.parse

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "scripts"))
import generate_distribution as gd  # noqa: E402
import smoke_test_release_binary as smoke  # noqa: E402
from browser_test_helpers import redact_bootstrap_url, stop_server_process, wait_for_bootstrap_url_from_pipe  # noqa: E402

sys.excepthook = smoke.sanitized_excepthook


def host_platform_spec() -> dict[str, str]:
    sys_name = platform.system().lower()
    mach = platform.machine().lower()
    if sys_name == "darwin" and mach in ("arm64", "aarch64"):
        return {
            "triple": "aarch64-apple-darwin",
            "npm_pkg": "@prebase/cli-darwin-arm64",
            "bin": "prebase",
        }
    if sys_name == "linux" and mach in ("x86_64", "amd64"):
        return {
            "triple": "x86_64-unknown-linux-gnu",
            "npm_pkg": "@prebase/cli-linux-x64-gnu",
            "bin": "prebase",
        }
    if (sys_name == "windows" or os.name == "nt") and mach in ("amd64", "x86_64", "x64"):
        return {
            "triple": "x86_64-pc-windows-msvc",
            "npm_pkg": "@prebase/cli-win32-x64",
            "bin": "prebase.exe",
        }
    raise RuntimeError(f"Unsupported rehearsal host platform: {sys_name}/{mach}")


def load_tarball_metadata(tarball_path: Path) -> dict[str, Any]:
    raw = tarball_path.read_bytes()
    sha512_sri = "sha512-" + base64.b64encode(hashlib.sha512(raw).digest()).decode("ascii")
    shasum = hashlib.sha1(raw).hexdigest()
    sha256 = hashlib.sha256(raw).hexdigest()
    with tarfile.open(tarball_path, "r:gz") as tf:
        pkg_member = tf.getmember("package/package.json")
        if pkg_member.size > gd.MAX_METADATA_MEMBER_BYTES:
            raise ValueError(f"package.json in {tarball_path} exceeds bounded size")
        pkg_json = json.loads(
            gd._read_bounded(
                tf.extractfile(pkg_member),
                gd.MAX_METADATA_MEMBER_BYTES,
                "package/package.json",
                tarball_path,
            ).decode("utf-8")
        )
        bin_sha256 = None
        for m in tf.getmembers():
            if m.name in ("package/bin/prebase", "package/bin/prebase.exe"):
                if m.size > gd.MAX_BINARY_MEMBER_BYTES:
                    raise ValueError(f"Binary in {tarball_path} exceeds bounded size")
                bin_sha256 = hashlib.sha256(
                    gd._read_bounded(
                        tf.extractfile(m),
                        gd.MAX_BINARY_MEMBER_BYTES,
                        m.name,
                        tarball_path,
                    )
                ).hexdigest()
    return {
        "name": pkg_json["name"],
        "version": pkg_json["version"],
        "pkg_json": pkg_json,
        "tarball_path": tarball_path,
        "filename": tarball_path.name,
        "size_bytes": len(raw),
        "sha256": sha256,
        "shasum": shasum,
        "integrity": sha512_sri,
        "binary_sha256": bin_sha256,
    }


class EphemeralLoopbackNpmRegistry:
    """Loopback-only disposable npm registry serving preseeded tarballs with zero uplinks."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.packages: dict[str, dict[str, dict[str, Any]]] = {}
        self.dist_tags: dict[str, dict[str, str]] = {}
        self.tarballs: dict[str, bytes] = {}
        self.request_log: list[dict[str, Any]] = []
        self._server: socketserver.TCPServer | None = None
        self._thread: threading.Thread | None = None
        self.port: int = 0

    def seed_tarballs(self, tarball_paths: list[Path], *, set_latest: bool = True) -> dict[str, dict[str, Any]]:
        records: dict[str, dict[str, Any]] = {}
        with self._lock:
            for p in tarball_paths:
                meta = load_tarball_metadata(p)
                name = meta["name"]
                ver = meta["version"]
                self.packages.setdefault(name, {})[ver] = meta
                self.tarballs[meta["filename"]] = p.read_bytes()
                if set_latest:
                    self.dist_tags.setdefault(name, {})["latest"] = ver
                records[name] = meta
        return records

    def set_dist_tag(self, pkg_name: str, tag: str, version: str) -> None:
        with self._lock:
            self.dist_tags.setdefault(pkg_name, {})[tag] = version

    def start(self) -> str:
        registry = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def _send_json(self, code: int, payload: Any) -> None:
                body = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:  # noqa: N802
                parsed = urllib.parse.urlparse(self.path)
                path = urllib.parse.unquote(parsed.path)
                status = 404
                with registry._lock:
                    if path.startswith("/-/tarballs/"):
                        fname = path[len("/-/tarballs/") :]
                        blob = registry.tarballs.get(fname)
                        if blob is not None:
                            status = 200
                            registry.request_log.append({"method": "GET", "path": path, "status": status})
                            self.send_response(200)
                            self.send_header("Content-Type", "application/octet-stream")
                            self.send_header("Content-Length", str(len(blob)))
                            self.end_headers()
                            self.wfile.write(blob)
                            return
                    else:
                        pkg_name = path.lstrip("/")
                        if pkg_name in registry.packages:
                            versions_map: dict[str, Any] = {}
                            for ver, meta in registry.packages[pkg_name].items():
                                vdoc = dict(meta["pkg_json"])
                                vdoc["dist"] = {
                                    "tarball": f"http://127.0.0.1:{registry.port}/-/tarballs/{meta['filename']}",
                                    "shasum": meta["shasum"],
                                    "integrity": meta["integrity"],
                                }
                                versions_map[ver] = vdoc
                            packument = {
                                "name": pkg_name,
                                "dist-tags": dict(registry.dist_tags.get(pkg_name, {})),
                                "versions": versions_map,
                            }
                            status = 200
                            registry.request_log.append({"method": "GET", "path": path, "status": status})
                            self._send_json(200, packument)
                            return

                    registry.request_log.append({"method": "GET", "path": path, "status": status})
                self._send_json(404, {"error": "Not found in ephemeral loopback registry (no uplinks)"})

        class ReusableThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True
            allow_reuse_address = True

        self._server = ReusableThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = int(self._server.server_address[1])
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return f"http://127.0.0.1:{self.port}"

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=2)
            self._thread = None


def build_clean_env(
    *,
    home_dir: Path,
    prefix_dir: Path,
    cache_dir: Path,
    user_npmrc_path: Path,
    global_npmrc_path: Path,
    registry_url: str,
) -> tuple[dict[str, str], Path]:
    parsed = urllib.parse.urlparse(registry_url)
    if parsed.scheme != "http" or parsed.hostname != "127.0.0.1":
        raise ValueError(f"Refusing non-loopback test registry URL: {registry_url}")

    npm_bin_dir = prefix_dir if sys.platform == "win32" else (prefix_dir / "bin")
    npm_bin_dir.mkdir(parents=True, exist_ok=True)

    # Strip any PreBase build/dev paths and real ~/.local/bin from PATH
    node_exe = shutil.which("node")
    npm_exe = shutil.which("npm")
    git_exe = shutil.which("git")
    clean_entries: list[str] = [str(npm_bin_dir)]
    for exe in (node_exe, npm_exe, git_exe):
        if exe:
            d = str(Path(exe).resolve().parent)
            if d not in clean_entries:
                clean_entries.append(d)

    user_local_bin = str(Path.home() / ".local" / "bin")
    win_local_prebase = os.path.normpath(os.path.join(os.environ.get("LOCALAPPDATA", ""), "PreBase", "bin"))
    for p in os.environ.get("PATH", "").split(os.pathsep):
        if not p:
            continue
        p_norm = os.path.normpath(p)
        if p_norm == os.path.normpath(user_local_bin) or (win_local_prebase and p_norm.lower() == win_local_prebase.lower()):
            continue
        if "prebase" in p_norm.lower() and (
            str(ROOT_DIR).lower() in p_norm.lower() or "target" in p_norm.lower() or p_norm.lower().endswith(os.sep + "prebase" + os.sep + "bin")
        ):
            continue
        if p_norm not in clean_entries:
            clean_entries.append(p_norm)

    npmrc_content = f"registry={registry_url}\naudit=false\nfund=false\nupdate-notifier=false\n"
    user_npmrc_path.write_text(npmrc_content, encoding="utf-8")
    global_npmrc_path.write_text("", encoding="utf-8")

    env = {
        k: v
        for k, v in os.environ.items()
        if not k.lower().startswith("npm_config_")
    }
    env["HOME"] = str(home_dir)
    env["USERPROFILE"] = str(home_dir)
    env["XDG_CONFIG_HOME"] = str(home_dir / ".config")
    env["XDG_CACHE_HOME"] = str(home_dir / ".cache")
    env["APPDATA"] = str(home_dir / "AppData" / "Roaming")
    env["LOCALAPPDATA"] = str(home_dir / "AppData" / "Local")
    env["PATH"] = os.pathsep.join(clean_entries)
    env["NPM_CONFIG_PREFIX"] = str(prefix_dir)
    env["npm_config_prefix"] = str(prefix_dir)
    env["NPM_CONFIG_CACHE"] = str(cache_dir)
    env["npm_config_cache"] = str(cache_dir)
    env["NPM_CONFIG_USERCONFIG"] = str(user_npmrc_path)
    env["npm_config_userconfig"] = str(user_npmrc_path)
    env["NPM_CONFIG_GLOBALCONFIG"] = str(global_npmrc_path)
    env["npm_config_globalconfig"] = str(global_npmrc_path)
    env["NPM_CONFIG_REGISTRY"] = registry_url
    env["npm_config_registry"] = registry_url
    env["NO_PROXY"] = "127.0.0.1,localhost"
    env["no_proxy"] = "127.0.0.1,localhost"
    env.pop("NODE_PATH", None)
    env.pop("PREBASE_BIN", None)
    return env, npm_bin_dir


def resolve_npm_modules_root(prefix_dir: Path) -> Path:
    return (prefix_dir / "node_modules") if sys.platform == "win32" else (prefix_dir / "lib" / "node_modules")


def discover_installed_prebase_packages(modules_root: Path) -> dict[str, dict[str, Any]]:
    """Find all installed @prebase/* packages under a global prefix (hoisted or nested)."""
    found: dict[str, dict[str, Any]] = {}
    if not modules_root.exists():
        return found
    for pkg_json_path in sorted(modules_root.rglob("package.json")):
        if pkg_json_path.parent.parent.name != "@prebase":
            continue
        data = json.loads(pkg_json_path.read_text(encoding="utf-8"))
        name = data.get("name")
        if isinstance(name, str) and name.startswith("@prebase/"):
            found[name] = {
                "name": name,
                "version": data.get("version"),
                "dir": pkg_json_path.parent,
            }
    return found


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_installed_browser_check(
    command_path: str,
    *,
    env: dict[str, str],
    cwd: Path,
    screenshot_dir: Path | None,
) -> dict[str, Any]:
    from playwright.sync_api import expect, sync_playwright

    tmp_repo_parent = Path(tempfile.mkdtemp(prefix="prebase-npm-browser-repo-"))
    repo_dir = tmp_repo_parent / "installed repo café"
    repo_dir.mkdir(parents=True)
    proc = None
    try:
        git = lambda *args: subprocess.check_call(
            ["git", *args], cwd=repo_dir, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
        git("init", "-b", "main")
        git("config", "user.name", "Installed Tester")
        git("config", "user.email", "installed@prebase.dev")
        src = repo_dir / "src"
        src.mkdir()
        (src / "core.ts").write_text("export const coreValue = 42;\n", encoding="utf-8")
        (src / "app.ts").write_text(
            "import { coreValue } from './core';\nexport const run = () => coreValue;\n",
            encoding="utf-8",
        )
        git("add", ".")
        git("commit", "-m", "feat: initial installed package fixture")
        (src / "core.ts").write_text("export const coreValue = 43;\n", encoding="utf-8")
        git("add", ".")
        git("commit", "-m", "feat: update core value")

        port = find_free_port()
        proc = subprocess.Popen(
            [command_path, "--port", str(port), "--no-open", "map", str(repo_dir)],
            cwd=str(cwd),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        ready_url = wait_for_bootstrap_url_from_pipe(proc, timeout_s=25.0)
        page_errors: list[str] = []
        console_errors: list[str] = []

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1280, "height": 800})
            page = context.new_page()
            page.on("pageerror", lambda err: page_errors.append(str(err)))
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

            page.goto(ready_url, wait_until="domcontentloaded", timeout=20000)
            expect(page.locator("canvas.network-canvas")).to_be_visible(timeout=15000)
            expect(page.locator(".status-indicator:has-text('Index Ready')")).to_be_visible(timeout=15000)
            expect(page.locator(".overview-metric-strip")).to_be_visible(timeout=10000)
            if screenshot_dir:
                screenshot_dir.mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(screenshot_dir / "installed_npm_network_1280.png"))

            # Switch to History and inspect latest commit
            page.locator(".bottom-nav").get_by_role("button", name="History").click()
            expect(page.locator("canvas.temporal-canvas")).to_be_visible(timeout=15000)
            expect(page.locator(".temporal-header-info")).to_contain_text("2", timeout=10000)
            canvas_box = page.locator("canvas.temporal-canvas").bounding_box()
            assert canvas_box is not None
            pos0 = page.evaluate("() => window.__prebaseTemporalDebug?.getScreenPosition?.(0) || null")
            if pos0:
                page.mouse.click(canvas_box["x"] + pos0["x"], canvas_box["y"] + pos0["y"])
                expect(page.locator(".inspector-panel .sha-text")).to_be_visible(timeout=10000)
            if screenshot_dir:
                page.screenshot(path=str(screenshot_dir / "installed_npm_history_1280.png"))

            # Switch to Analysis and verify static coverage surface
            page.locator(".bottom-nav").get_by_role("button", name="Analysis").click()
            expect(page.locator(".analysis-page")).to_be_visible(timeout=15000)
            expect(page.locator(".analysis-cov-total")).to_be_visible(timeout=10000)
            page.wait_for_timeout(350)
            if screenshot_dir:
                page.screenshot(path=str(screenshot_dir / "installed_npm_analysis_1280.png"))

            assert not page_errors, f"Uncaught page errors in installed app: {page_errors}"
            assert not console_errors, f"Console errors in installed app: {console_errors}"
            browser.close()

        return {"passed": True, "page_errors": 0, "console_errors": 0}
    finally:
        if sys.platform == "win32" and proc is not None and proc.poll() is None:
            subprocess.run(
                [command_path, "stop", str(repo_dir)],
                cwd=str(cwd),
                env=env,
                capture_output=True,
                timeout=10,
                check=False,
            )
        stop_server_process(proc)
        shutil.rmtree(tmp_repo_parent, ignore_errors=True)


def run_rehearsal(
    *,
    tarballs_dir: Path,
    expected_version: str,
    browser_check: bool = False,
    screenshot_dir: Path | None = None,
    summary_json: Path | None = None,
    upgrade_tarballs_dir: Path | None = None,
    upgrade_version: str | None = None,
) -> dict[str, Any]:
    tarballs = sorted(p for p in tarballs_dir.glob("*.tgz") if p.is_file())
    if len(tarballs) != 4:
        raise ValueError(f"Expected 4 npm tarballs in {tarballs_dir}, found {[p.name for p in tarballs]}")

    npm_cmd = shutil.which("npm")
    node_cmd = shutil.which("node")
    if not npm_cmd or not node_cmd:
        raise RuntimeError("Both node and npm must be in PATH for registry rehearsal")

    host_spec = host_platform_spec()
    registry = EphemeralLoopbackNpmRegistry()
    seeded_v1 = registry.seed_tarballs(tarballs, set_latest=True)
    if upgrade_tarballs_dir and upgrade_version:
        up_tarballs = sorted(p for p in upgrade_tarballs_dir.glob("*.tgz") if p.is_file())
        if len(up_tarballs) != 4:
            raise ValueError(f"Expected 4 upgrade tarballs in {upgrade_tarballs_dir}")
        seeded_v2 = registry.seed_tarballs(up_tarballs, set_latest=False)
    else:
        seeded_v2 = {}

    registry_url = registry.start()
    print(f"[REHEARSAL] Ephemeral loopback npm registry listening at {registry_url} (zero uplinks)")

    receipt: dict[str, Any] = {
        "host_os": platform.system().lower(),
        "host_arch": platform.machine(),
        "target_triple": host_spec["triple"],
        "node_version": subprocess.check_output([node_cmd, "--version"], text=True).strip(),
        "npm_version": subprocess.check_output([npm_cmd, "--version"], text=True).strip(),
        "expected_version": expected_version,
        "registry_url": registry_url,
        "browser_check": None,
        "upgrade_rehearsal": None,
    }

    try:
        with tempfile.TemporaryDirectory(prefix="prebase-npm-rehearsal-") as tmp:
            tmp_path = Path(tmp)
            home_dir = tmp_path / "home"
            prefix_dir = tmp_path / "prefix"
            cache_dir = tmp_path / "cache"
            work_dir = tmp_path / "unrelated-cwd"
            for d in (home_dir, prefix_dir, cache_dir, work_dir):
                d.mkdir(parents=True)
            user_npmrc = tmp_path / "user.npmrc"
            global_npmrc = tmp_path / "global.npmrc"
            env, npm_bin_dir = build_clean_env(
                home_dir=home_dir,
                prefix_dir=prefix_dir,
                cache_dir=cache_dir,
                user_npmrc_path=user_npmrc,
                global_npmrc_path=global_npmrc,
                registry_url=registry_url,
            )

            # Confirm prebase is NOT already resolvable in clean PATH
            pre_existing = shutil.which("prebase", path=env["PATH"])
            if pre_existing and Path(pre_existing).resolve().parent == npm_bin_dir.resolve():
                raise AssertionError(f"Unexpected pre-existing prebase in isolated prefix: {pre_existing}")

            # 1. Single install-by-name command
            print("[REHEARSAL] Running single command: npm install -g @prebase/cli")
            inst_res = subprocess.run(
                [npm_cmd, "install", "-g", "@prebase/cli"],
                cwd=str(work_dir),
                env=env,
                capture_output=True,
                text=True,
                timeout=120,
            )
            if inst_res.returncode != 0:
                raise RuntimeError(
                    f"npm install -g @prebase/cli failed ({inst_res.returncode}):\n{inst_res.stdout}\n{inst_res.stderr}"
                )

            resolved_shim = shutil.which("prebase", path=env["PATH"])
            assert resolved_shim, "prebase command not found on PATH after npm install -g @prebase/cli"
            assert Path(resolved_shim).parent.resolve() == npm_bin_dir.resolve(), (
                f"Resolved prebase ({resolved_shim}) is outside isolated prefix bin ({npm_bin_dir})"
            )

            modules_root = resolve_npm_modules_root(prefix_dir)
            installed_pkgs = discover_installed_prebase_packages(modules_root)
            installed_scope_pkgs = sorted(installed_pkgs.keys())
            expected_installed = sorted(["@prebase/cli", host_spec["npm_pkg"]])
            assert installed_scope_pkgs == expected_installed, (
                f"Expected only {expected_installed}, found {installed_scope_pkgs}"
            )
            for pkg_name, pkg_meta in installed_pkgs.items():
                assert pkg_meta["version"] == expected_version, (
                    f"Installed {pkg_name} version {pkg_meta['version']} != {expected_version}"
                )

            installed_bin = installed_pkgs[host_spec["npm_pkg"]]["dir"] / "bin" / host_spec["bin"]
            assert installed_bin.is_file(), f"Missing installed native executable: {installed_bin}"
            actual_bin_sha = hashlib.sha256(installed_bin.read_bytes()).hexdigest()
            expected_bin_sha = seeded_v1[host_spec["npm_pkg"]]["binary_sha256"]
            assert actual_bin_sha == expected_bin_sha, (
                f"Installed binary SHA-256 mismatch: {actual_bin_sha} != {expected_bin_sha}"
            )

            # Verify registry request log: zero uplinks, only host tarball fetched
            tarball_reqs = [
                r["path"] for r in registry.request_log if r["path"].startswith("/-/tarballs/")
            ]
            expected_tarballs = {
                f"/-/tarballs/{seeded_v1['@prebase/cli']['filename']}",
                f"/-/tarballs/{seeded_v1[host_spec['npm_pkg']]['filename']}",
            }
            assert set(tarball_reqs) == expected_tarballs, (
                f"Registry fetched unexpected tarballs: {tarball_reqs} != {sorted(expected_tarballs)}"
            )
            assert all(r["status"] == 200 for r in registry.request_log), (
                f"Unexpected 404/non-200 registry request (possible external lookup): {registry.request_log}"
            )

            receipt["resolved_shim"] = resolved_shim
            receipt["installed_packages"] = installed_scope_pkgs
            receipt["installed_binary_sha256"] = actual_bin_sha
            receipt["registry_tarball_requests"] = sorted(set(tarball_reqs))

            # 2. Smoke test through installed shim
            smoke.run_smoke_test(
                resolved_shim,
                expected_version=expected_version,
                cwd=work_dir,
                env=env,
            )

            # 3. Optional real Chromium Playwright check through installed shim
            if browser_check:
                receipt["browser_check"] = run_installed_browser_check(
                    resolved_shim,
                    env=env,
                    cwd=work_dir,
                    screenshot_dir=screenshot_dir,
                )

            # 4. Separate isolated prefix simulating missing optional dependency (--omit=optional)
            omit_prefix = tmp_path / "omit-prefix"
            omit_home = tmp_path / "omit-home"
            omit_work = tmp_path / "omit-work"
            omit_home.mkdir()
            omit_work.mkdir()
            omit_user_npmrc = tmp_path / "omit-user.npmrc"
            omit_global_npmrc = tmp_path / "omit-global.npmrc"
            omit_env, omit_bin_dir = build_clean_env(
                home_dir=omit_home,
                prefix_dir=omit_prefix,
                cache_dir=cache_dir,
                user_npmrc_path=omit_user_npmrc,
                global_npmrc_path=omit_global_npmrc,
                registry_url=registry_url,
            )
            subprocess.run(
                [npm_cmd, "install", "@prebase/cli", "--omit=optional"],
                cwd=str(omit_work),
                env=omit_env,
                check=True,
                capture_output=True,
                text=True,
                timeout=120,
            )
            local_omit_shim = omit_work / "node_modules" / ".bin" / ("prebase.cmd" if sys.platform == "win32" else "prebase")
            assert local_omit_shim.is_file(), f"Missing local omit shim at {local_omit_shim}"
            # If npm version still fetched optional dep despite --omit=optional, remove it to exercise missing-dep path
            local_plat_dir = omit_work / "node_modules" / "@prebase" / host_spec["npm_pkg"].split("/")[1]
            if local_plat_dir.exists():
                shutil.rmtree(local_plat_dir)
            omit_run = subprocess.run(
                [str(local_omit_shim), "--version"],
                cwd=str(omit_work),
                env=omit_env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            assert omit_run.returncode != 0, "--omit=optional shim must fail cleanly"
            assert "--omit=optional" in omit_run.stderr and host_spec["npm_pkg"] in omit_run.stderr, (
                f"Expected clear missing optional dependency diagnostic, got: {omit_run.stderr}"
            )
            print("[PASS] Verified missing optional dependency (--omit=optional) failure diagnostic in separate isolated env")

            # 5. Data retention + uninstall + reinstall (--ignore-scripts)
            sentinel_repo = tmp_path / "user-repo"
            sentinel_prebase = sentinel_repo / ".prebase"
            sentinel_prebase.mkdir(parents=True)
            (sentinel_prebase / "sentinel.txt").write_text("keep-user-data", encoding="utf-8")

            subprocess.run(
                [npm_cmd, "uninstall", "-g", "@prebase/cli"],
                cwd=str(work_dir),
                env=env,
                check=True,
                capture_output=True,
                text=True,
                timeout=60,
            )
            assert shutil.which("prebase", path=env["PATH"]) is None, "prebase shim still present after uninstall"
            assert not (modules_root / "@prebase" / "cli").exists()
            assert (sentinel_prebase / "sentinel.txt").read_text(encoding="utf-8") == "keep-user-data"
            print("[PASS] Verified npm uninstall removes CLI while preserving user repo/.prebase data")

            # Reinstall with --ignore-scripts
            subprocess.run(
                [npm_cmd, "install", "-g", "@prebase/cli", "--ignore-scripts"],
                cwd=str(work_dir),
                env=env,
                check=True,
                capture_output=True,
                text=True,
                timeout=120,
            )
            reinstalled_shim = shutil.which("prebase", path=env["PATH"])
            assert reinstalled_shim
            ver_after = subprocess.check_output(
                [reinstalled_shim, "--version"], cwd=str(work_dir), env=env, text=True
            ).strip()
            assert ver_after == f"prebase {expected_version}"
            print("[PASS] Verified fresh reinstall with --ignore-scripts")

            # 6. Genuine A -> B upgrade rehearsal if v2 tarballs provided
            if seeded_v2 and upgrade_version:
                for pkg_name, meta in seeded_v2.items():
                    registry.set_dist_tag(pkg_name, "latest", upgrade_version)

                # Test `npm update -g @prebase/cli` and `npm install -g @prebase/cli@latest`
                subprocess.run(
                    [npm_cmd, "update", "-g", "@prebase/cli"],
                    cwd=str(work_dir),
                    env=env,
                    check=True,
                    capture_output=True,
                    text=True,
                    timeout=120,
                )
                ver_after_update = subprocess.check_output(
                    [reinstalled_shim, "--version"], cwd=str(work_dir), env=env, text=True
                ).strip()
                used_fallback_install_latest = False
                if ver_after_update != f"prebase {upgrade_version}":
                    used_fallback_install_latest = True
                    subprocess.run(
                        [npm_cmd, "install", "-g", "@prebase/cli@latest"],
                        cwd=str(work_dir),
                        env=env,
                        check=True,
                        capture_output=True,
                        text=True,
                        timeout=120,
                    )
                    ver_after_update = subprocess.check_output(
                        [reinstalled_shim, "--version"], cwd=str(work_dir), env=env, text=True
                    ).strip()

                assert ver_after_update == f"prebase {upgrade_version}", (
                    f"Upgrade failed: got {ver_after_update!r}, expected prebase {upgrade_version}"
                )
                upgraded_pkgs = discover_installed_prebase_packages(modules_root)
                assert sorted(upgraded_pkgs.keys()) == expected_installed
                assert upgraded_pkgs["@prebase/cli"]["version"] == upgrade_version
                assert upgraded_pkgs[host_spec["npm_pkg"]]["version"] == upgrade_version
                upgraded_bin = upgraded_pkgs[host_spec["npm_pkg"]]["dir"] / "bin" / host_spec["bin"]
                upgraded_bin_sha = hashlib.sha256(upgraded_bin.read_bytes()).hexdigest()
                assert upgraded_bin_sha == seeded_v2[host_spec["npm_pkg"]]["binary_sha256"], (
                    "Upgraded binary SHA-256 mismatch"
                )
                smoke.run_smoke_test(
                    reinstalled_shim,
                    expected_version=upgrade_version,
                    cwd=work_dir,
                    env=env,
                )
                # Explicit pin back to A
                subprocess.run(
                    [npm_cmd, "install", "-g", f"@prebase/cli@{expected_version}"],
                    cwd=str(work_dir),
                    env=env,
                    check=True,
                    capture_output=True,
                    text=True,
                    timeout=120,
                )
                ver_pinned = subprocess.check_output(
                    [reinstalled_shim, "--version"], cwd=str(work_dir), env=env, text=True
                ).strip()
                assert ver_pinned == f"prebase {expected_version}"
                receipt["upgrade_rehearsal"] = {
                    "from_version": expected_version,
                    "to_version": upgrade_version,
                    "npm_update_upgraded_directly": not used_fallback_install_latest,
                    "v2_binary_sha256": upgraded_bin_sha,
                    "pin_rollback_verified": True,
                }
                print(f"[PASS] Verified genuine A ({expected_version}) -> B ({upgrade_version}) upgrade and pin back to A")

            # Final clean uninstall
            subprocess.run(
                [npm_cmd, "uninstall", "-g", "@prebase/cli"],
                cwd=str(work_dir),
                env=env,
                check=True,
                capture_output=True,
                text=True,
                timeout=60,
            )
            assert shutil.which("prebase", path=env["PATH"]) is None
            receipt["passed"] = True

    finally:
        registry.stop()

    if summary_json:
        summary_json.parent.mkdir(parents=True, exist_ok=True)
        summary_json.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")

    return receipt


def build_ephemeral_upgrade_tarballs(upgrade_version: str, scratch_root: Path) -> Path:
    """Build a genuine second version (e.g. 0.1.1) in an isolated temp source copy without touching the repo."""
    host_spec = host_platform_spec()
    src_copy = scratch_root / "src-upgrade"
    src_copy.mkdir(parents=True)
    for item in ("Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "LICENSE", "NOTICE.md"):
        shutil.copy2(ROOT_DIR / item, src_copy / item)
    shutil.copytree(ROOT_DIR / "crates", src_copy / "crates")
    shutil.copytree(ROOT_DIR / "packaging", src_copy / "packaging")
    fe_copy = src_copy / "frontend"
    fe_copy.mkdir()
    for fe_item in ("package.json", "package-lock.json", "tsconfig.json", "vite.config.ts", "index.html", "src"):
        src_p = ROOT_DIR / "frontend" / fe_item
        if src_p.is_dir():
            shutil.copytree(src_p, fe_copy / fe_item)
        elif src_p.is_file():
            shutil.copy2(src_p, fe_copy / fe_item)

    # Bump version in isolated copy only
    cargo_toml = (src_copy / "Cargo.toml").read_text(encoding="utf-8")
    (src_copy / "Cargo.toml").write_text(
        re.sub(r'^(version\s*=\s*)"[^"]+"', rf'\1"{upgrade_version}"', cargo_toml, count=1, flags=re.MULTILINE),
        encoding="utf-8",
    )
    for pkg_path in [
        fe_copy / "package.json",
        src_copy / "packaging" / "npm" / "prebase-cli" / "package.json",
        src_copy / "packaging" / "npm" / "platform-packages" / "darwin-arm64" / "package.json",
        src_copy / "packaging" / "npm" / "platform-packages" / "linux-x64-gnu" / "package.json",
        src_copy / "packaging" / "npm" / "platform-packages" / "win32-x64" / "package.json",
    ]:
        data = json.loads(pkg_path.read_text(encoding="utf-8"))
        data["version"] = upgrade_version
        if "optionalDependencies" in data:
            data["optionalDependencies"] = {k: upgrade_version for k in data["optionalDependencies"]}
        pkg_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")

    # Symlink or copy existing prebuilt frontend dist so prebase-assets compiles cleanly
    dist_src = ROOT_DIR / "crates" / "prebase-server" / "dist"
    dist_dst = src_copy / "crates" / "prebase-server" / "dist"
    if not dist_dst.exists():
        shutil.copytree(dist_src, dist_dst)

    # Reuse target directory via CARGO_TARGET_DIR in scratch_root or ROOT_DIR/target?
    # Use a dedicated scratch target dir seeded with Cargo.lock compilation or explicit target_dir
    target_dir = scratch_root / "cargo-target"
    print(f"[REHEARSAL] Compiling genuine {upgrade_version} release binary in isolated scratch...")
    subprocess.run(
        ["cargo", "update", "--workspace", "--offline"],
        cwd=str(src_copy),
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["cargo", "build", "--release", "--locked", "--offline", "--bin", "prebase", "--target-dir", str(target_dir)],
        cwd=str(src_copy),
        check=True,
    )
    bin_path = target_dir / "release" / host_spec["bin"]
    assert bin_path.is_file()

    # Build synthetic placeholders for non-host platforms + real binary for host platform
    assets_dir = scratch_root / "upgrade-assets"
    assets_dir.mkdir()
    lic_bytes = (src_copy / "LICENSE").read_bytes()
    notice_bytes = (src_copy / "NOTICE.md").read_bytes()
    for triple, spec in gd.TARGETS.items():
        arch_path = assets_dir / spec["archive"]
        payload = bin_path.read_bytes() if triple == host_spec["triple"] else gd._synthetic_exec_stub(triple)
        if spec["format"] == "tar.gz":
            gd._write_synthetic_tar_gz(
                arch_path,
                [
                    (spec["bin"], payload, 0o755, tarfile.REGTYPE, ""),
                    ("LICENSE", lic_bytes, 0o644, tarfile.REGTYPE, ""),
                    ("NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
                ],
            )
        else:
            gd._write_synthetic_zip(
                arch_path,
                [
                    (spec["bin"], payload, 0o100755 << 16),
                    ("LICENSE", lic_bytes, 0o100644 << 16),
                    ("NOTICE.md", notice_bytes, 0o100644 << 16),
                ],
            )
        gd._write_sha256_sidecar(arch_path)

    out_dir = scratch_root / "upgrade-out"
    assets, bin_payloads = gd.verify_and_collect_assets(
        assets_dir, upgrade_version, strict_all=True, source_root=src_copy, verify_exec_format=True
    )
    gd.manufacture_npm_packages(assets, bin_payloads, out_dir, upgrade_version, source_root=src_copy)
    return out_dir / "npm"


def main() -> None:
    parser = argparse.ArgumentParser(description="Rehearse isolated clean-machine npm install-by-name & product smoke")
    parser.add_argument("--tarballs-dir", type=Path, required=True, help="Directory holding the 4 packed .tgz npm tarballs")
    parser.add_argument("--expected-version", default=None, help="Expected package/CLI version (defaults to Cargo.toml)")
    parser.add_argument("--browser-check", action="store_true", help="Run real headless Chromium Playwright smoke via installed command")
    parser.add_argument("--screenshot-dir", type=Path, default=None, help="Directory to store browser verification screenshots")
    parser.add_argument("--summary-json", type=Path, default=None, help="Write sanitized JSON rehearsal receipt")
    parser.add_argument("--upgrade-version", default=None, help="Optional second version (e.g. 0.1.1) to compile & test A->B upgrade")
    args = parser.parse_args()

    expected_version = args.expected_version or gd.read_cargo_version()
    if args.upgrade_version:
        with tempfile.TemporaryDirectory(prefix="prebase-upgrade-build-") as up_tmp:
            up_npm_dir = build_ephemeral_upgrade_tarballs(args.upgrade_version, Path(up_tmp))
            receipt = run_rehearsal(
                tarballs_dir=args.tarballs_dir,
                expected_version=expected_version,
                browser_check=args.browser_check,
                screenshot_dir=args.screenshot_dir,
                summary_json=args.summary_json,
                upgrade_tarballs_dir=up_npm_dir,
                upgrade_version=args.upgrade_version,
            )
    else:
        receipt = run_rehearsal(
            tarballs_dir=args.tarballs_dir,
            expected_version=expected_version,
            browser_check=args.browser_check,
            screenshot_dir=args.screenshot_dir,
            summary_json=args.summary_json,
        )

    print(json.dumps(receipt, indent=2))
    print("[PASS] Isolated clean-machine npm registry rehearsal & product verification PASSED")


if __name__ == "__main__":
    main()
