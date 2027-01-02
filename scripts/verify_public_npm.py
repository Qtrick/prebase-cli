#!/usr/bin/env python3
"""
PreBase CLI — Read-Only Public npm Registry Install & Product Verification

Executes clean-machine verification against the real public npm registry
(`https://registry.npmjs.org/`) in a fresh isolated prefix, cache, HOME, and PATH:
1. Fetches authoritative `release-manifest.json` (verified against `--manifest-sha256`
   and optional `--expected-sha` / `--expected-version`).
2. Verifies all 4 public packages on `https://registry.npmjs.org/` (metadata parity,
   bytes, SHA-256, SHA-512 SRI, and dist-tags) BEFORE executing any downloaded binary.
3. Installs solely via `npm install -g @prebase/cli@<version>` (candidate) or
   `npm install -g @prebase/cli` (latest).
4. Verifies exact 2-package physical install, launcher bytes match source/manifest,
   PATH shim resolution, and binary SHA-256 parity BEFORE executing installed `prebase`.
5. Exercises smoke test, Playwright Chromium browser check (Network, History commit click
   + SHA inspector, Analysis), persisted `ai_settings.json` VALUES across uninstall +
   reinstall + final uninstall, and records `source_commit` in the receipt.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import platform
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any

ROOT_DIR = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "scripts"))
import generate_distribution as gd  # noqa: E402
import publish_preflight as pp  # noqa: E402
import rehearse_npm_distribution as rnd  # noqa: E402
import smoke_test_release_binary as smoke  # noqa: E402

sys.excepthook = smoke.sanitized_excepthook


def build_public_clean_env(
    *,
    home_dir: pathlib.Path,
    prefix_dir: pathlib.Path,
    cache_dir: pathlib.Path,
    user_npmrc_path: pathlib.Path,
    global_npmrc_path: pathlib.Path,
    empty_git_hooks_dir: pathlib.Path,
) -> tuple[dict[str, str], pathlib.Path]:
    """Reuse shared clean env builder targeting official https://registry.npmjs.org/."""
    return rnd.build_clean_env(
        home_dir=home_dir,
        prefix_dir=prefix_dir,
        cache_dir=cache_dir,
        user_npmrc_path=user_npmrc_path,
        global_npmrc_path=global_npmrc_path,
        registry_url=f"{pp.OFFICIAL_NPM_REGISTRY}/",
        empty_git_hooks_dir=empty_git_hooks_dir,
        allow_official_registry=True,
    )


def _verify_installed_launcher_bytes(launcher_dir: pathlib.Path, source_root: pathlib.Path) -> None:
    expected_js = (source_root / "packaging" / "npm" / "prebase-cli" / "bin" / "prebase.js").read_bytes()
    actual_js_path = launcher_dir / "bin" / "prebase.js"
    if not actual_js_path.is_file() or actual_js_path.is_symlink():
        raise ValueError(f"Installed launcher script missing or symlink: {actual_js_path}")
    actual_js = actual_js_path.read_bytes()
    if hashlib.sha256(actual_js).hexdigest() != hashlib.sha256(expected_js).hexdigest():
        raise ValueError("Installed launcher bin/prebase.js SHA-256 mismatch against verified source")


def run_public_verification(
    *,
    manifest_path: pathlib.Path,
    expected_manifest_sha256: str,
    expected_version: str,
    mode: str,
    expected_sha: str | None = None,
    expected_lane: str | None = None,
    browser_check: bool = False,
    screenshot_dir: pathlib.Path | None = None,
    summary_json: pathlib.Path | None = None,
) -> dict[str, Any]:
    if mode not in ("candidate", "latest"):
        raise ValueError(f"Invalid mode {mode!r}; expected 'candidate' or 'latest'")

    host_spec = rnd.host_platform_spec()
    if expected_lane:
        expected_triple = rnd.LANE_TO_TRIPLE.get(expected_lane)
        if not expected_triple or host_spec["triple"] != expected_triple:
            raise RuntimeError(f"Host triple {host_spec['triple']} != expected lane {expected_lane}")

    npm_cmd = shutil.which("npm")
    if not npm_cmd:
        raise RuntimeError("npm CLI not found in PATH")

    t_start = time.monotonic()
    receipt: dict[str, Any] = {
        "passed": False,
        "phase": "init",
        "verification_mode": f"public_{mode}",
        "registry_url": pp.OFFICIAL_NPM_REGISTRY,
        "install_spec": f"@prebase/cli@{expected_version}" if mode == "candidate" else "@prebase/cli",
        "expected_version": expected_version,
        "source_commit": None,
        "expected_sha": expected_sha,
        "manifest_sha256": None,
        "target_triple": host_spec["triple"],
        "host_telemetry": rnd.collect_host_telemetry(),
        "public_registry_packages": None,
        "installed_launcher_sha256": None,
        "installed_binary_sha256": None,
        "smoke_verified": False,
        "browser_check": None,
        "state_retention": None,
        "reinstall_verified": False,
        "uninstall_verified": False,
        "elapsed_seconds": None,
        "error": None,
    }

    sandbox_tmp = pathlib.Path(tempfile.mkdtemp(prefix="prebase-public-npm-"))
    try:
        receipt["phase"] = "verify_manifest_and_registry"
        manifest_raw = manifest_path.read_bytes()
        actual_msha = hashlib.sha256(manifest_raw).hexdigest()
        if actual_msha != expected_manifest_sha256.strip().lower():
            raise ValueError(f"Manifest SHA-256 mismatch: {actual_msha} != {expected_manifest_sha256}")
        receipt["manifest_sha256"] = actual_msha
        manifest = gd.load_strict_json(manifest_raw, str(manifest_path))
        if not isinstance(manifest, dict):
            raise ValueError("Manifest root must be a JSON object")
        if manifest.get("status") != "complete" or manifest.get("version") != expected_version:
            raise ValueError(f"Invalid release manifest for {expected_version}: {manifest.get('status')!r}")
        src_commit = manifest.get("source_commit")
        if not isinstance(src_commit, str) or len(src_commit) != 40:
            raise ValueError(f"Invalid source_commit in manifest: {src_commit!r}")
        if expected_sha and src_commit != expected_sha.strip().lower():
            raise ValueError(f"Manifest source_commit {src_commit!r} != expected {expected_sha!r}")
        receipt["source_commit"] = src_commit

        # Verify public registry metadata & exact tarballs BEFORE executing any downloaded binary
        pub_pkgs: dict[str, Any] = {}
        for pkg_name in pp.PUBLISH_ORDER:
            triple_target = next(
                (manifest["targets"][t] for t, s in gd.TARGETS.items() if s["npm_pkg"] == pkg_name),
                None,
            )
            pub_pkgs[pkg_name] = pp.verify_registry_package_state(
                pkg_name,
                expected_version=expected_version,
                expected_tarball_rec=manifest["npm_packages"][pkg_name],
                expected_manifest_target=triple_target,
                registry_base=pp.OFFICIAL_NPM_REGISTRY,
                forbid_latest=(mode == "candidate"),
                expect_candidate=(mode == "candidate"),
                expect_latest=(mode == "latest"),
                require_version_present=True,
                source_root=ROOT_DIR,
            )
        receipt["public_registry_packages"] = pub_pkgs

        home_dir = sandbox_tmp / "home"
        prefix_dir = sandbox_tmp / "prefix"
        cache_dir = sandbox_tmp / "cache"
        work_dir = sandbox_tmp / "work"
        hooks_dir = sandbox_tmp / "hooks"
        for d in (home_dir, prefix_dir, cache_dir, work_dir, hooks_dir):
            d.mkdir(parents=True)

        env, npm_bin_dir = build_public_clean_env(
            home_dir=home_dir,
            prefix_dir=prefix_dir,
            cache_dir=cache_dir,
            user_npmrc_path=sandbox_tmp / "user.npmrc",
            global_npmrc_path=sandbox_tmp / "global.npmrc",
            empty_git_hooks_dir=hooks_dir,
        )
        modules_root = rnd.resolve_npm_modules_root(prefix_dir)
        assert shutil.which("prebase", path=env["PATH"]) is None

        receipt["phase"] = "public_install"
        install_target = receipt["install_spec"]
        inst_res = subprocess.run(
            [npm_cmd, "install", "-g", install_target],
            cwd=str(work_dir),
            env=env,
            capture_output=True,
            text=True,
            timeout=180,
        )
        if inst_res.returncode != 0:
            raise RuntimeError(
                f"Public npm install -g {install_target} failed ({inst_res.returncode}):\n{inst_res.stdout}\n{inst_res.stderr}"
            )

        resolved_shim = shutil.which("prebase", path=env["PATH"])
        expected_bin_sha = manifest["targets"][host_spec["triple"]]["binary_sha256"]
        installed_pkgs, actual_bin_sha = rnd.assert_exact_installed_inventory(
            prefix_dir=prefix_dir,
            modules_root=modules_root,
            npm_bin_dir=npm_bin_dir,
            resolved_shim=resolved_shim,
            host_spec=host_spec,
            expected_version=expected_version,
            expected_bin_sha256=expected_bin_sha,
        )
        # Verify installed launcher bytes BEFORE executing any installed command
        _verify_installed_launcher_bytes(installed_pkgs[gd.LAUNCHER_PKG_NAME]["dir"], ROOT_DIR)
        receipt["installed_launcher_sha256"] = hashlib.sha256(
            (installed_pkgs[gd.LAUNCHER_PKG_NAME]["dir"] / "bin" / "prebase.js").read_bytes()
        ).hexdigest()
        receipt["installed_binary_sha256"] = actual_bin_sha
        installed_bin = installed_pkgs[host_spec["npm_pkg"]]["dir"] / "bin" / host_spec["bin"]
        receipt["host_telemetry"] = rnd.collect_host_telemetry(installed_bin)

        receipt["phase"] = "smoke"
        smoke.run_smoke_test(resolved_shim, expected_version=expected_version, cwd=work_dir, env=env)
        receipt["smoke_verified"] = True

        if browser_check:
            receipt["phase"] = "browser"
            receipt["browser_check"] = rnd.run_installed_browser_check(
                resolved_shim,
                env=env,
                cwd=work_dir,
                empty_hooks_dir=hooks_dir,
                screenshot_dir=screenshot_dir,
            )

        receipt["phase"] = "state_retention"
        persistent_repo = sandbox_tmp / "workspace repo café"
        snap = rnd.init_disposable_git_repo(persistent_repo, env=env, empty_hooks_dir=hooks_dir)
        state_v1 = rnd.exercise_repo_and_settings(
            resolved_shim,
            repo_dir=persistent_repo,
            home_dir=home_dir,
            env=env,
            cwd=work_dir,
            expected_version=expected_version,
            write_settings=True,
        )
        settings_path = rnd.find_ai_settings_file(home_dir)
        settings_before = gd.load_strict_json(settings_path.read_bytes(), str(settings_path))

        receipt["phase"] = "uninstall_and_reinstall"
        subprocess.run(
            [npm_cmd, "uninstall", "-g", "@prebase/cli"],
            cwd=str(work_dir),
            env=env,
            check=True,
            capture_output=True,
            text=True,
            timeout=60,
        )
        rnd.assert_uninstalled_cleanly(env=env, npm_bin_dir=npm_bin_dir, modules_root=modules_root)
        rnd.assert_repo_intact(persistent_repo, snap)
        assert settings_path.is_file()
        settings_after_uninstall = gd.load_strict_json(settings_path.read_bytes(), str(settings_path))
        if settings_after_uninstall != settings_before:
            raise ValueError("Persisted ai_settings.json values changed after uninstall")

        # Reinstall the exact same public package in the same isolated HOME and re-verify values
        reinst_res = subprocess.run(
            [npm_cmd, "install", "-g", install_target],
            cwd=str(work_dir),
            env=env,
            capture_output=True,
            text=True,
            timeout=180,
        )
        if reinst_res.returncode != 0:
            raise RuntimeError(
                f"Public npm reinstall -g {install_target} failed ({reinst_res.returncode}):\n{reinst_res.stdout}\n{reinst_res.stderr}"
            )
        reinstalled_shim = shutil.which("prebase", path=env["PATH"])
        reinstalled_pkgs, reinstall_bin_sha = rnd.assert_exact_installed_inventory(
            prefix_dir=prefix_dir,
            modules_root=modules_root,
            npm_bin_dir=npm_bin_dir,
            resolved_shim=reinstalled_shim,
            host_spec=host_spec,
            expected_version=expected_version,
            expected_bin_sha256=expected_bin_sha,
        )
        _verify_installed_launcher_bytes(reinstalled_pkgs[gd.LAUNCHER_PKG_NAME]["dir"], ROOT_DIR)
        state_reinstall = rnd.exercise_repo_and_settings(
            reinstalled_shim,
            repo_dir=persistent_repo,
            home_dir=home_dir,
            env=env,
            cwd=work_dir,
            expected_version=expected_version,
            write_settings=False,
        )
        settings_after_reinstall = gd.load_strict_json(settings_path.read_bytes(), str(settings_path))
        if settings_after_reinstall != settings_before:
            raise ValueError("Persisted ai_settings.json values changed after reinstall")
        if reinstall_bin_sha != expected_bin_sha:
            raise ValueError("Reinstalled binary SHA-256 mismatch")
        receipt["reinstall_verified"] = True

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
        rnd.assert_uninstalled_cleanly(env=env, npm_bin_dir=npm_bin_dir, modules_root=modules_root)
        rnd.assert_repo_intact(persistent_repo, snap)
        assert settings_path.is_file()
        assert gd.load_strict_json(settings_path.read_bytes(), str(settings_path)) == settings_before
        receipt["uninstall_verified"] = True
        receipt["state_retention"] = {
            "initial": state_v1,
            "after_reinstall": state_reinstall,
            "repo_head_sha": snap["head_sha"],
            "settings_values_preserved": True,
            "passed": True,
        }

        receipt["phase"] = "complete"
        receipt["passed"] = True
        return receipt
    except Exception as exc:
        receipt["error"] = {
            "type": type(exc).__name__,
            "message": rnd.redact_sensitive_text(str(exc), extra_prefixes=[sandbox_tmp, ROOT_DIR])[:1000],
        }
        raise
    finally:
        receipt["elapsed_seconds"] = round(time.monotonic() - t_start, 3)
        shutil.rmtree(sandbox_tmp, ignore_errors=True)
        if summary_json:
            summary_json.parent.mkdir(parents=True, exist_ok=True)
            summary_json.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description="Verify public npm install of @prebase/cli")
    parser.add_argument("--manifest", type=pathlib.Path, required=True, help="Authoritative release-manifest.json path")
    parser.add_argument("--manifest-sha256", required=True, help="Expected release-manifest.json SHA-256")
    parser.add_argument("--expected-version", required=True, help="Expected package version")
    parser.add_argument("--expected-sha", default=None, help="Expected source commit SHA bound to manifest")
    parser.add_argument("--mode", choices=["candidate", "latest"], required=True, help="Public dist-tag mode to test")
    parser.add_argument("--expected-lane", default=None, help="Expected host lane")
    parser.add_argument("--browser-check", action="store_true", help="Run Playwright Chromium verification")
    parser.add_argument("--screenshot-dir", type=pathlib.Path, default=None, help="Screenshot output directory")
    parser.add_argument("--summary-json", type=pathlib.Path, default=None, help="Receipt output path")
    args = parser.parse_args()

    res = run_public_verification(
        manifest_path=args.manifest,
        expected_manifest_sha256=args.manifest_sha256,
        expected_version=args.expected_version,
        expected_sha=args.expected_sha,
        mode=args.mode,
        expected_lane=args.expected_lane,
        browser_check=args.browser_check,
        screenshot_dir=args.screenshot_dir,
        summary_json=args.summary_json,
    )
    print(json.dumps(res, indent=2))
    print(f"[PASS] Public npm ({args.mode}) verification passed on {platform.system().lower()}")


if __name__ == "__main__":
    main()
