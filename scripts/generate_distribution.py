#!/usr/bin/env python3
"""
PreBase CLI — Deterministic Public Distribution Generator & Validator

Generates and validates release manifests, SHA-256 checksums, Homebrew Formula,
WinGet portable YAML manifests, and npm package manifests from Cargo.toml and
staged release archives. Never publishes or modifies remote registries.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import pathlib
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from typing import Any

ROOT = pathlib.Path(__file__).resolve().parent.parent
REPO_URL = "https://github.com/Qtrick/prebase-cli"
LICENSE_SPDX = "Apache-2.0"

TARGETS: dict[str, dict[str, Any]] = {
    "aarch64-apple-darwin": {
        "os": "darwin",
        "arch": "arm64",
        "archive": "prebase-macos-aarch64.tar.gz",
        "archive_aliases": ["prebase-v{version}-darwin-arm64.tar.gz"],
        "bin": "prebase",
        "npm_pkg": "@prebase/cli-darwin-arm64",
        "format": "tar.gz",
    },
    "x86_64-apple-darwin": {
        "os": "darwin",
        "arch": "x86_64",
        "archive": "prebase-macos-x86_64.tar.gz",
        "archive_aliases": ["prebase-v{version}-darwin-x86_64.tar.gz"],
        "bin": "prebase",
        "npm_pkg": "@prebase/cli-darwin-x64",
        "format": "tar.gz",
    },
    "x86_64-unknown-linux-gnu": {
        "os": "linux",
        "arch": "x86_64",
        "archive": "prebase-linux-x86_64.tar.gz",
        "archive_aliases": ["prebase-v{version}-linux-x86_64.tar.gz"],
        "bin": "prebase",
        "npm_pkg": "@prebase/cli-linux-x64-gnu",
        "format": "tar.gz",
    },
    "x86_64-pc-windows-msvc": {
        "os": "windows",
        "arch": "x86_64",
        "archive": "prebase-windows-x86_64.zip",
        "archive_aliases": ["prebase-v{version}-windows-x86_64.zip"],
        "bin": "prebase.exe",
        "npm_pkg": "@prebase/cli-win32-x64",
        "format": "zip",
    },
}


def read_cargo_version() -> str:
    cargo_toml = (ROOT / "Cargo.toml").read_text(encoding="utf-8")
    m = re.search(r'^version\s*=\s*"([^"]+)"', cargo_toml, flags=re.MULTILINE)
    if not m:
        raise RuntimeError("Could not find package version in root Cargo.toml")
    return m.group(1)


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


def validate_archive_members(
    archive_path: pathlib.Path,
    expected_bin: str,
    fmt: str,
) -> list[str]:
    expected = sorted([expected_bin, "LICENSE", "NOTICE.md"])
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
            if sorted(names) != expected:
                raise ValueError(f"Unexpected archive members in {archive_path}: {sorted(names)} != {expected}")
            return expected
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
            if sorted(names) != expected:
                raise ValueError(f"Unexpected zip members in {archive_path}: {sorted(names)} != {expected}")
            return expected
    raise ValueError(f"Unsupported archive format: {fmt}")


def verify_and_collect_assets(assets_dir: pathlib.Path, version: str, strict_all: bool) -> dict[str, dict[str, Any]]:
    results: dict[str, dict[str, Any]] = {}
    all_files: dict[str, pathlib.Path] = {}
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
        if p.name in expected_archive_names and p.name in all_files:
            raise ValueError(f"Duplicate archive filename {p.name} in {assets_dir}: {all_files[p.name]} and {p}")
        all_files[p.name] = p

    for triple, spec in TARGETS.items():
        candidates = [spec["archive"]] + [a.format(version=version) for a in spec["archive_aliases"]]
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

        members = validate_archive_members(found_path, spec["bin"], spec["format"])
        results[triple] = {
            "target": triple,
            "os": spec["os"],
            "arch": spec["arch"],
            "archive_name": found_path.name,
            "canonical_release_asset": spec["archive"],
            "sha256": actual_sha,
            "size_bytes": found_path.stat().st_size,
            "binary": spec["bin"],
            "npm_package": spec["npm_pkg"],
            "members": members,
            "download_url": f"{REPO_URL}/releases/download/v{version}/{spec['archive']}",
        }

    return results


def render_homebrew_formula(version: str, assets: dict[str, dict[str, Any]]) -> str:
    tag = f"v{version}"
    def sha_or_placeholder(triple: str) -> str:
        return assets.get(triple, {}).get("sha256", f"PENDING_SHA256_{triple.upper().replace('-', '_')}")

    return f'''class Prebase < Formula
  desc "Local-first codebase intelligence and interactive architecture graphs"
  homepage "{REPO_URL}"
  version "{version}"
  license "{LICENSE_SPDX}"

  on_macos do
    on_arm do
      url "{REPO_URL}/releases/download/{tag}/prebase-macos-aarch64.tar.gz"
      sha256 "{sha_or_placeholder("aarch64-apple-darwin")}"
    end
    on_intel do
      url "{REPO_URL}/releases/download/{tag}/prebase-macos-x86_64.tar.gz"
      sha256 "{sha_or_placeholder("x86_64-apple-darwin")}"
    end
  end

  on_linux do
    on_intel do
      url "{REPO_URL}/releases/download/{tag}/prebase-linux-x86_64.tar.gz"
      sha256 "{sha_or_placeholder("x86_64-unknown-linux-gnu")}"
    end
  end

  def install
    bin.install "prebase"
    pkgshare.install "LICENSE", "NOTICE.md"
  end

  test do
    assert_match version.to_s, shell_output("#{{bin}}/prebase --version")
  end
end
'''


def render_winget_manifests(version: str, assets: dict[str, dict[str, Any]]) -> dict[str, str]:
    win = assets.get("x86_64-pc-windows-msvc", {})
    sha = win.get("sha256", "PENDING_SHA256_X86_64_PC_WINDOWS_MSVC")
    url = f"{REPO_URL}/releases/download/v{version}/prebase-windows-x86_64.zip"
    return {
        "Qtrick.PreBase.yaml": (
            f"PackageIdentifier: Qtrick.PreBase\n"
            f"PackageVersion: {version}\n"
            f"DefaultLocale: en-US\n"
            f"ManifestType: version\n"
            f"ManifestVersion: 1.6.0\n"
        ),
        "Qtrick.PreBase.installer.yaml": (
            f"PackageIdentifier: Qtrick.PreBase\n"
            f"PackageVersion: {version}\n"
            f"InstallerLocale: en-US\n"
            f"InstallerType: zip\n"
            f"NestedInstallerType: portable\n"
            f"NestedInstallerFiles:\n"
            f"  - RelativeFilePath: prebase.exe\n"
            f"    PortableCommandAlias: prebase\n"
            f"Installers:\n"
            f"  - Architecture: x64\n"
            f"    InstallerUrl: {url}\n"
            f"    InstallerSha256: {sha}\n"
            f"ManifestType: installer\n"
            f"ManifestVersion: 1.6.0\n"
        ),
        "Qtrick.PreBase.locale.en-US.yaml": (
            f"PackageIdentifier: Qtrick.PreBase\n"
            f"PackageVersion: {version}\n"
            f"PackageLocale: en-US\n"
            f"Publisher: PreBase Contributors\n"
            f"PublisherUrl: {REPO_URL}\n"
            f"PackageName: PreBase CLI\n"
            f"PackageUrl: {REPO_URL}\n"
            f"License: {LICENSE_SPDX}\n"
            f"LicenseUrl: {REPO_URL}/blob/main/LICENSE\n"
            f"ShortDescription: Local-first codebase intelligence and interactive architecture graphs.\n"
            f"ManifestType: defaultLocale\n"
            f"ManifestVersion: 1.6.0\n"
        ),
    }


def write_distribution_artifacts(
    out_dir: pathlib.Path,
    version: str,
    assets: dict[str, dict[str, Any]],
    manifest_name: str = "release-manifest.json",
    update_packaging: bool = False,
) -> pathlib.Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    manifest = {
        "schema_version": "1.0.0",
        "version": version,
        "tag": f"v{version}",
        "license": LICENSE_SPDX,
        "repository": REPO_URL,
        "targets": assets,
        "status": "complete" if len(assets) == len(TARGETS) else "partial_local",
    }
    manifest_path = out_dir / manifest_name
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    pkg_root = (ROOT / "packaging") if update_packaging else (out_dir / "packaging")
    formula_path = pkg_root / "homebrew" / "Formula" / "prebase.rb"
    formula_path.parent.mkdir(parents=True, exist_ok=True)
    formula_path.write_text(render_homebrew_formula(version, assets), encoding="utf-8")

    winget_dir = pkg_root / "winget"
    winget_dir.mkdir(parents=True, exist_ok=True)
    for fname, content in render_winget_manifests(version, assets).items():
        (winget_dir / fname).write_text(content, encoding="utf-8")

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


def _build_valid_synthetic_assets(
    assets_dir: pathlib.Path,
    lic_bytes: bytes,
    notice_bytes: bytes,
) -> None:
    if assets_dir.exists():
        shutil.rmtree(assets_dir)
    assets_dir.mkdir(parents=True)
    for spec in TARGETS.values():
        arch_path = assets_dir / spec["archive"]
        if spec["format"] == "tar.gz":
            _write_synthetic_tar_gz(
                arch_path,
                [
                    (spec["bin"], b"#!/bin/sh\necho prebase 0.1.0\n", 0o755, tarfile.REGTYPE, ""),
                    ("LICENSE", lic_bytes, 0o644, tarfile.REGTYPE, ""),
                    ("NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
                ],
            )
        else:
            _write_synthetic_zip(
                arch_path,
                [
                    (spec["bin"], b"MZ\x90\x00prebase-synthetic\n", 0o100755 << 16),
                    ("LICENSE", lic_bytes, 0o100644 << 16),
                    ("NOTICE.md", notice_bytes, 0o100644 << 16),
                ],
            )
        _write_sha256_sidecar(arch_path)


def run_self_test() -> None:
    version = read_cargo_version()
    lic_bytes = (ROOT / "LICENSE").read_bytes()
    notice_bytes = (ROOT / "NOTICE.md").read_bytes()

    # P41.10: Check npm launcher & all 4 platform package manifests stay version-aligned & free of postinstall hooks
    launcher_pkg = json.loads((ROOT / "packaging" / "npm" / "prebase-cli" / "package.json").read_text(encoding="utf-8"))
    assert launcher_pkg["version"] == version, f"npm version {launcher_pkg['version']} != {version}"
    assert launcher_pkg["license"] == LICENSE_SPDX
    assert "postinstall" not in launcher_pkg.get("scripts", {}), "npm launcher must not define postinstall"
    opt_deps = launcher_pkg.get("optionalDependencies", {})
    assert len(opt_deps) == 4
    platform_dirs = ("darwin-arm64", "darwin-x64", "linux-x64-gnu", "win32-x64")
    for pdir in platform_dirs:
        pjson = json.loads((ROOT / "packaging" / "npm" / "platform-packages" / pdir / "package.json").read_text(encoding="utf-8"))
        assert pjson["version"] == version, f"{pdir} version {pjson['version']} != {version}"
        assert pjson["license"] == LICENSE_SPDX
        assert "postinstall" not in pjson.get("scripts", {}), f"{pdir} must not define postinstall"
        assert opt_deps.get(pjson["name"]) == version, f"optionalDependencies mismatch for {pjson['name']}"

    def expect_error(assets_dir: pathlib.Path, exc_type: type[Exception], msg_substr: str) -> None:
        try:
            verify_and_collect_assets(assets_dir, version, strict_all=True)
        except exc_type as exc:
            assert msg_substr in str(exc), f"Expected {msg_substr!r} in {exc!r}"
            return
        raise AssertionError(f"Expected {exc_type.__name__} containing {msg_substr!r}")

    with tempfile.TemporaryDirectory(prefix="prebase-dist-selftest-") as tmp:
        tmp_path = pathlib.Path(tmp)
        assets_dir = tmp_path / "assets"

        # P41.1: Build deterministic synthetic valid archives for all 4 targets
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        for triple, spec in TARGETS.items():
            if spec["format"] == "tar.gz":
                with tarfile.open(assets_dir / spec["archive"], "r:gz") as tf:
                    bin_info = tf.getmember(spec["bin"])
                    assert bin_info.isreg() and (bin_info.mode & stat.S_IXUSR), f"Missing +x metadata on {triple}"
        collected = verify_and_collect_assets(assets_dir, version, strict_all=True)
        assert len(collected) == 4
        formula = render_homebrew_formula(version, collected)
        assert "PENDING_SHA256" not in formula
        assert 'assert_match version.to_s, shell_output("#{bin}/prebase --version")' in formula
        winget = render_winget_manifests(version, collected)
        assert "PENDING_SHA256" not in winget["Qtrick.PreBase.installer.yaml"]

        # P41.2: Unix binary mode 0o644 with valid SHA-256 -> rejected specifically for missing execute bit
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        bad_mode_tar = assets_dir / "prebase-macos-aarch64.tar.gz"
        _write_synthetic_tar_gz(
            bad_mode_tar,
            [
                ("prebase", b"#!/bin/sh\necho prebase\n", 0o644, tarfile.REGTYPE, ""),
                ("LICENSE", lic_bytes, 0o644, tarfile.REGTYPE, ""),
                ("NOTICE.md", notice_bytes, 0o644, tarfile.REGTYPE, ""),
            ],
        )
        _write_sha256_sidecar(bad_mode_tar)
        expect_error(assets_dir, ValueError, "Executable bit missing")

        # P41.3: Tampered archive after hash generation -> SHA-256 mismatch
        _build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
        tar_path = assets_dir / "prebase-linux-x86_64.tar.gz"
        tar_path.write_bytes(tar_path.read_bytes() + b"\x00")
        expect_error(assets_dir, ValueError, "SHA-256 mismatch")

        # P41.4: Valid hash + extra member (tar & zip) -> rejected for unexpected member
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

        # P41.5: Missing LICENSE, NOTICE.md, or binary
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

        # P41.6: Duplicate member name / normalized duplicate / directory entry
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
        expect_error(assets_dir, ValueError, "Unexpected archive members")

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

        # P41.7: TAR symlink & hardlink, ZIP symlink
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

        # P41.8: Traversal, absolute path, backslash, drive prefix, NUL byte in TAR and ZIP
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

        # Simulated Windows os.sep check on raw backslash ZIP (independent of host OS)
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

        # P41.9: Malformed/absent/mismatched SHA sidecar, missing target, duplicate archive filename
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

        # P41.10 continued: Check npm launcher syntax & node check if node present
        if shutil.which("node"):
            js = ROOT / "packaging" / "npm" / "prebase-cli" / "bin" / "prebase.js"
            subprocess.run(["node", "--check", str(js)], check=True)

    print("[PASS] Distribution packaging generator & tamper/allowlist validation verified")


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate & validate PreBase distribution manifests")
    parser.add_argument("--assets-dir", type=pathlib.Path, default=None, help="Directory holding staged archives and .sha256 files")
    parser.add_argument("--out-dir", type=pathlib.Path, default=ROOT / "dist", help="Directory to write manifest JSON")
    parser.add_argument("--manifest-name", default="release-manifest.json", help="Output manifest filename")
    parser.add_argument("--version", default=None, help="Override version (defaults to Cargo.toml)")
    parser.add_argument("--strict-all", action="store_true", help="Require all 4 target assets to be present and verified")
    parser.add_argument("--update-packaging", action="store_true", help="Update checked-in packaging/ templates (automatically enabled by --strict-all)")
    parser.add_argument("--self-test", action="store_true", help="Run deterministic offline positive/negative self-tests")
    args = parser.parse_args()

    if args.self_test:
        run_self_test()
        return

    version = args.version or read_cargo_version()
    if version.startswith("v"):
        version = version[1:]

    assets: dict[str, dict[str, Any]] = {}
    if args.assets_dir:
        assets = verify_and_collect_assets(args.assets_dir, version, strict_all=args.strict_all)

    manifest_path = write_distribution_artifacts(
        args.out_dir,
        version,
        assets,
        manifest_name=args.manifest_name,
        update_packaging=bool(args.strict_all or args.update_packaging),
    )
    print(f"[PASS] Wrote {manifest_path} ({len(assets)} verified target asset(s))")


if __name__ == "__main__":
    main()
