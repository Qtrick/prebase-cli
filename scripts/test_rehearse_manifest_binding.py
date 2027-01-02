#!/usr/bin/env python3
"""
Negative & Positive Regression Tests for Authoritative Manifest Binding and Upgrade Versioning (C3 / D3 / D4).
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import shutil
import sys
import tarfile
import tempfile
import unittest.mock
import urllib.error
import urllib.request
from typing import Any

ROOT_DIR = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "scripts"))
import generate_distribution as gd  # noqa: E402
import rehearse_npm_distribution as rnd  # noqa: E402


def _create_valid_bundle(tmp_path: pathlib.Path, *, version: str, commit_sha: str) -> tuple[pathlib.Path, pathlib.Path]:
    lic_bytes = (ROOT_DIR / "LICENSE").read_bytes()
    notice_bytes = (ROOT_DIR / "NOTICE.md").read_bytes()
    assets_dir = tmp_path / "assets"
    gd._build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
    collected, payloads = gd.verify_and_collect_assets(
        assets_dir, version, strict_all=True, verify_legal_bytes=True, verify_exec_format=True
    )
    out_dir = tmp_path / "dist-bundle"
    tarball_paths = gd._build_synthetic_npm_tarballs(
        out_dir / "npm", version, payloads, lic_bytes, notice_bytes, source_root=ROOT_DIR
    )
    npm_records: dict[str, dict[str, Any]] = {}
    for triple, spec in gd.TARGETS.items():
        exec_paths = {f"package/bin/{spec['bin']}"} if spec["format"] == "tar.gz" else set()
        npm_records[spec["npm_pkg"]] = gd.verify_npm_tarball(
            tarball_paths[spec["npm_pkg"]],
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
            source_root=ROOT_DIR,
        )
    npm_records[gd.LAUNCHER_PKG_NAME] = gd.verify_npm_tarball(
        tarball_paths[gd.LAUNCHER_PKG_NAME],
        expected_name=gd.LAUNCHER_PKG_NAME,
        expected_version=version,
        expected_files=["package.json", "bin/prebase.js", "README.md", "LICENSE", "NOTICE.md"],
        expected_exec_paths={"package/bin/prebase.js"},
        expected_opt_deps={spec["npm_pkg"]: version for spec in gd.TARGETS.values()},
        source_root=ROOT_DIR,
    )
    manifest_path = gd.write_distribution_manifest(out_dir, version, collected, npm_records, commit_sha=commit_sha)
    return out_dir / "npm", manifest_path


def run_tests() -> None:
    version = gd.read_cargo_version(ROOT_DIR)
    commit_sha = "a" * 40

    # 1. derive_next_patch_version positive & negative cases
    assert rnd.derive_next_patch_version("0.1.0") == "0.1.1"
    assert rnd.derive_next_patch_version("0.1.2") == "0.1.3"
    assert rnd.derive_next_patch_version("2.10.99") == "2.10.100"
    for bad_ver in ("0.1.0-alpha.1", "0.1", "v0.1.0", "0.1.0+build", "invalid"):
        try:
            rnd.derive_next_patch_version(bad_ver)
            raise AssertionError(f"Expected ValueError for invalid semver {bad_ver!r}")
        except ValueError:
            pass

    def expect_manifest_err(
        tarballs_dir: pathlib.Path,
        manifest_path: pathlib.Path,
        substr: str,
        *,
        expected_sha: str | None = commit_sha,
    ) -> None:
        try:
            rnd.validate_tarballs_set(
                tarballs_dir=tarballs_dir,
                expected_version=version,
                manifest_path=manifest_path,
                expected_sha=expected_sha,
                source_root=ROOT_DIR,
            )
        except (ValueError, FileNotFoundError) as exc:
            assert substr in str(exc), f"Expected {substr!r} in {exc!r}"
            return
        raise AssertionError(f"Expected failure containing {substr!r}")

    with tempfile.TemporaryDirectory(prefix="prebase-manifest-test-") as tmp:
        tmp_path = pathlib.Path(tmp)
        tarballs_dir, manifest_path = _create_valid_bundle(tmp_path, version=version, commit_sha=commit_sha)
        orig_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

        # Positive validation succeeds and computes exact manifest sha256
        mdata, v_tars, msha = rnd.validate_tarballs_set(
            tarballs_dir=tarballs_dir,
            expected_version=version,
            manifest_path=manifest_path,
            expected_sha=commit_sha,
            source_root=ROOT_DIR,
        )
        assert mdata is not None and msha == hashlib.sha256(manifest_path.read_bytes()).hexdigest()
        assert len(v_tars) == 4

        # C3: --expected-sha without --manifest rejected
        try:
            rnd.validate_tarballs_set(
                tarballs_dir=tarballs_dir,
                expected_version=version,
                manifest_path=None,
                expected_sha=commit_sha,
                source_root=ROOT_DIR,
            )
            raise AssertionError("Expected --expected-sha without --manifest to fail")
        except ValueError as exc:
            assert "--expected-sha requires --manifest" in str(exc)

        # C3: Wrong commit SHA rejected
        expect_manifest_err(tarballs_dir, manifest_path, "source_commit", expected_sha="b" * 40)

        # C3: Partial manifest rejected
        bad_manifest = tmp_path / "partial.json"
        bad_manifest.write_text(json.dumps({**orig_manifest, "status": "partial_local"}), encoding="utf-8")
        expect_manifest_err(tarballs_dir, bad_manifest, "status must be 'complete'")

        # C3: Unverified exec_header_verified rejected
        unverified_manifest = tmp_path / "unverified.json"
        um = json.loads(json.dumps(orig_manifest))
        um["targets"]["x86_64-unknown-linux-gnu"]["exec_header_verified"] = False
        unverified_manifest.write_text(json.dumps(um), encoding="utf-8")
        expect_manifest_err(tarballs_dir, unverified_manifest, "lacks verified exec header")

        # C3: Cross-record binary_sha256 mismatch rejected
        cross_manifest = tmp_path / "cross.json"
        cm = json.loads(json.dumps(orig_manifest))
        cm["npm_packages"]["@prebase/cli-linux-x64-gnu"]["binary_sha256"] = "0" * 64
        cross_manifest.write_text(json.dumps(cm), encoding="utf-8")
        expect_manifest_err(tarballs_dir, cross_manifest, "Cross-record binary SHA mismatch")

        # C3: Tampered non-host tarball (e.g. windows tarball on macOS host) rejected against manifest!
        win_tgz = tarballs_dir / orig_manifest["npm_packages"]["@prebase/cli-win32-x64"]["tarball"]
        win_bak = tmp_path / "win.tgz.bak"
        shutil.copy2(win_tgz, win_bak)
        gd._rewrite_tarball_fixture(
            win_bak,
            win_tgz,
            replace_bytes={"package/bin/prebase.exe": gd._synthetic_exec_stub("x86_64-pc-windows-msvc") + b"\x90"},
        )
        expect_manifest_err(tarballs_dir, manifest_path, "binary hash mismatch")
        shutil.copy2(win_bak, win_tgz)

        # C3: Extra unexpected file in tarballs dir rejected
        extra_file = tarballs_dir / "unexpected.tgz"
        extra_file.write_bytes(b"evil")
        expect_manifest_err(tarballs_dir, manifest_path, "Expected 4 npm tarballs")
        extra_file.unlink()

        # C3: Non-.tgz artifact in tarballs dir rejected
        junk_file = tarballs_dir / "notes.txt"
        junk_file.write_text("junk\n", encoding="utf-8")
        expect_manifest_err(tarballs_dir, manifest_path, "Unexpected non-.tgz artifacts")
        junk_file.unlink()

        # C3: Wrong manifest version rejected
        bad_ver_manifest = tmp_path / "wrong-version.json"
        bad_ver_manifest.write_text(json.dumps({**orig_manifest, "version": "9.9.9"}), encoding="utf-8")
        expect_manifest_err(tarballs_dir, bad_ver_manifest, "version '9.9.9' != expected")

        # C3: Tampered launcher tarball digest rejected against manifest
        cli_tgz = tarballs_dir / orig_manifest["npm_packages"]["@prebase/cli"]["tarball"]
        cli_bak = tmp_path / "cli.tgz.bak"
        shutil.copy2(cli_tgz, cli_bak)
        gd._rewrite_tarball_fixture(
            cli_bak,
            cli_tgz,
            replace_bytes={"package/README.md": b"# Altered README\n"},
        )
        expect_manifest_err(tarballs_dir, manifest_path, "README.md bytes mismatch")
        shutil.copy2(cli_bak, cli_tgz)

        # C3: Duplicate package names inside unmanifested directory rejected
        dup_unmanifested = tmp_path / "dup-unmanifested"
        dup_unmanifested.mkdir()
        for idx in range(4):
            shutil.copy2(cli_tgz, dup_unmanifested / f"copy-{idx}-{cli_tgz.name}")
        try:
            rnd.validate_tarballs_set(
                tarballs_dir=dup_unmanifested,
                expected_version=version,
                manifest_path=None,
                expected_sha=None,
                source_root=ROOT_DIR,
            )
            raise AssertionError("Expected duplicate package name in unmanifested tarballs dir to fail")
        except ValueError as exc:
            assert "Duplicate package '@prebase/cli'" in str(exc)

        # C3: Wrong --expected-lane rejected against host platform
        other_lane = "linux-x64" if rnd.host_platform_spec()["triple"] != "x86_64-unknown-linux-gnu" else "macos-arm64"
        try:
            rnd.run_rehearsal(
                tarballs_dir=tarballs_dir,
                expected_version=version,
                manifest_path=manifest_path,
                expected_sha=commit_sha,
                expected_lane=other_lane,
            )
            raise AssertionError("Expected mismatched --expected-lane to fail")
        except RuntimeError as exc:
            assert "!= expected lane target" in str(exc)

        # D4: Physical duplicate @prebase/* detection (not masked by dict overwrite)
        dup_mod = tmp_path / "dup_modules"
        pkg1 = dup_mod / "@prebase" / "cli"
        pkg2 = dup_mod / "nested" / "node_modules" / "@prebase" / "cli"
        plat = dup_mod / "@prebase" / "cli-linux-x64-gnu" / "bin"
        pkg1.mkdir(parents=True)
        pkg2.mkdir(parents=True)
        plat.mkdir(parents=True)
        (pkg1 / "package.json").write_text(json.dumps({"name": "@prebase/cli", "version": version}), encoding="utf-8")
        (pkg2 / "package.json").write_text(json.dumps({"name": "@prebase/cli", "version": version}), encoding="utf-8")
        (dup_mod / "@prebase" / "cli-linux-x64-gnu" / "package.json").write_text(
            json.dumps({"name": "@prebase/cli-linux-x64-gnu", "version": version}), encoding="utf-8"
        )
        (plat / "prebase").write_bytes(b"bin")
        fake_bin_dir = tmp_path / "bin"
        fake_bin_dir.mkdir()
        fake_shim = fake_bin_dir / "prebase"
        fake_shim.write_text("#!/bin/sh\n", encoding="utf-8")
        try:
            rnd.assert_exact_installed_inventory(
                prefix_dir=tmp_path,
                modules_root=dup_mod,
                npm_bin_dir=fake_bin_dir,
                resolved_shim=str(fake_shim),
                host_spec={"triple": "x86_64-unknown-linux-gnu", "npm_pkg": "@prebase/cli-linux-x64-gnu", "bin": "prebase"},
                expected_version=version,
                expected_bin_sha256=hashlib.sha256(b"bin").hexdigest(),
            )
            raise AssertionError("Expected duplicate physical @prebase/cli detection to fail")
        except AssertionError as exc:
            assert "Duplicate physical @prebase/* installations" in str(exc)

        # Sanitized receipt emission on failure (C3/E2)
        receipt_out = tmp_path / "fail-receipt.json"
        try:
            rnd.run_rehearsal(
                tarballs_dir=tarballs_dir,
                expected_version=version,
                manifest_path=bad_manifest,
                expected_sha=commit_sha,
                summary_json=receipt_out,
            )
            raise AssertionError("Expected run_rehearsal to fail on partial manifest")
        except ValueError:
            pass
        assert receipt_out.is_file(), "Failure receipt must still be written"
        fail_rec = json.loads(receipt_out.read_text(encoding="utf-8"))
        assert fail_rec["passed"] is False
        assert fail_rec["phase"] == "validate_manifest"
        assert fail_rec["error"] is not None

        # Additional validate_tarballs_set negative edge cases
        for field_name, bad_val, err_substr in (
            ("schema_version", "1.0.0", "Unsupported release manifest schema_version"),
            ("tag", "v9.9.9", "Release manifest tag"),
            ("license", "MIT", "Release manifest license"),
            ("source_commit", "unknown", "missing valid source_commit"),
        ):
            m_bad = tmp_path / f"bad-{field_name}.json"
            m_bad.write_text(json.dumps({**orig_manifest, field_name: bad_val}), encoding="utf-8")
            expect_manifest_err(tarballs_dir, m_bad, err_substr)

        m_missing_target = json.loads(json.dumps(orig_manifest))
        del m_missing_target["targets"]["x86_64-pc-windows-msvc"]
        m_mt_path = tmp_path / "missing-target.json"
        m_mt_path.write_text(json.dumps(m_missing_target), encoding="utf-8")
        expect_manifest_err(tarballs_dir, m_mt_path, "targets incomplete")

        m_bad_legal = json.loads(json.dumps(orig_manifest))
        m_bad_legal["targets"]["aarch64-apple-darwin"]["legal_verified"] = False
        m_bl_path = tmp_path / "bad-legal.json"
        m_bl_path.write_text(json.dumps(m_bad_legal), encoding="utf-8")
        expect_manifest_err(tarballs_dir, m_bl_path, "lacks verified exec header/legal flag")

        m_bad_size = json.loads(json.dumps(orig_manifest))
        m_bad_size["npm_packages"]["@prebase/cli"]["size_bytes"] = 999999
        m_bs_path = tmp_path / "bad-size.json"
        m_bs_path.write_text(json.dumps(m_bad_size), encoding="utf-8")
        expect_manifest_err(tarballs_dir, m_bs_path, "Manifest mismatch for @prebase/cli size_bytes")

        # Symlink inside tarballs_dir rejected (POSIX)
        if os.name != "nt":
            sym_dir = tmp_path / "sym-tars"
            shutil.copytree(tarballs_dir, sym_dir)
            first_tgz = next(sym_dir.glob("*.tgz"))
            target_copy = tmp_path / "sym-target.tgz"
            shutil.move(first_tgz, target_copy)
            os.symlink(target_copy, first_tgz)
            expect_manifest_err(sym_dir, manifest_path, "Forbidden symlink in tarballs directory")

        # Non-existent tarballs_dir / manifest_path
        expect_manifest_err(tmp_path / "missing-tarballs-dir", manifest_path, "Tarballs directory not found")
        expect_manifest_err(tarballs_dir, tmp_path / "missing-manifest.json", "Release manifest not found")

        # Unexpected package inside unmanifested tarballs dir
        bad_pkg_dir = tmp_path / "bad-pkg-dir"
        shutil.copytree(tarballs_dir, bad_pkg_dir)
        win_tgz_copy = bad_pkg_dir / orig_manifest["npm_packages"]["@prebase/cli-win32-x64"]["tarball"]
        win_tgz_bak = tmp_path / "win-unman.bak"
        shutil.copy2(win_tgz_copy, win_tgz_bak)
        gd._rewrite_tarball_fixture(
            win_tgz_bak,
            win_tgz_copy,
            replace_bytes={
                "package/package.json": json.dumps({"name": "@prebase/unknown-pkg", "version": version}).encode("utf-8")
            },
        )
        try:
            rnd.validate_tarballs_set(
                tarballs_dir=bad_pkg_dir,
                expected_version=version,
                manifest_path=None,
                expected_sha=None,
                source_root=ROOT_DIR,
            )
            raise AssertionError("Expected unexpected package name in unmanifested dir to fail")
        except ValueError as exc:
            assert "Unexpected package name" in str(exc)

        # build_clean_env non-loopback rejection & inherited env/PATH sanitization
        env_tmp = tmp_path / "clean-env-test"
        for sub in ("home", "prefix", "cache", "hooks"):
            (env_tmp / sub).mkdir(parents=True)
        for bad_reg in ("https://registry.npmjs.org", "http://0.0.0.0:4873", "http://evil.example:4873"):
            try:
                rnd.build_clean_env(
                    home_dir=env_tmp / "home",
                    prefix_dir=env_tmp / "prefix",
                    cache_dir=env_tmp / "cache",
                    user_npmrc_path=env_tmp / "user.npmrc",
                    global_npmrc_path=env_tmp / "global.npmrc",
                    registry_url=bad_reg,
                    empty_git_hooks_dir=env_tmp / "hooks",
                )
                raise AssertionError(f"Expected non-loopback rejection for {bad_reg}")
            except ValueError as exc:
                assert "Refusing non-loopback test registry URL" in str(exc)

        with unittest.mock.patch.dict(
            os.environ,
            {
                "npm_config_registry": "https://registry.npmjs.org/",
                "GIT_DIR": "/tmp/leak-git",
                "NODE_PATH": "/tmp/leak-node",
                "NODE_OPTIONS": "--inspect",
                "PREBASE_BIN": "/tmp/leak-bin",
                "PATH": os.pathsep.join([
                    str(pathlib.Path.home() / ".local" / "bin"),
                    str(ROOT_DIR / "target" / "release"),
                    os.environ.get("PATH", ""),
                ]),
            },
            clear=False,
        ):
            c_env, c_bin_dir = rnd.build_clean_env(
                home_dir=env_tmp / "home",
                prefix_dir=env_tmp / "prefix",
                cache_dir=env_tmp / "cache",
                user_npmrc_path=env_tmp / "user.npmrc",
                global_npmrc_path=env_tmp / "global.npmrc",
                registry_url="http://127.0.0.1:4873",
                empty_git_hooks_dir=env_tmp / "hooks",
            )
        assert c_env["NPM_CONFIG_REGISTRY"] == "http://127.0.0.1:4873"
        assert "GIT_DIR" not in c_env and "NODE_PATH" not in c_env and "NODE_OPTIONS" not in c_env and "PREBASE_BIN" not in c_env
        assert str(ROOT_DIR / "target" / "release") not in c_env["PATH"].split(os.pathsep)
        assert str(c_bin_dir) == c_env["PATH"].split(os.pathsep)[0]

        # assert_exact_installed_inventory & assert_uninstalled_cleanly negative edge cases
        inv_root = tmp_path / "inv-check"
        inv_mods = inv_root / "lib" / "node_modules"
        inv_bin = inv_root / "bin"
        inv_cli = inv_mods / "@prebase" / "cli"
        inv_plat = inv_mods / "@prebase" / "cli-linux-x64-gnu"
        (inv_cli).mkdir(parents=True)
        (inv_plat / "bin").mkdir(parents=True)
        inv_bin.mkdir(parents=True)
        (inv_cli / "package.json").write_text(json.dumps({"name": "@prebase/cli", "version": version}), encoding="utf-8")
        (inv_plat / "package.json").write_text(json.dumps({"name": "@prebase/cli-linux-x64-gnu", "version": version}), encoding="utf-8")
        (inv_plat / "bin" / "prebase").write_bytes(b"good-bin")
        inv_shim = inv_bin / "prebase"
        inv_shim.write_text("#!/bin/sh\n", encoding="utf-8")
        good_bin_sha = hashlib.sha256(b"good-bin").hexdigest()
        inv_host_spec = {"triple": "x86_64-unknown-linux-gnu", "npm_pkg": "@prebase/cli-linux-x64-gnu", "bin": "prebase"}

        # Wrong binary hash
        try:
            rnd.assert_exact_installed_inventory(
                prefix_dir=inv_root,
                modules_root=inv_mods,
                npm_bin_dir=inv_bin,
                resolved_shim=str(inv_shim),
                host_spec=inv_host_spec,
                expected_version=version,
                expected_bin_sha256="0" * 64,
            )
            raise AssertionError("Expected binary SHA-256 mismatch failure")
        except AssertionError as exc:
            assert "Installed binary SHA-256 mismatch" in str(exc)

        # Extra unexpected @prebase/* package
        inv_extra = inv_mods / "@prebase" / "cli-darwin-arm64"
        inv_extra.mkdir(parents=True)
        (inv_extra / "package.json").write_text(json.dumps({"name": "@prebase/cli-darwin-arm64", "version": version}), encoding="utf-8")
        try:
            rnd.assert_exact_installed_inventory(
                prefix_dir=inv_root,
                modules_root=inv_mods,
                npm_bin_dir=inv_bin,
                resolved_shim=str(inv_shim),
                host_spec=inv_host_spec,
                expected_version=version,
                expected_bin_sha256=good_bin_sha,
            )
            raise AssertionError("Expected extra @prebase package rejection")
        except AssertionError as exc:
            assert "Expected only" in str(exc)
        shutil.rmtree(inv_extra)

        # assert_uninstalled_cleanly rejects leftover shim & leftover package
        try:
            rnd.assert_uninstalled_cleanly(env={"PATH": ""}, npm_bin_dir=inv_bin, modules_root=inv_mods)
            raise AssertionError("Expected leftover shim rejection")
        except AssertionError as exc:
            assert "Leftover shim" in str(exc)
        inv_shim.unlink()
        try:
            rnd.assert_uninstalled_cleanly(env={"PATH": ""}, npm_bin_dir=inv_bin, modules_root=inv_mods)
            raise AssertionError("Expected leftover @prebase/* package rejection")
        except AssertionError as exc:
            assert "Leftover @prebase/* packages" in str(exc)

        # EphemeralLoopbackNpmRegistry serves 200 for seeded & 404 (no uplinks) for unknown packages
        reg = rnd.EphemeralLoopbackNpmRegistry()
        seeded = reg.seed_tarballs([tarballs_dir / rec["tarball"] for rec in v_tars.values()], set_latest=True)
        assert "@prebase/cli" in seeded
        reg.set_dist_tag("@prebase/cli", "candidate", version)
        reg_url = reg.start()
        try:
            with urllib.request.urlopen(f"{reg_url}/@prebase/cli", timeout=5) as resp:
                pack = json.loads(resp.read().decode("utf-8"))
                assert pack["dist-tags"]["latest"] == version
                assert pack["dist-tags"]["candidate"] == version
            try:
                urllib.request.urlopen(f"{reg_url}/left-pad", timeout=5)
                raise AssertionError("Expected 404 for unseeded package in loopback registry")
            except urllib.error.HTTPError as err:
                assert err.code == 404
        finally:
            reg.stop()

        # redact_sensitive_text redacts sandbox prefix & bootstrap token
        redacted = rnd.redact_sensitive_text(
            f"error at {tmp_path}/secret http://127.0.0.1:8080/?bootstrap=supersecret123&view=3d",
            extra_prefixes=[tmp_path],
        )
        assert str(tmp_path) not in redacted and "supersecret123" not in redacted

        # Unknown --expected-lane rejected
        try:
            rnd.run_rehearsal(
                tarballs_dir=tarballs_dir,
                expected_version=version,
                manifest_path=manifest_path,
                expected_sha=commit_sha,
                expected_lane="freebsd-riscv64",
            )
            raise AssertionError("Expected unknown --expected-lane to fail")
        except ValueError as exc:
            assert "Unknown --expected-lane value" in str(exc)

    print("[PASS] Authoritative manifest binding, version progression, and failure-receipt tests verified")


if __name__ == "__main__":
    run_tests()
