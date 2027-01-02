#!/usr/bin/env python3
"""
PreBase CLI — Authoritative Release Gate & Draft Release Artifact Verifier

Validates:
1. Release Readiness Aggregate Gate (`--verify-gate`):
   - Exact downloaded artifact directory layout (rejects extra or missing artifacts).
   - Authoritative `release-manifest.json` completeness, exact SHA/version/tag/license/repository,
     and byte-for-byte re-verification of all 4 `.tgz` tarballs in `release-distribution-manifests/npm/`.
   - Exact 3 clean-machine npm install receipts (`linux-x64`, `macos-arm64`, `windows-x64`) bound to
     `manifest_sha256`, `source_commit`, `expected_version`, `target_triple`, `installed_binary_sha256`,
     authoritative package hashes/sizes/SRI integrity, finite positive `elapsed_seconds`, required
     booleans (`smoke_verified`, `browser_check`, `omit_optional`, `induced_missing_dep`,
     `ignore_scripts_reinstall`, `state_retention`, `uninstall_verified`), non-empty PNG screenshots,
     and real compiled A->B->A upgrade proof on both `linux-x64` and `windows-x64`.
2. Draft GitHub Release Staging (`--stage-draft`):
   - Stages strictly the 11 manifest-validated files (3 native archives, 3 `.sha256` sidecars,
     `release-manifest.json`, and 4 npm `.tgz` tarballs) with zero extra or duplicate files.
3. Self-Test (`--self-test`):
   - Mutates missing receipt, false status, wrong SHA/version/target/manifest/binary, reused receipt,
     wrong upgrade, incomplete manifest, missing screenshot, NaN elapsed, and extra artifacts.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import pathlib
import re
import shutil
import struct
import sys
import tempfile
import zlib
from typing import Any

ROOT_DIR = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "scripts"))
import generate_distribution as gd  # noqa: E402
import rehearse_npm_distribution as rnd  # noqa: E402

EXPECTED_LANES: dict[str, tuple[str, bool]] = {
    "linux-x64": ("x86_64-unknown-linux-gnu", True),
    "macos-arm64": ("aarch64-apple-darwin", False),
    "windows-x64": ("x86_64-pc-windows-msvc", True),
}

REQUIRED_SCREENSHOTS = (
    "installed_npm_analysis_1280.png",
    "installed_npm_history_1280.png",
    "installed_npm_network_1280.png",
)

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def _require_bool_true(obj: dict[str, Any], key: str, context: str) -> None:
    val = obj.get(key)
    if val is not True:
        raise ValueError(f"{context}: expected {key} === True, got {val!r}")


def _require_finite_positive_number(obj: dict[str, Any], key: str, context: str) -> float:
    val = obj.get(key)
    if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(float(val)):
        raise ValueError(f"{context}: expected finite number for {key}, got {val!r}")
    fval = float(val)
    if fval <= 0.0 or fval > 3600.0:
        raise ValueError(f"{context}: out-of-bounds {key}={fval}")
    return fval


def _require_nonempty_str(obj: dict[str, Any], key: str, context: str) -> str:
    val = obj.get(key)
    if not isinstance(val, str) or not val.strip():
        raise ValueError(f"{context}: expected non-empty string for {key}, got {val!r}")
    return val


def _require_exact_int_zero(obj: dict[str, Any], key: str, context: str) -> int:
    val = obj.get(key)
    if isinstance(val, bool) or not isinstance(val, int) or val != 0:
        raise ValueError(f"{context}: expected integer 0 for {key}, got {val!r}")
    return val


def _require_hex_digest(val: Any, length: int, label: str) -> str:
    if not isinstance(val, str) or not re.fullmatch(rf"[0-9a-f]{{{length}}}", val):
        raise ValueError(f"{label}: expected lowercase {length}-hex digest, got {val!r}")
    return val


def _validate_png_ihdr(png_bytes: bytes, path: pathlib.Path) -> None:
    if len(png_bytes) < 33 or not png_bytes.startswith(PNG_MAGIC):
        raise ValueError(f"Invalid or empty PNG screenshot in {path}")
    chunk_len = struct.unpack(">I", png_bytes[8:12])[0]
    chunk_type = png_bytes[12:16]
    if chunk_len != 13 or chunk_type != b"IHDR":
        raise ValueError(f"Invalid PNG IHDR chunk in {path}")
    ihdr_data = png_bytes[16:29]
    stored_crc = struct.unpack(">I", png_bytes[29:33])[0]
    computed_crc = zlib.crc32(chunk_type + ihdr_data) & 0xFFFFFFFF
    if stored_crc != computed_crc:
        raise ValueError(f"Corrupt PNG IHDR CRC in {path}")
    width, height = struct.unpack(">II", ihdr_data[:8])
    if width < 100 or height < 100 or width > 10000 or height > 10000:
        raise ValueError(f"Invalid PNG dimensions ({width}x{height}) in {path}")


def stage_lane_rehearsal_proof(
    *,
    receipt_json: pathlib.Path,
    screenshot_dir: pathlib.Path,
    out_dir: pathlib.Path,
    lane: str,
) -> dict[str, Any]:
    """Stage exactly one flat directory holding the lane receipt JSON and 3 validated PNGs."""
    if lane not in EXPECTED_LANES:
        raise ValueError(f"Unknown rehearsal lane: {lane!r}")
    if out_dir.exists() or out_dir.is_symlink():
        raise ValueError(f"Refusing to overwrite existing lane proof directory: {out_dir}")
    receipt_name = f"npm-rehearsal-{lane}.json"
    if not receipt_json.is_file() or receipt_json.is_symlink():
        raise FileNotFoundError(f"Missing rehearsal receipt JSON: {receipt_json}")
    if not screenshot_dir.is_dir() or screenshot_dir.is_symlink():
        raise FileNotFoundError(f"Missing rehearsal screenshot directory: {screenshot_dir}")

    receipt_raw = receipt_json.read_bytes()
    rec = gd.load_strict_json(receipt_raw, str(receipt_json))
    if not isinstance(rec, dict) or rec.get("passed") is not True:
        raise ValueError(f"{lane}: refusing to stage non-passing rehearsal receipt")

    actual_shots = sorted(screenshot_dir.iterdir(), key=lambda p: p.name)
    for ent in actual_shots:
        if ent.is_symlink() or not ent.is_file():
            raise ValueError(f"{lane}: forbidden non-file or symlink in screenshot dir: {ent.name}")
    if {p.name for p in actual_shots} != set(REQUIRED_SCREENSHOTS):
        raise ValueError(
            f"{lane}: unexpected screenshots in {screenshot_dir}: "
            f"{sorted(p.name for p in actual_shots)} != {sorted(REQUIRED_SCREENSHOTS)}"
        )

    out_dir.mkdir(parents=True)
    files_meta: dict[str, dict[str, Any]] = {}
    shutil.copy2(receipt_json, out_dir / receipt_name)
    files_meta[receipt_name] = {
        "size_bytes": len(receipt_raw),
        "sha256": hashlib.sha256(receipt_raw).hexdigest(),
    }
    for png_name in REQUIRED_SCREENSHOTS:
        src = screenshot_dir / png_name
        png_bytes = src.read_bytes()
        _validate_png_ihdr(png_bytes, src)
        dst = out_dir / png_name
        shutil.copy2(src, dst)
        files_meta[png_name] = {
            "size_bytes": len(png_bytes),
            "sha256": hashlib.sha256(png_bytes).hexdigest(),
        }
    return {"lane": lane, "out_dir": str(out_dir), "files": files_meta}


def verify_release_gate_bundle(
    audit_root: pathlib.Path,
    *,
    expected_sha: str,
    expected_version: str,
    allow_release_assets: bool = False,
    expected_run_id: int | None = None,
    expected_run_attempt: int | None = None,
    expected_event: str | None = None,
    source_root: pathlib.Path = ROOT_DIR,
) -> dict[str, Any]:
    _require_hex_digest(expected_sha, 40, "expected_sha")
    if not audit_root.is_dir():
        raise FileNotFoundError(f"Gate audit root not found: {audit_root}")

    expected_dirs = {
        "release-distribution-manifests",
        *(f"npm-rehearsal-{lane}" for lane in EXPECTED_LANES),
    }
    if allow_release_assets and (audit_root / "release-assets").is_dir():
        expected_dirs.add("release-assets")

    actual_entries = sorted(p for p in audit_root.iterdir())
    for ent in actual_entries:
        if ent.is_symlink() or not ent.is_dir():
            raise ValueError(f"Unexpected non-directory entry in gate audit root: {ent.name}")
    actual_dir_names = {p.name for p in actual_entries}
    if actual_dir_names != expected_dirs:
        raise ValueError(
            f"Unexpected gate audit artifact layout: got {sorted(actual_dir_names)} != {sorted(expected_dirs)}"
        )

    manifest_dir = audit_root / "release-distribution-manifests"
    manifest_dir_entries = sorted(p for p in manifest_dir.iterdir())
    expected_manifest_entries = {"npm", "release-manifest.json"}
    if {p.name for p in manifest_dir_entries} != expected_manifest_entries:
        raise ValueError(
            f"Unexpected files in release-distribution-manifests: {sorted(p.name for p in manifest_dir_entries)}"
        )

    manifest_path = manifest_dir / "release-manifest.json"
    tarballs_dir = manifest_dir / "npm"
    manifest, verified_tarballs, manifest_sha256 = rnd.validate_tarballs_set(
        tarballs_dir=tarballs_dir,
        expected_version=expected_version,
        manifest_path=manifest_path,
        expected_sha=expected_sha,
        source_root=source_root,
    )
    assert manifest is not None and manifest_sha256 is not None

    expected_upgrade_version = rnd.derive_next_patch_version(expected_version)
    seen_receipt_digests: set[str] = set()
    lane_summaries: dict[str, dict[str, Any]] = {}

    for lane, (expected_triple, expect_upgrade) in EXPECTED_LANES.items():
        lane_dir = audit_root / f"npm-rehearsal-{lane}"
        receipt_name = f"npm-rehearsal-{lane}.json"
        expected_lane_files = {receipt_name, *REQUIRED_SCREENSHOTS}
        actual_lane_entries = sorted(p for p in lane_dir.iterdir())
        for ent in actual_lane_entries:
            if ent.is_symlink() or not ent.is_file():
                raise ValueError(f"Forbidden symlink or non-file in {lane_dir}: {ent.name}")
        actual_lane_names = {p.name for p in actual_lane_entries}
        if actual_lane_names != expected_lane_files:
            raise ValueError(
                f"Unexpected artifact inventory in {lane_dir.name}: "
                f"got {sorted(actual_lane_names)} != {sorted(expected_lane_files)}"
            )

        for png_name in REQUIRED_SCREENSHOTS:
            png_path = lane_dir / png_name
            _validate_png_ihdr(png_path.read_bytes(), png_path)

        receipt_path = lane_dir / receipt_name
        receipt_raw = receipt_path.read_bytes()
        receipt_digest = hashlib.sha256(receipt_raw).hexdigest()
        if receipt_digest in seen_receipt_digests:
            raise ValueError(f"Reused identical receipt detected across lanes ({lane})")
        seen_receipt_digests.add(receipt_digest)

        rec = gd.load_strict_json(receipt_raw, str(receipt_path))
        if not isinstance(rec, dict):
            raise ValueError(f"{lane}: receipt JSON must be an object")

        _require_bool_true(rec, "passed", lane)
        if rec.get("phase") != "complete":
            raise ValueError(f"{lane}: phase must be 'complete', got {rec.get('phase')!r}")
        if rec.get("rehearsal_mode") != "release_manifest":
            raise ValueError(f"{lane}: rehearsal_mode must be 'release_manifest', got {rec.get('rehearsal_mode')!r}")
        src_sha = _require_hex_digest(rec.get("source_commit"), 40, f"{lane}.source_commit")
        exp_sha = _require_hex_digest(rec.get("expected_sha"), 40, f"{lane}.expected_sha")
        if src_sha != expected_sha or exp_sha != expected_sha:
            raise ValueError(f"{lane}: commit SHA mismatch: {src_sha!r} / {exp_sha!r}")
        if rec.get("expected_version") != expected_version:
            raise ValueError(f"{lane}: expected_version {rec.get('expected_version')!r} != {expected_version!r}")
        _require_hex_digest(rec.get("manifest_sha256"), 64, f"{lane}.manifest_sha256")
        if rec.get("manifest_sha256") != manifest_sha256:
            raise ValueError(f"{lane}: manifest_sha256 {rec.get('manifest_sha256')!r} != {manifest_sha256!r}")
        if rec.get("target_triple") != expected_triple:
            raise ValueError(f"{lane}: target_triple {rec.get('target_triple')!r} != {expected_triple!r}")
        if rec.get("error") is not None:
            raise ValueError(f"{lane}: expected error === None, got {rec.get('error')!r}")

        if expected_run_id is not None or expected_run_attempt is not None or expected_event is not None:
            rb = rec.get("run_binding")
            if not isinstance(rb, dict):
                raise ValueError(f"{lane}: missing run_binding object")
            if expected_run_id is not None and (isinstance(rb.get("run_id"), bool) or rb.get("run_id") != expected_run_id):
                raise ValueError(f"{lane}: run_binding.run_id {rb.get('run_id')!r} != {expected_run_id!r}")
            if expected_run_attempt is not None and (
                isinstance(rb.get("run_attempt"), bool) or rb.get("run_attempt") != expected_run_attempt
            ):
                raise ValueError(f"{lane}: run_binding.run_attempt {rb.get('run_attempt')!r} != {expected_run_attempt!r}")
            if expected_event is not None and rb.get("event") != expected_event:
                raise ValueError(f"{lane}: run_binding.event {rb.get('event')!r} != {expected_event!r}")

        elapsed = _require_finite_positive_number(rec, "elapsed_seconds", lane)

        expected_bin_sha = _require_hex_digest(
            manifest["targets"][expected_triple]["binary_sha256"], 64, f"{lane}.manifest_binary_sha256"
        )
        installed_bin_sha = _require_hex_digest(
            rec.get("installed_binary_sha256"), 64, f"{lane}.installed_binary_sha256"
        )
        if installed_bin_sha != expected_bin_sha:
            raise ValueError(
                f"{lane}: installed_binary_sha256 {installed_bin_sha!r} != {expected_bin_sha!r}"
            )

        auth_pkgs = rec.get("authoritative_npm_packages")
        if not isinstance(auth_pkgs, dict) or set(auth_pkgs.keys()) != set(verified_tarballs.keys()):
            raise ValueError(f"{lane}: authoritative_npm_packages incomplete: {auth_pkgs!r}")
        for pkg_name, vrec in verified_tarballs.items():
            prec = auth_pkgs[pkg_name]
            for field in ("tarball", "size_bytes", "sha256", "integrity"):
                if prec.get(field) != vrec.get(field):
                    raise ValueError(
                        f"{lane}: package {pkg_name} {field} mismatch: {prec.get(field)!r} != {vrec.get(field)!r}"
                    )

        _require_bool_true(rec, "smoke_verified", lane)
        _require_bool_true(rec, "uninstall_verified", lane)

        bc = rec.get("browser_check")
        if not isinstance(bc, dict):
            raise ValueError(f"{lane}: missing browser_check object")
        _require_bool_true(bc, "passed", f"{lane}.browser_check")
        _require_exact_int_zero(bc, "page_errors", f"{lane}.browser_check")
        _require_exact_int_zero(bc, "console_errors", f"{lane}.browser_check")
        net_files = bc.get("network_files")
        if isinstance(net_files, bool) or not isinstance(net_files, int) or net_files < 2:
            raise ValueError(f"{lane}: browser_check.network_files invalid: {net_files!r}")
        _require_hex_digest(bc.get("inspected_commit_sha"), 40, f"{lane}.browser_check.inspected_commit_sha")
        if bc.get("analysis_cov_total") != "2 discovered":
            raise ValueError(f"{lane}: unexpected analysis_cov_total: {bc.get('analysis_cov_total')!r}")

        for req_section in ("omit_optional", "induced_missing_dep", "ignore_scripts_reinstall", "state_retention"):
            sec = rec.get(req_section)
            if not isinstance(sec, dict):
                raise ValueError(f"{lane}: missing section {req_section}")
            _require_bool_true(sec, "passed", f"{lane}.{req_section}")

        if rec["ignore_scripts_reinstall"].get("binary_sha256") != expected_bin_sha:
            raise ValueError(f"{lane}: ignore_scripts_reinstall binary_sha256 mismatch")

        if expect_upgrade:
            up = rec.get("upgrade_rehearsal")
            if not isinstance(up, dict):
                raise ValueError(f"{lane}: missing upgrade_rehearsal proof")
            if up.get("from_version") != expected_version or up.get("to_version") != expected_upgrade_version:
                raise ValueError(f"{lane}: upgrade versions mismatch: {up}")
            _require_bool_true(up, "pin_rollback_verified", f"{lane}.upgrade_rehearsal")
            _require_bool_true(up, "stop_before_replace_verified", f"{lane}.upgrade_rehearsal")
            _require_bool_true(up, "old_process_exited_before_b_start", f"{lane}.upgrade_rehearsal")
            _require_bool_true(up, "replacement_verified", f"{lane}.upgrade_rehearsal")
            v2_sha = _require_hex_digest(
                up.get("v2_binary_sha256"), 64, f"{lane}.upgrade_rehearsal.v2_binary_sha256"
            )
            if v2_sha == expected_bin_sha:
                raise ValueError(f"{lane}: upgrade v2_binary_sha256 must differ from v1 binary_sha256")
            pinned_sha = _require_hex_digest(
                up.get("pinned_v1_binary_sha256"), 64, f"{lane}.upgrade_rehearsal.pinned_v1_binary_sha256"
            )
            if pinned_sha != expected_bin_sha:
                raise ValueError(f"{lane}: pinned_v1_binary_sha256 mismatch")
            if lane == "linux-x64":
                _require_bool_true(up, "live_mismatch_refused", f"{lane}.upgrade_rehearsal")
                if up.get("old_process_exited_before_replace") is not False:
                    raise ValueError(f"{lane}: old_process_exited_before_replace must be False on Unix live-mismatch lane")
            if lane == "windows-x64":
                _require_bool_true(up, "old_process_exited_before_replace", f"{lane}.upgrade_rehearsal")
                _require_bool_true(up, "windows_exe_unlock_verified", f"{lane}.upgrade_rehearsal")

        lane_summaries[lane] = {
            "target_triple": expected_triple,
            "elapsed_seconds": elapsed,
            "installed_binary_sha256": expected_bin_sha,
            "receipt_sha256": receipt_digest,
        }

    return {
        "passed": True,
        "version": expected_version,
        "source_commit": expected_sha,
        "manifest_sha256": manifest_sha256,
        "lanes": lane_summaries,
    }


def stage_draft_release_files(
    *,
    assets_dir: pathlib.Path,
    manifests_dir: pathlib.Path,
    staging_dir: pathlib.Path,
    expected_version: str,
    expected_sha: str,
    source_root: pathlib.Path = ROOT_DIR,
) -> dict[str, Any]:
    """Validate and stage strictly the 11 canonical draft release assets from verified tag artifacts."""
    manifest_path = manifests_dir / "release-manifest.json"
    tarballs_dir = manifests_dir / "npm"
    manifest, verified_tarballs, manifest_sha256 = rnd.validate_tarballs_set(
        tarballs_dir=tarballs_dir,
        expected_version=expected_version,
        manifest_path=manifest_path,
        expected_sha=expected_sha,
        source_root=source_root,
    )
    assert manifest is not None and manifest_sha256 is not None

    collected_assets, _ = gd.verify_and_collect_assets(
        assets_dir,
        expected_version,
        strict_all=True,
        source_root=source_root,
        verify_legal_bytes=True,
        verify_exec_format=True,
    )
    for triple, asset_rec in collected_assets.items():
        manifest_target = manifest["targets"][triple]
        for field in ("archive_name", "sha256", "size_bytes", "binary_sha256"):
            if asset_rec[field] != manifest_target[field]:
                raise ValueError(
                    f"Archive {triple} {field} mismatch against manifest: {asset_rec[field]} != {manifest_target[field]}"
                )

    if staging_dir.is_symlink() or (staging_dir.exists() and (not staging_dir.is_dir() or any(staging_dir.iterdir()))):
        raise ValueError(f"Refusing to overwrite non-empty or symlinked staging directory: {staging_dir}")
    staging_dir.mkdir(parents=True, exist_ok=True)

    staged_files: dict[str, dict[str, Any]] = {}

    def _copy_exact(src: pathlib.Path) -> None:
        dst = staging_dir / src.name
        if dst.exists():
            raise ValueError(f"Duplicate staged draft release filename: {src.name}")
        shutil.copy2(src, dst)
        raw = dst.read_bytes()
        staged_files[dst.name] = {
            "size_bytes": len(raw),
            "sha256": hashlib.sha256(raw).hexdigest(),
        }

    # 3 native archives + 3 .sha256 sidecars
    archive_paths = {p.name: p for p in assets_dir.rglob("*") if p.is_file()}
    for triple, spec in gd.TARGETS.items():
        arch_name = spec["archive"]
        _copy_exact(archive_paths[arch_name])
        _copy_exact(archive_paths[f"{arch_name}.sha256"])

    # 1 release-manifest.json
    _copy_exact(manifest_path)

    # 4 npm tarballs
    for vrec in verified_tarballs.values():
        _copy_exact(tarballs_dir / vrec["tarball"])

    if len(staged_files) != 11:
        raise ValueError(f"Expected exactly 11 staged draft release files, got {len(staged_files)}")

    return {
        "version": expected_version,
        "source_commit": expected_sha,
        "manifest_sha256": manifest_sha256,
        "staged_files": staged_files,
    }


def _make_valid_png_bytes(width: int = 1280, height: int = 800) -> bytes:
    ihdr_data = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    ihdr_crc = zlib.crc32(b"IHDR" + ihdr_data) & 0xFFFFFFFF
    ihdr = struct.pack(">I", 13) + b"IHDR" + ihdr_data + struct.pack(">I", ihdr_crc)
    idat = struct.pack(">I", 0) + b"IDAT" + struct.pack(">I", zlib.crc32(b"IDAT") & 0xFFFFFFFF)
    iend = struct.pack(">I", 0) + b"IEND" + struct.pack(">I", zlib.crc32(b"IEND") & 0xFFFFFFFF)
    return PNG_MAGIC + ihdr + idat + iend


def _make_valid_gate_fixture(tmp_path: pathlib.Path) -> tuple[pathlib.Path, str, str]:
    version = gd.read_cargo_version(ROOT_DIR)
    sha = "a" * 40
    lic_bytes = (ROOT_DIR / "LICENSE").read_bytes()
    notice_bytes = (ROOT_DIR / "NOTICE.md").read_bytes()

    assets_dir = tmp_path / "release-assets"
    gd._build_valid_synthetic_assets(assets_dir, lic_bytes, notice_bytes)
    collected, payloads = gd.verify_and_collect_assets(
        assets_dir, version, strict_all=True, verify_legal_bytes=True, verify_exec_format=True
    )

    audit_root = tmp_path / "gate-audit"
    manifest_dir = audit_root / "release-distribution-manifests"
    tarballs = gd._build_synthetic_npm_tarballs(
        manifest_dir / "npm", version, payloads, lic_bytes, notice_bytes, source_root=ROOT_DIR
    )
    npm_records: dict[str, dict[str, Any]] = {}
    for triple, spec in gd.TARGETS.items():
        exec_paths = {f"package/bin/{spec['bin']}"} if spec["format"] == "tar.gz" else set()
        npm_records[spec["npm_pkg"]] = gd.verify_npm_tarball(
            tarballs[spec["npm_pkg"]],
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
        tarballs[gd.LAUNCHER_PKG_NAME],
        expected_name=gd.LAUNCHER_PKG_NAME,
        expected_version=version,
        expected_files=["package.json", "bin/prebase.js", "README.md", "LICENSE", "NOTICE.md"],
        expected_exec_paths={"package/bin/prebase.js"},
        expected_opt_deps={spec["npm_pkg"]: version for spec in gd.TARGETS.values()},
        source_root=ROOT_DIR,
    )
    manifest_path = gd.write_distribution_manifest(manifest_dir, version, collected, npm_records, commit_sha=sha)
    manifest_sha = hashlib.sha256(manifest_path.read_bytes()).hexdigest()

    auth_pkgs = {
        name: {
            "tarball": rec["tarball"],
            "size_bytes": rec["size_bytes"],
            "sha256": rec["sha256"],
            "integrity": rec["integrity"],
            **({"binary_sha256": rec["binary_sha256"]} if "binary_sha256" in rec else {}),
        }
        for name, rec in npm_records.items()
    }

    for idx, (lane, (triple, expect_upgrade)) in enumerate(EXPECTED_LANES.items()):
        lane_dir = audit_root / f"npm-rehearsal-{lane}"
        lane_dir.mkdir(parents=True)
        for png_name in REQUIRED_SCREENSHOTS:
            (lane_dir / png_name).write_bytes(_make_valid_png_bytes())
        bin_sha = collected[triple]["binary_sha256"]
        rec: dict[str, Any] = {
            "passed": True,
            "phase": "complete",
            "rehearsal_mode": "release_manifest",
            "manifest_path": "release-manifest.json",
            "manifest_sha256": manifest_sha,
            "source_commit": sha,
            "expected_sha": sha,
            "target_triple": triple,
            "expected_version": version,
            "run_binding": {"run_id": 1003, "run_attempt": 1, "event": "push"},
            "elapsed_seconds": 12.5 + idx,
            "authoritative_npm_packages": auth_pkgs,
            "installed_binary_sha256": bin_sha,
            "smoke_verified": True,
            "uninstall_verified": True,
            "browser_check": {
                "passed": True,
                "page_errors": 0,
                "console_errors": 0,
                "network_files": 2,
                "inspected_commit_sha": sha,
                "analysis_cov_total": "2 discovered",
            },
            "omit_optional": {"passed": True},
            "induced_missing_dep": {"passed": True},
            "ignore_scripts_reinstall": {"passed": True, "binary_sha256": bin_sha},
            "state_retention": {"passed": True},
            "upgrade_rehearsal": (
                {
                    "from_version": version,
                    "to_version": rnd.derive_next_patch_version(version),
                    "v2_binary_sha256": f"{idx:064x}".replace("0", "f"),
                    "pin_rollback_verified": True,
                    "pinned_v1_binary_sha256": bin_sha,
                    "old_process_exited_before_replace": lane == "windows-x64",
                    "old_process_exited_before_b_start": True,
                    "replacement_verified": True,
                    "stop_before_replace_verified": True,
                    "live_mismatch_refused": lane == "linux-x64",
                    "windows_exe_unlock_verified": lane == "windows-x64",
                }
                if expect_upgrade
                else None
            ),
            "error": None,
        }
        (lane_dir / f"npm-rehearsal-{lane}.json").write_text(json.dumps(rec, indent=2) + "\n", encoding="utf-8")

    return tmp_path, sha, version


def run_self_test() -> None:
    def expect_gate_fail(audit_root: pathlib.Path, sha: str, version: str, substr: str) -> None:
        try:
            verify_release_gate_bundle(audit_root, expected_sha=sha, expected_version=version)
        except (ValueError, FileNotFoundError) as exc:
            assert substr in str(exc), f"Expected {substr!r} in {exc!r}"
            return
        raise AssertionError(f"Expected gate failure containing {substr!r}")

    with tempfile.TemporaryDirectory(prefix="prebase-gate-test-") as tmp:
        tmp_path, sha, version = _make_valid_gate_fixture(pathlib.Path(tmp))
        audit_root = tmp_path / "gate-audit"
        assets_dir = tmp_path / "release-assets"
        manifests_dir = audit_root / "release-distribution-manifests"

        # 1. Positive gate + draft staging pass
        gate_res = verify_release_gate_bundle(audit_root, expected_sha=sha, expected_version=version)
        assert gate_res["passed"] is True and len(gate_res["lanes"]) == 3
        stage_res = stage_draft_release_files(
            assets_dir=assets_dir,
            manifests_dir=manifests_dir,
            staging_dir=tmp_path / "draft-stage",
            expected_version=version,
            expected_sha=sha,
        )
        assert len(stage_res["staged_files"]) == 11

        # Helper to clone clean gate-audit for isolated mutations
        def with_cloned_audit(mutator: Any, expected_substr: str) -> None:
            clone = tmp_path / "clone-audit"
            if clone.exists():
                shutil.rmtree(clone)
            shutil.copytree(audit_root, clone)
            mutator(clone)
            expect_gate_fail(clone, sha, version, expected_substr)

        # 2. Missing receipt directory / missing receipt JSON
        with_cloned_audit(lambda c: shutil.rmtree(c / "npm-rehearsal-windows-x64"), "artifact layout")
        with_cloned_audit(
            lambda c: (c / "npm-rehearsal-macos-arm64" / "npm-rehearsal-macos-arm64.json").unlink(),
            "Unexpected artifact inventory",
        )

        # 3. False status / missing required boolean / NaN elapsed
        def mutate_false_status(c: pathlib.Path) -> None:
            p = c / "npm-rehearsal-linux-x64" / "npm-rehearsal-linux-x64.json"
            d = json.loads(p.read_text(encoding="utf-8"))
            d["passed"] = False
            p.write_text(json.dumps(d), encoding="utf-8")

        with_cloned_audit(mutate_false_status, "passed === True")

        def mutate_missing_uninstall(c: pathlib.Path) -> None:
            p = c / "npm-rehearsal-macos-arm64" / "npm-rehearsal-macos-arm64.json"
            d = json.loads(p.read_text(encoding="utf-8"))
            del d["uninstall_verified"]
            p.write_text(json.dumps(d), encoding="utf-8")

        with_cloned_audit(mutate_missing_uninstall, "uninstall_verified === True")

        def mutate_zero_elapsed(c: pathlib.Path) -> None:
            p = c / "npm-rehearsal-macos-arm64" / "npm-rehearsal-macos-arm64.json"
            d = json.loads(p.read_text(encoding="utf-8"))
            d["elapsed_seconds"] = 0
            p.write_text(json.dumps(d), encoding="utf-8")

        with_cloned_audit(mutate_zero_elapsed, "out-of-bounds elapsed_seconds")

        # 4. Wrong SHA, wrong version, wrong target, wrong manifest_sha256, wrong binary_sha256
        def mutate_field(lane: str, key: str, val: Any) -> Any:
            def _mut(c: pathlib.Path) -> None:
                p = c / f"npm-rehearsal-{lane}" / f"npm-rehearsal-{lane}.json"
                d = json.loads(p.read_text(encoding="utf-8"))
                d[key] = val
                p.write_text(json.dumps(d), encoding="utf-8")
            return _mut

        with_cloned_audit(mutate_field("linux-x64", "source_commit", "b" * 40), "commit SHA mismatch")
        with_cloned_audit(mutate_field("linux-x64", "expected_version", "9.9.9"), "expected_version")
        with_cloned_audit(mutate_field("linux-x64", "target_triple", "aarch64-apple-darwin"), "target_triple")
        with_cloned_audit(mutate_field("linux-x64", "manifest_sha256", "0" * 64), "manifest_sha256")
        with_cloned_audit(mutate_field("linux-x64", "installed_binary_sha256", "0" * 64), "installed_binary_sha256")

        # 5. Reused identical receipt across lanes
        def mutate_reused_receipt(c: pathlib.Path) -> None:
            src = c / "npm-rehearsal-linux-x64" / "npm-rehearsal-linux-x64.json"
            dst = c / "npm-rehearsal-windows-x64" / "npm-rehearsal-windows-x64.json"
            shutil.copy2(src, dst)

        with_cloned_audit(mutate_reused_receipt, "Reused identical receipt")

        # 6. Wrong upgrade (same binary hash for v2, or missing live_mismatch_refused / windows_exe_unlock_verified)
        def mutate_fake_upgrade_sha(c: pathlib.Path) -> None:
            p = c / "npm-rehearsal-windows-x64" / "npm-rehearsal-windows-x64.json"
            d = json.loads(p.read_text(encoding="utf-8"))
            d["upgrade_rehearsal"]["v2_binary_sha256"] = d["installed_binary_sha256"]
            p.write_text(json.dumps(d), encoding="utf-8")

        with_cloned_audit(mutate_fake_upgrade_sha, "v2_binary_sha256 must differ")

        def mutate_missing_win_unlock(c: pathlib.Path) -> None:
            p = c / "npm-rehearsal-windows-x64" / "npm-rehearsal-windows-x64.json"
            d = json.loads(p.read_text(encoding="utf-8"))
            d["upgrade_rehearsal"]["windows_exe_unlock_verified"] = False
            p.write_text(json.dumps(d), encoding="utf-8")

        with_cloned_audit(mutate_missing_win_unlock, "windows_exe_unlock_verified === True")

        # 7. Incomplete manifest, missing screenshot, and extra artifact
        def mutate_incomplete_manifest(c: pathlib.Path) -> None:
            p = c / "release-distribution-manifests" / "release-manifest.json"
            d = json.loads(p.read_text(encoding="utf-8"))
            d["status"] = "partial_local"
            p.write_text(json.dumps(d), encoding="utf-8")

        with_cloned_audit(mutate_incomplete_manifest, "status must be 'complete'")

        with_cloned_audit(
            lambda c: (c / "npm-rehearsal-linux-x64" / "installed_npm_network_1280.png").unlink(),
            "Unexpected artifact inventory",
        )
        with_cloned_audit(
            lambda c: (c / "extra-artifact").mkdir(),
            "Unexpected gate audit artifact layout",
        )

        # 8. Additional receipt edge-cases: bool/NaN/out-of-bounds elapsed, browser error, linux live_mismatch_refused,
        #    corrupt PNG screenshot, authoritative_npm_packages integrity tampering, and stage_draft archive mismatch
        with_cloned_audit(mutate_field("macos-arm64", "elapsed_seconds", True), "expected finite number")
        with_cloned_audit(mutate_field("macos-arm64", "elapsed_seconds", 9999.0), "out-of-bounds elapsed_seconds")

        def mutate_browser_console_err(c: pathlib.Path) -> None:
            p = c / "npm-rehearsal-linux-x64" / "npm-rehearsal-linux-x64.json"
            d = json.loads(p.read_text(encoding="utf-8"))
            d["browser_check"]["console_errors"] = 1
            p.write_text(json.dumps(d), encoding="utf-8")

        with_cloned_audit(mutate_browser_console_err, "expected integer 0 for console_errors")

        def mutate_linux_live_mismatch(c: pathlib.Path) -> None:
            p = c / "npm-rehearsal-linux-x64" / "npm-rehearsal-linux-x64.json"
            d = json.loads(p.read_text(encoding="utf-8"))
            d["upgrade_rehearsal"]["live_mismatch_refused"] = False
            p.write_text(json.dumps(d), encoding="utf-8")

        with_cloned_audit(mutate_linux_live_mismatch, "live_mismatch_refused === True")

        def mutate_corrupt_png(c: pathlib.Path) -> None:
            (c / "npm-rehearsal-macos-arm64" / "installed_npm_analysis_1280.png").write_bytes(b"NOT_A_PNG" * 32)

        with_cloned_audit(mutate_corrupt_png, "Invalid or empty PNG screenshot")

        # F17: Magic-only PNG, bool page_errors=False, invalid commit SHA, invalid v2 binary SHA, dup keys, NaN
        def mutate_magic_only_png(c: pathlib.Path) -> None:
            (c / "npm-rehearsal-macos-arm64" / "installed_npm_analysis_1280.png").write_bytes(PNG_MAGIC + b"\x00" * 160)

        with_cloned_audit(mutate_magic_only_png, "Invalid PNG IHDR")

        def mutate_bool_page_errors(c: pathlib.Path) -> None:
            p = c / "npm-rehearsal-linux-x64" / "npm-rehearsal-linux-x64.json"
            d = json.loads(p.read_text(encoding="utf-8"))
            d["browser_check"]["page_errors"] = False
            p.write_text(json.dumps(d), encoding="utf-8")

        with_cloned_audit(mutate_bool_page_errors, "expected integer 0 for page_errors")

        def mutate_bad_inspected_sha(c: pathlib.Path) -> None:
            p = c / "npm-rehearsal-linux-x64" / "npm-rehearsal-linux-x64.json"
            d = json.loads(p.read_text(encoding="utf-8"))
            d["browser_check"]["inspected_commit_sha"] = "not-a-commit-sha"
            p.write_text(json.dumps(d), encoding="utf-8")

        with_cloned_audit(mutate_bad_inspected_sha, "expected lowercase 40-hex digest")

        def mutate_bad_v2_sha(c: pathlib.Path) -> None:
            p = c / "npm-rehearsal-windows-x64" / "npm-rehearsal-windows-x64.json"
            d = json.loads(p.read_text(encoding="utf-8"))
            d["upgrade_rehearsal"]["v2_binary_sha256"] = "not-a-sha256"
            p.write_text(json.dumps(d), encoding="utf-8")

        with_cloned_audit(mutate_bad_v2_sha, "expected lowercase 64-hex digest")

        def mutate_dup_json_key(c: pathlib.Path) -> None:
            p = c / "npm-rehearsal-macos-arm64" / "npm-rehearsal-macos-arm64.json"
            raw = p.read_text(encoding="utf-8")
            p.write_text('{"passed": false, ' + raw[1:], encoding="utf-8")

        with_cloned_audit(mutate_dup_json_key, "duplicate JSON key")

        def mutate_nan_json(c: pathlib.Path) -> None:
            p = c / "npm-rehearsal-macos-arm64" / "npm-rehearsal-macos-arm64.json"
            d = json.loads(p.read_text(encoding="utf-8"))
            d["elapsed_seconds"] = float("nan")
            p.write_text(json.dumps(d), encoding="utf-8")

        with_cloned_audit(mutate_nan_json, "non-standard JSON constant")

        # F05: Nested screenshot dir (old multi-path upload shape) fails gate; stage_lane_rehearsal_proof produces flat valid dir
        def mutate_nested_pngs(c: pathlib.Path) -> None:
            nested = c / "npm-rehearsal-linux-x64" / "rehearsal-linux-x64"
            nested.mkdir()
            for png_name in REQUIRED_SCREENSHOTS:
                shutil.move(str(c / "npm-rehearsal-linux-x64" / png_name), str(nested / png_name))

        with_cloned_audit(mutate_nested_pngs, "Forbidden symlink or non-file")

        # stage_lane_rehearsal_proof positive test
        lane_src_shots = tmp_path / "lane-shots-src"
        lane_src_shots.mkdir()
        for png_name in REQUIRED_SCREENSHOTS:
            (lane_src_shots / png_name).write_bytes(_make_valid_png_bytes())
        staged_proof_dir = tmp_path / "staged-proof-linux-x64"
        stage_lane_rehearsal_proof(
            receipt_json=audit_root / "npm-rehearsal-linux-x64" / "npm-rehearsal-linux-x64.json",
            screenshot_dir=lane_src_shots,
            out_dir=staged_proof_dir,
            lane="linux-x64",
        )
        assert {p.name for p in staged_proof_dir.iterdir()} == {"npm-rehearsal-linux-x64.json", *REQUIRED_SCREENSHOTS}

        # F18: Unlisted sibling directory under npm/ must fail validate_tarballs_set
        def mutate_extra_npm_dir(c: pathlib.Path) -> None:
            unlisted = c / "release-distribution-manifests" / "npm" / "unlisted"
            unlisted.mkdir()
            (unlisted / "extra.txt").write_text("junk", encoding="utf-8")

        with_cloned_audit(mutate_extra_npm_dir, "Unexpected non-file entry in tarballs directory")

        # Run-binding mismatch must fail when expected_run_id/attempt/event enforced
        try:
            verify_release_gate_bundle(
                audit_root, expected_sha=sha, expected_version=version, expected_run_id=9999
            )
            raise AssertionError("Expected run_binding mismatch failure")
        except ValueError as exc:
            assert "run_binding.run_id" in str(exc)

        # Refuse staging into non-empty directory
        nonempty_stage = tmp_path / "nonempty-stage"
        nonempty_stage.mkdir()
        (nonempty_stage / "keep.txt").write_text("do-not-delete", encoding="utf-8")
        try:
            stage_draft_release_files(
                assets_dir=assets_dir,
                manifests_dir=manifests_dir,
                staging_dir=nonempty_stage,
                expected_version=version,
                expected_sha=sha,
            )
            raise AssertionError("Expected refusal to overwrite non-empty staging directory")
        except ValueError as exc:
            assert "non-empty" in str(exc)
        assert (nonempty_stage / "keep.txt").read_text(encoding="utf-8") == "do-not-delete"

        def mutate_auth_pkg_integrity(c: pathlib.Path) -> None:
            p = c / "npm-rehearsal-linux-x64" / "npm-rehearsal-linux-x64.json"
            d = json.loads(p.read_text(encoding="utf-8"))
            d["authoritative_npm_packages"]["@prebase/cli"]["integrity"] = "sha512-TAMPERED"
            p.write_text(json.dumps(d), encoding="utf-8")

        with_cloned_audit(mutate_auth_pkg_integrity, "integrity mismatch")

        # stage_draft_release_files rejects native archive whose SHA differs from manifest
        bad_assets_dir = tmp_path / "bad-assets-stage"
        shutil.copytree(assets_dir, bad_assets_dir)
        tampered_arch = bad_assets_dir / "prebase-linux-x86_64.tar.gz"
        gd._write_synthetic_tar_gz(
            tampered_arch,
            [
                ("prebase", gd._synthetic_exec_stub("x86_64-unknown-linux-gnu") + b"\x00", 0o755, gd.tarfile.REGTYPE, ""),
                ("LICENSE", (ROOT_DIR / "LICENSE").read_bytes(), 0o644, gd.tarfile.REGTYPE, ""),
                ("NOTICE.md", (ROOT_DIR / "NOTICE.md").read_bytes(), 0o644, gd.tarfile.REGTYPE, ""),
            ],
        )
        gd._write_sha256_sidecar(tampered_arch)
        try:
            stage_draft_release_files(
                assets_dir=bad_assets_dir,
                manifests_dir=manifests_dir,
                staging_dir=tmp_path / "bad-draft-stage",
                expected_version=version,
                expected_sha=sha,
            )
            raise AssertionError("Expected stage_draft_release_files to reject archive mismatch against manifest")
        except ValueError as exc:
            assert "mismatch against manifest" in str(exc)

    print("[PASS] Release gate & draft staging negative/positive verification passed")


def main() -> None:
    parser = argparse.ArgumentParser(description="Verify PreBase release gate artifacts or stage draft release files")
    parser.add_argument("--verify-gate", type=pathlib.Path, default=None, help="Path to gate-audit directory")
    parser.add_argument("--stage-lane-proof", type=pathlib.Path, default=None, help="Output flat lane proof staging dir")
    parser.add_argument("--receipt-json", type=pathlib.Path, default=None, help="Lane rehearsal receipt JSON")
    parser.add_argument("--screenshot-dir", type=pathlib.Path, default=None, help="Lane screenshot directory")
    parser.add_argument("--lane", default=None, help="Rehearsal lane name for --stage-lane-proof")
    parser.add_argument("--stage-draft", type=pathlib.Path, default=None, help="Output staging dir for 11 draft release assets")
    parser.add_argument("--assets-dir", type=pathlib.Path, default=None, help="Downloaded release-assets directory")
    parser.add_argument("--manifests-dir", type=pathlib.Path, default=None, help="Downloaded release-manifests directory")
    parser.add_argument("--expected-sha", default=None, help="Expected source commit SHA")
    parser.add_argument("--expected-version", default=None, help="Expected release version")
    parser.add_argument("--expected-run-id", type=int, default=None, help="Expected GitHub Actions run ID")
    parser.add_argument("--expected-run-attempt", type=int, default=None, help="Expected GitHub Actions run attempt")
    parser.add_argument("--expected-event", default=None, help="Expected GitHub Actions event name")
    parser.add_argument("--self-test", action="store_true", help="Run offline mutation tests")
    args = parser.parse_args()

    if args.self_test:
        run_self_test()
        return

    if args.stage_lane_proof:
        if not args.receipt_json or not args.screenshot_dir or not args.lane:
            parser.error("--stage-lane-proof requires --receipt-json, --screenshot-dir, and --lane")
        res = stage_lane_rehearsal_proof(
            receipt_json=args.receipt_json,
            screenshot_dir=args.screenshot_dir,
            out_dir=args.stage_lane_proof,
            lane=args.lane,
        )
        print(json.dumps(res, indent=2))
        return

    if args.verify_gate:
        if not args.expected_sha or not args.expected_version:
            parser.error("--verify-gate requires --expected-sha and --expected-version")
        res = verify_release_gate_bundle(
            args.verify_gate,
            expected_sha=args.expected_sha,
            expected_version=args.expected_version,
            expected_run_id=args.expected_run_id,
            expected_run_attempt=args.expected_run_attempt,
            expected_event=args.expected_event,
        )
        print(json.dumps(res, indent=2))
        return

    if args.stage_draft:
        if not args.assets_dir or not args.manifests_dir or not args.expected_sha or not args.expected_version:
            parser.error("--stage-draft requires --assets-dir, --manifests-dir, --expected-sha, and --expected-version")
        res = stage_draft_release_files(
            assets_dir=args.assets_dir,
            manifests_dir=args.manifests_dir,
            staging_dir=args.stage_draft,
            expected_version=args.expected_version,
            expected_sha=args.expected_sha,
        )
        print(json.dumps(res, indent=2))
        return

    parser.print_help()


if __name__ == "__main__":
    main()
