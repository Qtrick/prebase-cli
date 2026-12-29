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
    m = re.match(r"^([0-9a-fA-F]{64})\s+\*?(.+)$", content)
    if not m:
        raise ValueError(f"Malformed sha256 file: {sha_path}")
    return m.group(1).lower(), m.group(2).strip()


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
                if clean.startswith("/") or ".." in pathlib.PurePosixPath(clean).parts:
                    raise ValueError(f"Unsafe archive member path in {archive_path}: {m.name}")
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
                # External attr symlink bit 0o120000
                if ((info.external_attr >> 16) & 0o170000) == 0o120000:
                    raise ValueError(f"Forbidden symlink member in {archive_path}: {info.filename}")
                clean = info.filename
                if clean.startswith("/") or ".." in pathlib.PurePosixPath(clean).parts:
                    raise ValueError(f"Unsafe zip member path in {archive_path}: {info.filename}")
                names.append(clean)
            if sorted(names) != expected:
                raise ValueError(f"Unexpected zip members in {archive_path}: {sorted(names)} != {expected}")
            return expected
    raise ValueError(f"Unsupported archive format: {fmt}")


def verify_and_collect_assets(assets_dir: pathlib.Path, version: str, strict_all: bool) -> dict[str, dict[str, Any]]:
    results: dict[str, dict[str, Any]] = {}
    all_files = {p.name: p for p in assets_dir.rglob("*") if p.is_file()}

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


def run_self_test() -> None:
    version = read_cargo_version()
    lic_bytes = (ROOT / "LICENSE").read_bytes()
    notice_bytes = (ROOT / "NOTICE.md").read_bytes()

    # Check npm launcher & all 4 platform package manifests stay version-aligned & free of postinstall hooks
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

    with tempfile.TemporaryDirectory(prefix="prebase-dist-selftest-") as tmp:
        tmp_path = pathlib.Path(tmp)
        assets_dir = tmp_path / "assets"
        assets_dir.mkdir()
        stage = tmp_path / "stage"
        stage.mkdir()

        # Build synthetic valid archives for all 4 targets
        for triple, spec in TARGETS.items():
            sub = stage / triple
            sub.mkdir()
            bpath = sub / spec["bin"]
            bpath.write_bytes(b"#!/bin/sh\necho prebase 0.1.0\n")
            if spec["format"] == "tar.gz":
                os.chmod(bpath, 0o755)
            (sub / "LICENSE").write_bytes(lic_bytes)
            (sub / "NOTICE.md").write_bytes(notice_bytes)

            arch_path = assets_dir / spec["archive"]
            if spec["format"] == "tar.gz":
                with tarfile.open(arch_path, "w:gz") as tf:
                    for item in (spec["bin"], "LICENSE", "NOTICE.md"):
                        tf.add(sub / item, arcname=item)
            else:
                with zipfile.ZipFile(arch_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                    for item in (spec["bin"], "LICENSE", "NOTICE.md"):
                        zf.write(sub / item, arcname=item)
            sha = compute_sha256(arch_path)
            (assets_dir / f"{spec['archive']}.sha256").write_text(f"{sha}  {spec['archive']}\n", encoding="utf-8")

        collected = verify_and_collect_assets(assets_dir, version, strict_all=True)
        assert len(collected) == 4
        formula = render_homebrew_formula(version, collected)
        assert "PENDING_SHA256" not in formula
        assert 'assert_match version.to_s, shell_output("#{bin}/prebase --version")' in formula
        winget = render_winget_manifests(version, collected)
        assert "PENDING_SHA256" not in winget["Qtrick.PreBase.installer.yaml"]

        # Negative test 1: tampered archive must fail checksum check
        tar_path = assets_dir / "prebase-linux-x86_64.tar.gz"
        tar_path.write_bytes(tar_path.read_bytes() + b"\x00")
        try:
            verify_and_collect_assets(assets_dir, version, strict_all=True)
            raise AssertionError("Tampered archive unexpectedly passed verification")
        except ValueError as exc:
            assert "SHA-256 mismatch" in str(exc)

        # Negative test 2: unexpected archive member must fail allowlist check
        bad_dir = tmp_path / "bad"
        bad_dir.mkdir()
        (bad_dir / "prebase").write_bytes(b"bin")
        os.chmod(bad_dir / "prebase", 0o755)
        (bad_dir / "LICENSE").write_bytes(lic_bytes)
        (bad_dir / "NOTICE.md").write_bytes(notice_bytes)
        (bad_dir / "evil.txt").write_bytes(b"bad")
        bad_tar = assets_dir / "prebase-linux-x86_64.tar.gz"
        with tarfile.open(bad_tar, "w:gz") as tf:
            for item in ("prebase", "LICENSE", "NOTICE.md", "evil.txt"):
                tf.add(bad_dir / item, arcname=item)
        (assets_dir / "prebase-linux-x86_64.tar.gz.sha256").write_text(
            f"{compute_sha256(bad_tar)}  prebase-linux-x86_64.tar.gz\n", encoding="utf-8"
        )
        try:
            verify_and_collect_assets(assets_dir, version, strict_all=True)
            raise AssertionError("Archive with unexpected member unexpectedly passed")
        except ValueError as exc:
            assert "Unexpected archive members" in str(exc)

        # Check npm launcher syntax & node check if node present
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
