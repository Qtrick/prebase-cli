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
REPO_GIT_URL = "https://github.com/Qtrick/prebase-cli.git"
REPO_GIT_PLUS_URL = "git+https://github.com/Qtrick/prebase-cli.git"
LICENSE_SPDX = "Apache-2.0"
LAUNCHER_PKG_NAME = "@prebase/cli"
WORKSPACE_CRATE_NAMES = (
    "prebase-assets",
    "prebase-cli",
    "prebase-core",
    "prebase-git",
    "prebase-parser",
    "prebase-server",
)
LAUNCHER_ALLOWED_KEYS = frozenset(
    {
        "name",
        "version",
        "description",
        "license",
        "repository",
        "homepage",
        "bin",
        "files",
        "engines",
        "optionalDependencies",
    }
)
PLATFORM_ALLOWED_KEYS = frozenset(
    {
        "name",
        "version",
        "description",
        "license",
        "repository",
        "homepage",
        "os",
        "cpu",
        "libc",
        "files",
    }
)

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

FORBIDDEN_DEP_FIELDS = (
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "peerDependenciesMeta",
    "bundledDependencies",
    "bundleDependencies",
)
EXPECTED_LAUNCHER_ENGINE = ">=22.0.0"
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


def load_strict_json(raw: bytes, label: str, *, max_bytes: int = 2 * 1024 * 1024) -> Any:
    """Parse bounded UTF-8 JSON rejecting duplicate object keys and NaN/Infinity constants."""
    if len(raw) > max_bytes:
        raise ValueError(f"{label}: JSON payload exceeds {max_bytes} bytes ({len(raw)})")

    def _no_dup_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        obj: dict[str, Any] = {}
        for k, v in pairs:
            if k in obj:
                raise ValueError(f"{label}: duplicate JSON key {k!r}")
            obj[k] = v
        return obj

    def _no_nonfinite(token: str) -> Any:
        raise ValueError(f"{label}: non-standard JSON constant {token!r}")

    return json.loads(
        raw.decode("utf-8"),
        object_pairs_hook=_no_dup_pairs,
        parse_constant=_no_nonfinite,
    )


def _validate_archive_member_path(raw_name: str, clean_name: str, archive_path: pathlib.Path) -> None:
    parts = clean_name.split("/") if clean_name else []
    if (
        not clean_name
        or "\x00" in raw_name
        or "\\" in raw_name
        or ":" in raw_name
        or "//" in clean_name
        or raw_name.startswith("/")
        or clean_name.startswith("/")
        or clean_name.startswith("./")
        or any(p in ("", ".", "..") or p.endswith(".") or p.endswith(" ") for p in parts)
        or re.match(r"^[A-Za-z]:", clean_name)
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


def validate_strict_semver(version: str) -> str:
    cleaned = version.strip()
    if not re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", cleaned):
        raise ValueError(f"Invalid strict X.Y.Z semver version: {version!r}")
    return cleaned


def _parse_cargo_lock_packages(lock_path: pathlib.Path) -> dict[str, list[str]]:
    text = lock_path.read_text(encoding="utf-8")
    pkgs: dict[str, list[str]] = {}
    for block in text.split("[[package]]"):
        name_m = re.search(r'^name\s*=\s*"([^"]+)"', block, flags=re.MULTILINE)
        ver_m = re.search(r'^version\s*=\s*"([^"]+)"', block, flags=re.MULTILINE)
        if name_m and ver_m:
            pkgs.setdefault(name_m.group(1), []).append(ver_m.group(1))
    return pkgs


def _normalize_repository_field(repo: Any, context: str) -> dict[str, str]:
    if not isinstance(repo, dict):
        raise ValueError(f"{context} missing required repository metadata object: {repo!r}")
    extra_repo_keys = set(repo.keys()) - {"type", "url"}
    if extra_repo_keys:
        raise ValueError(f"{context} repository contains unexpected keys: {sorted(extra_repo_keys)}")
    if repo.get("type") != "git":
        raise ValueError(f"{context} repository.type must be 'git', got {repo.get('type')!r}")
    raw_url = repo.get("url")
    if raw_url not in (REPO_GIT_URL, REPO_GIT_PLUS_URL):
        raise ValueError(
            f"{context} repository.url mismatch (must exact-match {REPO_GIT_URL!r} or {REPO_GIT_PLUS_URL!r}): {raw_url!r}"
        )
    canonical_url = REPO_GIT_URL if raw_url == REPO_GIT_PLUS_URL else raw_url
    return {"type": "git", "url": canonical_url}


def _normalize_npm_bin(bin_field: Any) -> dict[str, str] | None:
    if not isinstance(bin_field, dict):
        return None
    normalized: dict[str, str] = {}
    for k, v in bin_field.items():
        if not isinstance(k, str) or not isinstance(v, str):
            return None
        normalized[k] = v[2:] if v.startswith("./") else v
    return normalized


def _validate_package_json_policy(
    pkg_json: dict[str, Any],
    *,
    context: str,
    expected_name: str,
    expected_version: str,
    expected_files: list[str],
    is_launcher: bool,
    expected_opt_deps: dict[str, str] | None = None,
    expected_os: list[str] | None = None,
    expected_cpu: list[str] | None = None,
    expected_libc: list[str] | None = None,
    template_pkg_json: dict[str, Any] | None = None,
) -> None:
    if pkg_json.get("name") != expected_name:
        raise ValueError(f"{context} package name {pkg_json.get('name')!r} != {expected_name!r}")
    if pkg_json.get("version") != expected_version:
        raise ValueError(f"{context} version {pkg_json.get('version')!r} != {expected_version!r}")
    if pkg_json.get("license") != LICENSE_SPDX:
        raise ValueError(f"{context} license {pkg_json.get('license')!r} != {LICENSE_SPDX!r}")
    files_field = pkg_json.get("files")
    if not isinstance(files_field, list) or not all(isinstance(x, str) for x in files_field) or sorted(files_field) != sorted(expected_files):
        raise ValueError(f"{context} files allowlist mismatch: {files_field!r} != {expected_files!r}")

    norm_repo = _normalize_repository_field(pkg_json.get("repository"), context)

    scripts = pkg_json.get("scripts")
    if scripts:
        raise ValueError(f"{context} must not define scripts/hooks: {sorted(scripts.keys()) if isinstance(scripts, dict) else scripts!r}")

    for dep_field in FORBIDDEN_DEP_FIELDS:
        if dep_field in pkg_json and pkg_json[dep_field] is not None:
            raise ValueError(f"{context} must not define {dep_field}: {pkg_json[dep_field]!r}")

    if is_launcher:
        norm_bin = _normalize_npm_bin(pkg_json.get("bin"))
        if norm_bin != {"prebase": "bin/prebase.js"}:
            raise ValueError(f"{context} bin mapping mismatch: {pkg_json.get('bin')!r}")
        if pkg_json.get("engines") != {"node": EXPECTED_LAUNCHER_ENGINE}:
            raise ValueError(f"{context} engines mismatch: {pkg_json.get('engines')!r}")
        if expected_opt_deps is not None and pkg_json.get("optionalDependencies") != expected_opt_deps:
            raise ValueError(
                f"{context} optionalDependencies {pkg_json.get('optionalDependencies')!r} != {expected_opt_deps!r}"
            )
        for forbidden_plat in ("os", "cpu", "libc"):
            if forbidden_plat in pkg_json and pkg_json[forbidden_plat] is not None:
                raise ValueError(f"{context} launcher must not restrict {forbidden_plat}: {pkg_json[forbidden_plat]!r}")
    else:
        if "bin" in pkg_json and pkg_json["bin"] is not None:
            raise ValueError(f"{context} leaf platform package must not declare bin: {pkg_json['bin']!r}")
        if "optionalDependencies" in pkg_json and pkg_json["optionalDependencies"] is not None:
            raise ValueError(
                f"{context} leaf platform package must not declare optionalDependencies: {pkg_json['optionalDependencies']!r}"
            )
        if expected_os is not None and pkg_json.get("os") != expected_os:
            raise ValueError(f"{context} os mismatch: {pkg_json.get('os')!r} != {expected_os!r}")
        if expected_cpu is not None and pkg_json.get("cpu") != expected_cpu:
            raise ValueError(f"{context} cpu mismatch: {pkg_json.get('cpu')!r} != {expected_cpu!r}")
        if expected_libc is not None:
            if pkg_json.get("libc") != expected_libc:
                raise ValueError(f"{context} libc mismatch: {pkg_json.get('libc')!r} != {expected_libc!r}")
        elif "libc" in pkg_json and pkg_json["libc"] is not None:
            raise ValueError(f"{context} must not define libc: {pkg_json.get('libc')!r}")

    allowed_keys = LAUNCHER_ALLOWED_KEYS if is_launcher else PLATFORM_ALLOWED_KEYS
    extra_keys = set(pkg_json.keys()) - allowed_keys
    if extra_keys:
        raise ValueError(f"{context} contains unexpected package.json fields: {sorted(extra_keys)}")

    if template_pkg_json is not None:
        for shared_key in ("description", "homepage"):
            if template_pkg_json.get(shared_key) != pkg_json.get(shared_key):
                raise ValueError(
                    f"{context} template field {shared_key!r} mismatch: {pkg_json.get(shared_key)!r} != {template_pkg_json.get(shared_key)!r}"
                )
        tpl_repo = _normalize_repository_field(template_pkg_json.get("repository"), f"Template for {context}")
        if norm_repo != tpl_repo:
            raise ValueError(f"{context} repository mismatch: {norm_repo!r} != {tpl_repo!r}")


def check_version_consistency(
    expected_version: str | None = None,
    *,
    expected_tag: str | None = None,
    source_root: pathlib.Path = ROOT,
    check_cargo_metadata: bool = True,
    check_cargo_lock: bool = True,
) -> dict[str, Any]:
    cargo_ver = validate_strict_semver(read_cargo_version(source_root))
    target_ver = validate_strict_semver(expected_version) if expected_version else cargo_ver
    if cargo_ver != target_ver:
        raise ValueError(f"Workspace Cargo.toml version {cargo_ver!r} != expected {target_ver!r}")
    if expected_tag is not None and expected_tag != f"v{target_ver}":
        raise ValueError(f"Tag {expected_tag!r} does not match expected version 'v{target_ver}'")

    fe_ver = read_frontend_version(source_root)
    if fe_ver != target_ver:
        raise ValueError(f"frontend/package.json version {fe_ver!r} != expected {target_ver!r}")

    fe_lock_path = source_root / "frontend" / "package-lock.json"
    if fe_lock_path.is_file():
        fe_lock = json.loads(fe_lock_path.read_text(encoding="utf-8"))
        if fe_lock.get("version") != target_ver:
            raise ValueError(f"frontend/package-lock.json version {fe_lock.get('version')!r} != {target_ver!r}")
        root_pkg_ver = fe_lock.get("packages", {}).get("", {}).get("version")
        if root_pkg_ver != target_ver:
            raise ValueError(
                f"frontend/package-lock.json packages[''].version {root_pkg_ver!r} != {target_ver!r}"
            )

    lock_path = source_root / "Cargo.lock"
    if check_cargo_lock:
        if not lock_path.is_file():
            raise FileNotFoundError(f"Missing Cargo.lock at {lock_path}")
        lock_pkgs = _parse_cargo_lock_packages(lock_path)
        for crate_name in WORKSPACE_CRATE_NAMES:
            vers = lock_pkgs.get(crate_name, [])
            if vers != [target_ver]:
                raise ValueError(f"Cargo.lock version mismatch for {crate_name}: {vers!r} != {[target_ver]!r}")

    if check_cargo_metadata and shutil.which("cargo"):
        meta_res = subprocess.run(
            ["cargo", "metadata", "--no-deps", "--format-version", "1"],
            cwd=str(source_root),
            capture_output=True,
            text=True,
            check=True,
        )
        meta = json.loads(meta_res.stdout)
        pkgs = {p["name"]: p["version"] for p in meta.get("packages", [])}
        for crate_name in WORKSPACE_CRATE_NAMES:
            if pkgs.get(crate_name) != target_ver:
                raise ValueError(
                    f"cargo metadata version mismatch for {crate_name}: {pkgs.get(crate_name)!r} != {target_ver!r}"
                )

    validate_npm_templates(target_ver, source_root=source_root, check_workspace_versions=True)
    return {
        "version": target_ver,
        "tag": f"v{target_ver}",
        "crates": list(WORKSPACE_CRATE_NAMES),
        "npm_packages": [LAUNCHER_PKG_NAME, *(spec["npm_pkg"] for spec in TARGETS.values())],
    }


def prepare_version(
    target_version: str,
    *,
    dry_run: bool = False,
    source_root: pathlib.Path = ROOT,
    run_cargo_update: bool = True,
) -> dict[str, Any]:
    target_ver = validate_strict_semver(target_version)
    current_ver = read_cargo_version(source_root)
    planned_files: list[str] = []

    cargo_toml_path = source_root / "Cargo.toml"
    cargo_toml_text = cargo_toml_path.read_text(encoding="utf-8")
    updated_cargo_toml, count = re.subn(
        r'^(version\s*=\s*)"[^"]+"',
        rf'\1"{target_ver}"',
        cargo_toml_text,
        count=1,
        flags=re.MULTILINE,
    )
    if count != 1:
        raise RuntimeError(f"Failed to locate single [workspace.package] version in {cargo_toml_path}")
    if updated_cargo_toml != cargo_toml_text:
        planned_files.append("Cargo.toml")

    json_updates: list[tuple[pathlib.Path, str, str]] = []

    def _queue_json(path: pathlib.Path, mutator: Any) -> None:
        raw = path.read_text(encoding="utf-8")
        data = json.loads(raw)
        mutator(data)
        new_raw = json.dumps(data, indent=2) + "\n"
        if new_raw != raw:
            rel = path.relative_to(source_root).as_posix()
            planned_files.append(rel)
            json_updates.append((path, raw, new_raw))

    def _set_ver(d: dict[str, Any]) -> None:
        d["version"] = target_ver
        if "optionalDependencies" in d and isinstance(d["optionalDependencies"], dict):
            d["optionalDependencies"] = {k: target_ver for k in d["optionalDependencies"]}

    _queue_json(source_root / "frontend" / "package.json", _set_ver)
    fe_lock_path = source_root / "frontend" / "package-lock.json"
    if fe_lock_path.is_file():
        def _set_fe_lock(d: dict[str, Any]) -> None:
            d["version"] = target_ver
            if isinstance(d.get("packages"), dict) and isinstance(d["packages"].get(""), dict):
                d["packages"][""]["version"] = target_ver
        _queue_json(fe_lock_path, _set_fe_lock)

    _queue_json(source_root / "packaging" / "npm" / "prebase-cli" / "package.json", _set_ver)
    for spec in TARGETS.values():
        _queue_json(
            source_root / "packaging" / "npm" / "platform-packages" / spec["npm_dir"] / "package.json",
            _set_ver,
        )

    if dry_run:
        return {
            "dry_run": True,
            "current_version": current_ver,
            "target_version": target_ver,
            "planned_files": planned_files + ["Cargo.lock"],
        }

    lock_path = source_root / "Cargo.lock"
    orig_lock_pkgs = _parse_cargo_lock_packages(lock_path) if lock_path.is_file() else {}
    if updated_cargo_toml != cargo_toml_text:
        cargo_toml_path.write_text(updated_cargo_toml, encoding="utf-8")
    for path, _old_raw, new_raw in json_updates:
        path.write_text(new_raw, encoding="utf-8")

    if run_cargo_update and lock_path.is_file():
        subprocess.run(
            ["cargo", "update", "--workspace", "--offline"],
            cwd=str(source_root),
            check=True,
            capture_output=True,
            text=True,
        )
        updated_lock_pkgs = _parse_cargo_lock_packages(lock_path)
        for pkg_name, orig_vers in orig_lock_pkgs.items():
            if pkg_name not in WORKSPACE_CRATE_NAMES and updated_lock_pkgs.get(pkg_name) != orig_vers:
                raise RuntimeError(
                    f"Unexpected non-workspace Cargo.lock dependency mutation for {pkg_name}: "
                    f"{orig_vers} -> {updated_lock_pkgs.get(pkg_name)}"
                )

    check_version_consistency(
        target_ver,
        source_root=source_root,
        check_cargo_metadata=run_cargo_update,
        check_cargo_lock=run_cargo_update,
    )
    return {
        "dry_run": False,
        "current_version": current_ver,
        "target_version": target_ver,
        "updated_files": planned_files + (["Cargo.lock"] if run_cargo_update else []),
    }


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
    expected_opt_deps = {spec["npm_pkg"]: expected_version for spec in TARGETS.values()}
    _validate_package_json_policy(
        launcher_pkg,
        context="Source launcher package.json",
        expected_name=LAUNCHER_PKG_NAME,
        expected_version=expected_version,
        expected_files=["bin/prebase.js", "README.md", "LICENSE", "NOTICE.md"],
        is_launcher=True,
        expected_opt_deps=expected_opt_deps,
    )

    platform_root = source_root / "packaging" / "npm" / "platform-packages"
    actual_dirs = sorted(p.name for p in platform_root.iterdir() if p.is_dir())
    expected_dirs = sorted(spec["npm_dir"] for spec in TARGETS.values())
    if actual_dirs != expected_dirs:
        raise ValueError(f"Platform package directory drift: {actual_dirs} != {expected_dirs}")

    for spec in TARGETS.values():
        pdir = spec["npm_dir"]
        pjson = json.loads((platform_root / pdir / "package.json").read_text(encoding="utf-8"))
        _validate_package_json_policy(
            pjson,
            context=f"Source {pdir}/package.json",
            expected_name=spec["npm_pkg"],
            expected_version=expected_version,
            expected_files=[f"bin/{spec['bin']}", "LICENSE", "NOTICE.md"],
            is_launcher=False,
            expected_os=spec["npm_os"],
            expected_cpu=spec["npm_cpu"],
            expected_libc=spec["npm_libc"],
        )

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
    verify_exec_format: bool = True,
) -> tuple[dict[str, dict[str, Any]], dict[str, bytes]]:
    if strict_all and not verify_exec_format:
        raise ValueError("Strict release verification cannot bypass executable header validation")

    results: dict[str, dict[str, Any]] = {}
    binary_payloads: dict[str, bytes] = {}
    all_files: dict[str, pathlib.Path] = {}

    canonical_archives = {spec["archive"] for spec in TARGETS.values()}
    canonical_sidecars = {f"{name}.sha256" for name in canonical_archives}

    for p in sorted(assets_dir.rglob("*")):
        if p.is_symlink():
            raise ValueError(f"Forbidden symlink asset in {assets_dir}: {p}")
        if not p.is_file():
            continue
        if strict_all and p.name not in canonical_archives and p.name not in canonical_sidecars:
            raise ValueError(f"Unexpected/stale asset in strict release mode: {p.name}")
        if p.name in all_files:
            raise ValueError(f"Duplicate filename {p.name} in {assets_dir}: {all_files[p.name]} and {p}")
        all_files[p.name] = p

    expected_lic = (source_root / "LICENSE").read_bytes()
    expected_notice = (source_root / "NOTICE.md").read_bytes()

    for triple, spec in TARGETS.items():
        if strict_all:
            candidates = [spec["archive"]]
        else:
            candidates = [spec["archive"]] + [a.format(version=version) for a in spec["archive_aliases"]]
        matching_paths = [all_files[cname] for cname in candidates if cname in all_files]
        if len(matching_paths) > 1:
            raise ValueError(
                f"Ambiguous duplicate archive assets for {triple} in {assets_dir}: {[str(p) for p in matching_paths]}"
            )
        found_path: pathlib.Path | None = matching_paths[0] if matching_paths else None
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
        if strict_all:
            if recorded_name != found_path.name:
                raise ValueError(
                    f"Strict checksum filename mismatch in {sha_path}: {recorded_name!r} != {found_path.name!r}"
                )
        else:
            if "/" in recorded_name or "\\" in recorded_name or pathlib.Path(recorded_name).name != found_path.name:
                raise ValueError(f"Checksum filename mismatch in {sha_path}: {recorded_name!r} != {found_path.name!r}")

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
            "exec_header_verified": bool(verify_exec_format),
            "legal_verified": bool(verify_legal_bytes),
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
    clean_env = {
        k: v
        for k, v in os.environ.items()
        if not k.lower().startswith("npm_config_") and k.upper() != "NODE_OPTIONS"
    }
    env = {
        **clean_env,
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
        timeout=60,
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
        timeout=60,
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
    expected_target: str | None = None,
    expected_opt_deps: dict[str, str] | None = None,
    expected_os: list[str] | None = None,
    expected_cpu: list[str] | None = None,
    expected_libc: list[str] | None = None,
    source_root: pathlib.Path = ROOT,
    verify_launcher_bytes: bool = True,
    verify_exec_modes: bool = True,
) -> dict[str, Any]:
    if not tarball_path.is_file():
        raise FileNotFoundError(f"Missing npm tarball: {tarball_path}")

    expected_lic = (source_root / "LICENSE").read_bytes()
    expected_notice = (source_root / "NOTICE.md").read_bytes()
    expected_members = sorted(f"package/{rel}" for rel in expected_files)
    is_launcher = expected_name == LAUNCHER_PKG_NAME

    template_pkg_json: dict[str, Any] | None = None
    if is_launcher:
        tpl_path = source_root / "packaging" / "npm" / "prebase-cli" / "package.json"
        if tpl_path.is_file():
            template_pkg_json = json.loads(tpl_path.read_text(encoding="utf-8"))
    elif expected_target in TARGETS:
        tpl_path = (
            source_root / "packaging" / "npm" / "platform-packages" / TARGETS[expected_target]["npm_dir"] / "package.json"
        )
        if tpl_path.is_file():
            template_pkg_json = json.loads(tpl_path.read_text(encoding="utf-8"))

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
            if verify_exec_modes and clean in expected_exec_paths and not (m.mode & stat.S_IXUSR):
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

    pkg_json = load_strict_json(member_bytes["package/package.json"], f"{tarball_path}:package/package.json")
    _validate_package_json_policy(
        pkg_json,
        context=f"Tarball {tarball_path}",
        expected_name=expected_name,
        expected_version=expected_version,
        expected_files=[f for f in expected_files if f != "package.json"],
        is_launcher=is_launcher,
        expected_opt_deps=expected_opt_deps,
        expected_os=expected_os,
        expected_cpu=expected_cpu,
        expected_libc=expected_libc,
        template_pkg_json=template_pkg_json,
    )

    if is_launcher and verify_launcher_bytes:
        expected_js = (source_root / "packaging" / "npm" / "prebase-cli" / "bin" / "prebase.js").read_bytes()
        expected_readme = (source_root / "packaging" / "npm" / "prebase-cli" / "README.md").read_bytes()
        if member_bytes["package/bin/prebase.js"] != expected_js:
            raise ValueError(f"Tarball launcher bin/prebase.js bytes mismatch in {tarball_path}")
        if member_bytes["package/README.md"] != expected_readme:
            raise ValueError(f"Tarball launcher README.md bytes mismatch in {tarball_path}")

    if member_bytes["package/LICENSE"] != expected_lic:
        raise ValueError(f"Tarball LICENSE mismatch in {tarball_path}")
    if member_bytes["package/NOTICE.md"] != expected_notice:
        raise ValueError(f"Tarball NOTICE.md mismatch in {tarball_path}")

    bin_sha256: str | None = None
    if expected_binary_member is not None:
        bin_bytes = member_bytes[expected_binary_member]
        if expected_target is not None:
            verify_executable_header(bin_bytes, expected_target)
        actual_bin_sha = compute_sha256_bytes(bin_bytes)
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


def _pack_platform_package(
    triple: str,
    spec: dict[str, Any],
    binary_bytes: bytes,
    expected_binary_sha256: str,
    stage_parent: pathlib.Path,
    npm_out_dir: pathlib.Path,
    npm_cache: pathlib.Path,
    version: str,
    source_root: pathlib.Path,
    expected_lic: bytes,
    expected_notice: bytes,
) -> dict[str, Any]:
    pdir = spec["npm_dir"]
    stage = stage_parent / f"pkg-{pdir}"
    (stage / "bin").mkdir(parents=True, exist_ok=True)
    shutil.copy2(
        source_root / "packaging" / "npm" / "platform-packages" / pdir / "package.json",
        stage / "package.json",
    )
    bin_dst = stage / "bin" / spec["bin"]
    bin_dst.write_bytes(binary_bytes)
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
        expected_binary_sha256=expected_binary_sha256,
        expected_target=triple,
        expected_os=spec["npm_os"],
        expected_cpu=spec["npm_cpu"],
        expected_libc=spec["npm_libc"],
        source_root=source_root,
    )
    verified["npm_pack_unpacked_size"] = pack_meta.get("unpackedSize")
    return verified


def _pack_launcher_package(
    stage_parent: pathlib.Path,
    npm_out_dir: pathlib.Path,
    npm_cache: pathlib.Path,
    version: str,
    source_root: pathlib.Path,
    expected_lic: bytes,
    expected_notice: bytes,
    *,
    verify_exec_modes: bool = True,
) -> dict[str, Any]:
    launcher_stage = stage_parent / "pkg-launcher"
    (launcher_stage / "bin").mkdir(parents=True, exist_ok=True)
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
        verify_exec_modes=verify_exec_modes,
    )
    verified_launcher["npm_pack_unpacked_size"] = launcher_meta.get("unpackedSize")
    return verified_launcher


def manufacture_npm_packages(
    assets: dict[str, dict[str, Any]],
    binary_payloads: dict[str, bytes],
    out_dir: pathlib.Path,
    version: str,
    *,
    source_root: pathlib.Path = ROOT,
) -> dict[str, dict[str, Any]]:
    if os.name == "nt":
        raise RuntimeError(
            "Full 4-tarball cross-platform npm manufacturing requires a POSIX host because Windows NTFS "
            "cannot convey POSIX 0755 execute bits for macOS/Linux binaries or bin/prebase.js. "
            "Run the Ubuntu release assembly job on Linux for complete npm packaging."
        )
    if set(assets.keys()) != set(TARGETS.keys()):
        raise ValueError(f"Cannot pack complete npm set without all 3 targets: got {sorted(assets.keys())}")
    for triple, asset in assets.items():
        if not asset.get("exec_header_verified") or not asset.get("legal_verified"):
            raise ValueError(f"Cannot pack npm packages without verified exec header and legal bytes for {triple}")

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

        for triple, spec in TARGETS.items():
            npm_records[spec["npm_pkg"]] = _pack_platform_package(
                triple,
                spec,
                binary_payloads[triple],
                assets[triple]["binary_sha256"],
                tmp_path,
                npm_out_dir,
                npm_cache,
                version,
                source_root,
                expected_lic,
                expected_notice,
            )

        npm_records[LAUNCHER_PKG_NAME] = _pack_launcher_package(
            tmp_path,
            npm_out_dir,
            npm_cache,
            version,
            source_root,
            expected_lic,
            expected_notice,
        )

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
    expected_npm_names = {LAUNCHER_PKG_NAME, *(spec["npm_pkg"] for spec in TARGETS.values())}
    all_targets_verified = (
        set(assets.keys()) == set(TARGETS.keys())
        and all(
            bool(rec.get("exec_header_verified")) and bool(rec.get("legal_verified"))
            for rec in assets.values()
        )
    )
    all_npm_verified = set(npm_packages.keys()) == expected_npm_names
    is_complete = all_targets_verified and all_npm_verified
    manifest = {
        "schema_version": "2.0.0",
        "version": version,
        "tag": f"v{version}",
        "source_commit": commit_sha or "unknown",
        "license": LICENSE_SPDX,
        "repository": REPO_URL,
        "targets": assets,
        "npm_packages": npm_packages,
        "status": "complete" if is_complete else "partial_local",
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


def _build_synthetic_npm_tarballs(
    out_npm_dir: pathlib.Path,
    version: str,
    binary_payloads: dict[str, bytes],
    lic_bytes: bytes,
    notice_bytes: bytes,
    *,
    source_root: pathlib.Path = ROOT,
) -> dict[str, pathlib.Path]:
    """Build deterministic [TEST-FIXTURE] npm .tgz archives with exact TarInfo modes on any OS."""
    out_npm_dir.mkdir(parents=True, exist_ok=True)
    tarballs: dict[str, pathlib.Path] = {}

    for triple, spec in TARGETS.items():
        pdir = spec["npm_dir"]
        pkg_bytes = (source_root / "packaging" / "npm" / "platform-packages" / pdir / "package.json").read_bytes()
        bin_mode = 0o755 if spec["format"] == "tar.gz" else 0o644
        tgz_path = out_npm_dir / f"prebase-cli-{pdir}-{version}.tgz"
        _write_synthetic_tar_gz(
            tgz_path,
            [
                ("package/package.json", pkg_bytes, 0o644, tarfile.REGTYPE, ""),
                (f"package/bin/{spec['bin']}", binary_payloads[triple], bin_mode, tarfile.REGTYPE, ""),
                ("package/LICENSE", lic_bytes, 0o644, tarfile.REGTYPE, ""),
                ("package/NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
            ],
        )
        tarballs[spec["npm_pkg"]] = tgz_path

    launcher_pkg = (source_root / "packaging" / "npm" / "prebase-cli" / "package.json").read_bytes()
    launcher_js = (source_root / "packaging" / "npm" / "prebase-cli" / "bin" / "prebase.js").read_bytes()
    launcher_readme = (source_root / "packaging" / "npm" / "prebase-cli" / "README.md").read_bytes()
    launcher_tgz = out_npm_dir / f"prebase-cli-{version}.tgz"
    _write_synthetic_tar_gz(
        launcher_tgz,
        [
            ("package/package.json", launcher_pkg, 0o644, tarfile.REGTYPE, ""),
            ("package/bin/prebase.js", launcher_js, 0o755, tarfile.REGTYPE, ""),
            ("package/README.md", launcher_readme, 0o644, tarfile.REGTYPE, ""),
            ("package/LICENSE", lic_bytes, 0o644, tarfile.REGTYPE, ""),
            ("package/NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
        ],
    )
    tarballs[LAUNCHER_PKG_NAME] = launcher_tgz
    return tarballs


def _rewrite_tarball_fixture(
    src_tgz: pathlib.Path,
    dst_tgz: pathlib.Path,
    *,
    replace_bytes: dict[str, bytes] | None = None,
    replace_modes: dict[str, int] | None = None,
) -> pathlib.Path:
    replace_bytes = replace_bytes or {}
    replace_modes = replace_modes or {}
    with tarfile.open(src_tgz, "r:gz") as src_tf, tarfile.open(dst_tgz, "w:gz") as dst_tf:
        for m in src_tf.getmembers():
            data = replace_bytes[m.name] if m.name in replace_bytes else src_tf.extractfile(m).read()
            ti = tarfile.TarInfo(name=m.name)
            ti.size = len(data)
            ti.mode = replace_modes.get(m.name, m.mode)
            ti.mtime = 0
            dst_tf.addfile(ti, io.BytesIO(data))
    return dst_tgz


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

        # C1 bypass guard: strict_all=True must refuse verify_exec_format=False
        expect_error(
            assets_dir,
            ValueError,
            "Strict release verification cannot bypass executable header validation",
            verify_exec_format=False,
        )
        # Non-strict collection without exec verification must never mark manifest complete
        unverified_collected, _ = verify_and_collect_assets(
            assets_dir, version, strict_all=False, verify_legal_bytes=True, verify_exec_format=False
        )
        partial_manifest = write_distribution_manifest(
            tmp_path / "partial_out",
            version,
            unverified_collected,
            {LAUNCHER_PKG_NAME: {}, "@prebase/cli-darwin-arm64": {}, "@prebase/cli-linux-x64-gnu": {}, "@prebase/cli-win32-x64": {}},
            commit_sha="0" * 40,
            manifest_name="partial-manifest.json",
        )
        assert json.loads(partial_manifest.read_text(encoding="utf-8"))["status"] == "partial_local"

        # 3. Manufacture & verify npm tarballs (full real npm pack on POSIX; host-compatible real npm pack + deterministic POSIX TarInfo fixtures on Windows)
        out_dir = tmp_path / "out"
        expected_opt_deps = {spec["npm_pkg"]: version for spec in TARGETS.values()}
        if os.name == "nt":
            try:
                manufacture_npm_packages(collected, payloads, out_dir, version, source_root=ROOT)
                raise AssertionError("Expected Windows full cross-platform manufacture_npm_packages to fail cleanly")
            except RuntimeError as exc:
                assert "POSIX host" in str(exc)

            # [REAL-NPM-PACK] Windows host-compatible real npm pack for @prebase/cli-win32-x64 and launcher metadata/content
            win_npm_dir = out_dir / "npm-win-real"
            win_npm_dir.mkdir(parents=True)
            win_cache = tmp_path / "npm-win-cache"
            win_cache.mkdir(parents=True)
            win_spec = TARGETS["x86_64-pc-windows-msvc"]
            win_rec = _pack_platform_package(
                "x86_64-pc-windows-msvc",
                win_spec,
                payloads["x86_64-pc-windows-msvc"],
                collected["x86_64-pc-windows-msvc"]["binary_sha256"],
                tmp_path / "win-stage",
                win_npm_dir,
                win_cache,
                version,
                ROOT,
                lic_bytes,
                notice_bytes,
            )
            assert win_rec["name"] == "@prebase/cli-win32-x64"
            _pack_launcher_package(
                tmp_path / "win-stage",
                win_npm_dir,
                win_cache,
                version,
                ROOT,
                lic_bytes,
                notice_bytes,
                verify_exec_modes=False,
            )
            print("[REAL-NPM-PACK] Verified Windows real `npm pack` for @prebase/cli-win32-x64 and @prebase/cli metadata/bytes")

            # [TEST-FIXTURE] Deterministic TarInfo tarballs for strict POSIX 0755 mode & 4-package manifest tests
            fixture_tarballs = _build_synthetic_npm_tarballs(
                out_dir / "npm", version, payloads, lic_bytes, notice_bytes, source_root=ROOT
            )
            npm_records: dict[str, dict[str, Any]] = {}
            for triple, spec in TARGETS.items():
                exec_paths = {f"package/bin/{spec['bin']}"} if spec["format"] == "tar.gz" else set()
                npm_records[spec["npm_pkg"]] = verify_npm_tarball(
                    fixture_tarballs[spec["npm_pkg"]],
                    expected_name=spec["npm_pkg"],
                    expected_version=version,
                    expected_files=["package.json", f"bin/{spec['bin']}", "LICENSE", "NOTICE.md"],
                    expected_exec_paths=exec_paths,
                    expected_binary_member=f"package/bin/{spec['bin']}",
                    expected_binary_sha256=collected[triple]["binary_sha256"],
                    expected_target=triple,
                    expected_os=spec["npm_os"],
                    expected_cpu=spec["npm_cpu"],
                    expected_libc=spec["npm_libc"],
                    source_root=ROOT,
                )
            npm_records[LAUNCHER_PKG_NAME] = verify_npm_tarball(
                fixture_tarballs[LAUNCHER_PKG_NAME],
                expected_name=LAUNCHER_PKG_NAME,
                expected_version=version,
                expected_files=["package.json", "bin/prebase.js", "README.md", "LICENSE", "NOTICE.md"],
                expected_exec_paths={"package/bin/prebase.js"},
                expected_opt_deps=expected_opt_deps,
                source_root=ROOT,
            )
            print("[TEST-FIXTURE] Verified all 4 deterministic TarInfo npm tarballs including POSIX 0755 execute bits")
        else:
            npm_records = manufacture_npm_packages(collected, payloads, out_dir, version, source_root=ROOT)
            print("[REAL-NPM-PACK] Verified real POSIX `npm pack` manufacturing & strict validation for all 4 packages")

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

        # Deterministic C2 negative npm tarball fixtures (run on both Windows and POSIX)
        linux_tgz = out_dir / "npm" / npm_records["@prebase/cli-linux-x64-gnu"]["tarball"]
        launcher_tgz = out_dir / "npm" / npm_records[LAUNCHER_PKG_NAME]["tarball"]
        base_launcher_pkg = json.loads((ROOT / "packaging" / "npm" / "prebase-cli" / "package.json").read_text(encoding="utf-8"))
        base_linux_pkg = json.loads(
            (ROOT / "packaging" / "npm" / "platform-packages" / "linux-x64-gnu" / "package.json").read_text(encoding="utf-8")
        )

        def assert_npm_tarball_rejected(tgz: pathlib.Path, substr: str, **verify_kwargs: Any) -> None:
            try:
                verify_npm_tarball(tgz, source_root=ROOT, **verify_kwargs)
            except ValueError as exc:
                assert substr in str(exc), f"Expected {substr!r} in {exc!r}"
                return
            raise AssertionError(f"Expected verify_npm_tarball to reject {tgz} with {substr!r}")

        linux_verify_kwargs = {
            "expected_name": "@prebase/cli-linux-x64-gnu",
            "expected_version": version,
            "expected_files": ["package.json", "bin/prebase", "LICENSE", "NOTICE.md"],
            "expected_exec_paths": {"package/bin/prebase"},
            "expected_binary_member": "package/bin/prebase",
            "expected_binary_sha256": collected["x86_64-unknown-linux-gnu"]["binary_sha256"],
            "expected_target": "x86_64-unknown-linux-gnu",
            "expected_os": ["linux"],
            "expected_cpu": ["x64"],
            "expected_libc": ["glibc"],
        }
        launcher_verify_kwargs = {
            "expected_name": LAUNCHER_PKG_NAME,
            "expected_version": version,
            "expected_files": ["package.json", "bin/prebase.js", "README.md", "LICENSE", "NOTICE.md"],
            "expected_exec_paths": {"package/bin/prebase.js"},
            "expected_opt_deps": expected_opt_deps,
        }

        # Bad native binary hash + bad ELF header + non-executable 0o644 binary + leaf bin injection
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(linux_tgz, tmp_path / "bad-bin.tgz", replace_bytes={"package/bin/prebase": _synthetic_exec_stub("x86_64-unknown-linux-gnu") + b"tampered"}),
            "binary hash mismatch",
            **linux_verify_kwargs,
        )
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(linux_tgz, tmp_path / "bad-elf.tgz", replace_bytes={"package/bin/prebase": b"not-an-elf"}),
            "Invalid ELF header",
            **{**linux_verify_kwargs, "expected_binary_sha256": None},
        )
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(linux_tgz, tmp_path / "bad-mode-linux.tgz", replace_modes={"package/bin/prebase": 0o644}),
            "Missing executable permission",
            **linux_verify_kwargs,
        )
        bad_leaf_bin = {**base_linux_pkg, "bin": {"prebase": "./bin/prebase"}}
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(
                linux_tgz,
                tmp_path / "bad-leaf-bin.tgz",
                replace_bytes={"package/package.json": json.dumps(bad_leaf_bin).encode("utf-8")},
            ),
            "must not declare bin",
            **linux_verify_kwargs,
        )

        # Bad launcher bin command, runtime dependency, postinstall hook, generic script, engines, optDeps, JS bytes, README bytes, non-exec mode
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(
                launcher_tgz,
                tmp_path / "bad-launcher-bin.tgz",
                replace_bytes={"package/package.json": json.dumps({**base_launcher_pkg, "bin": {"different-command": "./bin/prebase.js"}}).encode("utf-8")},
            ),
            "bin mapping mismatch",
            **launcher_verify_kwargs,
        )
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(
                launcher_tgz,
                tmp_path / "bad-launcher-deps.tgz",
                replace_bytes={"package/package.json": json.dumps({**base_launcher_pkg, "dependencies": {"evil": "1.0.0"}}).encode("utf-8")},
            ),
            "must not define dependencies",
            **launcher_verify_kwargs,
        )
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(
                launcher_tgz,
                tmp_path / "bad-launcher-scripts.tgz",
                replace_bytes={"package/package.json": json.dumps({**base_launcher_pkg, "scripts": {"custom": "echo hi"}}).encode("utf-8")},
            ),
            "must not define scripts/hooks",
            **launcher_verify_kwargs,
        )
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(
                launcher_tgz,
                tmp_path / "bad-launcher-engines.tgz",
                replace_bytes={"package/package.json": json.dumps({**base_launcher_pkg, "engines": {"node": ">=18.0.0"}}).encode("utf-8")},
            ),
            "engines mismatch",
            **launcher_verify_kwargs,
        )
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(
                launcher_tgz,
                tmp_path / "bad-launcher-optdeps.tgz",
                replace_bytes={
                    "package/package.json": json.dumps(
                        {**base_launcher_pkg, "optionalDependencies": {**expected_opt_deps, "@prebase/cli-linux-x64-gnu": "9.9.9"}}
                    ).encode("utf-8")
                },
            ),
            "optionalDependencies",
            **launcher_verify_kwargs,
        )
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(
                launcher_tgz,
                tmp_path / "bad-launcher-js.tgz",
                replace_bytes={"package/bin/prebase.js": b"#!/usr/bin/env node\nconsole.log('hijacked');\n"},
            ),
            "bin/prebase.js bytes mismatch",
            **launcher_verify_kwargs,
        )
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(
                launcher_tgz,
                tmp_path / "bad-launcher-readme.tgz",
                replace_bytes={"package/README.md": b"# Altered README\n"},
            ),
            "README.md bytes mismatch",
            **launcher_verify_kwargs,
        )
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(launcher_tgz, tmp_path / "bad-launcher-mode.tgz", replace_modes={"package/bin/prebase.js": 0o644}),
            "Missing executable permission",
            **launcher_verify_kwargs,
        )

        # C43: Normalized git+https repository accepted; missing/wrong/case-wrong repository & arbitrary JSON fields rejected
        norm_linux_pkg = {
            **base_linux_pkg,
            "repository": {"type": "git", "url": REPO_GIT_PLUS_URL},
        }
        norm_linux_tgz = _rewrite_tarball_fixture(
            linux_tgz,
            tmp_path / "norm-repo-linux.tgz",
            replace_bytes={"package/package.json": json.dumps(norm_linux_pkg).encode("utf-8")},
        )
        verify_npm_tarball(norm_linux_tgz, source_root=ROOT, **linux_verify_kwargs)

        no_repo_linux = {k: v for k, v in base_linux_pkg.items() if k != "repository"}
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(
                linux_tgz,
                tmp_path / "no-repo-linux.tgz",
                replace_bytes={"package/package.json": json.dumps(no_repo_linux).encode("utf-8")},
            ),
            "missing required repository metadata",
            **linux_verify_kwargs,
        )
        wrong_case_repo = {
            **base_linux_pkg,
            "repository": {"type": "git", "url": "https://github.com/qtrick/prebase-cli.git"},
        }
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(
                linux_tgz,
                tmp_path / "wrong-case-repo.tgz",
                replace_bytes={"package/package.json": json.dumps(wrong_case_repo).encode("utf-8")},
            ),
            "repository.url mismatch",
            **linux_verify_kwargs,
        )
        extra_field_pkg = {**base_launcher_pkg, "unexpectedField": True}
        assert_npm_tarball_rejected(
            _rewrite_tarball_fixture(
                launcher_tgz,
                tmp_path / "extra-field-launcher.tgz",
                replace_bytes={"package/package.json": json.dumps(extra_field_pkg).encode("utf-8")},
            ),
            "unexpected package.json fields",
            **launcher_verify_kwargs,
        )

        # C43: Version alignment, dry-run preparation, drift & tag mismatch checks
        check_res = check_version_consistency(version, expected_tag=f"v{version}", source_root=ROOT, check_cargo_metadata=True)
        assert check_res["version"] == version
        try:
            check_version_consistency(version, expected_tag="v9.9.9", source_root=ROOT, check_cargo_metadata=False)
            raise AssertionError("Expected mismatched tag to fail")
        except ValueError as exc:
            assert "does not match expected version" in str(exc)

        ver_copy = tmp_path / "ver-copy"
        ver_copy.mkdir()
        for f in ("Cargo.toml", "Cargo.lock"):
            shutil.copy2(ROOT / f, ver_copy / f)
        (ver_copy / "frontend").mkdir()
        shutil.copy2(ROOT / "frontend" / "package.json", ver_copy / "frontend" / "package.json")
        shutil.copy2(ROOT / "frontend" / "package-lock.json", ver_copy / "frontend" / "package-lock.json")
        shutil.copytree(ROOT / "packaging", ver_copy / "packaging")
        dry_res = prepare_version("0.1.1", dry_run=True, source_root=ver_copy, run_cargo_update=False)
        assert dry_res["dry_run"] is True and dry_res["target_version"] == "0.1.1"
        assert read_cargo_version(ver_copy) == version, "dry_run must not mutate Cargo.toml"
        apply_res = prepare_version("0.1.1", dry_run=False, source_root=ver_copy, run_cargo_update=False)
        assert apply_res["target_version"] == "0.1.1"
        assert read_cargo_version(ver_copy) == "0.1.1"
        # Introduce optionalDependencies drift and verify rejection
        lpkg_path = ver_copy / "packaging" / "npm" / "prebase-cli" / "package.json"
        lpkg_data = json.loads(lpkg_path.read_text(encoding="utf-8"))
        lpkg_data["optionalDependencies"]["@prebase/cli-win32-x64"] = "0.1.0"
        lpkg_path.write_text(json.dumps(lpkg_data, indent=2) + "\n", encoding="utf-8")
        try:
            validate_npm_templates("0.1.1", source_root=ver_copy, check_workspace_versions=True)
            raise AssertionError("Expected optionalDependencies drift to fail")
        except ValueError as exc:
            assert "optionalDependencies" in str(exc)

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
        expect_error(assets_dir, ValueError, "Strict checksum filename mismatch")

        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        (assets_dir / "prebase-linux-x86_64.tar.gz").unlink()
        expect_error(assets_dir, FileNotFoundError, "Missing release asset")

        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        dup_sub = assets_dir / "nested"
        dup_sub.mkdir()
        shutil.copy2(assets_dir / "prebase-linux-x86_64.tar.gz", dup_sub / "prebase-linux-x86_64.tar.gz")
        expect_error(assets_dir, ValueError, "Duplicate filename")

        # C1: Duplicate canonical .sha256 sidecar in sibling/nested dir (identical bytes) must fail in strict mode
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        dup_sha_sub = assets_dir / "sibling"
        dup_sha_sub.mkdir()
        shutil.copy2(
            assets_dir / "prebase-linux-x86_64.tar.gz.sha256",
            dup_sha_sub / "prebase-linux-x86_64.tar.gz.sha256",
        )
        expect_error(assets_dir, ValueError, "Duplicate filename")

        # C1: Path-prefixed checksum filename inside .sha256 must fail in strict mode
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        _write_sha256_sidecar(assets_dir / "prebase-linux-x86_64.tar.gz", "subdir/prebase-linux-x86_64.tar.gz")
        expect_error(assets_dir, ValueError, "Strict checksum filename mismatch")

        # C1: Canonical + alias archive present together in non-strict mode must fail ambiguity check
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        alias_tar = assets_dir / f"prebase-v{version}-linux-x86_64.tar.gz"
        shutil.copy2(assets_dir / "prebase-linux-x86_64.tar.gz", alias_tar)
        _write_sha256_sidecar(alias_tar)
        try:
            verify_and_collect_assets(assets_dir, version, strict_all=False, verify_exec_format=True)
            raise AssertionError("Expected canonical + alias ambiguity error")
        except ValueError as exc:
            assert "Ambiguous duplicate archive assets" in str(exc)

        # C1: Partial archive set produces partial_local manifest status
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        (assets_dir / "prebase-linux-x86_64.tar.gz").unlink()
        (assets_dir / "prebase-linux-x86_64.tar.gz.sha256").unlink()
        partial_assets, _ = verify_and_collect_assets(assets_dir, version, strict_all=False, verify_exec_format=True)
        assert len(partial_assets) == 2
        p_manifest = write_distribution_manifest(tmp_path / "partial_only", version, partial_assets, {})
        assert json.loads(p_manifest.read_text(encoding="utf-8"))["status"] == "partial_local"

        # C1: Removed CLI --no-verify-exec-format switch is rejected
        cli_bypass_res = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "generate_distribution.py"), "--no-verify-exec-format"],
            capture_output=True,
            text=True,
            check=False,
        )
        assert cli_bypass_res.returncode != 0
        assert "unrecognized arguments: --no-verify-exec-format" in cli_bypass_res.stderr

        # 15. Check npm launcher syntax and behavioral unit tests
        if shutil.which("node"):
            js = ROOT / "packaging" / "npm" / "prebase-cli" / "bin" / "prebase.js"
            subprocess.run(["node", "--check", str(js)], check=True)
            launcher_test = ROOT / "scripts" / "test_npm_launcher.js"
            assert launcher_test.is_file(), f"Missing launcher test script: {launcher_test}"
            subprocess.run(["node", str(launcher_test)], check=True)

        # 16. Manifest-binding, semver progression & failure-receipt negative tests
        manifest_test = ROOT / "scripts" / "test_rehearse_manifest_binding.py"
        assert manifest_test.is_file(), f"Missing manifest binding test script: {manifest_test}"
        subprocess.run([sys.executable, str(manifest_test)], check=True)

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
    parser.add_argument("--check-versions", action="store_true", help="Validate workspace Cargo/Cargo.lock/frontend/npm version alignment")
    parser.add_argument("--expected-tag", default=None, help="Expected git tag (e.g. v0.1.0) when checking versions")
    parser.add_argument("--prepare-version", default=None, help="Prepare coherent version across workspace, frontend, and npm templates")
    parser.add_argument("--dry-run", action="store_true", help="Show planned version updates without modifying files")
    parser.add_argument("--self-test", action="store_true", help="Run deterministic offline positive/negative self-tests")
    args = parser.parse_args()

    if args.self_test:
        run_self_test()
        return

    source_root = args.source_root.resolve()

    if args.prepare_version:
        res = prepare_version(args.prepare_version, dry_run=args.dry_run, source_root=source_root)
        print(json.dumps(res, indent=2))
        return

    if args.check_versions:
        res = check_version_consistency(
            args.version,
            expected_tag=args.expected_tag,
            source_root=source_root,
            check_cargo_metadata=True,
        )
        print(json.dumps(res, indent=2))
        return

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
            verify_exec_format=True,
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
