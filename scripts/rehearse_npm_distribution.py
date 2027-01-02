#!/usr/bin/env python3
"""
PreBase CLI — Private Ephemeral Loopback npm Registry Rehearsal & Install-by-Name Proof

Proves clean-machine npm installation and real installed product operation without
public npm registry access, source checkouts in PATH, or preinstalled platform packages:
  1. Verifies authoritative `release-manifest.json`, expected commit SHA, and all 4 `.tgz`
     tarballs (metadata, legal bytes, launcher bytes, binary SHA-256) prior to registry seeding.
  2. Serves verified tarballs from a disposable loopback-only (127.0.0.1) HTTP registry
     with zero upstream uplinks (deterministic request log verification).
  3. Executes `npm install -g @prebase/cli` into an isolated clean prefix/cache/HOME.
  4. Verifies physical `@prebase/*` package layout (zero duplicates), resolved PATH shim,
     and exact binary SHA-256 against the authoritative manifest, plus host compatibility metadata.
  5. Exercises the installed `prebase` shim via smoke_test_release_binary.py and real
     Chromium Playwright verification with deterministic commit selection & inspector checks.
  6. Separately verifies genuine `npm install --omit=optional` behavior vs induced missing-package
     diagnostics, plus `--ignore-scripts` clean reinstall parity.
  7. Verifies genuine user-state retention (single reused Git fixture + real persisted
     `ai_settings.json` preferences via `/api/v1/ai/settings`) across uninstall/reinstall and
     optional `--upgrade-next-patch` / `--upgrade-version` (A -> B -> pin back A -> uninstall).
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
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "scripts"))
import generate_distribution as gd  # noqa: E402
import smoke_test_release_binary as smoke  # noqa: E402
from browser_test_helpers import (  # noqa: E402
    poll_until,
    redact_bootstrap_url,
    stop_server_process,
    wait_for_bootstrap_url_from_pipe,
)

sys.excepthook = smoke.sanitized_excepthook

LANE_TO_TRIPLE: dict[str, str] = {
    "linux-x64": "x86_64-unknown-linux-gnu",
    "macos-arm64": "aarch64-apple-darwin",
    "windows-x64": "x86_64-pc-windows-msvc",
    "x86_64-unknown-linux-gnu": "x86_64-unknown-linux-gnu",
    "aarch64-apple-darwin": "aarch64-apple-darwin",
    "x86_64-pc-windows-msvc": "x86_64-pc-windows-msvc",
}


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


def derive_next_patch_version(version: str) -> str:
    """Derive next stable semver patch (e.g. 0.1.0 -> 0.1.1); reject prerelease/build/invalid versions."""
    m = re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", version.strip())
    if not m:
        raise ValueError(
            f"Unsupported version for --upgrade-next-patch (expected strict X.Y.Z semver): {version!r}"
        )
    major, minor, patch = int(m.group(1)), int(m.group(2)), int(m.group(3))
    return f"{major}.{minor}.{patch + 1}"


def redact_sensitive_text(text: str, *, extra_prefixes: list[Path] | None = None) -> str:
    cleaned = redact_bootstrap_url(text)
    home_str = str(Path.home())
    if home_str:
        cleaned = cleaned.replace(home_str, "<HOME>")
    for pref in extra_prefixes or []:
        p_str = str(pref)
        if p_str:
            cleaned = cleaned.replace(p_str, "<SANDBOX>")
    return cleaned


def collect_host_telemetry(installed_bin: Path | None = None) -> dict[str, Any]:
    node_cmd = shutil.which("node")
    npm_cmd = shutil.which("npm")
    telemetry: dict[str, Any] = {
        "system": platform.system().lower(),
        "release": platform.release(),
        "os_version": platform.version(),
        "machine": platform.machine(),
        "python_version": platform.python_version(),
        "node_version": subprocess.check_output([node_cmd, "--version"], text=True).strip() if node_cmd else None,
        "npm_version": subprocess.check_output([npm_cmd, "--version"], text=True).strip() if npm_cmd else None,
    }
    if sys.platform.startswith("linux"):
        ldd_cmd = shutil.which("ldd")
        if ldd_cmd:
            ldd_res = subprocess.run([ldd_cmd, "--version"], capture_output=True, text=True, check=False)
            first_line = (ldd_res.stdout or ldd_res.stderr or "").splitlines()
            if first_line:
                telemetry["ldd_version"] = first_line[0].strip()
        if installed_bin and installed_bin.is_file() and shutil.which("readelf"):
            re_res = subprocess.run(["readelf", "-V", str(installed_bin)], capture_output=True, text=True, check=False)
            if re_res.returncode == 0:
                versions: dict[tuple[int, int, int], str] = {}
                for gm in re.finditer(r"GLIBC_(\d+)\.(\d+)(?:\.(\d+))?", re_res.stdout):
                    tup = (int(gm.group(1)), int(gm.group(2)), int(gm.group(3) or 0))
                    versions[tup] = f"{tup[0]}.{tup[1]}" + (f".{tup[2]}" if gm.group(3) else "")
                if versions:
                    sorted_keys = sorted(versions.keys())
                    telemetry["glibc_max_required"] = versions[sorted_keys[-1]]
                    telemetry["glibc_top_versions"] = [versions[k] for k in sorted_keys[-5:]]
    elif sys.platform == "darwin":
        if shutil.which("sw_vers"):
            sw = subprocess.run(["sw_vers", "-productVersion"], capture_output=True, text=True, check=False)
            if sw.returncode == 0:
                telemetry["macos_product_version"] = sw.stdout.strip()
        if installed_bin and installed_bin.is_file() and shutil.which("otool"):
            ot = subprocess.run(["otool", "-l", str(installed_bin)], capture_output=True, text=True, check=False)
            if ot.returncode == 0:
                minos_m = re.search(r"LC_BUILD_VERSION.*?minos\s+(\S+).*?sdk\s+(\S+)", ot.stdout, flags=re.DOTALL)
                if minos_m:
                    telemetry["macos_minos"] = minos_m.group(1)
                    telemetry["macos_sdk"] = minos_m.group(2)
    elif sys.platform == "win32":
        telemetry["windows_baseline_note"] = (
            "Hosted GitHub runners run Windows Server x64; desktop Windows 11 client check is tracked in Campaign 43."
        )
    return telemetry


def validate_tarballs_set(
    *,
    tarballs_dir: Path,
    expected_version: str,
    manifest_path: Path | None = None,
    expected_sha: str | None = None,
    source_root: Path = gd.ROOT,
) -> tuple[dict[str, Any] | None, dict[str, dict[str, Any]], str | None]:
    """Validate all 4 .tgz tarballs (and authoritative release-manifest.json if provided) before seeding."""
    if expected_sha and manifest_path is None:
        raise ValueError("--expected-sha requires --manifest")

    if not tarballs_dir.is_dir():
        raise FileNotFoundError(f"Tarballs directory not found: {tarballs_dir}")

    all_entries = sorted(tarballs_dir.iterdir(), key=lambda p: p.name)
    seen_casefold: set[str] = set()
    for ent in all_entries:
        if ent.is_symlink():
            raise ValueError(f"Forbidden symlink in tarballs directory: {ent}")
        if not ent.is_file():
            raise ValueError(f"Unexpected non-file entry in tarballs directory {tarballs_dir}: {ent.name}")
        folded = ent.name.casefold()
        if folded in seen_casefold:
            raise ValueError(f"Case-colliding entry in tarballs directory {tarballs_dir}: {ent.name}")
        seen_casefold.add(folded)
    tarballs = [p for p in all_entries if p.name.endswith(".tgz")]
    non_tgz = [p.name for p in all_entries if not p.name.endswith(".tgz")]
    if non_tgz:
        raise ValueError(f"Unexpected non-.tgz artifacts in tarballs directory {tarballs_dir}: {non_tgz}")
    if len(tarballs) != 4:
        raise ValueError(f"Expected 4 npm tarballs in {tarballs_dir}, found {[p.name for p in tarballs]}")

    manifest_data: dict[str, Any] | None = None
    manifest_sha256: str | None = None
    target_by_pkg = {spec["npm_pkg"]: (triple, spec) for triple, spec in gd.TARGETS.items()}
    expected_opt_deps = {spec["npm_pkg"]: expected_version for spec in gd.TARGETS.values()}

    if manifest_path is not None:
        if not manifest_path.is_file():
            raise FileNotFoundError(f"Release manifest not found: {manifest_path}")
        manifest_raw = manifest_path.read_bytes()
        manifest_sha256 = hashlib.sha256(manifest_raw).hexdigest()
        manifest_data = gd.load_strict_json(manifest_raw, str(manifest_path))
        if not isinstance(manifest_data, dict):
            raise ValueError("Release manifest root must be a JSON object")

        if manifest_data.get("schema_version") != "2.0.0":
            raise ValueError(f"Unsupported release manifest schema_version: {manifest_data.get('schema_version')!r}")
        if manifest_data.get("status") != "complete":
            raise ValueError(f"Release manifest status must be 'complete', got {manifest_data.get('status')!r}")
        if manifest_data.get("version") != expected_version:
            raise ValueError(
                f"Release manifest version {manifest_data.get('version')!r} != expected {expected_version!r}"
            )
        if manifest_data.get("tag") != f"v{expected_version}":
            raise ValueError(f"Release manifest tag {manifest_data.get('tag')!r} != v{expected_version}")
        if manifest_data.get("license") != gd.LICENSE_SPDX:
            raise ValueError(f"Release manifest license {manifest_data.get('license')!r} != {gd.LICENSE_SPDX!r}")
        src_commit = manifest_data.get("source_commit")
        if not isinstance(src_commit, str) or not src_commit or src_commit == "unknown":
            raise ValueError(f"Release manifest missing valid source_commit: {src_commit!r}")
        if expected_sha and src_commit != expected_sha:
            raise ValueError(f"Release manifest source_commit {src_commit!r} != expected SHA {expected_sha!r}")

        targets = manifest_data.get("targets")
        if not isinstance(targets, dict) or set(targets.keys()) != set(gd.TARGETS.keys()):
            raise ValueError(f"Release manifest targets incomplete: {sorted(targets.keys()) if isinstance(targets, dict) else targets!r}")
        for triple, spec in gd.TARGETS.items():
            trec = targets[triple]
            if trec.get("npm_package") != spec["npm_pkg"] or trec.get("canonical_release_asset") != spec["archive"]:
                raise ValueError(f"Manifest target {triple} mapping mismatch: {trec}")
            if not trec.get("exec_header_verified") or not trec.get("legal_verified"):
                raise ValueError(f"Manifest target {triple} lacks verified exec header/legal flag: {trec}")

        npm_pkgs = manifest_data.get("npm_packages")
        expected_npm_names = {gd.LAUNCHER_PKG_NAME, *target_by_pkg.keys()}
        if not isinstance(npm_pkgs, dict) or set(npm_pkgs.keys()) != expected_npm_names:
            raise ValueError(f"Release manifest npm_packages incomplete: {sorted(npm_pkgs.keys()) if isinstance(npm_pkgs, dict) else npm_pkgs!r}")

    tgz_by_name = {p.name: p for p in tarballs}
    verified_tarballs: dict[str, dict[str, Any]] = {}

    if manifest_data is not None:
        expected_filenames = {rec["tarball"] for rec in manifest_data["npm_packages"].values()}
        if set(tgz_by_name.keys()) != expected_filenames:
            raise ValueError(
                f"Tarballs directory mismatch against manifest: got {sorted(tgz_by_name.keys())} != {sorted(expected_filenames)}"
            )

        # Strictly verify ALL 4 tarballs against manifest + templates
        launcher_rec = manifest_data["npm_packages"][gd.LAUNCHER_PKG_NAME]
        launcher_tgz = tgz_by_name[launcher_rec["tarball"]]
        v_launcher = gd.verify_npm_tarball(
            launcher_tgz,
            expected_name=gd.LAUNCHER_PKG_NAME,
            expected_version=expected_version,
            expected_files=["package.json", "bin/prebase.js", "README.md", "LICENSE", "NOTICE.md"],
            expected_exec_paths={"package/bin/prebase.js"},
            expected_opt_deps=expected_opt_deps,
            source_root=source_root,
        )
        for field in ("sha256", "size_bytes", "integrity"):
            if v_launcher[field] != launcher_rec.get(field):
                raise ValueError(
                    f"Manifest mismatch for {gd.LAUNCHER_PKG_NAME} {field}: {v_launcher[field]} != {launcher_rec.get(field)}"
                )
        verified_tarballs[gd.LAUNCHER_PKG_NAME] = v_launcher

        for pkg_name, (triple, spec) in target_by_pkg.items():
            pkg_rec = manifest_data["npm_packages"][pkg_name]
            target_rec = manifest_data["targets"][triple]
            if pkg_rec.get("binary_sha256") != target_rec.get("binary_sha256"):
                raise ValueError(
                    f"Cross-record binary SHA mismatch in manifest for {pkg_name}: "
                    f"{pkg_rec.get('binary_sha256')} != {target_rec.get('binary_sha256')}"
                )
            tgz_path = tgz_by_name[pkg_rec["tarball"]]
            exec_paths = {f"package/bin/{spec['bin']}"} if spec["format"] == "tar.gz" else set()
            v_pkg = gd.verify_npm_tarball(
                tgz_path,
                expected_name=pkg_name,
                expected_version=expected_version,
                expected_files=["package.json", f"bin/{spec['bin']}", "LICENSE", "NOTICE.md"],
                expected_exec_paths=exec_paths,
                expected_binary_member=f"package/bin/{spec['bin']}",
                expected_binary_sha256=target_rec["binary_sha256"],
                expected_target=triple,
                expected_os=spec["npm_os"],
                expected_cpu=spec["npm_cpu"],
                expected_libc=spec["npm_libc"],
                source_root=source_root,
            )
            for field in ("sha256", "size_bytes", "integrity", "binary_sha256"):
                if v_pkg[field] != pkg_rec.get(field):
                    raise ValueError(
                        f"Manifest mismatch for {pkg_name} {field}: {v_pkg[field]} != {pkg_rec.get(field)}"
                    )
            verified_tarballs[pkg_name] = v_pkg
    else:
        # Local/unmanifested rehearsal still validates all 4 tarballs against strict package policy & headers
        for tgz_path in tarballs:
            meta = load_tarball_metadata(tgz_path)
            pkg_name = meta["name"]
            if pkg_name in verified_tarballs:
                raise ValueError(f"Duplicate package {pkg_name!r} in {tarballs_dir}")
            if pkg_name == gd.LAUNCHER_PKG_NAME:
                verified_tarballs[pkg_name] = gd.verify_npm_tarball(
                    tgz_path,
                    expected_name=gd.LAUNCHER_PKG_NAME,
                    expected_version=expected_version,
                    expected_files=["package.json", "bin/prebase.js", "README.md", "LICENSE", "NOTICE.md"],
                    expected_exec_paths={"package/bin/prebase.js"},
                    expected_opt_deps=expected_opt_deps,
                    source_root=source_root,
                    verify_launcher_bytes=(expected_version == gd.read_cargo_version(source_root)),
                )
            elif pkg_name in target_by_pkg:
                triple, spec = target_by_pkg[pkg_name]
                exec_paths = {f"package/bin/{spec['bin']}"} if spec["format"] == "tar.gz" else set()
                verified_tarballs[pkg_name] = gd.verify_npm_tarball(
                    tgz_path,
                    expected_name=pkg_name,
                    expected_version=expected_version,
                    expected_files=["package.json", f"bin/{spec['bin']}", "LICENSE", "NOTICE.md"],
                    expected_exec_paths=exec_paths,
                    expected_binary_member=f"package/bin/{spec['bin']}",
                    expected_target=triple,
                    expected_os=spec["npm_os"],
                    expected_cpu=spec["npm_cpu"],
                    expected_libc=spec["npm_libc"],
                    source_root=source_root,
                )
            else:
                raise ValueError(f"Unexpected package name in {tgz_path}: {pkg_name!r}")
        expected_pkgs = {gd.LAUNCHER_PKG_NAME, *target_by_pkg.keys()}
        if set(verified_tarballs.keys()) != expected_pkgs:
            raise ValueError(
                f"Incomplete or duplicate package set in {tarballs_dir}: "
                f"got {sorted(verified_tarballs.keys())} != {sorted(expected_pkgs)}"
            )

    return manifest_data, verified_tarballs, manifest_sha256


def load_tarball_metadata(tarball_path: Path) -> dict[str, Any]:
    raw = tarball_path.read_bytes()
    sha512_sri = "sha512-" + base64.b64encode(hashlib.sha512(raw).digest()).decode("ascii")
    shasum = hashlib.sha1(raw).hexdigest()
    sha256 = hashlib.sha256(raw).hexdigest()
    with tarfile.open(tarball_path, "r:gz") as tf:
        pkg_member = tf.getmember("package/package.json")
        if pkg_member.size > gd.MAX_METADATA_MEMBER_BYTES:
            raise ValueError(f"package/package.json in {tarball_path} exceeds bounded size")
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


SENSITIVE_ENV_KEYS = frozenset(
    {
        "NODE_AUTH_TOKEN",
        "NPM_TOKEN",
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
        "ACTIONS_ID_TOKEN_REQUEST_URL",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "AZURE_OPENAI_API_KEY",
        "OPENROUTER_API_KEY",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "NODE_PATH",
        "NODE_OPTIONS",
        "PREBASE_BIN",
    }
)


def build_clean_env(
    *,
    home_dir: Path,
    prefix_dir: Path,
    cache_dir: Path,
    user_npmrc_path: Path,
    global_npmrc_path: Path,
    registry_url: str,
    empty_git_hooks_dir: Path | None = None,
    allow_official_registry: bool = False,
) -> tuple[dict[str, str], Path]:
    parsed = urllib.parse.urlparse(registry_url)
    is_loopback = parsed.scheme == "http" and parsed.hostname == "127.0.0.1"
    is_official = allow_official_registry and parsed.scheme == "https" and parsed.netloc == "registry.npmjs.org"
    if not (is_loopback or is_official):
        raise ValueError(f"Refusing non-loopback test registry URL: {registry_url}")

    npm_bin_dir = prefix_dir if sys.platform == "win32" else (prefix_dir / "bin")
    npm_bin_dir.mkdir(parents=True, exist_ok=True)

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
        if p_norm == os.path.normpath(user_local_bin) or (
            win_local_prebase and p_norm.lower() == win_local_prebase.lower()
        ):
            continue
        if "prebase" in p_norm.lower() and (
            str(ROOT_DIR).lower() in p_norm.lower()
            or "target" in p_norm.lower()
            or p_norm.lower().endswith(os.sep + "prebase" + os.sep + "bin")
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
        and not k.upper().startswith("GIT_")
        and k.upper() not in SENSITIVE_ENV_KEYS
    }
    env["HOME"] = str(home_dir)
    env["USERPROFILE"] = str(home_dir)
    env["XDG_CONFIG_HOME"] = str(home_dir / ".config")
    env["XDG_DATA_HOME"] = str(home_dir / ".local" / "share")
    env["XDG_STATE_HOME"] = str(home_dir / ".local" / "state")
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
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    if empty_git_hooks_dir is not None:
        empty_git_hooks_dir.mkdir(parents=True, exist_ok=True)
        env["GIT_CONFIG_PARAMETERS"] = (
            f"'core.hooksPath={empty_git_hooks_dir.as_posix()}' 'commit.gpgsign=false' 'tag.gpgsign=false'"
        )
    if is_loopback:
        env["NO_PROXY"] = "127.0.0.1,localhost"
        env["no_proxy"] = "127.0.0.1,localhost"
    return env, npm_bin_dir


def resolve_npm_modules_root(prefix_dir: Path) -> Path:
    return (prefix_dir / "node_modules") if sys.platform == "win32" else (prefix_dir / "lib" / "node_modules")


def discover_installed_prebase_packages_raw(modules_root: Path) -> list[dict[str, Any]]:
    """Return every physical @prebase/* package installation under modules_root without collapsing duplicates."""
    found: list[dict[str, Any]] = []
    if not modules_root.exists():
        return found
    for pkg_json_path in sorted(modules_root.rglob("package.json")):
        if pkg_json_path.parent.parent.name != "@prebase":
            continue
        data = json.loads(pkg_json_path.read_text(encoding="utf-8"))
        name = data.get("name")
        if isinstance(name, str) and name.startswith("@prebase/"):
            found.append(
                {
                    "name": name,
                    "version": data.get("version"),
                    "dir": pkg_json_path.parent,
                    "rel_dir": pkg_json_path.parent.relative_to(modules_root).as_posix(),
                }
            )
    return found


def assert_exact_installed_inventory(
    *,
    prefix_dir: Path,
    modules_root: Path,
    npm_bin_dir: Path,
    resolved_shim: str | None,
    host_spec: dict[str, str],
    expected_version: str,
    expected_bin_sha256: str,
) -> tuple[dict[str, dict[str, Any]], str]:
    assert resolved_shim, "prebase command not found on isolated PATH"
    resolved_shim_path = Path(resolved_shim).resolve()
    prefix_resolved = prefix_dir.resolve()
    assert prefix_resolved in resolved_shim_path.parents, (
        f"Resolved prebase ({resolved_shim_path}) is outside isolated prefix ({prefix_resolved})"
    )
    assert Path(resolved_shim).parent.resolve() == npm_bin_dir.resolve(), (
        f"Resolved prebase dir ({Path(resolved_shim).parent}) != isolated npm bin dir ({npm_bin_dir})"
    )

    raw_pkgs = discover_installed_prebase_packages_raw(modules_root)
    raw_names = [p["name"] for p in raw_pkgs]
    if len(raw_names) != len(set(raw_names)):
        raise AssertionError(f"Duplicate physical @prebase/* installations detected: {raw_pkgs}")

    expected_installed = sorted(["@prebase/cli", host_spec["npm_pkg"]])
    if sorted(raw_names) != expected_installed:
        raise AssertionError(f"Expected only {expected_installed}, found physical packages {raw_pkgs}")

    by_name: dict[str, dict[str, Any]] = {}
    for rec in raw_pkgs:
        real_dir = rec["dir"].resolve()
        assert prefix_resolved in real_dir.parents, f"Installed package escaped prefix: {real_dir}"
        assert rec["version"] == expected_version, (
            f"Installed {rec['name']} version {rec['version']!r} != {expected_version!r}"
        )
        by_name[rec["name"]] = rec

    installed_bin = by_name[host_spec["npm_pkg"]]["dir"] / "bin" / host_spec["bin"]
    assert installed_bin.is_file(), f"Missing installed native executable: {installed_bin}"
    actual_bin_sha = hashlib.sha256(installed_bin.read_bytes()).hexdigest()
    assert actual_bin_sha == expected_bin_sha256, (
        f"Installed binary SHA-256 mismatch: {actual_bin_sha} != {expected_bin_sha256}"
    )
    return by_name, actual_bin_sha


def assert_uninstalled_cleanly(
    *,
    env: dict[str, str],
    npm_bin_dir: Path,
    modules_root: Path,
) -> None:
    assert shutil.which("prebase", path=env["PATH"]) is None, "prebase shim still resolvable on PATH after uninstall"
    for shim_name in ("prebase", "prebase.cmd", "prebase.ps1"):
        assert not (npm_bin_dir / shim_name).exists(), f"Leftover shim {shim_name} in {npm_bin_dir} after uninstall"
    remaining = discover_installed_prebase_packages_raw(modules_root)
    assert not remaining, f"Leftover @prebase/* packages after uninstall: {remaining}"


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def init_disposable_git_repo(
    repo_dir: Path,
    *,
    env: dict[str, str],
    empty_hooks_dir: Path,
) -> dict[str, Any]:
    repo_dir.mkdir(parents=True, exist_ok=True)
    git_env = smoke._isolated_git_env(env, empty_hooks_dir) if hasattr(smoke, "_isolated_git_env") else dict(env)

    def git(*args: str) -> str:
        return subprocess.check_output(
            ["git", *args],
            cwd=str(repo_dir),
            env=git_env,
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()

    git("init", "-b", "main")
    git("config", "user.name", "Rehearsal Tester")
    git("config", "user.email", "rehearsal@prebase.dev")
    git("config", "commit.gpgsign", "false")
    git("config", "core.hooksPath", str(empty_hooks_dir))

    src = repo_dir / "src"
    src.mkdir(exist_ok=True)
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

    head_sha = git("rev-parse", "HEAD")
    tracked_hashes = {
        "src/core.ts": hashlib.sha256((src / "core.ts").read_bytes()).hexdigest(),
        "src/app.ts": hashlib.sha256((src / "app.ts").read_bytes()).hexdigest(),
    }
    return {"head_sha": head_sha, "tracked_hashes": tracked_hashes, "git_env": git_env}


def assert_repo_intact(repo_dir: Path, snapshot: dict[str, Any]) -> None:
    git_env = snapshot["git_env"]
    head_sha = subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=str(repo_dir), env=git_env, text=True
    ).strip()
    assert head_sha == snapshot["head_sha"], f"Repo HEAD mutated: {head_sha} != {snapshot['head_sha']}"
    porcelain = subprocess.check_output(
        ["git", "status", "--porcelain"], cwd=str(repo_dir), env=git_env, text=True
    ).strip()
    assert porcelain == "", f"Expected clean working tree in {repo_dir}, got: {porcelain!r}"
    for rel_path, expected_sha in snapshot["tracked_hashes"].items():
        actual_sha = hashlib.sha256((repo_dir / rel_path).read_bytes()).hexdigest()
        assert actual_sha == expected_sha, f"Repo file {rel_path} mutated: {actual_sha} != {expected_sha}"


def find_ai_settings_file(home_dir: Path) -> Path:
    candidates = [
        home_dir / "Library" / "Application Support" / "prebase" / "ai_settings.json",
        home_dir / "AppData" / "Local" / "prebase" / "ai_settings.json",
        home_dir / "AppData" / "Roaming" / "prebase" / "ai_settings.json",
        home_dir / ".config" / "prebase" / "ai_settings.json",
    ]
    for c in candidates:
        if c.is_file():
            return c
    matches = list(home_dir.rglob("ai_settings.json"))
    if matches:
        return matches[0]
    raise FileNotFoundError(f"Persisted ai_settings.json not found under isolated home {home_dir}")


def exercise_repo_and_settings(
    command_path: str,
    *,
    repo_dir: Path,
    home_dir: Path,
    env: dict[str, str],
    cwd: Path,
    expected_version: str,
    write_settings: bool,
) -> dict[str, Any]:
    """Start installed server against persistent repo, verify analysis + persisted AI settings, then stop cleanly."""
    ver_out = subprocess.check_output([command_path, "--version"], cwd=str(cwd), env=env, text=True, timeout=15).strip()
    assert ver_out == f"prebase {expected_version}", f"Unexpected --version: {ver_out!r} != prebase {expected_version}"

    port = find_free_port()
    proc = subprocess.Popen(
        [command_path, "--port", str(port), "--no-open", "map", str(repo_dir)],
        cwd=str(cwd),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        startup_url = wait_for_bootstrap_url_from_pipe(proc, timeout_s=25.0)
        bootstrap_token = startup_url.split("bootstrap=")[1].split("&")[0].split(" ")[0].strip()
        base_url = f"http://127.0.0.1:{port}"
        _, auth_body, _ = smoke.http_post_json(
            f"{base_url}/api/v1/auth/session",
            {"bootstrap_token": bootstrap_token, "expose_token": True},
        )
        session_token = json.loads(auth_body)["session_token"]
        auth_headers = {"x-prebase-session": session_token}

        ready = False
        for _ in range(60):
            _, st_body, _ = smoke.http_get(f"{base_url}/api/v1/status", auth_headers)
            if json.loads(st_body).get("indexing_status") == "Ready":
                ready = True
                break
            time.sleep(0.1)
        assert ready, f"Installed prebase {expected_version} did not reach Ready on {repo_dir}"

        _, net_body, _ = smoke.http_get(f"{base_url}/api/v1/network", auth_headers)
        net_json = json.loads(net_body)
        node_ids = {n["id"] for n in net_json.get("nodes", [])}
        assert "src/core.ts" in node_ids and "src/app.ts" in node_ids, f"Unexpected network nodes: {node_ids}"
        assert len(net_json.get("edges", [])) >= 1, "Missing expected dependency edge src/app.ts -> src/core.ts"

        _, hist_body, _ = smoke.http_get(f"{base_url}/api/v1/history?limit=10", auth_headers)
        commits = json.loads(hist_body).get("commits", [])
        assert len(commits) == 2, f"Expected 2 commits in persistent repo, got {len(commits)}"

        if write_settings:
            _, set_body, _ = smoke.http_post_json(
                f"{base_url}/api/v1/ai/settings",
                {
                    "enabled": False,
                    "input_token_budget": 12345,
                    "output_token_budget": 2345,
                    "cache_enabled": False,
                },
                auth_headers,
            )
            set_json = json.loads(set_body)
            assert set_json.get("enabled") is False
            assert set_json.get("input_token_budget") == 12345
            assert set_json.get("output_token_budget") == 2345
            assert set_json.get("cache_enabled") is False

        _, get_body, _ = smoke.http_get(f"{base_url}/api/v1/ai/settings", auth_headers)
        ai_settings = json.loads(get_body)
        assert ai_settings.get("enabled") is False, f"Expected AI disabled: {ai_settings}"
        assert ai_settings.get("input_token_budget") == 12345, f"Lost persisted input_token_budget: {ai_settings}"
        assert ai_settings.get("output_token_budget") == 2345, f"Lost persisted output_token_budget: {ai_settings}"
        assert ai_settings.get("cache_enabled") is False, f"Lost persisted cache_enabled: {ai_settings}"

        settings_file = find_ai_settings_file(home_dir)
        assert "12345" in settings_file.read_text(encoding="utf-8")

        if sys.platform == "win32":
            req = urllib.request.Request(
                f"{base_url}/api/v1/server/shutdown",
                data=b"{}",
                headers={**auth_headers, "Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                assert resp.status == 200
        else:
            proc.terminate()
        proc.wait(timeout=10)
        assert proc.returncode == 0, f"Installed server shutdown exited with {proc.returncode}"
        proc = None

        for _ in range(30):
            if not smoke.is_port_in_use(port):
                break
            time.sleep(0.05)
        assert not smoke.is_port_in_use(port), f"Port {port} remained busy after clean shutdown"

        st_res = subprocess.run(
            [command_path, "--json", "status", str(repo_dir)],
            cwd=str(cwd),
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
            check=True,
        )
        assert json.loads(st_res.stdout).get("active") is False

        return {
            "version": expected_version,
            "nodes": len(node_ids),
            "edges": len(net_json.get("edges", [])),
            "commits": len(commits),
            "settings_relpath": settings_file.relative_to(home_dir).as_posix(),
            "persisted_input_token_budget": ai_settings["input_token_budget"],
            "persisted_output_token_budget": ai_settings["output_token_budget"],
        }
    finally:
        if sys.platform == "win32" and proc is not None and proc.poll() is None:
            subprocess.run([command_path, "stop", str(repo_dir)], cwd=str(cwd), env=env, capture_output=True, timeout=10, check=False)
        stop_server_process(proc)


def run_installed_browser_check(
    command_path: str,
    *,
    env: dict[str, str],
    cwd: Path,
    empty_hooks_dir: Path,
    screenshot_dir: Path | None,
) -> dict[str, Any]:
    from playwright.sync_api import expect, sync_playwright

    tmp_repo_parent = Path(tempfile.mkdtemp(prefix="prebase-npm-browser-repo-"))
    repo_dir = tmp_repo_parent / "installed repo café"
    snap = init_disposable_git_repo(repo_dir, env=env, empty_hooks_dir=empty_hooks_dir)
    expected_head_sha = snap["head_sha"]

    port = find_free_port()
    proc = subprocess.Popen(
        [command_path, "--port", str(port), "--no-open", "map", str(repo_dir)],
        cwd=str(cwd),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    page = None
    browser = None
    try:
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
            metric_strip = page.locator(".overview-metric-strip")
            expect(metric_strip).to_be_visible(timeout=10000)
            first_metric_val = metric_strip.locator(".overview-metric-value").first.inner_text().strip()
            assert first_metric_val.isdigit() and int(first_metric_val) >= 2, (
                f"Expected >= 2 Files in overview metric strip, got {first_metric_val!r}"
            )
            if screenshot_dir:
                screenshot_dir.mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(screenshot_dir / "installed_npm_network_1280.png"))

            # Switch to History and deterministically click commit 0 -> verify full SHA in CommitInspector
            page.locator(".bottom-nav").get_by_role("button", name="History").click()
            expect(page.locator("canvas.temporal-canvas")).to_be_visible(timeout=15000)
            expect(page.locator(".temporal-header-info")).to_contain_text("2", timeout=10000)
            canvas_box = page.locator("canvas.temporal-canvas").bounding_box()
            assert canvas_box is not None and canvas_box["width"] > 0 and canvas_box["height"] > 0

            pos0 = poll_until(
                page,
                "() => window.__prebaseTemporalDebug?.getScreenPosition?.(0) || null",
                predicate=lambda pos: (
                    isinstance(pos, dict)
                    and isinstance(pos.get("x"), (int, float))
                    and isinstance(pos.get("y"), (int, float))
                ),
                timeout_s=10.0,
                interval_s=0.1,
                description="temporal commit screen coordinate (commit 0)",
            )
            page.mouse.click(canvas_box["x"] + pos0["x"], canvas_box["y"] + pos0["y"])
            sha_loc = page.locator(".inspector-panel .sha-text")
            expect(sha_loc).to_be_visible(timeout=10000)
            expect(sha_loc).to_contain_text(expected_head_sha, timeout=10000)
            if screenshot_dir:
                page.screenshot(path=str(screenshot_dir / "installed_npm_history_1280.png"))

            # Switch to Analysis and verify real discovered count
            page.locator(".bottom-nav").get_by_role("button", name="Analysis").click()
            expect(page.locator(".analysis-page")).to_be_visible(timeout=15000)
            cov_total = page.locator(".analysis-cov-total")
            expect(cov_total).to_be_visible(timeout=10000)
            expect(cov_total).to_contain_text("2 discovered", timeout=10000)
            if screenshot_dir:
                page.screenshot(path=str(screenshot_dir / "installed_npm_analysis_1280.png"))

            assert not page_errors, f"Uncaught page errors in installed app: {page_errors}"
            assert not console_errors, f"Console errors in installed app: {console_errors}"
            browser.close()
            browser = None

        return {
            "passed": True,
            "page_errors": 0,
            "console_errors": 0,
            "network_files": int(first_metric_val),
            "inspected_commit_sha": expected_head_sha,
            "analysis_cov_total": "2 discovered",
        }
    except Exception:
        if page is not None and screenshot_dir is not None:
            try:
                screenshot_dir.mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(screenshot_dir / "installed_npm_failure.png"))
            except Exception:
                pass
        raise
    finally:
        if browser is not None:
            try:
                browser.close()
            except Exception:
                pass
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
    manifest_path: Path | None = None,
    expected_sha: str | None = None,
    expected_lane: str | None = None,
    browser_check: bool = False,
    screenshot_dir: Path | None = None,
    summary_json: Path | None = None,
    upgrade_tarballs_dir: Path | None = None,
    upgrade_version: str | None = None,
    run_id: int | None = None,
    run_attempt: int | None = None,
    run_event: str | None = None,
) -> dict[str, Any]:
    host_spec = host_platform_spec()
    if expected_lane:
        expected_triple = LANE_TO_TRIPLE.get(expected_lane)
        if not expected_triple:
            raise ValueError(f"Unknown --expected-lane value: {expected_lane!r}")
        if host_spec["triple"] != expected_triple:
            raise RuntimeError(
                f"Host target triple {host_spec['triple']} != expected lane target {expected_triple}"
            )

    npm_cmd = shutil.which("npm")
    node_cmd = shutil.which("node")
    if not npm_cmd or not node_cmd:
        raise RuntimeError("Both node and npm must be in PATH for registry rehearsal")

    t_start = time.monotonic()
    receipt: dict[str, Any] = {
        "passed": False,
        "phase": "init",
        "rehearsal_mode": "release_manifest" if manifest_path else "local_unmanifested_fixture",
        "manifest_path": manifest_path.name if manifest_path else None,
        "manifest_sha256": None,
        "source_commit": None,
        "expected_sha": expected_sha,
        "host_os": platform.system().lower(),
        "host_arch": platform.machine(),
        "target_triple": host_spec["triple"],
        "expected_version": expected_version,
        "run_binding": (
            {"run_id": int(run_id), "run_attempt": int(run_attempt), "event": run_event}
            if run_id is not None and run_attempt is not None and run_event
            else None
        ),
        "elapsed_seconds": None,
        "host_telemetry": collect_host_telemetry(),
        "authoritative_npm_packages": None,
        "smoke_verified": False,
        "browser_check": None,
        "omit_optional": None,
        "induced_missing_dep": None,
        "ignore_scripts_reinstall": None,
        "state_retention": None,
        "uninstall_verified": False,
        "upgrade_rehearsal": None,
        "error": None,
    }

    registry = EphemeralLoopbackNpmRegistry()
    sandbox_tmp = Path(tempfile.mkdtemp(prefix="prebase-npm-rehearsal-"))
    try:
        receipt["phase"] = "validate_manifest"
        manifest_data, verified_v1, manifest_sha256 = validate_tarballs_set(
            tarballs_dir=tarballs_dir,
            expected_version=expected_version,
            manifest_path=manifest_path,
            expected_sha=expected_sha,
            source_root=ROOT_DIR,
        )
        receipt["manifest_sha256"] = manifest_sha256
        if manifest_data is not None:
            receipt["source_commit"] = manifest_data.get("source_commit")
            receipt["authoritative_npm_packages"] = {
                name: {
                    "tarball": rec["tarball"],
                    "size_bytes": rec["size_bytes"],
                    "sha256": rec["sha256"],
                    "integrity": rec["integrity"],
                    **({"binary_sha256": rec["binary_sha256"]} if "binary_sha256" in rec else {}),
                }
                for name, rec in verified_v1.items()
            }

        tarballs = [tarballs_dir / rec["tarball"] for rec in verified_v1.values()]
        seeded_v1 = registry.seed_tarballs(tarballs, set_latest=True)

        if upgrade_tarballs_dir and upgrade_version:
            _, verified_v2, _ = validate_tarballs_set(
                tarballs_dir=upgrade_tarballs_dir,
                expected_version=upgrade_version,
                manifest_path=None,
                expected_sha=None,
                source_root=ROOT_DIR,
            )
            up_tarballs = [upgrade_tarballs_dir / rec["tarball"] for rec in verified_v2.values()]
            seeded_v2 = registry.seed_tarballs(up_tarballs, set_latest=False)
        else:
            seeded_v2 = {}

        registry_url = registry.start()
        print(f"[REHEARSAL] Ephemeral loopback npm registry listening at {registry_url} (zero uplinks)")

        home_dir = sandbox_tmp / "home"
        prefix_dir = sandbox_tmp / "prefix"
        cache_dir = sandbox_tmp / "cache"
        work_dir = sandbox_tmp / "unrelated-cwd"
        hooks_dir = sandbox_tmp / "empty-git-hooks"
        for d in (home_dir, prefix_dir, cache_dir, work_dir, hooks_dir):
            d.mkdir(parents=True)
        user_npmrc = sandbox_tmp / "user.npmrc"
        global_npmrc = sandbox_tmp / "global.npmrc"
        env, npm_bin_dir = build_clean_env(
            home_dir=home_dir,
            prefix_dir=prefix_dir,
            cache_dir=cache_dir,
            user_npmrc_path=user_npmrc,
            global_npmrc_path=global_npmrc,
            registry_url=registry_url,
            empty_git_hooks_dir=hooks_dir,
        )
        modules_root = resolve_npm_modules_root(prefix_dir)

        # Confirm NO prebase exists anywhere on cleaned PATH before installing
        pre_existing = shutil.which("prebase", path=env["PATH"])
        if pre_existing:
            raise AssertionError(f"Pre-existing prebase executable found on cleaned PATH before install: {pre_existing}")

        # 1. Single install-by-name command
        receipt["phase"] = "install_v1"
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
        installed_pkgs_v1, actual_bin_sha = assert_exact_installed_inventory(
            prefix_dir=prefix_dir,
            modules_root=modules_root,
            npm_bin_dir=npm_bin_dir,
            resolved_shim=resolved_shim,
            host_spec=host_spec,
            expected_version=expected_version,
            expected_bin_sha256=seeded_v1[host_spec["npm_pkg"]]["binary_sha256"],
        )
        installed_bin_v1 = installed_pkgs_v1[host_spec["npm_pkg"]]["dir"] / "bin" / host_spec["bin"]
        receipt["host_telemetry"] = collect_host_telemetry(installed_bin_v1)

        tarball_reqs = [r["path"] for r in registry.request_log if r["path"].startswith("/-/tarballs/")]
        expected_tarballs = {
            f"/-/tarballs/{seeded_v1['@prebase/cli']['filename']}",
            f"/-/tarballs/{seeded_v1[host_spec['npm_pkg']]['filename']}",
        }
        assert set(tarball_reqs) == expected_tarballs, (
            f"Registry fetched unexpected tarballs: {tarball_reqs} != {sorted(expected_tarballs)}"
        )
        assert all(r["status"] == 200 for r in registry.request_log), (
            f"Unexpected non-200 registry request: {registry.request_log}"
        )

        receipt["resolved_shim_name"] = Path(resolved_shim).name
        receipt["installed_packages"] = {
            name: {"version": meta["version"], "rel_dir": meta["rel_dir"]}
            for name, meta in installed_pkgs_v1.items()
        }
        receipt["installed_binary_sha256"] = actual_bin_sha
        receipt["registry_tarball_requests"] = sorted(set(tarball_reqs))

        # 2. Full smoke test through installed shim
        receipt["phase"] = "smoke_v1"
        smoke.run_smoke_test(
            resolved_shim,
            expected_version=expected_version,
            cwd=work_dir,
            env=env,
        )
        receipt["smoke_verified"] = True

        # 3. Deterministic Playwright browser verification through installed shim
        if browser_check:
            receipt["phase"] = "browser_v1"
            receipt["browser_check"] = run_installed_browser_check(
                resolved_shim,
                env=env,
                cwd=work_dir,
                empty_hooks_dir=hooks_dir,
                screenshot_dir=screenshot_dir,
            )

        # 4a. Actual `npm install --omit=optional` behavior in completely isolated scratch env/cache
        receipt["phase"] = "omit_optional"
        omit_dir = sandbox_tmp / "omit-real"
        omit_home = omit_dir / "home"
        omit_prefix = omit_dir / "prefix"
        omit_cache = omit_dir / "cache"
        omit_work = omit_dir / "work"
        for d in (omit_home, omit_prefix, omit_cache, omit_work):
            d.mkdir(parents=True)
        omit_env, _ = build_clean_env(
            home_dir=omit_home,
            prefix_dir=omit_prefix,
            cache_dir=omit_cache,
            user_npmrc_path=omit_dir / "user.npmrc",
            global_npmrc_path=omit_dir / "global.npmrc",
            registry_url=registry_url,
            empty_git_hooks_dir=hooks_dir,
        )
        req_mark = len(registry.request_log)
        subprocess.run(
            [npm_cmd, "install", "@prebase/cli", "--omit=optional"],
            cwd=str(omit_work),
            env=omit_env,
            check=True,
            capture_output=True,
            text=True,
            timeout=120,
        )
        omit_installed = discover_installed_prebase_packages_raw(omit_work / "node_modules")
        omit_names = sorted(p["name"] for p in omit_installed)
        assert omit_names == ["@prebase/cli"], (
            f"Expected npm --omit=optional to install only @prebase/cli without manual deletion, got {omit_installed}"
        )
        omit_reqs = [r["path"] for r in registry.request_log[req_mark:] if r["path"].startswith("/-/tarballs/")]
        assert f"/-/tarballs/{seeded_v1[host_spec['npm_pkg']]['filename']}" not in omit_reqs, (
            f"npm --omit=optional unexpectedly downloaded native platform tarball: {omit_reqs}"
        )
        local_omit_shim = omit_work / "node_modules" / ".bin" / ("prebase.cmd" if sys.platform == "win32" else "prebase")
        assert local_omit_shim.is_file(), f"Missing local omit shim at {local_omit_shim}"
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
            f"Expected missing optional dependency diagnostic, got: {omit_run.stderr}"
        )
        receipt["omit_optional"] = {"actual_installed_packages": omit_names, "tarball_fetches": omit_reqs, "passed": True}
        print("[PASS] Verified actual npm install --omit=optional behavior without manual deletion")

        # 4b. Separate induced missing/corrupted platform dependency test
        receipt["phase"] = "induced_missing_dep"
        ind_dir = sandbox_tmp / "induced-missing"
        ind_home = ind_dir / "home"
        ind_prefix = ind_dir / "prefix"
        ind_cache = ind_dir / "cache"
        ind_work = ind_dir / "work"
        for d in (ind_home, ind_prefix, ind_cache, ind_work):
            d.mkdir(parents=True)
        ind_env, _ = build_clean_env(
            home_dir=ind_home,
            prefix_dir=ind_prefix,
            cache_dir=ind_cache,
            user_npmrc_path=ind_dir / "user.npmrc",
            global_npmrc_path=ind_dir / "global.npmrc",
            registry_url=registry_url,
            empty_git_hooks_dir=hooks_dir,
        )
        subprocess.run(
            [npm_cmd, "install", "@prebase/cli"],
            cwd=str(ind_work),
            env=ind_env,
            check=True,
            capture_output=True,
            text=True,
            timeout=120,
        )
        ind_plat_dir = ind_work / "node_modules" / "@prebase" / host_spec["npm_pkg"].split("/")[1]
        assert ind_plat_dir.is_dir(), f"Expected normal install to populate {ind_plat_dir}"
        shutil.rmtree(ind_plat_dir)
        ind_shim = ind_work / "node_modules" / ".bin" / ("prebase.cmd" if sys.platform == "win32" else "prebase")
        ind_run = subprocess.run(
            [str(ind_shim), "--version"],
            cwd=str(ind_work),
            env=ind_env,
            capture_output=True,
            text=True,
            timeout=15,
        )
        assert ind_run.returncode != 0 and host_spec["npm_pkg"] in ind_run.stderr
        receipt["induced_missing_dep"] = {"passed": True}
        print("[PASS] Verified induced missing optional dependency diagnostic in separate install")

        # 5. Persistent disposable Git repo + real persisted AI settings across uninstall/reinstall/upgrade/pin
        receipt["phase"] = "persist_state_v1"
        persistent_repo = sandbox_tmp / "workspace repo café"
        repo_snapshot = init_disposable_git_repo(persistent_repo, env=env, empty_hooks_dir=hooks_dir)
        v1_state = exercise_repo_and_settings(
            resolved_shim,
            repo_dir=persistent_repo,
            home_dir=home_dir,
            env=env,
            cwd=work_dir,
            expected_version=expected_version,
            write_settings=True,
        )

        # Uninstall before reinstall
        receipt["phase"] = "uninstall_v1"
        subprocess.run(
            [npm_cmd, "uninstall", "-g", "@prebase/cli"],
            cwd=str(work_dir),
            env=env,
            check=True,
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert_uninstalled_cleanly(env=env, npm_bin_dir=npm_bin_dir, modules_root=modules_root)
        assert_repo_intact(persistent_repo, repo_snapshot)
        assert find_ai_settings_file(home_dir).is_file()
        print("[PASS] Verified npm uninstall removes CLI/native pkg/shims while preserving repo and ai_settings.json")

        # Fresh reinstall with --ignore-scripts (using clean cache so tarball integrity is freshly verified)
        receipt["phase"] = "reinstall_ignore_scripts"
        reinstall_cache = sandbox_tmp / "cache-reinstall"
        reinstall_cache.mkdir()
        reinstall_env = {
            **env,
            "NPM_CONFIG_CACHE": str(reinstall_cache),
            "npm_config_cache": str(reinstall_cache),
        }
        subprocess.run(
            [npm_cmd, "install", "-g", "@prebase/cli", "--ignore-scripts"],
            cwd=str(work_dir),
            env=reinstall_env,
            check=True,
            capture_output=True,
            text=True,
            timeout=120,
        )
        reinstalled_shim = shutil.which("prebase", path=reinstall_env["PATH"])
        _, reinstall_bin_sha = assert_exact_installed_inventory(
            prefix_dir=prefix_dir,
            modules_root=modules_root,
            npm_bin_dir=npm_bin_dir,
            resolved_shim=reinstalled_shim,
            host_spec=host_spec,
            expected_version=expected_version,
            expected_bin_sha256=seeded_v1[host_spec["npm_pkg"]]["binary_sha256"],
        )
        reinstall_state = exercise_repo_and_settings(
            reinstalled_shim,
            repo_dir=persistent_repo,
            home_dir=home_dir,
            env=reinstall_env,
            cwd=work_dir,
            expected_version=expected_version,
            write_settings=False,
        )
        receipt["ignore_scripts_reinstall"] = {"binary_sha256": reinstall_bin_sha, "passed": True}
        print("[PASS] Verified fresh reinstall with --ignore-scripts preserves persisted repo & settings")

        # 6. Genuine A -> B -> pin back A rehearsal if v2 tarballs provided
        if seeded_v2 and upgrade_version:
            receipt["phase"] = "upgrade_v2"
            for pkg_name in seeded_v2:
                registry.set_dist_tag(pkg_name, "latest", upgrade_version)

            live_mismatch_refused = False
            old_process_exited_before_replace = False
            old_process_exited_before_b_start = False
            replacement_verified = False
            stop_before_replace_verified = False
            windows_exe_unlock_verified = False
            port_a = find_free_port()
            port_b = find_free_port()
            try:
                # Start installed A (expected_version) detached on persistent_repo
                subprocess.run(
                    [reinstalled_shim, "--no-open", "--port", str(port_a), "map", "--detach", str(persistent_repo)],
                    cwd=str(work_dir),
                    env=env,
                    check=True,
                    capture_output=True,
                    text=True,
                    timeout=25,
                )
                status_a_res = subprocess.run(
                    [reinstalled_shim, "--json", "status", str(persistent_repo)],
                    cwd=str(work_dir),
                    env=env,
                    check=True,
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                status_a_json = json.loads(status_a_res.stdout)
                assert status_a_json.get("active") is True and status_a_json.get("compatible") is True
                assert status_a_json.get("server_version") == expected_version
                pid_a = status_a_json["session"]["pid"]

                if sys.platform == "win32":
                    # On Windows, running prebase.exe is file-locked by the OS while daemon A is active.
                    installed_bin_a = (
                        modules_root
                        / "@prebase"
                        / host_spec["npm_pkg"].split("/")[1]
                        / "bin"
                        / host_spec["bin"]
                    )
                    try:
                        with open(installed_bin_a, "r+b"):
                            raise AssertionError("Expected Windows file lock on running prebase.exe")
                    except PermissionError:
                        pass

                    # Stop A cleanly first -> OS handle wait guarantees prebase.exe is unlocked before upgrade
                    subprocess.run(
                        [reinstalled_shim, "stop", str(persistent_repo)],
                        cwd=str(work_dir),
                        env=env,
                        check=True,
                        capture_output=True,
                        text=True,
                        timeout=20,
                    )
                    for _ in range(30):
                        if not smoke.is_port_in_use(port_a):
                            break
                        time.sleep(0.1)
                    assert not smoke.is_port_in_use(port_a), f"Port {port_a} remained busy after Windows stop"
                    old_process_exited_before_replace = True
                    old_process_exited_before_b_start = True
                    stop_before_replace_verified = True
                    windows_exe_unlock_verified = True

                # Install separately compiled B (upgrade_version)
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

                _, upgraded_bin_sha = assert_exact_installed_inventory(
                    prefix_dir=prefix_dir,
                    modules_root=modules_root,
                    npm_bin_dir=npm_bin_dir,
                    resolved_shim=reinstalled_shim,
                    host_spec=host_spec,
                    expected_version=upgrade_version,
                    expected_bin_sha256=seeded_v2[host_spec["npm_pkg"]]["binary_sha256"],
                )
                assert upgraded_bin_sha != actual_bin_sha, "Upgraded binary B must differ from A"

                if sys.platform != "win32":
                    # POSIX live-mismatch contract: A is still running while B is installed on disk.
                    mismatch_status_res = subprocess.run(
                        [reinstalled_shim, "--json", "status", str(persistent_repo)],
                        cwd=str(work_dir),
                        env=env,
                        check=True,
                        capture_output=True,
                        text=True,
                        timeout=15,
                    )
                    msj = json.loads(mismatch_status_res.stdout)
                    assert msj.get("active") is True, f"Expected active mismatch status: {msj}"
                    assert msj.get("compatible") is False, f"Expected compatible=false on mismatch: {msj}"
                    assert msj.get("client_version") == upgrade_version, msj
                    assert msj.get("server_version") == expected_version, msj
                    assert "session_token" not in json.dumps(msj)

                    # B map MUST refuse reuse with nonzero exit without spawning a second server
                    refuse_res = subprocess.run(
                        [reinstalled_shim, "--no-open", "map", str(persistent_repo)],
                        cwd=str(work_dir),
                        env=env,
                        capture_output=True,
                        text=True,
                        timeout=15,
                    )
                    assert refuse_res.returncode != 0, "Expected B map against live A to fail nonzero"
                    err_txt = refuse_res.stdout + refuse_res.stderr
                    assert expected_version in err_txt and upgrade_version in err_txt, err_txt
                    assert "prebase stop" in err_txt, err_txt
                    live_mismatch_refused = True

                    # A must STILL be serving on port_a
                    st_health, _, _ = smoke.http_get(f"http://127.0.0.1:{port_a}/api/v1/health")
                    assert st_health == 200

                    # B stop MUST cleanly stop authenticated A and wait for exit
                    subprocess.run(
                        [reinstalled_shim, "stop", str(persistent_repo)],
                        cwd=str(work_dir),
                        env=env,
                        check=True,
                        capture_output=True,
                        text=True,
                        timeout=20,
                    )
                    for _ in range(30):
                        if not smoke.is_port_in_use(port_a):
                            break
                        time.sleep(0.1)
                    assert not smoke.is_port_in_use(port_a), f"Port {port_a} stayed open after B stop A"
                    old_process_exited_before_b_start = True
                    stop_before_replace_verified = True

                # Start B detached and confirm new PID + matching version B, then stop B cleanly
                subprocess.run(
                    [reinstalled_shim, "--no-open", "--port", str(port_b), "map", "--detach", str(persistent_repo)],
                    cwd=str(work_dir),
                    env=env,
                    check=True,
                    capture_output=True,
                    text=True,
                    timeout=25,
                )
                status_b_res = subprocess.run(
                    [reinstalled_shim, "--json", "status", str(persistent_repo)],
                    cwd=str(work_dir),
                    env=env,
                    check=True,
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                status_b_json = json.loads(status_b_res.stdout)
                assert status_b_json.get("active") is True and status_b_json.get("compatible") is True
                assert status_b_json.get("server_version") == upgrade_version
                assert status_b_json["session"]["pid"] != pid_a
                replacement_verified = True
                subprocess.run(
                    [reinstalled_shim, "stop", str(persistent_repo)],
                    cwd=str(work_dir),
                    env=env,
                    check=True,
                    capture_output=True,
                    text=True,
                    timeout=20,
                )
                for _ in range(30):
                    if not smoke.is_port_in_use(port_b):
                        break
                    time.sleep(0.1)
                assert not smoke.is_port_in_use(port_b)
            finally:
                subprocess.run(
                    [reinstalled_shim, "stop", str(persistent_repo)],
                    cwd=str(work_dir),
                    env=env,
                    capture_output=True,
                    timeout=15,
                    check=False,
                )

            smoke.run_smoke_test(
                reinstalled_shim,
                expected_version=upgrade_version,
                cwd=work_dir,
                env=env,
            )
            v2_state = exercise_repo_and_settings(
                reinstalled_shim,
                repo_dir=persistent_repo,
                home_dir=home_dir,
                env=env,
                cwd=work_dir,
                expected_version=upgrade_version,
                write_settings=False,
            )
            assert_repo_intact(persistent_repo, repo_snapshot)

            # Explicit pin back to A (must verify BOTH package identities, A digest, and repo/settings usability)
            receipt["phase"] = "pin_rollback_v1"
            subprocess.run(
                [npm_cmd, "install", "-g", f"@prebase/cli@{expected_version}"],
                cwd=str(work_dir),
                env=env,
                check=True,
                capture_output=True,
                text=True,
                timeout=120,
            )
            _, pinned_bin_sha = assert_exact_installed_inventory(
                prefix_dir=prefix_dir,
                modules_root=modules_root,
                npm_bin_dir=npm_bin_dir,
                resolved_shim=reinstalled_shim,
                host_spec=host_spec,
                expected_version=expected_version,
                expected_bin_sha256=seeded_v1[host_spec["npm_pkg"]]["binary_sha256"],
            )
            pinned_state = exercise_repo_and_settings(
                reinstalled_shim,
                repo_dir=persistent_repo,
                home_dir=home_dir,
                env=env,
                cwd=work_dir,
                expected_version=expected_version,
                write_settings=False,
            )
            assert_repo_intact(persistent_repo, repo_snapshot)

            receipt["upgrade_rehearsal"] = {
                "from_version": expected_version,
                "to_version": upgrade_version,
                "npm_update_upgraded_directly": not used_fallback_install_latest,
                "old_process_exited_before_replace": old_process_exited_before_replace,
                "old_process_exited_before_b_start": old_process_exited_before_b_start,
                "replacement_verified": replacement_verified,
                "live_mismatch_refused": live_mismatch_refused,
                "stop_before_replace_verified": stop_before_replace_verified,
                "windows_exe_unlock_verified": windows_exe_unlock_verified,
                "v2_binary_sha256": upgraded_bin_sha,
                "v2_persistent_state": v2_state,
                "pin_rollback_verified": True,
                "pinned_v1_binary_sha256": pinned_bin_sha,
                "pinned_v1_persistent_state": pinned_state,
            }
            print(f"[PASS] Verified genuine A ({expected_version}) -> B ({upgrade_version}) -> pin A ({expected_version})")

        receipt["state_retention"] = {
            "initial": v1_state,
            "after_reinstall": reinstall_state,
            "repo_head_sha": repo_snapshot["head_sha"],
            "passed": True,
        }

        # Final clean uninstall + verification that both wrapper & native package & shims are removed
        receipt["phase"] = "final_uninstall"
        subprocess.run(
            [npm_cmd, "uninstall", "-g", "@prebase/cli"],
            cwd=str(work_dir),
            env=env,
            check=True,
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert_uninstalled_cleanly(env=env, npm_bin_dir=npm_bin_dir, modules_root=modules_root)
        assert_repo_intact(persistent_repo, repo_snapshot)
        assert find_ai_settings_file(home_dir).is_file()
        receipt["uninstall_verified"] = True

        receipt["phase"] = "complete"
        receipt["passed"] = True
        return receipt
    except Exception as exc:
        receipt["error"] = {
            "type": type(exc).__name__,
            "message": redact_sensitive_text(str(exc), extra_prefixes=[sandbox_tmp, ROOT_DIR])[:1000],
        }
        raise
    finally:
        receipt["elapsed_seconds"] = round(time.monotonic() - t_start, 3)
        registry.stop()
        shutil.rmtree(sandbox_tmp, ignore_errors=True)
        if summary_json:
            summary_json.parent.mkdir(parents=True, exist_ok=True)
            summary_json.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")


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

    gd.prepare_version(upgrade_version, dry_run=False, source_root=src_copy, run_cargo_update=True)

    dist_dst = src_copy / "crates" / "prebase-server" / "dist"
    assert (dist_dst / "index.html").is_file(), (
        f"Frontend dist missing at {dist_dst / 'index.html'}; run frontend build before --upgrade-next-patch"
    )

    target_dir = scratch_root / "cargo-target"
    print(f"[REHEARSAL] Compiling genuine {upgrade_version} release binary in isolated scratch...")
    subprocess.run(
        ["cargo", "build", "--release", "--locked", "--offline", "--bin", "prebase", "--target-dir", str(target_dir)],
        cwd=str(src_copy),
        check=True,
    )
    bin_path = target_dir / "release" / host_spec["bin"]
    assert bin_path.is_file()
    compiled_ver = subprocess.check_output([str(bin_path), "--version"], text=True, timeout=15).strip()
    assert compiled_ver == f"prebase {upgrade_version}", (
        f"Compiled scratch binary version {compiled_ver!r} != prebase {upgrade_version}"
    )

    assets_dir = scratch_root / "upgrade-assets"
    assets_dir.mkdir()
    lic_bytes = (src_copy / "LICENSE").read_bytes()
    notice_bytes = (src_copy / "NOTICE.md").read_bytes()
    for triple, spec in gd.TARGETS.items():
        arch_path = assets_dir / spec["archive"]
        # Test-only synthetic stubs for non-host targets; real compiled binary for host target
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
    if os.name == "nt":
        # Verify real Windows npm pack for @prebase/cli-win32-x64, then emit deterministic 4-tarball
        # bundle holding the real compiled Windows binary and POSIX 0755 bits on bin/prebase.js.
        win_pack_dir = scratch_root / "win-pack-check"
        win_cache = scratch_root / "win-pack-cache"
        win_pack_dir.mkdir(parents=True)
        win_cache.mkdir(parents=True)
        win_triple = "x86_64-pc-windows-msvc"
        gd._pack_platform_package(
            win_triple,
            gd.TARGETS[win_triple],
            bin_payloads[win_triple],
            assets[win_triple]["binary_sha256"],
            scratch_root / "win-pack-stage",
            win_pack_dir,
            win_cache,
            upgrade_version,
            src_copy,
            lic_bytes,
            notice_bytes,
        )
        gd._build_synthetic_npm_tarballs(
            out_dir / "npm",
            upgrade_version,
            bin_payloads,
            lic_bytes,
            notice_bytes,
            source_root=src_copy,
        )
    else:
        gd.manufacture_npm_packages(assets, bin_payloads, out_dir, upgrade_version, source_root=src_copy)
    return out_dir / "npm"


def main() -> None:
    parser = argparse.ArgumentParser(description="Rehearse isolated clean-machine npm install-by-name & product smoke")
    parser.add_argument("--tarballs-dir", type=Path, required=True, help="Directory holding the 4 packed .tgz npm tarballs")
    parser.add_argument("--manifest", type=Path, default=None, help="Authoritative release-manifest.json path (required in release mode)")
    parser.add_argument("--expected-sha", default=None, help="Expected source commit SHA bound to the release manifest")
    parser.add_argument("--expected-lane", default=None, help="Expected CI lane or Rust target triple for host verification")
    parser.add_argument("--expected-version", default=None, help="Expected package/CLI version (defaults to Cargo.toml)")
    parser.add_argument("--browser-check", action="store_true", help="Run real headless Chromium Playwright smoke via installed command")
    parser.add_argument("--screenshot-dir", type=Path, default=None, help="Directory to store browser verification screenshots")
    parser.add_argument("--summary-json", type=Path, default=None, help="Write sanitized JSON rehearsal receipt (even on failure)")
    parser.add_argument("--upgrade-version", default=None, help="Explicit second version (e.g. 0.1.1) to compile & test A->B upgrade")
    parser.add_argument(
        "--upgrade-next-patch",
        action="store_true",
        help="Derive next semver patch from expected version (e.g. 0.1.0 -> 0.1.1) and test A->B upgrade",
    )
    parser.add_argument("--run-id", type=int, default=None, help="Workflow run ID for receipt binding")
    parser.add_argument("--run-attempt", type=int, default=None, help="Workflow run attempt for receipt binding")
    parser.add_argument("--run-event", default=None, help="Workflow event name for receipt binding")
    args = parser.parse_args()

    if args.upgrade_version and args.upgrade_next_patch:
        parser.error("Use either --upgrade-version or --upgrade-next-patch, not both")

    expected_version = args.expected_version or gd.read_cargo_version()
    upgrade_version = (
        derive_next_patch_version(expected_version) if args.upgrade_next_patch else args.upgrade_version
    )
    run_id = args.run_id if args.run_id is not None else (int(os.environ["GITHUB_RUN_ID"]) if os.environ.get("GITHUB_RUN_ID", "").isdigit() else None)
    run_attempt = args.run_attempt if args.run_attempt is not None else (int(os.environ["GITHUB_RUN_ATTEMPT"]) if os.environ.get("GITHUB_RUN_ATTEMPT", "").isdigit() else None)
    run_event = args.run_event or os.environ.get("GITHUB_EVENT_NAME") or None

    if upgrade_version:
        with tempfile.TemporaryDirectory(prefix="prebase-upgrade-build-") as up_tmp:
            up_npm_dir = build_ephemeral_upgrade_tarballs(upgrade_version, Path(up_tmp))
            receipt = run_rehearsal(
                tarballs_dir=args.tarballs_dir,
                expected_version=expected_version,
                manifest_path=args.manifest,
                expected_sha=args.expected_sha,
                expected_lane=args.expected_lane,
                browser_check=args.browser_check,
                screenshot_dir=args.screenshot_dir,
                summary_json=args.summary_json,
                upgrade_tarballs_dir=up_npm_dir,
                upgrade_version=upgrade_version,
                run_id=run_id,
                run_attempt=run_attempt,
                run_event=run_event,
            )
    else:
        receipt = run_rehearsal(
            tarballs_dir=args.tarballs_dir,
            expected_version=expected_version,
            manifest_path=args.manifest,
            expected_sha=args.expected_sha,
            expected_lane=args.expected_lane,
            browser_check=args.browser_check,
            screenshot_dir=args.screenshot_dir,
            summary_json=args.summary_json,
            run_id=run_id,
            run_attempt=run_attempt,
            run_event=run_event,
        )

    print(json.dumps(receipt, indent=2))
    print("[PASS] Isolated clean-machine npm registry rehearsal & product verification PASSED")


if __name__ == "__main__":
    main()
