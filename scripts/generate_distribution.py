#!/usr/bin/env python3
"""
PreBase CLI — Deterministic Public Distribution Generator & Validator

Validates the 3 canonical native release archives (aarch64-apple-darwin,
x86_64-unknown-linux-gnu, x86_64-pc-windows-msvc), manufactures the 4 npm
package tarballs (@prebase/cli + 3 platform packages) from those verified
native payloads in isolated staging directories, and emits release-manifest.json.

Never publishes to any registry, never mutates checked-in templates, and never
creates Git tags or releases.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import os
import pathlib
import re
import shutil
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from typing import Any

ROOT = pathlib.Path(__file__).resolve().parent.parent
REPO_URL = "https://github.com/Qtrick/prebase-cli"
LICENSE_SPDX = "Apache-2.0"
LAUNCHER_PKG_NAME = "@prebase/cli"

TARGETS: dict[str, dict[str, Any]] = {
    "aarch64-apple-darwin": {
        "os": "darwin",
        "arch": "arm64",
        "archive": "prebase-macos-aarch64.tar.gz",
        "archive_aliases": ["prebase-v{version}-darwin-arm64.tar.gz"],
        "bin": "prebase",
        "npm_pkg": "@prebase/cli-darwin-arm64",
        "npm_dir": "darwin-arm64",
        "npm_os": ["darwin"],
        "npm_cpu": ["arm64"],
        "npm_libc": None,
        "format": "tar.gz",
    },
    "x86_64-unknown-linux-gnu": {
        "os": "linux",
        "arch": "x86_64",
        "archive": "prebase-linux-x86_64.tar.gz",
        "archive_aliases": ["prebase-v{version}-linux-x86_64.tar.gz"],
        "bin": "prebase",
        "npm_pkg": "@prebase/cli-linux-x64-gnu",
        "npm_dir": "linux-x64-gnu",
        "npm_os": ["linux"],
        "npm_cpu": ["x64"],
        "npm_libc": ["glibc"],
        "format": "tar.gz",
    },
    "x86_64-pc-windows-msvc": {
        "os": "windows",
        "arch": "x86_64",
        "archive": "prebase-windows-x86_64.zip",
        "archive_aliases": ["prebase-v{version}-windows-x86_64.zip"],
        "bin": "prebase.exe",
        "npm_pkg": "@prebase/cli-win32-x64",
        "npm_dir": "win32-x64",
        "npm_os": ["win32"],
        "npm_cpu": ["x64"],
        "npm_libc": None,
        "format": "zip",
    },
}

FORBIDDEN_INSTALL_SCRIPTS = frozenset({"preinstall", "install", "postinstall", "prepare"})
MAX_BINARY_MEMBER_BYTES = 256 * 1024 * 1024
MAX_METADATA_MEMBER_BYTES = 2 * 1024 * 1024


def _read_bounded(stream: Any, max_bytes: int, member_name: str, archive_path: pathlib.Path) -> bytes:
    data = stream.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError(f"Archive member {member_name} in {archive_path} exceeds max allowed size ({max_bytes} bytes)")
    return data


def read_cargo_version(source_root: pathlib.Path = ROOT) -> str:
    cargo_toml = (source_root / "Cargo.toml").read_text(encoding="utf-8")
    m = re.search(r'^version\s*=\s*"([^"]+)"', cargo_toml, flags=re.MULTILINE)
    if not m:
        raise RuntimeError("Could not find package version in root Cargo.toml")
    return m.group(1)


def read_frontend_version(source_root: pathlib.Path = ROOT) -> str:
    pkg = json.loads((source_root / "frontend" / "package.json").read_text(encoding="utf-8"))
    ver = pkg.get("version")
    if not isinstance(ver, str) or not ver:
        raise RuntimeError("Could not find version in frontend/package.json")
    return ver


def compute_sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def compute_sha512_sri_bytes(data: bytes) -> str:
    digest = hashlib.sha512(data).digest()
    return "sha512-" + base64.b64encode(digest).decode("ascii")


def compute_sha256(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def parse_sha256_file(sha_path: pathlib.Path) -> tuple[str, str]:
    content = sha_path.read_text(encoding="utf-8").strip()
    if not content or "\n" in content or "\r" in content:
        raise ValueError(f"Malformed sha256 file: {sha_path}")
    m = re.match(r"^([0-9a-fA-F]{64})\s+\*?([^\r\n]+)$", content)
    if not m:
        raise ValueError(f"Malformed sha256 file: {sha_path}")
    return m.group(1).lower(), m.group(2).strip()


def _validate_archive_member_path(raw_name: str, clean_name: str, archive_path: pathlib.Path) -> None:
    if (
        not clean_name
        or "\x00" in raw_name
        or "\\" in raw_name
        or raw_name.startswith("/")
        or clean_name.startswith("/")
        or clean_name.startswith("./")
        or re.match(r"^[A-Za-z]:", clean_name)
        or ".." in pathlib.PurePosixPath(clean_name).parts
    ):
        raise ValueError(f"Unsafe archive member path in {archive_path}: {raw_name}")


def verify_executable_header(binary_bytes: bytes, triple: str) -> None:
    """Validate native executable magic and architecture header matches target triple."""
    if triple == "aarch64-apple-darwin":
        if len(binary_bytes) < 8 or binary_bytes[:4] != b"\xcf\xfa\xed\xfe":
            raise ValueError(f"Invalid Mach-O 64-bit LE header for {triple}")
        cputype = struct.unpack("<I", binary_bytes[4:8])[0]
        if cputype != 0x0100000C:
            raise ValueError(f"Wrong Mach-O CPU type for {triple}: 0x{cputype:08x} != 0x0100000c (arm64)")
        return

    if triple == "x86_64-unknown-linux-gnu":
        if len(binary_bytes) < 20 or binary_bytes[:4] != b"\x7fELF":
            raise ValueError(f"Invalid ELF header for {triple}")
        ei_class, ei_data = binary_bytes[4], binary_bytes[5]
        e_machine = struct.unpack("<H", binary_bytes[18:20])[0]
        if ei_class != 2 or ei_data != 1 or e_machine != 62:
            raise ValueError(
                f"Wrong ELF architecture for {triple}: class={ei_class}, data={ei_data}, machine={e_machine}"
            )
        return

    if triple == "x86_64-pc-windows-msvc":
        if len(binary_bytes) < 0x40 or binary_bytes[:2] != b"MZ":
            raise ValueError(f"Invalid PE/MZ header for {triple}")
        pe_offset = struct.unpack("<I", binary_bytes[0x3C:0x40])[0]
        if pe_offset + 6 > len(binary_bytes) or binary_bytes[pe_offset : pe_offset + 4] != b"PE\x00\x00":
            raise ValueError(f"Invalid PE signature offset for {triple}")
        machine = struct.unpack("<H", binary_bytes[pe_offset + 4 : pe_offset + 6])[0]
        if machine != 0x8664:
            raise ValueError(f"Wrong PE machine type for {triple}: 0x{machine:04x} != 0x8664 (x64)")
        return

    raise ValueError(f"Unsupported target triple for executable verification: {triple}")


def validate_archive_members(
    archive_path: pathlib.Path,
    expected_bin: str,
    fmt: str,
) -> dict[str, bytes]:
    """Validate archive member list/modes/paths and return exact member byte payloads."""
    expected = sorted([expected_bin, "LICENSE", "NOTICE.md"])
    payloads: dict[str, bytes] = {}
    if fmt == "tar.gz":
        with tarfile.open(archive_path, "r:gz") as tf:
            members = tf.getmembers()
            names: list[str] = []
            for m in members:
                if m.issym() or m.islnk() or not m.isreg():
                    raise ValueError(f"Forbidden non-regular/link member in {archive_path}: {m.name}")
                clean = m.name[2:] if m.name.startswith("./") else m.name
                _validate_archive_member_path(m.name, clean, archive_path)
                if clean == expected_bin and not (m.mode & stat.S_IXUSR):
                    raise ValueError(f"Executable bit missing on {clean} in {archive_path}")
                names.append(clean)
                if clean in payloads:
                    raise ValueError(f"Duplicate archive member in {archive_path}: {clean}")
                max_bytes = MAX_BINARY_MEMBER_BYTES if clean == expected_bin else MAX_METADATA_MEMBER_BYTES
                if m.size > max_bytes:
                    raise ValueError(
                        f"Archive member {clean} in {archive_path} exceeds max allowed size ({max_bytes} bytes)"
                    )
                extracted = tf.extractfile(m)
                if extracted is None:
                    raise ValueError(f"Could not read member {clean} from {archive_path}")
                payloads[clean] = _read_bounded(extracted, max_bytes, clean, archive_path)
            if sorted(names) != expected:
                raise ValueError(f"Unexpected archive members in {archive_path}: {sorted(names)} != {expected}")
            return payloads
    if fmt == "zip":
        with zipfile.ZipFile(archive_path, "r") as zf:
            infos = zf.infolist()
            names = []
            for info in infos:
                raw_name = getattr(info, "orig_filename", info.filename)
                norm_name = info.filename
                if info.is_dir() or (info.external_attr & 0x10) != 0:
                    raise ValueError(f"Forbidden directory member in {archive_path}: {raw_name}")
                mode_type = (info.external_attr >> 16) & 0o170000
                if mode_type == 0o120000:
                    raise ValueError(f"Forbidden symlink member in {archive_path}: {raw_name}")
                if mode_type not in (0, 0o100000):
                    raise ValueError(f"Forbidden non-regular member in {archive_path}: {raw_name}")
                if raw_name != norm_name:
                    raise ValueError(f"Unsafe archive member path in {archive_path}: {raw_name}")
                clean = norm_name[2:] if norm_name.startswith("./") else norm_name
                _validate_archive_member_path(raw_name, clean, archive_path)
                names.append(clean)
                if clean in payloads:
                    raise ValueError(f"Duplicate zip member in {archive_path}: {clean}")
                max_bytes = MAX_BINARY_MEMBER_BYTES if clean == expected_bin else MAX_METADATA_MEMBER_BYTES
                if info.file_size > max_bytes:
                    raise ValueError(
                        f"Zip member {clean} in {archive_path} exceeds max allowed size ({max_bytes} bytes)"
                    )
                with zf.open(info, "r") as zmember:
                    payloads[clean] = _read_bounded(zmember, max_bytes, clean, archive_path)
            if sorted(names) != expected:
                raise ValueError(f"Unexpected zip members in {archive_path}: {sorted(names)} != {expected}")
            return payloads
    raise ValueError(f"Unsupported archive format: {fmt}")


def validate_npm_templates(
    expected_version: str,
    *,
    source_root: pathlib.Path = ROOT,
    check_workspace_versions: bool = True,
) -> None:
    if check_workspace_versions:
        cargo_ver = read_cargo_version(source_root)
        if cargo_ver != expected_version:
            raise ValueError(f"Workspace Cargo.toml version {cargo_ver!r} != expected {expected_version!r}")
        fe_ver = read_frontend_version(source_root)
        if fe_ver != expected_version:
            raise ValueError(f"frontend/package.json version {fe_ver!r} != expected {expected_version!r}")

    launcher_pkg = json.loads(
        (source_root / "packaging" / "npm" / "prebase-cli" / "package.json").read_text(encoding="utf-8")
    )
    if launcher_pkg.get("name") != LAUNCHER_PKG_NAME:
        raise ValueError(f"Launcher package name {launcher_pkg.get('name')!r} != {LAUNCHER_PKG_NAME!r}")
    if launcher_pkg.get("version") != expected_version:
        raise ValueError(f"npm launcher version {launcher_pkg.get('version')!r} != {expected_version!r}")
    if launcher_pkg.get("license") != LICENSE_SPDX:
        raise ValueError(f"npm launcher license {launcher_pkg.get('license')!r} != {LICENSE_SPDX!r}")
    if launcher_pkg.get("bin") != {"prebase": "./bin/prebase.js"}:
        raise ValueError(f"npm launcher bin mismatch: {launcher_pkg.get('bin')!r}")
    if set(launcher_pkg.get("files", [])) != {"bin/prebase.js", "README.md", "LICENSE", "NOTICE.md"}:
        raise ValueError(f"npm launcher files allowlist mismatch: {launcher_pkg.get('files')!r}")
    bad_scripts = FORBIDDEN_INSTALL_SCRIPTS & set(launcher_pkg.get("scripts", {}).keys())
    if bad_scripts:
        raise ValueError(f"npm launcher must not define install scripts: {sorted(bad_scripts)}")

    expected_opt_deps = {spec["npm_pkg"]: expected_version for spec in TARGETS.values()}
    if launcher_pkg.get("optionalDependencies") != expected_opt_deps:
        raise ValueError(
            f"npm launcher optionalDependencies {launcher_pkg.get('optionalDependencies')!r} != {expected_opt_deps!r}"
        )

    platform_root = source_root / "packaging" / "npm" / "platform-packages"
    actual_dirs = sorted(p.name for p in platform_root.iterdir() if p.is_dir())
    expected_dirs = sorted(spec["npm_dir"] for spec in TARGETS.values())
    if actual_dirs != expected_dirs:
        raise ValueError(f"Platform package directory drift: {actual_dirs} != {expected_dirs}")

    for spec in TARGETS.values():
        pdir = spec["npm_dir"]
        pjson = json.loads((platform_root / pdir / "package.json").read_text(encoding="utf-8"))
        if pjson.get("name") != spec["npm_pkg"]:
            raise ValueError(f"{pdir} package name {pjson.get('name')!r} != {spec['npm_pkg']!r}")
        if pjson.get("version") != expected_version:
            raise ValueError(f"{pdir} version {pjson.get('version')!r} != {expected_version!r}")
        if pjson.get("license") != LICENSE_SPDX:
            raise ValueError(f"{pdir} license {pjson.get('license')!r} != {LICENSE_SPDX!r}")
        if pjson.get("os") != spec["npm_os"] or pjson.get("cpu") != spec["npm_cpu"]:
            raise ValueError(f"{pdir} os/cpu mismatch: {pjson.get('os')}/{pjson.get('cpu')}")
        if spec["npm_libc"] is not None and pjson.get("libc") != spec["npm_libc"]:
            raise ValueError(f"{pdir} libc mismatch: {pjson.get('libc')} != {spec['npm_libc']}")
        if spec["npm_libc"] is None and "libc" in pjson:
            raise ValueError(f"{pdir} must not define libc: {pjson.get('libc')}")
        expected_files = [f"bin/{spec['bin']}", "LICENSE", "NOTICE.md"]
        if sorted(pjson.get("files", [])) != sorted(expected_files):
            raise ValueError(f"{pdir} files allowlist mismatch: {pjson.get('files')} != {expected_files}")
        bad_pscripts = FORBIDDEN_INSTALL_SCRIPTS & set(pjson.get("scripts", {}).keys())
        if bad_pscripts:
            raise ValueError(f"{pdir} must not define install scripts: {sorted(bad_pscripts)}")

    # Verify JS launcher PLATFORM_PACKAGES parity with Python TARGETS
    js_path = source_root / "packaging" / "npm" / "prebase-cli" / "bin" / "prebase.js"
    js_text = js_path.read_text(encoding="utf-8")
    for spec in TARGETS.values():
        if spec["npm_pkg"] not in js_text:
            raise ValueError(f"prebase.js missing expected npm package mapping {spec['npm_pkg']}")
    if "darwin-x64': {" in js_text or "@prebase/cli-darwin-x64" in js_text:
        raise ValueError("prebase.js still contains removed darwin-x64 active package mapping")


def verify_and_collect_assets(
    assets_dir: pathlib.Path,
    version: str,
    strict_all: bool,
    *,
    source_root: pathlib.Path = ROOT,
    verify_legal_bytes: bool = True,
    verify_exec_format: bool = False,
) -> tuple[dict[str, dict[str, Any]], dict[str, bytes]]:
    results: dict[str, dict[str, Any]] = {}
    binary_payloads: dict[str, bytes] = {}
    all_files: dict[str, pathlib.Path] = {}

    canonical_archives = {spec["archive"] for spec in TARGETS.values()}
    canonical_sidecars = {f"{name}.sha256" for name in canonical_archives}
    expected_archive_names = {
        name
        for spec in TARGETS.values()
        for name in ([spec["archive"]] + [a.format(version=version) for a in spec["archive_aliases"]])
    }

    for p in sorted(assets_dir.rglob("*")):
        if p.is_symlink():
            raise ValueError(f"Forbidden symlink asset in {assets_dir}: {p}")
        if not p.is_file():
            continue
        if strict_all and p.name not in canonical_archives and p.name not in canonical_sidecars:
            raise ValueError(f"Unexpected/stale asset in strict release mode: {p.name}")
        if p.name in expected_archive_names and p.name in all_files:
            raise ValueError(f"Duplicate archive filename {p.name} in {assets_dir}: {all_files[p.name]} and {p}")
        all_files[p.name] = p

    expected_lic = (source_root / "LICENSE").read_bytes()
    expected_notice = (source_root / "NOTICE.md").read_bytes()

    for triple, spec in TARGETS.items():
        candidates = [spec["archive"]] if strict_all else (
            [spec["archive"]] + [a.format(version=version) for a in spec["archive_aliases"]]
        )
        found_path: pathlib.Path | None = None
        for cname in candidates:
            if cname in all_files:
                found_path = all_files[cname]
                break
        if found_path is None:
            if strict_all:
                raise FileNotFoundError(f"Missing release asset for {triple} (tried {candidates}) in {assets_dir}")
            continue

        sha_name = f"{found_path.name}.sha256"
        sha_path = found_path.parent / sha_name
        if not sha_path.is_file():
            raise FileNotFoundError(f"Missing checksum file {sha_path} for {found_path}")

        recorded_sha, recorded_name = parse_sha256_file(sha_path)
        actual_sha = compute_sha256(found_path)
        if recorded_sha != actual_sha:
            raise ValueError(f"SHA-256 mismatch for {found_path}: recorded {recorded_sha} != actual {actual_sha}")
        if pathlib.Path(recorded_name).name != found_path.name:
            raise ValueError(f"Checksum filename mismatch in {sha_path}: {recorded_name} != {found_path.name}")

        payloads = validate_archive_members(found_path, spec["bin"], spec["format"])
        if verify_legal_bytes:
            if payloads["LICENSE"] != expected_lic:
                raise ValueError(f"Archive LICENSE bytes mismatch in {found_path}")
            if payloads["NOTICE.md"] != expected_notice:
                raise ValueError(f"Archive NOTICE.md bytes mismatch in {found_path}")

        bin_bytes = payloads[spec["bin"]]
        if not bin_bytes:
            raise ValueError(f"Empty executable {spec['bin']} in {found_path}")
        if verify_exec_format:
            verify_executable_header(bin_bytes, triple)

        bin_sha256 = compute_sha256_bytes(bin_bytes)
        binary_payloads[triple] = bin_bytes

        results[triple] = {
            "target": triple,
            "os": spec["os"],
            "arch": spec["arch"],
            "archive_name": found_path.name,
            "canonical_release_asset": spec["archive"],
            "sha256": actual_sha,
            "size_bytes": found_path.stat().st_size,
            "binary": spec["bin"],
            "binary_sha256": bin_sha256,
            "binary_size_bytes": len(bin_bytes),
            "npm_package": spec["npm_pkg"],
            "members": sorted(payloads.keys()),
        }

    return results, binary_payloads


def _parse_npm_pack_json(raw_stdout: str) -> dict[str, Any]:
    parsed = json.loads(raw_stdout)
    if isinstance(parsed, list) and len(parsed) == 1 and isinstance(parsed[0], dict):
        return parsed[0]
    if isinstance(parsed, dict) and len(parsed) == 1:
        val = next(iter(parsed.values()))
        if isinstance(val, dict):
            return val
    raise ValueError(f"Unexpected npm pack JSON output: {raw_stdout}")


def _run_npm_pack(stage_dir: pathlib.Path, out_npm_dir: pathlib.Path, npm_cache_dir: pathlib.Path) -> dict[str, Any]:
    npm_cmd = shutil.which("npm")
    if not npm_cmd:
        raise RuntimeError("npm CLI not found in PATH")
    user_npmrc = npm_cache_dir / "pack-user.npmrc"
    global_npmrc = npm_cache_dir / "pack-global.npmrc"
    user_npmrc.write_text("", encoding="utf-8")
    global_npmrc.write_text("", encoding="utf-8")
    env = {
        **os.environ,
        "npm_config_cache": str(npm_cache_dir),
        "npm_config_userconfig": str(user_npmrc),
        "npm_config_globalconfig": str(global_npmrc),
        "npm_config_ignore_scripts": "true",
        "npm_config_audit": "false",
        "npm_config_fund": "false",
        "npm_config_update_notifier": "false",
    }
    # 1. Dry-run inventory check
    dry_res = subprocess.run(
        [npm_cmd, "pack", "--dry-run", "--json", "--ignore-scripts"],
        cwd=str(stage_dir),
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    _parse_npm_pack_json(dry_res.stdout)

    # 2. Real tarball creation into isolated output dir
    pack_res = subprocess.run(
        [npm_cmd, "pack", "--json", "--ignore-scripts", "--pack-destination", str(out_npm_dir)],
        cwd=str(stage_dir),
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    return _parse_npm_pack_json(pack_res.stdout)


def verify_npm_tarball(
    tarball_path: pathlib.Path,
    *,
    expected_name: str,
    expected_version: str,
    expected_files: list[str],
    expected_exec_paths: set[str],
    expected_binary_member: str | None = None,
    expected_binary_sha256: str | None = None,
    expected_opt_deps: dict[str, str] | None = None,
    expected_os: list[str] | None = None,
    expected_cpu: list[str] | None = None,
    expected_libc: list[str] | None = None,
    source_root: pathlib.Path = ROOT,
) -> dict[str, Any]:
    if not tarball_path.is_file():
        raise FileNotFoundError(f"Missing npm tarball: {tarball_path}")

    expected_lic = (source_root / "LICENSE").read_bytes()
    expected_notice = (source_root / "NOTICE.md").read_bytes()
    expected_members = sorted(f"package/{rel}" for rel in expected_files)

    actual_members: list[str] = []
    member_bytes: dict[str, bytes] = {}
    with tarfile.open(tarball_path, "r:gz") as tf:
        for m in tf.getmembers():
            if m.issym() or m.islnk() or not m.isreg():
                raise ValueError(f"Forbidden non-regular/link member in {tarball_path}: {m.name}")
            clean = m.name[2:] if m.name.startswith("./") else m.name
            _validate_archive_member_path(m.name, clean, tarball_path)
            if clean in member_bytes:
                raise ValueError(f"Duplicate member in {tarball_path}: {clean}")
            if clean in expected_exec_paths and not (m.mode & stat.S_IXUSR):
                raise ValueError(f"Missing executable permission on {clean} in {tarball_path}")
            max_bytes = (
                MAX_BINARY_MEMBER_BYTES
                if expected_binary_member is not None and clean == expected_binary_member
                else MAX_METADATA_MEMBER_BYTES
            )
            if m.size > max_bytes:
                raise ValueError(
                    f"Tarball member {clean} in {tarball_path} exceeds max allowed size ({max_bytes} bytes)"
                )
            fobj = tf.extractfile(m)
            if fobj is None:
                raise ValueError(f"Failed reading {clean} from {tarball_path}")
            member_bytes[clean] = _read_bounded(fobj, max_bytes, clean, tarball_path)
            actual_members.append(clean)

    if sorted(actual_members) != expected_members:
        raise ValueError(f"Unexpected tarball members in {tarball_path}: {sorted(actual_members)} != {expected_members}")

    pkg_json = json.loads(member_bytes["package/package.json"].decode("utf-8"))
    if pkg_json.get("name") != expected_name:
        raise ValueError(f"Tarball package name mismatch in {tarball_path}: {pkg_json.get('name')} != {expected_name}")
    if pkg_json.get("version") != expected_version:
        raise ValueError(f"Tarball version mismatch in {tarball_path}: {pkg_json.get('version')} != {expected_version}")
    if pkg_json.get("license") != LICENSE_SPDX:
        raise ValueError(f"Tarball license mismatch in {tarball_path}: {pkg_json.get('license')} != {LICENSE_SPDX}")
    bad_scripts = FORBIDDEN_INSTALL_SCRIPTS & set(pkg_json.get("scripts", {}).keys())
    if bad_scripts:
        raise ValueError(f"Tarball {tarball_path} contains forbidden scripts: {sorted(bad_scripts)}")
    if expected_opt_deps is not None and pkg_json.get("optionalDependencies") != expected_opt_deps:
        raise ValueError(f"Tarball {tarball_path} optionalDependencies mismatch: {pkg_json.get('optionalDependencies')}")
    if expected_os is not None and pkg_json.get("os") != expected_os:
        raise ValueError(f"Tarball {tarball_path} os mismatch: {pkg_json.get('os')}")
    if expected_cpu is not None and pkg_json.get("cpu") != expected_cpu:
        raise ValueError(f"Tarball {tarball_path} cpu mismatch: {pkg_json.get('cpu')}")
    if expected_libc is not None and pkg_json.get("libc") != expected_libc:
        raise ValueError(f"Tarball {tarball_path} libc mismatch: {pkg_json.get('libc')}")

    if member_bytes["package/LICENSE"] != expected_lic:
        raise ValueError(f"Tarball LICENSE mismatch in {tarball_path}")
    if member_bytes["package/NOTICE.md"] != expected_notice:
        raise ValueError(f"Tarball NOTICE.md mismatch in {tarball_path}")

    bin_sha256: str | None = None
    if expected_binary_member is not None:
        actual_bin_sha = compute_sha256_bytes(member_bytes[expected_binary_member])
        if expected_binary_sha256 and actual_bin_sha != expected_binary_sha256:
            raise ValueError(
                f"Tarball binary hash mismatch in {tarball_path}: {actual_bin_sha} != {expected_binary_sha256}"
            )
        bin_sha256 = actual_bin_sha

    raw_tgz = tarball_path.read_bytes()
    return {
        "name": expected_name,
        "version": expected_version,
        "tarball": tarball_path.name,
        "size_bytes": len(raw_tgz),
        "sha256": compute_sha256_bytes(raw_tgz),
        "integrity": compute_sha512_sri_bytes(raw_tgz),
        "unpacked_size_bytes": sum(len(v) for v in member_bytes.values()),
        "members": sorted(actual_members),
        **({"binary_sha256": bin_sha256} if bin_sha256 else {}),
    }


def manufacture_npm_packages(
    assets: dict[str, dict[str, Any]],
    binary_payloads: dict[str, bytes],
    out_dir: pathlib.Path,
    version: str,
    *,
    source_root: pathlib.Path = ROOT,
) -> dict[str, dict[str, Any]]:
    if set(assets.keys()) != set(TARGETS.keys()):
        raise ValueError(f"Cannot pack complete npm set without all 3 targets: got {sorted(assets.keys())}")

    npm_out_dir = out_dir / "npm"
    if npm_out_dir.exists():
        shutil.rmtree(npm_out_dir)
    npm_out_dir.mkdir(parents=True, exist_ok=True)

    expected_lic = (source_root / "LICENSE").read_bytes()
    expected_notice = (source_root / "NOTICE.md").read_bytes()
    npm_records: dict[str, dict[str, Any]] = {}

    with tempfile.TemporaryDirectory(prefix="prebase-npm-stage-") as tmp:
        tmp_path = pathlib.Path(tmp)
        npm_cache = tmp_path / "npm-cache"
        npm_cache.mkdir(parents=True)

        # 1. Pack the 3 platform packages
        for triple, spec in TARGETS.items():
            pdir = spec["npm_dir"]
            stage = tmp_path / f"pkg-{pdir}"
            (stage / "bin").mkdir(parents=True)
            shutil.copy2(
                source_root / "packaging" / "npm" / "platform-packages" / pdir / "package.json",
                stage / "package.json",
            )
            bin_dst = stage / "bin" / spec["bin"]
            bin_dst.write_bytes(binary_payloads[triple])
            if spec["format"] == "tar.gz":
                os.chmod(bin_dst, 0o755)
            (stage / "LICENSE").write_bytes(expected_lic)
            (stage / "NOTICE.md").write_bytes(expected_notice)

            pack_meta = _run_npm_pack(stage, npm_out_dir, npm_cache)
            tgz_path = npm_out_dir / pack_meta["filename"]
            exec_paths = {f"package/bin/{spec['bin']}"} if spec["format"] == "tar.gz" else set()
            verified = verify_npm_tarball(
                tgz_path,
                expected_name=spec["npm_pkg"],
                expected_version=version,
                expected_files=["package.json", f"bin/{spec['bin']}", "LICENSE", "NOTICE.md"],
                expected_exec_paths=exec_paths,
                expected_binary_member=f"package/bin/{spec['bin']}",
                expected_binary_sha256=assets[triple]["binary_sha256"],
                expected_os=spec["npm_os"],
                expected_cpu=spec["npm_cpu"],
                expected_libc=spec["npm_libc"],
                source_root=source_root,
            )
            verified["npm_pack_unpacked_size"] = pack_meta.get("unpackedSize")
            npm_records[spec["npm_pkg"]] = verified

        # 2. Pack the @prebase/cli launcher package
        launcher_stage = tmp_path / "pkg-launcher"
        (launcher_stage / "bin").mkdir(parents=True)
        shutil.copy2(
            source_root / "packaging" / "npm" / "prebase-cli" / "package.json",
            launcher_stage / "package.json",
        )
        shutil.copy2(
            source_root / "packaging" / "npm" / "prebase-cli" / "README.md",
            launcher_stage / "README.md",
        )
        js_dst = launcher_stage / "bin" / "prebase.js"
        shutil.copy2(
            source_root / "packaging" / "npm" / "prebase-cli" / "bin" / "prebase.js",
            js_dst,
        )
        os.chmod(js_dst, 0o755)
        (launcher_stage / "LICENSE").write_bytes(expected_lic)
        (launcher_stage / "NOTICE.md").write_bytes(expected_notice)

        launcher_meta = _run_npm_pack(launcher_stage, npm_out_dir, npm_cache)
        launcher_tgz = npm_out_dir / launcher_meta["filename"]
        expected_opt_deps = {spec["npm_pkg"]: version for spec in TARGETS.values()}
        verified_launcher = verify_npm_tarball(
            launcher_tgz,
            expected_name=LAUNCHER_PKG_NAME,
            expected_version=version,
            expected_files=["package.json", "bin/prebase.js", "README.md", "LICENSE", "NOTICE.md"],
            expected_exec_paths={"package/bin/prebase.js"},
            expected_opt_deps=expected_opt_deps,
            source_root=source_root,
        )
        verified_launcher["npm_pack_unpacked_size"] = launcher_meta.get("unpackedSize")
        npm_records[LAUNCHER_PKG_NAME] = verified_launcher

    actual_tgzs = sorted(p.name for p in npm_out_dir.iterdir() if p.is_file())
    expected_tgzs = sorted(rec["tarball"] for rec in npm_records.values())
    if len(expected_tgzs) != 4 or actual_tgzs != expected_tgzs:
        raise ValueError(f"Expected exactly 4 npm tarballs, found {actual_tgzs}")

    return npm_records


def resolve_git_commit_sha(source_root: pathlib.Path = ROOT) -> str | None:
    if not (source_root / ".git").exists():
        return None
    res = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=str(source_root),
        capture_output=True,
        text=True,
        check=False,
    )
    return res.stdout.strip() if res.returncode == 0 and res.stdout.strip() else None


def write_distribution_manifest(
    out_dir: pathlib.Path,
    version: str,
    assets: dict[str, dict[str, Any]],
    npm_packages: dict[str, dict[str, Any]],
    *,
    commit_sha: str | None = None,
    manifest_name: str = "release-manifest.json",
) -> pathlib.Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    manifest = {
        "schema_version": "2.0.0",
        "version": version,
        "tag": f"v{version}",
        "source_commit": commit_sha or "unknown",
        "license": LICENSE_SPDX,
        "repository": REPO_URL,
        "targets": assets,
        "npm_packages": npm_packages,
        "status": "complete" if len(assets) == len(TARGETS) and len(npm_packages) == 4 else "partial_local",
    }
    manifest_path = out_dir / manifest_name
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest_path


def _write_synthetic_tar_gz(
    archive_path: pathlib.Path,
    entries: list[tuple[str, bytes, int, int, str]],
) -> None:
    """Deterministically build a tar.gz archive from explicit TarInfo metadata (host-chmod independent)."""
    with tarfile.open(archive_path, "w:gz") as tf:
        for name, payload, mode, mtype, linkname in entries:
            info = tarfile.TarInfo(name=name)
            info.type = mtype
            info.mode = mode
            info.mtime = 0
            info.uid = 0
            info.gid = 0
            info.uname = ""
            info.gname = ""
            if linkname:
                info.linkname = linkname
            if mtype == tarfile.REGTYPE:
                info.size = len(payload)
                tf.addfile(info, io.BytesIO(payload))
            else:
                info.size = 0
                tf.addfile(info)


def _write_synthetic_zip(
    archive_path: pathlib.Path,
    entries: list[tuple[str, bytes, int]],
) -> None:
    """Deterministically build a zip archive preserving raw member names across hosts."""
    with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, payload, ext_attr in entries:
            zi = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            zi.orig_filename = name
            zi.filename = name
            zi.external_attr = ext_attr
            zf.writestr(zi, payload)


def _write_sha256_sidecar(archive_path: pathlib.Path, recorded_name: str | None = None) -> None:
    sha = compute_sha256(archive_path)
    name = recorded_name if recorded_name is not None else archive_path.name
    (archive_path.parent / f"{archive_path.name}.sha256").write_text(f"{sha}  {name}\n", encoding="utf-8")


def _synthetic_exec_stub(triple: str) -> bytes:
    if triple == "aarch64-apple-darwin":
        return b"\xcf\xfa\xed\xfe" + struct.pack("<I", 0x0100000C) + b"\x00" * 24
    if triple == "x86_64-unknown-linux-gnu":
        return b"\x7fELF\x02\x01\x01" + b"\x00" * 11 + struct.pack("<H", 62) + b"\x00" * 16
    if triple == "x86_64-pc-windows-msvc":
        hdr = bytearray(0x80)
        hdr[0:2] = b"MZ"
        struct.pack_into("<I", hdr, 0x3C, 0x40)
        hdr[0x40:0x44] = b"PE\x00\x00"
        struct.pack_into("<H", hdr, 0x44, 0x8664)
        return bytes(hdr)
    raise ValueError(triple)


def _build_valid_synthetic_assets(
    assets_dir: pathlib.Path,
    lic_bytes: bytes,
    notice_bytes: bytes,
) -> None:
    if assets_dir.exists():
        shutil.rmtree(assets_dir)
    assets_dir.mkdir(parents=True)
    for triple, spec in TARGETS.items():
        arch_path = assets_dir / spec["archive"]
        stub = _synthetic_exec_stub(triple)
        if spec["format"] == "tar.gz":
            _write_synthetic_tar_gz(
                arch_path,
                [
                    (spec["bin"], stub, 0o755, tarfile.REGTYPE, ""),
                    ("LICENSE", lic_bytes, 0o644, tarfile.REGTYPE, ""),
                    ("NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
                ],
            )
        else:
            _write_synthetic_zip(
                arch_path,
                [
                    (spec["bin"], stub, 0o100755 << 16),
                    ("LICENSE", lic_bytes, 0o100644 << 16),
                    ("NOTICE.md", notice_bytes, 0o100644 << 16),
                ],
            )
        _write_sha256_sidecar(arch_path)


def run_self_test() -> None:
    version = read_cargo_version()
    lic_bytes = (ROOT / "LICENSE").read_bytes()
    notice_bytes = (ROOT / "NOTICE.md").read_bytes()

    # 1. Version alignment & 3-target / 4-package template checks (including absence of Intel/Homebrew/WinGet)
    validate_npm_templates(version, source_root=ROOT, check_workspace_versions=True)
    assert not (ROOT / "packaging" / "npm" / "platform-packages" / "darwin-x64").exists()
    assert not (ROOT / "packaging" / "homebrew").exists()
    assert not (ROOT / "packaging" / "winget").exists()

    def expect_error(assets_dir: pathlib.Path, exc_type: type[Exception], msg_substr: str, **kwargs: Any) -> None:
        try:
            verify_and_collect_assets(assets_dir, version, strict_all=True, **kwargs)
        except exc_type as exc:
            assert msg_substr in str(exc), f"Expected {msg_substr!r} in {exc!r}"
            return
        raise AssertionError(f"Expected {exc_type.__name__} containing {msg_substr!r}")

    with tempfile.TemporaryDirectory(prefix="prebase-dist-selftest-") as tmp:
        tmp_path = pathlib.Path(tmp)
        assets_dir = tmp_path / "assets"

        # 2. Build deterministic synthetic valid archives for all 3 canonical targets
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        collected, payloads = verify_and_collect_assets(
            assets_dir, version, strict_all=True, verify_legal_bytes=True, verify_exec_format=True
        )
        assert len(collected) == 3

        # 3. Manufacture & verify real 4 npm tarballs in isolated staging (no template mutation)
        out_dir = tmp_path / "out"
        npm_records = manufacture_npm_packages(collected, payloads, out_dir, version, source_root=ROOT)
        assert len(npm_records) == 4
        manifest_path = write_distribution_manifest(
            out_dir, version, collected, npm_records, commit_sha="0" * 40
        )
        manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
        assert manifest_data["status"] == "complete"
        assert set(manifest_data["targets"].keys()) == set(TARGETS.keys())
        assert set(manifest_data["npm_packages"].keys()) == {
            LAUNCHER_PKG_NAME,
            "@prebase/cli-darwin-arm64",
            "@prebase/cli-linux-x64-gnu",
            "@prebase/cli-win32-x64",
        }

        # Negative npm verification: tampered native binary inside packed tarball is rejected
        tampered_tgz = out_dir / "npm" / npm_records["@prebase/cli-linux-x64-gnu"]["tarball"]
        bad_tgz = tmp_path / "tampered.tgz"
        with tarfile.open(tampered_tgz, "r:gz") as src_tf, tarfile.open(bad_tgz, "w:gz") as dst_tf:
            for m in src_tf.getmembers():
                data = src_tf.extractfile(m).read()
                if m.name == "package/bin/prebase":
                    data = b"tampered-binary"
                ti = tarfile.TarInfo(name=m.name)
                ti.size = len(data)
                ti.mode = m.mode
                dst_tf.addfile(ti, io.BytesIO(data))
        try:
            verify_npm_tarball(
                bad_tgz,
                expected_name="@prebase/cli-linux-x64-gnu",
                expected_version=version,
                expected_files=["package.json", "bin/prebase", "LICENSE", "NOTICE.md"],
                expected_exec_paths={"package/bin/prebase"},
                expected_binary_member="package/bin/prebase",
                expected_binary_sha256=collected["x86_64-unknown-linux-gnu"]["binary_sha256"],
                expected_os=["linux"],
                expected_cpu=["x64"],
                expected_libc=["glibc"],
            )
            raise AssertionError("Tampered npm tarball should fail verification")
        except ValueError as exc:
            assert "binary hash mismatch" in str(exc)

        # 4. Reject stale/extra unexpected files (including old Intel Mac archive) in strict mode
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        (assets_dir / "prebase-macos-x86_64.tar.gz").write_bytes(b"stale-intel")
        expect_error(assets_dir, ValueError, "Unexpected/stale asset")

        # 5. Reject wrong executable architecture header (x86_64 Mach-O passed for arm64)
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        bad_arch_tar = assets_dir / "prebase-macos-aarch64.tar.gz"
        bad_macho = b"\xcf\xfa\xed\xfe" + struct.pack("<I", 0x01000007) + b"\x00" * 24
        _write_synthetic_tar_gz(
            bad_arch_tar,
            [
                ("prebase", bad_macho, 0o755, tarfile.REGTYPE, ""),
                ("LICENSE", lic_bytes, 0o644, tarfile.REGTYPE, ""),
                ("NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
            ],
        )
        _write_sha256_sidecar(bad_arch_tar)
        expect_error(assets_dir, ValueError, "Wrong Mach-O CPU type", verify_exec_format=True)

        # 6. Reject modified LICENSE/NOTICE bytes even if SHA sidecar matches
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        bad_lic_tar = assets_dir / "prebase-linux-x86_64.tar.gz"
        _write_synthetic_tar_gz(
            bad_lic_tar,
            [
                ("prebase", _synthetic_exec_stub("x86_64-unknown-linux-gnu"), 0o755, tarfile.REGTYPE, ""),
                ("LICENSE", b"MIT License\n", 0o644, tarfile.REGTYPE, ""),
                ("NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
            ],
        )
        _write_sha256_sidecar(bad_lic_tar)
        expect_error(assets_dir, ValueError, "Archive LICENSE bytes mismatch")

        # 7. Unix binary mode 0o644 with valid SHA-256 -> rejected for missing execute bit
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        bad_mode_tar = assets_dir / "prebase-macos-aarch64.tar.gz"
        _write_synthetic_tar_gz(
            bad_mode_tar,
            [
                ("prebase", _synthetic_exec_stub("aarch64-apple-darwin"), 0o644, tarfile.REGTYPE, ""),
                ("LICENSE", lic_bytes, 0o644, tarfile.REGTYPE, ""),
                ("NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
            ],
        )
        _write_sha256_sidecar(bad_mode_tar)
        expect_error(assets_dir, ValueError, "Executable bit missing")

        # 8. Tampered archive after hash generation -> SHA-256 mismatch
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        tar_path = assets_dir / "prebase-linux-x86_64.tar.gz"
        tar_path.write_bytes(tar_path.read_bytes() + b"\x00")
        expect_error(assets_dir, ValueError, "SHA-256 mismatch")

        # 9. Valid hash + extra member (tar & zip) -> rejected for unexpected member
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        extra_tar = assets_dir / "prebase-linux-x86_64.tar.gz"
        _write_synthetic_tar_gz(
            extra_tar,
            [
                ("prebase", b"bin", 0o755, tarfile.REGTYPE, ""),
                ("LICENSE", lic_bytes, 0o644, tarfile.REGTYPE, ""),
                ("NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
                ("evil.txt", b"bad", 0o644, tarfile.REGTYPE, ""),
            ],
        )
        _write_sha256_sidecar(extra_tar)
        expect_error(assets_dir, ValueError, "Unexpected archive members")

        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        extra_zip = assets_dir / "prebase-windows-x86_64.zip"
        _write_synthetic_zip(
            extra_zip,
            [
                ("prebase.exe", b"bin", 0o100755 << 16),
                ("LICENSE", lic_bytes, 0o100644 << 16),
                ("NOTICE.md", notice_bytes, 0o100644 << 16),
                ("extra.txt", b"bad", 0o100644 << 16),
            ],
        )
        _write_sha256_sidecar(extra_zip)
        expect_error(assets_dir, ValueError, "Unexpected zip members")

        # 10. Missing LICENSE, NOTICE.md, or binary
        for missing_item in ("LICENSE", "NOTICE.md", "prebase"):
            _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
            m_tar = assets_dir / "prebase-linux-x86_64.tar.gz"
            entries = [
                (name, data, mode, tarfile.REGTYPE, "")
                for name, data, mode in (
                    ("prebase", b"bin", 0o755),
                    ("LICENSE", lic_bytes, 0o644),
                    ("NOTICE.md", notice_bytes, 0o644),
                )
                if name != missing_item
            ]
            _write_synthetic_tar_gz(m_tar, entries)
            _write_sha256_sidecar(m_tar)
            expect_error(assets_dir, ValueError, "Unexpected archive members")

        # 11. Duplicate member name / directory entry
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        dup_tar = assets_dir / "prebase-linux-x86_64.tar.gz"
        _write_synthetic_tar_gz(
            dup_tar,
            [
                ("prebase", b"bin", 0o755, tarfile.REGTYPE, ""),
                ("./prebase", b"bin2", 0o755, tarfile.REGTYPE, ""),
                ("LICENSE", lic_bytes, 0o644, tarfile.REGTYPE, ""),
                ("NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
            ],
        )
        _write_sha256_sidecar(dup_tar)
        expect_error(assets_dir, ValueError, "Duplicate archive member")

        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        dir_tar = assets_dir / "prebase-linux-x86_64.tar.gz"
        _write_synthetic_tar_gz(
            dir_tar,
            [
                ("prebase", b"", 0o755, tarfile.DIRTYPE, ""),
                ("LICENSE", lic_bytes, 0o644, tarfile.REGTYPE, ""),
                ("NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
            ],
        )
        _write_sha256_sidecar(dir_tar)
        expect_error(assets_dir, ValueError, "Forbidden non-regular/link member")

        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        dir_zip = assets_dir / "prebase-windows-x86_64.zip"
        _write_synthetic_zip(
            dir_zip,
            [
                ("prebase.exe/", b"", 0o040755 << 16),
                ("LICENSE", lic_bytes, 0o100644 << 16),
                ("NOTICE.md", notice_bytes, 0o100644 << 16),
            ],
        )
        _write_sha256_sidecar(dir_zip)
        expect_error(assets_dir, ValueError, "Forbidden directory member")

        # 12. TAR symlink & hardlink, ZIP symlink
        for link_type in (tarfile.SYMTYPE, tarfile.LNKTYPE):
            _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
            sym_tar = assets_dir / "prebase-linux-x86_64.tar.gz"
            _write_synthetic_tar_gz(
                sym_tar,
                [
                    ("prebase", b"", 0o777, link_type, "/etc/passwd"),
                    ("LICENSE", lic_bytes, 0o644, tarfile.REGTYPE, ""),
                    ("NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
                ],
            )
            _write_sha256_sidecar(sym_tar)
            expect_error(assets_dir, ValueError, "Forbidden non-regular/link member")

        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        sym_zip = assets_dir / "prebase-windows-x86_64.zip"
        _write_synthetic_zip(
            sym_zip,
            [
                ("prebase.exe", b"/etc/passwd", 0o120777 << 16),
                ("LICENSE", lic_bytes, 0o100644 << 16),
                ("NOTICE.md", notice_bytes, 0o100644 << 16),
            ],
        )
        _write_sha256_sidecar(sym_zip)
        expect_error(assets_dir, ValueError, "Forbidden symlink member")

        # 13. Traversal, absolute path, backslash, drive prefix, NUL byte in TAR and ZIP
        for bad_name in ("../evil", "/abs/prebase", "sub\\evil", "C:evil", "prebase.exe\x00.txt"):
            _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
            bad_t = assets_dir / "prebase-linux-x86_64.tar.gz"
            if "\x00" not in bad_name:
                _write_synthetic_tar_gz(
                    bad_t,
                    [
                        (bad_name, b"bin", 0o755, tarfile.REGTYPE, ""),
                        ("LICENSE", lic_bytes, 0o644, tarfile.REGTYPE, ""),
                        ("NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
                    ],
                )
                _write_sha256_sidecar(bad_t)
                expect_error(assets_dir, ValueError, "Unsafe archive member path")

            _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
            bad_z = assets_dir / "prebase-windows-x86_64.zip"
            _write_synthetic_zip(
                bad_z,
                [
                    (bad_name, b"bin", 0o100755 << 16),
                    ("LICENSE", lic_bytes, 0o100644 << 16),
                    ("NOTICE.md", notice_bytes, 0o100644 << 16),
                ],
            )
            _write_sha256_sidecar(bad_z)
            if bad_name == "sub\\evil":
                with zipfile.ZipFile(bad_z, "r") as zf:
                    raw_names = [getattr(i, "orig_filename", i.filename) for i in zf.infolist()]
                    assert "sub\\evil" in raw_names, f"Backslash raw name did not survive writer->reader: {raw_names}"
            expect_error(assets_dir, ValueError, "Unsafe archive member path")

        # Simulated Windows os.sep check on raw backslash ZIP
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        emulated_win_zip = assets_dir / "prebase-windows-x86_64.zip"
        orig_sep = os.sep
        try:
            os.sep = "\\"
            _write_synthetic_zip(
                emulated_win_zip,
                [
                    ("sub\\evil", b"bin", 0o100755 << 16),
                    ("LICENSE", lic_bytes, 0o100644 << 16),
                    ("NOTICE.md", notice_bytes, 0o100644 << 16),
                ],
            )
            _write_sha256_sidecar(emulated_win_zip)
            expect_error(assets_dir, ValueError, "Unsafe archive member path")
        finally:
            os.sep = orig_sep

        # 14. Malformed/absent/mismatched SHA sidecar, missing target, duplicate archive filename
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        (assets_dir / "prebase-linux-x86_64.tar.gz.sha256").write_text("not-a-sha\n", encoding="utf-8")
        expect_error(assets_dir, ValueError, "Malformed sha256 file")

        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        (assets_dir / "prebase-linux-x86_64.tar.gz.sha256").unlink()
        expect_error(assets_dir, FileNotFoundError, "Missing checksum file")

        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        _write_sha256_sidecar(assets_dir / "prebase-linux-x86_64.tar.gz", "wrong-name.tar.gz")
        expect_error(assets_dir, ValueError, "Checksum filename mismatch")

        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        (assets_dir / "prebase-linux-x86_64.tar.gz").unlink()
        expect_error(assets_dir, FileNotFoundError, "Missing release asset")

        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        dup_sub = assets_dir / "nested"
        dup_sub.mkdir()
        shutil.copy2(assets_dir / "prebase-linux-x86_64.tar.gz", dup_sub / "prebase-linux-x86_64.tar.gz")
        expect_error(assets_dir, ValueError, "Duplicate archive filename")

        # 15. Check npm launcher syntax and behavioral unit tests
        if shutil.which("node"):
            js = ROOT / "packaging" / "npm" / "prebase-cli" / "bin" / "prebase.js"
            subprocess.run(["node", "--check", str(js)], check=True)
            launcher_test = ROOT / "scripts" / "test_npm_launcher.js"
            if launcher_test.is_file():
                subprocess.run(["node", str(launcher_test)], check=True)

    print("[PASS] Distribution packaging generator, npm packing & tamper/allowlist validation verified")


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate & validate PreBase distribution manifests and npm tarballs")
    parser.add_argument("--assets-dir", type=pathlib.Path, default=None, help="Directory holding staged archives and .sha256 files")
    parser.add_argument("--out-dir", type=pathlib.Path, default=ROOT / "dist", help="Directory to write manifest JSON and npm tarballs")
    parser.add_argument("--source-root", type=pathlib.Path, default=ROOT, help="Source checkout root for templates/legal files")
    parser.add_argument("--manifest-name", default="release-manifest.json", help="Output manifest filename")
    parser.add_argument("--version", default=None, help="Expected version (defaults to Cargo.toml)")
    parser.add_argument("--commit-sha", default=None, help="Source commit SHA to record in manifest")
    parser.add_argument("--strict-all", action="store_true", help="Require all 3 canonical target assets and pack 4 npm tarballs")
    parser.add_argument("--no-pack-npm", action="store_true", help="Skip packing npm tarballs even in --strict-all mode")
    parser.add_argument("--no-verify-exec-format", action="store_true", help="Skip ELF/Mach-O/PE magic header verification")
    parser.add_argument("--self-test", action="store_true", help="Run deterministic offline positive/negative self-tests")
    args = parser.parse_args()

    if args.self_test:
        run_self_test()
        return

    source_root = args.source_root.resolve()
    version = args.version or read_cargo_version(source_root)
    if version.startswith("v"):
        version = version[1:]

    validate_npm_templates(version, source_root=source_root, check_workspace_versions=True)

    assets: dict[str, dict[str, Any]] = {}
    binary_payloads: dict[str, bytes] = {}
    if args.assets_dir:
        assets, binary_payloads = verify_and_collect_assets(
            args.assets_dir,
            version,
            strict_all=args.strict_all,
            source_root=source_root,
            verify_legal_bytes=True,
            verify_exec_format=not args.no_verify_exec_format,
        )

    npm_packages: dict[str, dict[str, Any]] = {}
    if args.strict_all and not args.no_pack_npm:
        npm_packages = manufacture_npm_packages(
            assets,
            binary_payloads,
            args.out_dir,
            version,
            source_root=source_root,
        )

    commit_sha = args.commit_sha or resolve_git_commit_sha(source_root)
    manifest_path = write_distribution_manifest(
        args.out_dir,
        version,
        assets,
        npm_packages,
        commit_sha=commit_sha,
        manifest_name=args.manifest_name,
    )
    print(
        f"[PASS] Wrote {manifest_path} ({len(assets)} verified target asset(s), "
        f"{len(npm_packages)} verified npm tarball(s))"
    )


if __name__ == "__main__":
    main()
