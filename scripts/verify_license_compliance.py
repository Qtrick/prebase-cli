#!/usr/bin/env python3
"""
PreBase — Offline Apache License 2.0 & Packaging Compliance Verification

Verifies:
1. Root LICENSE matches the canonical Apache License Version 2.0 plain-text
   template from https://www.apache.org/licenses/LICENSE-2.0.txt (including the
   complete Appendix) with exact SHA-256 digest and LF line endings.
2. No competing root MIT or legacy dual-license files exist (LICENSE-MIT, LICENSE-APACHE).
3. Cargo workspace and all 6 workspace crates report `license == "Apache-2.0"`
   via `cargo metadata --no-deps --format-version 1`.
4. frontend/package.json and frontend/package-lock.json root package declare
   `"license": "Apache-2.0"`, without altering third-party dependency licenses.
5. NOTICE.md declares `Copyright 2026 PreBase` and Apache-2.0 while preserving
   third-party attributions, and README.md points to LICENSE (Apache-2.0).
6. Release packaging scripts/workflows package LICENSE + NOTICE.md alongside the
   platform binary with strict member allowlists and checksums; if a release binary
   is present, exercises archive staging and byte-for-byte extraction checks.
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import stat
import subprocess
import sys
import tarfile
import tempfile
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent

# Verified offline digest from official https://www.apache.org/licenses/LICENSE-2.0.txt
CANONICAL_APACHE_2_0_URL = "https://www.apache.org/licenses/LICENSE-2.0.txt"
CANONICAL_APACHE_2_0_SHA256 = "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"

EXPECTED_CARGO_PACKAGES = {
    "prebase-assets",
    "prebase-cli",
    "prebase-core",
    "prebase-git",
    "prebase-parser",
    "prebase-server",
}


def verify_root_license() -> bytes:
    license_path = ROOT / "LICENSE"
    assert license_path.is_file(), f"Missing root LICENSE file at {license_path}"
    raw = license_path.read_bytes()
    assert b"\r\n" not in raw, "Root LICENSE must preserve canonical LF line endings (no CRLF)"
    digest = hashlib.sha256(raw).hexdigest()
    assert digest == CANONICAL_APACHE_2_0_SHA256, (
        f"Root LICENSE SHA-256 mismatch: got {digest}, expected {CANONICAL_APACHE_2_0_SHA256} "
        f"(canonical {CANONICAL_APACHE_2_0_URL})"
    )
    text = raw.decode("utf-8")
    assert "Apache License" in text and "Version 2.0, January 2004" in text
    assert "END OF TERMS AND CONDITIONS" in text
    assert "APPENDIX: How to apply the Apache License to your work." in text
    assert "Copyright [yyyy] [name of copyright owner]" in text

    for legacy in ("LICENSE-MIT", "LICENSE-APACHE"):
        assert not (ROOT / legacy).exists(), f"Legacy root license file must be removed: {legacy}"

    gitattrs = ROOT / ".gitattributes"
    assert gitattrs.is_file(), "Missing .gitattributes to preserve canonical LF on LICENSE"
    assert "LICENSE text eol=lf" in gitattrs.read_text(encoding="utf-8")
    return raw


def verify_cargo_metadata() -> None:
    res = subprocess.run(
        ["cargo", "metadata", "--no-deps", "--format-version", "1"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    )
    meta = json.loads(res.stdout)
    pkgs = {p["name"]: p for p in meta.get("packages", [])}
    missing = EXPECTED_CARGO_PACKAGES - set(pkgs.keys())
    assert not missing, f"Missing workspace Cargo packages: {sorted(missing)}"
    for name in sorted(EXPECTED_CARGO_PACKAGES):
        lic = pkgs[name].get("license")
        assert lic == "Apache-2.0", f"Crate {name} license expected 'Apache-2.0', got {lic!r}"


def verify_frontend_metadata() -> None:
    pkg = json.loads((ROOT / "frontend" / "package.json").read_text(encoding="utf-8"))
    assert pkg.get("license") == "Apache-2.0", f"frontend/package.json license={pkg.get('license')!r}"

    lock = json.loads((ROOT / "frontend" / "package-lock.json").read_text(encoding="utf-8"))
    root_pkg = lock.get("packages", {}).get("", {})
    assert root_pkg.get("license") == "Apache-2.0", (
        f"frontend/package-lock.json root license={root_pkg.get('license')!r}"
    )

    npm_manifests = [
        ROOT / "packaging" / "npm" / "prebase-cli" / "package.json",
        ROOT / "packaging" / "npm" / "platform-packages" / "darwin-arm64" / "package.json",
        ROOT / "packaging" / "npm" / "platform-packages" / "linux-x64-gnu" / "package.json",
        ROOT / "packaging" / "npm" / "platform-packages" / "win32-x64" / "package.json",
    ]
    for manifest_path in npm_manifests:
        assert manifest_path.is_file(), f"Missing npm package manifest: {manifest_path}"
        m = json.loads(manifest_path.read_text(encoding="utf-8"))
        assert m.get("license") == "Apache-2.0", f"{manifest_path} license={m.get('license')!r}"


def verify_docs_and_notices() -> bytes:
    notice_path = ROOT / "NOTICE.md"
    assert notice_path.is_file(), "Missing NOTICE.md"
    notice_bytes = notice_path.read_bytes()
    notice_text = notice_bytes.decode("utf-8")
    assert "Copyright 2026 PreBase" in notice_text, "NOTICE.md must include 'Copyright 2026 PreBase'"
    assert "Apache License, Version 2.0" in notice_text
    assert "licensed under either the MIT License or Apache License 2.0" not in notice_text
    # Preserve key upstream attributions
    for dep in (
        "Tree-sitter",
        "Axum & Tower",
        "Tokio",
        "React & React-DOM",
        "Lucide Icons",
        "Rust-Embed",
        "Notify",
        "Ring",
        "OpenSSL Toolkit",
    ):
        assert dep in notice_text, f"NOTICE.md missing preserved upstream attribution: {dep}"

    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    assert "LICENSE-MIT" not in readme, "README.md must not link to LICENSE-MIT"
    assert "LICENSE-APACHE" not in readme, "README.md must not link to LICENSE-APACHE"
    assert "MIT OR Apache-2.0" not in readme, "README.md must not declare MIT OR Apache-2.0"
    assert "Apache-2.0" in readme and "(LICENSE)" in readme

    mvp_report = (ROOT / "docs" / "implementation" / "MVP_FINAL_REPORT.md").read_text(encoding="utf-8")
    assert "superseded by the Apache-2.0-only migration" in mvp_report
    return notice_bytes


def verify_packaging_configs_and_archive(license_bytes: bytes, notice_bytes: bytes) -> None:
    package_sh = (ROOT / "scripts" / "package.sh").read_text(encoding="utf-8")
    assert "LICENSE" in package_sh and "NOTICE.md" in package_sh
    release_yml = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
    assert "LICENSE" in release_yml and "NOTICE.md" in release_yml

    bin_name = "prebase.exe" if sys.platform == "win32" else "prebase"
    release_bin = ROOT / "target" / "release" / bin_name
    if not release_bin.is_file():
        print(f"[INFO] Release binary not found at {release_bin}; skipping live archive packing check.")
        return

    with tempfile.TemporaryDirectory(prefix="prebase-license-pkg-") as tmp:
        tmp_path = pathlib.Path(tmp)
        stage = tmp_path / "stage"
        stage.mkdir()
        staged_bin = stage / bin_name
        staged_bin.write_bytes(release_bin.read_bytes())
        if sys.platform != "win32":
            os.chmod(staged_bin, 0o755)
        (stage / "LICENSE").write_bytes(license_bytes)
        (stage / "NOTICE.md").write_bytes(notice_bytes)

        if sys.platform == "win32":
            archive = tmp_path / "prebase-test.zip"
            with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                for name in (bin_name, "LICENSE", "NOTICE.md"):
                    zf.write(stage / name, arcname=name)
            with zipfile.ZipFile(archive, "r") as zf:
                names = sorted(zf.namelist())
                assert names == sorted([bin_name, "LICENSE", "NOTICE.md"]), f"Unexpected zip members: {names}"
                assert zf.read("LICENSE") == license_bytes
                assert zf.read("NOTICE.md") == notice_bytes
        else:
            archive = tmp_path / "prebase-test.tar.gz"
            with tarfile.open(archive, "w:gz") as tf:
                for name in (bin_name, "LICENSE", "NOTICE.md"):
                    tf.add(stage / name, arcname=name)
            extract = tmp_path / "extract"
            extract.mkdir()
            with tarfile.open(archive, "r:gz") as tf:
                members = tf.getmembers()
                names = sorted(m.name for m in members)
                assert names == sorted([bin_name, "LICENSE", "NOTICE.md"]), f"Unexpected tar members: {names}"
                for m in members:
                    assert not m.issym() and not m.islnk(), f"Symlink/hardlink forbidden in archive: {m.name}"
                    assert not m.name.startswith("/") and ".." not in m.name
                if hasattr(tarfile, "data_filter"):
                    tf.extractall(extract, filter="data")
                else:
                    tf.extractall(extract)
            assert (extract / "LICENSE").read_bytes() == license_bytes
            assert (extract / "NOTICE.md").read_bytes() == notice_bytes
            mode = os.stat(extract / bin_name).st_mode
            assert bool(mode & stat.S_IXUSR), "Extracted binary must remain executable"
            ver = subprocess.run([str(extract / bin_name), "--version"], capture_output=True, text=True, check=True)
            assert "prebase" in ver.stdout.lower()


def main() -> None:
    lic_bytes = verify_root_license()
    verify_cargo_metadata()
    verify_frontend_metadata()
    notice_bytes = verify_docs_and_notices()
    verify_packaging_configs_and_archive(lic_bytes, notice_bytes)
    print(f"[PASS] Apache-2.0 compliance verified (LICENSE sha256={CANONICAL_APACHE_2_0_SHA256})")


if __name__ == "__main__":
    main()
