#!/usr/bin/env python3
"""
PreBase CLI — Auditable CI Suite Inventory & Failure-Isolating Runner

Single source of truth for post-build verification suites across Linux, macOS,
and Windows. Runs independent suites with bounded timeouts, continues executing
unrelated suites when one suite fails so downstream defects are never masked,
validates exact inventory completeness (no missing, duplicate, or unknown IDs),
and writes a sanitized JSON + Markdown summary.
"""

from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import signal
import subprocess
import sys
import time
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
ALL_OS = ("linux", "macos", "windows")
UNIX_OS = ("linux", "macos")
VALID_CATEGORIES = frozenset(
    {
        "packaging",
        "ci",
        "smoke",
        "cli_integration",
        "foundational_browser",
        "campaigns",
        "benchmarks",
    }
)


@dataclass(frozen=True)
class SuiteSpec:
    id: str
    script: str
    category: str
    platforms: tuple[str, ...]
    requires_binary: bool = True
    timeout_s: int = 240
    args: tuple[str, ...] = ()
    pass_bin_as_arg: bool = False
    kind: str = "python"  # "python" | "bash"
    exclusion_reason: str | None = None


SUITES: tuple[SuiteSpec, ...] = (
    # Offline license, packaging, and runner self-tests (independent of binary)
    SuiteSpec(
        id="license-compliance",
        script="scripts/verify_license_compliance.py",
        category="packaging",
        platforms=ALL_OS,
        requires_binary=False,
        timeout_s=120,
    ),
    SuiteSpec(
        id="version-consistency",
        script="scripts/generate_distribution.py",
        category="packaging",
        platforms=ALL_OS,
        requires_binary=False,
        timeout_s=60,
        args=("--check-versions",),
    ),
    SuiteSpec(
        id="distribution-self-test",
        script="scripts/generate_distribution.py",
        category="packaging",
        platforms=ALL_OS,
        requires_binary=False,
        timeout_s=120,
        args=("--self-test",),
    ),
    SuiteSpec(
        id="release-artifacts-self-test",
        script="scripts/verify_release_artifacts.py",
        category="packaging",
        platforms=ALL_OS,
        requires_binary=False,
        timeout_s=120,
        args=("--self-test",),
    ),
    SuiteSpec(
        id="publish-preflight-self-test",
        script="scripts/test_publish_preflight.py",
        category="packaging",
        platforms=ALL_OS,
        requires_binary=False,
        timeout_s=120,
    ),
    SuiteSpec(
        id="csp-lint",
        script="scripts/check_csp_lint.py",
        category="ci",
        platforms=ALL_OS,
        requires_binary=False,
        timeout_s=60,
    ),
    SuiteSpec(
        id="ci-runner-self-test",
        script="scripts/test_ci_suite_runner.py",
        category="ci",
        platforms=ALL_OS,
        requires_binary=False,
        timeout_s=120,
    ),
    # Release binary smoke
    SuiteSpec(
        id="release-binary-smoke",
        script="scripts/smoke_test_release_binary.py",
        category="smoke",
        platforms=ALL_OS,
        requires_binary=True,
        timeout_s=120,
        pass_bin_as_arg=True,
    ),
    # CLI, runtime, and integration
    SuiteSpec(
        id="cli-workflows",
        script="scripts/verify_cli_workflows.py",
        category="cli_integration",
        platforms=UNIX_OS,
        requires_binary=True,
        timeout_s=240,
        exclusion_reason="Exercises POSIX SIGTERM/SIGINT graceful exit code 0 semantics.",
    ),
    SuiteSpec(
        id="installation-workflows",
        script="scripts/verify_installation_workflows.py",
        category="cli_integration",
        platforms=UNIX_OS,
        requires_binary=True,
        timeout_s=240,
        exclusion_reason="Exercises POSIX install.sh and symlink placement.",
    ),
    SuiteSpec(
        id="dev-workflow",
        script="scripts/verify_dev_workflow.py",
        category="cli_integration",
        platforms=UNIX_OS,
        requires_binary=True,
        timeout_s=1200,
        exclusion_reason="Exercises POSIX build.sh/dev.sh incremental asset decoupling.",
    ),
    SuiteSpec(
        id="real-product-cli-eval",
        script="scripts/real_product_cli_evaluation.py",
        category="cli_integration",
        platforms=ALL_OS,
        requires_binary=True,
        timeout_s=240,
    ),
    SuiteSpec(
        id="cookie-port-scoping",
        script="scripts/test_cookie_port_scoping.py",
        category="cli_integration",
        platforms=ALL_OS,
        requires_binary=False,
        timeout_s=180,
    ),
    SuiteSpec(
        id="benchmark-robustness",
        script="scripts/test_benchmark_robustness.py",
        category="cli_integration",
        platforms=UNIX_OS,
        requires_binary=True,
        timeout_s=240,
        exclusion_reason="Exercises POSIX SIGINT/SIGTERM/SIGKILL trap behavior on benchmark.sh.",
    ),
    SuiteSpec(
        id="e2e-stage2",
        script="scripts/e2e_stage2_verification.py",
        category="cli_integration",
        platforms=UNIX_OS,
        requires_binary=True,
        timeout_s=180,
        exclusion_reason="Exercises POSIX SIGINT server shutdown lifecycle.",
    ),
    SuiteSpec(
        id="e2e-full",
        script="scripts/e2e_full_verification.py",
        category="cli_integration",
        platforms=UNIX_OS,
        requires_binary=True,
        timeout_s=240,
        exclusion_reason="Exercises POSIX SIGINT server shutdown lifecycle.",
    ),
    # Foundational browser & workspace suites
    SuiteSpec(
        id="orb-browser",
        script="scripts/verify_orb_browser.py",
        category="foundational_browser",
        platforms=UNIX_OS,
        requires_binary=True,
        timeout_s=240,
        exclusion_reason="Uses POSIX SIGTERM/hardcoded Unix binary naming; covered on Windows via behavioral-regression & C10-C40.",
    ),
    SuiteSpec(
        id="area-exploration-browser",
        script="scripts/verify_area_exploration_browser.py",
        category="foundational_browser",
        platforms=UNIX_OS,
        requires_binary=True,
        timeout_s=180,
        exclusion_reason="Uses POSIX SIGTERM/hardcoded Unix binary naming.",
    ),
    SuiteSpec(
        id="area-labels-browser",
        script="scripts/verify_area_labels_browser.py",
        category="foundational_browser",
        platforms=UNIX_OS,
        requires_binary=True,
        timeout_s=180,
        exclusion_reason="Uses POSIX signal/hardcoded Unix binary naming.",
    ),
    SuiteSpec(
        id="temporal-lifecycle-browser",
        script="scripts/verify_temporal_lifecycle_browser.py",
        category="foundational_browser",
        platforms=UNIX_OS,
        requires_binary=True,
        timeout_s=240,
        exclusion_reason="Exercises POSIX SIGINT graceful port release.",
    ),
    SuiteSpec(
        id="watcher-feedback-loop",
        script="scripts/verify_watcher_feedback_loop.py",
        category="foundational_browser",
        platforms=ALL_OS,
        requires_binary=True,
        timeout_s=180,
    ),
    SuiteSpec(
        id="behavioral-regression",
        script="scripts/verify_behavioral_regression_browser.py",
        category="foundational_browser",
        platforms=ALL_OS,
        requires_binary=True,
        timeout_s=180,
    ),
    SuiteSpec(
        id="unrestricted-rotation-zoom",
        script="scripts/verify_unrestricted_rotation_and_zoom_browser.py",
        category="foundational_browser",
        platforms=ALL_OS,
        requires_binary=True,
        timeout_s=180,
    ),
    SuiteSpec(
        id="session-reuse-browser",
        script="scripts/verify_session_reuse_browser.py",
        category="foundational_browser",
        platforms=UNIX_OS,
        requires_binary=True,
        timeout_s=180,
        exclusion_reason="Uses install.sh --prefix and POSIX 0700/0600 mode checks.",
    ),
    SuiteSpec(
        id="navigation-browser",
        script="scripts/verify_navigation_browser.py",
        category="foundational_browser",
        platforms=ALL_OS,
        requires_binary=True,
        timeout_s=180,
    ),
    SuiteSpec(
        id="revision-comparison-browser",
        script="scripts/verify_revision_and_comparison_browser.py",
        category="foundational_browser",
        platforms=ALL_OS,
        requires_binary=True,
        timeout_s=180,
    ),
    SuiteSpec(
        id="ai-infrastructure-browser",
        script="scripts/verify_ai_infrastructure_browser.py",
        category="foundational_browser",
        platforms=ALL_OS,
        requires_binary=True,
        timeout_s=180,
    ),
    SuiteSpec(
        id="ai-lifecycle-browser",
        script="scripts/verify_ai_lifecycle_browser.py",
        category="foundational_browser",
        platforms=ALL_OS,
        requires_binary=True,
        timeout_s=300,
    ),
    SuiteSpec(
        id="architecture-comparison-browser",
        script="scripts/verify_architecture_comparison_browser.py",
        category="foundational_browser",
        platforms=ALL_OS,
        requires_binary=True,
        timeout_s=180,
    ),
    SuiteSpec(
        id="workspace-chrome-geometry",
        script="scripts/verify_workspace_chrome_geometry.py",
        category="foundational_browser",
        platforms=ALL_OS,
        requires_binary=True,
        timeout_s=240,
    ),
    # Campaigns 10-40
    SuiteSpec("campaign10", "scripts/verify_campaign10_workspace_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign11", "scripts/verify_campaign11_workspace_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign12", "scripts/verify_campaign12_motion_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign13", "scripts/verify_campaign13_sidebar_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign14", "scripts/verify_campaign14_graph_context_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign15", "scripts/verify_campaign15_selection_and_summary_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign16", "scripts/verify_campaign16_relationship_layouts_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign17", "scripts/verify_campaign17_unified_graph_and_model_picker_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign18", "scripts/verify_campaign18_geometry_and_navigation_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign19", "scripts/verify_campaign19_product_design_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign20", "scripts/verify_campaign20_temporal_comparison_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign21", "scripts/verify_campaign21_history_search_and_chat_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign22-resource", "scripts/verify_campaign22_resource_efficiency.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign22-perf", "scripts/verify_campaign22_performance_temporal_and_auto_summary_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign23", "scripts/verify_campaign23_history_comparison_workbench_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign24", "scripts/verify_campaign24_floating_comparison_workspace_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign25", "scripts/verify_campaign25_comparison_graph_and_design_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign26", "scripts/verify_campaign26_area_hubs_analysis_and_compact_ai_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign26b", "scripts/verify_campaign26b_dual_2d_views_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign27", "scripts/verify_campaign27_historical_relationships_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign28", "scripts/verify_campaign28_adaptive_graph_readability_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign29-horizontal", "scripts/verify_campaign29_horizontal_relationships_and_ui_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign29-transitions", "scripts/verify_campaign29_transitions_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign30", "scripts/verify_campaign30_explicit_detail_routing_and_ui_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign31", "scripts/verify_campaign31_explicit_relationships_and_graph_motion_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign32", "scripts/verify_campaign32_graph_identity_interaction_and_navigation_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign33", "scripts/verify_campaign33_area_rearrangement_and_motion_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign34", "scripts/verify_campaign34_canonical_graph_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign35", "scripts/verify_campaign35_symbol_and_ai_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign36", "scripts/verify_campaign36_declared_relationships_and_agent_handoff_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign37", "scripts/verify_campaign37_api_contracts_and_freshness_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign38", "scripts/verify_campaign38_operational_intelligence_and_agent_cli_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign39", "scripts/verify_campaign39_historical_intelligence_evolution_and_freshness_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign40", "scripts/verify_campaign40_release_readiness_and_continuity_browser.py", "campaigns", ALL_OS, timeout_s=180),
    SuiteSpec("campaign41", "scripts/verify_campaign41_release_blocking_stabilization_browser.py", "campaigns", ALL_OS, timeout_s=240),
    # Benchmarks (POSIX bash orchestration; Windows covered by campaign22-resource & campaign22-perf)
    SuiteSpec(
        id="unix-benchmarks",
        script="scripts/benchmark.sh",
        category="benchmarks",
        platforms=UNIX_OS,
        requires_binary=True,
        timeout_s=300,
        kind="bash",
        exclusion_reason="Bash benchmark harness; Windows resource & virtualization bounds tested by campaign22-resource/perf.",
    ),
)


def detect_os() -> str:
    sys_name = platform.system().lower()
    if sys_name == "darwin":
        return "macos"
    if sys_name == "windows" or os.name == "nt":
        return "windows"
    return "linux"


def suites_for_os(target_os: str, suites: tuple[SuiteSpec, ...] | None = None) -> list[SuiteSpec]:
    active_suites = SUITES if suites is None else suites
    return [s for s in active_suites if target_os in s.platforms]


def validate_inventory(root_dir: Path | None = None, suites: tuple[SuiteSpec, ...] | None = None) -> None:
    base_root = ROOT_DIR if root_dir is None else root_dir
    active_suites = SUITES if suites is None else suites
    if not active_suites:
        raise ValueError("Suite inventory cannot be empty")
    seen: set[str] = set()
    for spec in active_suites:
        if not spec.id or spec.id in seen:
            raise ValueError(f"Duplicate or empty suite id: {spec.id!r}")
        seen.add(spec.id)
        if spec.category not in VALID_CATEGORIES:
            raise ValueError(f"Suite {spec.id} has unknown category: {spec.category!r}")
        script_path = base_root / spec.script
        if not script_path.is_file():
            raise FileNotFoundError(f"Suite {spec.id} references missing script: {spec.script}")
        if not spec.platforms or any(p not in ALL_OS for p in spec.platforms):
            raise ValueError(f"Suite {spec.id} has invalid platforms: {spec.platforms}")
        if set(spec.platforms) != set(ALL_OS) and not spec.exclusion_reason:
            raise ValueError(f"Suite {spec.id} excludes an OS without exclusion_reason")


def build_suite_command(
    spec: SuiteSpec,
    python_exe: str,
    bin_path: Path | None,
    root_dir: Path | None = None,
) -> list[str]:
    base_root = ROOT_DIR if root_dir is None else root_dir
    script_path = str(base_root / spec.script)
    if spec.kind == "bash":
        return ["bash", script_path, *spec.args]
    cmd = [python_exe, script_path, *spec.args]
    if spec.pass_bin_as_arg and bin_path is not None:
        cmd.append(str(bin_path))
    return cmd


def _kill_process_tree(proc: subprocess.Popen[Any]) -> None:
    try:
        if proc.poll() is None:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=10,
                    check=False,
                )
            else:
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                except Exception:
                    proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except Exception:
                        proc.kill()
                    proc.wait(timeout=5)
    except Exception:
        pass


def run_single_suite(
    spec: SuiteSpec,
    *,
    python_exe: str,
    bin_path: Path | None,
    base_env: dict[str, str],
    cwd: Path,
    root_dir: Path | None = None,
) -> dict[str, Any]:
    cmd = build_suite_command(spec, python_exe, bin_path, root_dir=root_dir)
    print(f"=== [SUITE START] {spec.id} ({spec.script}) ===", flush=True)
    started = time.monotonic()
    try:
        popen_kwargs: dict[str, Any] = {}
        if os.name == "nt":
            popen_kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        else:
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen(cmd, cwd=str(cwd), env=base_env, **popen_kwargs)
        try:
            exit_code = proc.wait(timeout=spec.timeout_s)
            status = "PASS" if exit_code == 0 else "FAIL"
        except subprocess.TimeoutExpired:
            _kill_process_tree(proc)
            exit_code = -1
            status = "TIMEOUT"
    except Exception as exc:
        duration_s = round(time.monotonic() - started, 3)
        print(f"=== [SUITE END] {spec.id} status=ERROR duration={duration_s}s ({exc}) ===", flush=True)
        return {
            "id": spec.id,
            "script": spec.script,
            "category": spec.category,
            "status": "ERROR",
            "exit_code": -1,
            "duration_s": duration_s,
            "error": str(exc),
        }

    duration_s = round(time.monotonic() - started, 3)
    print(f"=== [SUITE END] {spec.id} status={status} exit={exit_code} duration={duration_s}s ===", flush=True)
    return {
        "id": spec.id,
        "script": spec.script,
        "category": spec.category,
        "status": status,
        "exit_code": exit_code,
        "duration_s": duration_s,
    }


def evaluate_run_summary(
    summary: dict[str, Any],
    expected_ids: list[str],
    *,
    expected_os: str | None = None,
    expected_sha: str | None = None,
) -> tuple[bool, list[str]]:
    reasons: list[str] = []
    if not isinstance(summary, dict):
        return False, ["Summary payload is not a JSON object"]
    if not expected_ids:
        return False, ["Expected suite list cannot be empty"]
    os_val = summary.get("os")
    if os_val not in ALL_OS:
        reasons.append(f"Invalid or unknown summary OS: {os_val!r}")
    if expected_os and os_val != expected_os:
        reasons.append(f"OS mismatch: expected {expected_os!r}, got {os_val!r}")
    if expected_sha and summary.get("sha") != expected_sha:
        reasons.append(f"SHA mismatch: expected {expected_sha!r}, got {summary.get('sha')!r}")

    raw_results = summary.get("results")
    if not isinstance(raw_results, list) or len(raw_results) == 0:
        reasons.append("Missing, non-list, or empty 'results' field")
        return False, reasons

    by_id: dict[str, dict[str, Any]] = {}
    for entry in raw_results:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str) or not entry["id"]:
            reasons.append(f"Malformed result entry: {entry!r}")
            continue
        sid = entry["id"]
        if sid in by_id:
            reasons.append(f"Duplicate suite result for {sid!r}")
            continue
        by_id[sid] = entry

    expected_set = set(expected_ids)
    actual_set = set(by_id.keys())
    for missing in sorted(expected_set - actual_set):
        reasons.append(f"Missing mandatory suite result: {missing}")
    for unknown in sorted(actual_set - expected_set):
        reasons.append(f"Unexpected/unknown suite result: {unknown}")

    for sid in expected_ids:
        entry = by_id.get(sid)
        if not entry:
            continue
        exit_code = entry.get("exit_code")
        if isinstance(exit_code, bool) or not isinstance(exit_code, int):
            reasons.append(f"Suite {sid} has non-integer exit_code: {exit_code!r}")
            continue
        if "duration_s" in entry:
            dur = entry["duration_s"]
            if isinstance(dur, bool) or not isinstance(dur, (int, float)) or not math.isfinite(float(dur)) or float(dur) < 0.0:
                reasons.append(f"Suite {sid} has invalid duration_s: {dur!r}")
                continue
        if entry.get("status") != "PASS" or exit_code != 0:
            reasons.append(
                f"Suite {sid} non-pass: status={entry.get('status')!r}, exit_code={exit_code!r}"
            )

    return len(reasons) == 0, reasons


def format_markdown_summary(summary: dict[str, Any], passed: bool, reasons: list[str]) -> str:
    mode_label = "TARGETED PARTIAL RUN" if summary.get("mode") == "targeted" else "FULL SUITE RUN"
    lines = [
        f"## PreBase CI Verification Summary ({summary.get('os')}, {summary.get('arch')}) — {mode_label}",
        "",
        f"- **Result:** {'PASS' if passed else 'FAIL'}",
        f"- **Mode:** `{summary.get('mode') or 'full'}`",
        f"- **Commit SHA:** `{summary.get('sha') or 'local-archive/unknown'}`",
        f"- **Binary SHA-256:** `{summary.get('binary_sha256') or 'none'}`",
        f"- **Suites Executed:** {len(summary.get('results', []))}",
        "",
        "| Suite ID | Category | Status | Exit | Duration (s) |",
        "|---|---|---|---:|---:|",
    ]
    for r in summary.get("results", []):
        lines.append(
            f"| `{r.get('id')}` | {r.get('category')} | **{r.get('status')}** | {r.get('exit_code')} | {r.get('duration_s')} |"
        )
    if reasons:
        lines.append("")
        lines.append("### Failure Reasons")
        for reason in reasons:
            lines.append(f"- {reason}")
    lines.append("")
    return "\n".join(lines)


def run_suites(
    *,
    target_os: str,
    bin_path: Path | None,
    sha: str,
    suite_ids: list[str] | None = None,
    categories: list[str] | None = None,
    summary_json: Path | None = None,
    step_summary_path: Path | None = None,
    suites: tuple[SuiteSpec, ...] | None = None,
    root_dir: Path | None = None,
) -> int:
    base_root = ROOT_DIR if root_dir is None else root_dir
    validate_inventory(root_dir=base_root, suites=suites)
    if os.environ.get("GITHUB_ACTIONS") == "true" and suites is None:
        actual_host = detect_os()
        if target_os != actual_host:
            raise ValueError(f"CI lane OS mismatch: requested {target_os!r} on host {actual_host!r}")
        if (base_root / ".git").exists() and sha:
            head_res = subprocess.run(
                ["git", "rev-parse", "HEAD"],
                cwd=str(base_root),
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            if head_res.returncode == 0 and head_res.stdout.strip() != sha:
                raise ValueError(f"CI SHA mismatch: --sha {sha!r} != git HEAD {head_res.stdout.strip()!r}")

    selected = suites_for_os(target_os, suites=suites)
    is_targeted = bool(categories or suite_ids)
    if categories:
        cat_set = set(categories)
        selected = [s for s in selected if s.category in cat_set]
    if suite_ids:
        wanted = set(suite_ids)
        selected = [s for s in selected if s.id in wanted]
        missing_wanted = sorted(wanted - {s.id for s in selected})
        if missing_wanted:
            raise ValueError(f"Unknown or unsupported suite ID(s) for {target_os}: {missing_wanted}")
    if not selected:
        raise ValueError(f"Filter matched 0 suites for {target_os}")

    needs_bin = any(s.requires_binary for s in selected)
    resolved_bin: Path | None = None
    binary_sha256: str | None = None
    binary_version: str | None = None
    bin_error: str | None = None

    if needs_bin:
        if bin_path is None:
            exe = "prebase.exe" if target_os == "windows" else "prebase"
            bin_path = ROOT_DIR / "target" / "release" / exe
        resolved_bin = bin_path.resolve()
        if not resolved_bin.is_file():
            bin_error = f"Missing built binary at {resolved_bin}"
        else:
            binary_sha256 = hashlib.sha256(resolved_bin.read_bytes()).hexdigest()
            ver = subprocess.run([str(resolved_bin), "--version"], capture_output=True, text=True, timeout=15)
            if ver.returncode != 0:
                bin_error = f"Binary --version failed ({ver.returncode}): {ver.stderr.strip()}"
            else:
                binary_version = ver.stdout.strip()

    env = dict(os.environ)
    env["PYTHONUNBUFFERED"] = "1"
    env["NO_COLOR"] = "1"
    if resolved_bin is not None:
        env["PREBASE_BIN"] = str(resolved_bin)

    results: list[dict[str, Any]] = []
    for spec in selected:
        if spec.requires_binary and bin_error is not None:
            results.append(
                {
                    "id": spec.id,
                    "script": spec.script,
                    "category": spec.category,
                    "status": "BLOCKED",
                    "exit_code": -1,
                    "duration_s": 0.0,
                    "error": bin_error,
                }
            )
            continue
        results.append(
            run_single_suite(
                spec,
                python_exe=sys.executable,
                bin_path=resolved_bin,
                base_env=env,
                cwd=base_root,
                root_dir=base_root,
            )
        )

    summary: dict[str, Any] = {
        "schema_version": "1.0.0",
        "mode": "targeted" if is_targeted else "full",
        "os": target_os,
        "arch": platform.machine(),
        "sha": sha or "local-archive/unknown",
        "binary_path": str(resolved_bin) if resolved_bin else None,
        "binary_sha256": binary_sha256,
        "binary_version": binary_version,
        "results": results,
    }
    passed, reasons = evaluate_run_summary(
        summary,
        [s.id for s in selected],
        expected_os=target_os,
        expected_sha=sha or None,
    )
    summary["passed"] = passed
    summary["failure_reasons"] = reasons

    if summary_json is not None:
        summary_json.parent.mkdir(parents=True, exist_ok=True)
        summary_json.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")

    md = format_markdown_summary(summary, passed, reasons)
    if step_summary_path is not None:
        step_summary_path.parent.mkdir(parents=True, exist_ok=True)
        with step_summary_path.open("a", encoding="utf-8") as fh:
            fh.write(md)

    print(md, flush=True)
    return 0 if passed else 1


def main() -> None:
    parser = argparse.ArgumentParser(description="PreBase CI suite inventory and runner")
    parser.add_argument("--list", action="store_true", help="Print JSON inventory and exit")
    parser.add_argument("--validate-inventory", action="store_true", help="Validate suite inventory and exit")
    parser.add_argument("--os", default=None, choices=ALL_OS, help="Target OS lane")
    parser.add_argument("--bin", type=Path, default=None, help="Absolute or relative path to compiled prebase binary")
    parser.add_argument("--sha", default=os.environ.get("GITHUB_SHA", ""), help="Commit SHA being verified")
    parser.add_argument("--category", action="append", dest="categories", help="Filter by category")
    parser.add_argument("--suite", action="append", dest="suites", help="Run specific suite ID(s)")
    parser.add_argument("--summary-json", type=Path, default=None, help="Write machine-readable summary JSON")
    args = parser.parse_args()

    validate_inventory()
    if args.validate_inventory:
        print(f"[PASS] Verified CI inventory ({len(SUITES)} suites)")
        return

    target_os = args.os or detect_os()
    if args.list:
        payload = [asdict(s) for s in suites_for_os(target_os)]
        print(json.dumps(payload, indent=2))
        return

    step_summary_env = os.environ.get("GITHUB_STEP_SUMMARY", "").strip()
    step_summary_path = Path(step_summary_env) if step_summary_env else None
    code = run_suites(
        target_os=target_os,
        bin_path=args.bin,
        sha=args.sha,
        suite_ids=args.suites,
        categories=args.categories,
        summary_json=args.summary_json,
        step_summary_path=step_summary_path,
    )
    sys.exit(code)


if __name__ == "__main__":
    main()
