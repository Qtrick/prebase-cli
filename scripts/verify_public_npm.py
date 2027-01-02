#!/usr/bin/env python3
"""
PreBase CLI — Read-Only Public npm Registry Install & Product Verification

Executes clean-machine verification against the real public npm registry
(`https://registry.npmjs.org/`) in a fresh isolated prefix, cache, HOME, and PATH:
1. Fetches authoritative `release-manifest.json` (verified against `--manifest-sha256`).
2. Verifies all 4 public packages on `https://registry.npmjs.org/` against the manifest
   before executing anything (`--mode candidate` forbids `latest` pointing to candidate;
   `--mode latest` requires `latest` to point to `--expected-version`).
3. Installs solely via `npm install -g @prebase/cli@<version>` (candidate) or
   `npm install -g @prebase/cli` (latest).
4. Verifies exact 2-package physical install, PATH shim resolution, binary SHA-256 parity,
   optional `npm audit signatures` check, full smoke test, Playwright Chromium browser check
   (Network, History commit click + SHA inspector, Analysis), repo/settings retention,
   and clean `npm uninstall -g @prebase/cli`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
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
    npm_bin_dir = prefix_dir if sys.platform == "win32" else (prefix_dir / "bin")
    npm_bin_dir.mkdir(parents=True, exist_ok=True)

    node_exe = shutil.which("node")
    npm_exe = shutil.which("npm")
    git_exe = shutil.which("git")
    clean_entries: list[str] = [str(npm_bin_dir)]
    for exe in (node_exe, npm_exe, git_exe):
        if exe:
            d = str(pathlib.Path(exe).resolve().parent)
            if d not in clean_entries:
                clean_entries.append(d)

    user_local_bin = str(pathlib.Path.home() / ".local" / "bin")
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

    npmrc_content = (
        f"registry={pp.OFFICIAL_NPM_REGISTRY}/\n"
        "audit=false\nfund=false\nupdate-notifier=false\n"
    )
    user_npmrc_path.write_text(npmrc_content, encoding="utf-8")
    global_npmrc_path.write_text("", encoding="utf-8")

    env = {
        k: v
        for k, v in os.environ.items()
        if not k.lower().startswith("npm_config_") and not k.upper().startswith("GIT_")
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
    env["NPM_CONFIG_REGISTRY"] = f"{pp.OFFICIAL_NPM_REGISTRY}/"
    env["npm_config_registry"] = f"{pp.OFFICIAL_NPM_REGISTRY}/"
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    empty_git_hooks_dir.mkdir(parents=True, exist_ok=True)
    env["GIT_CONFIG_PARAMETERS"] = (
        f"'core.hooksPath={empty_git_hooks_dir.as_posix()}' 'commit.gpgsign=false' 'tag.gpgsign=false'"
    )
    env.pop("NODE_PATH", None)
    env.pop("NODE_OPTIONS", None)
    env.pop("PREBASE_BIN", None)
    return env, npm_bin_dir


def run_public_verification(
    *,
    manifest_path: pathlib.Path,
    expected_manifest_sha256: str,
    expected_version: str,
    mode: str,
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
        "manifest_sha256": None,
        "target_triple": host_spec["triple"],
        "host_telemetry": rnd.collect_host_telemetry(),
        "public_registry_packages": None,
        "installed_binary_sha256": None,
        "smoke_verified": False,
        "browser_check": None,
        "state_retention": None,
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
        manifest = json.loads(manifest_raw.decode("utf-8"))
        if manifest.get("status") != "complete" or manifest.get("version") != expected_version:
            raise ValueError(f"Invalid release manifest for {expected_version}: {manifest.get('status')!r}")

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

        receipt["phase"] = "uninstall"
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
        assert rnd.find_ai_settings_file(home_dir).is_file()
        receipt["uninstall_verified"] = True
        receipt["state_retention"] = {"initial": state_v1, "repo_head_sha": snap["head_sha"], "passed": True}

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
