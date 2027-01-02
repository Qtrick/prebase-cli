#!/usr/bin/env python3
"""
PreBase CLI — Fail-Closed Publication Preflight & Public Registry Integrity Verifier

Pure/read-only verification of:
1. Exact tag -> commit SHA -> main reachability -> exact-SHA source CI -> exact-SHA rehearsal ->
   exact tag-run attempt -> immutable artifact digests -> release gate -> draft assets.
2. Offline manifest & 4-tarball verification inside the OIDC publish job (zero code execution).
3. Public npm registry (`https://registry.npmjs.org/`) byte-for-byte metadata, SHA-256,
   SHA-512 SRI, repository parity, and dist-tag verification (native-first, launcher-last).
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
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from typing import Any, Callable

ROOT_DIR = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "scripts"))
import generate_distribution as gd  # noqa: E402
import rehearse_npm_distribution as rnd  # noqa: E402
import verify_release_artifacts as vra  # noqa: E402

OFFICIAL_NPM_REGISTRY = "https://registry.npmjs.org"

PUBLISH_ORDER: tuple[str, ...] = (
    "@prebase/cli-darwin-arm64",
    "@prebase/cli-linux-x64-gnu",
    "@prebase/cli-win32-x64",
    "@prebase/cli",
)

REQUIRED_CI_JOBS = frozenset(
    {
        "Test & Lint (ubuntu-latest)",
        "Test & Lint (macos-latest)",
        "Test & Lint (windows-latest)",
        "CI Aggregate Gate",
    }
)

REQUIRED_TAG_JOBS = frozenset(
    {
        "Verify Before Packaging (Exact-SHA CI Gate)",
        "Build Release Asset (aarch64-apple-darwin)",
        "Build Release Asset (x86_64-unknown-linux-gnu)",
        "Build Release Asset (x86_64-pc-windows-msvc)",
        "Assemble Release Manifest & 4 npm Tarballs",
        "Clean-Machine npm Install Check (linux-x64)",
        "Clean-Machine npm Install Check (macos-arm64)",
        "Clean-Machine npm Install Check (windows-x64)",
        "Release Readiness Aggregate Gate",
        "Create Draft GitHub Release (Tag Push Only)",
    }
)


def _validate_sha256_hex(val: str, label: str) -> str:
    cleaned = val.strip().lower()
    if not re.fullmatch(r"[0-9a-f]{64}", cleaned):
        raise ValueError(f"Invalid {label} SHA-256 hex digest: {val!r}")
    return cleaned


def _validate_pos_int(val: Any, label: str) -> int:
    try:
        num = int(str(val).strip())
    except ValueError as exc:
        raise ValueError(f"Invalid positive integer for {label}: {val!r}") from exc
    if num <= 0:
        raise ValueError(f"{label} must be > 0, got {num}")
    return num


class _NoUnexpectedRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, allowed_hosts: set[str]) -> None:
        self.allowed_hosts = allowed_hosts

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        parsed = urllib.parse.urlparse(newurl)
        if parsed.scheme != "https" or parsed.netloc not in self.allowed_hosts:
            raise ValueError(f"Blocked unexpected redirect to untrusted host: {newurl}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def default_http_fetch(url: str, *, allow_test_http: bool = False) -> tuple[int, bytes]:
    parsed = urllib.parse.urlparse(url)
    allowed_hosts = {"registry.npmjs.org"}
    if allow_test_http and parsed.scheme == "http" and parsed.hostname == "127.0.0.1":
        opener = urllib.request.build_opener()
    else:
        if parsed.scheme != "https" or parsed.netloc not in allowed_hosts:
            raise ValueError(f"Refusing non-official registry URL: {url}")
        opener = urllib.request.build_opener(_NoUnexpectedRedirectHandler(allowed_hosts))

    req = urllib.request.Request(url, headers={"Accept": "application/json, application/octet-stream"})
    try:
        with opener.open(req, timeout=20) as resp:
            return int(resp.status), resp.read()
    except urllib.error.HTTPError as err:
        return int(err.code), err.read()


def default_gh_api_json(endpoint: str) -> Any:
    res = subprocess.run(
        ["gh", "api", endpoint],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(f"gh api {endpoint} failed ({res.returncode}): {res.stderr.strip()}")
    return json.loads(res.stdout)


def default_gh_download_artifact(repo: str, artifact_id: int, dest_dir: pathlib.Path) -> None:
    res = subprocess.run(
        ["gh", "api", f"repos/{repo}/actions/artifacts/{artifact_id}/zip"],
        capture_output=True,
        check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(
            f"Failed downloading artifact {artifact_id}: {res.stderr.decode('utf-8', errors='replace').strip()}"
        )
    dest_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(res.stdout), "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            gd._validate_archive_member_path(info.filename, info.filename, pathlib.Path(f"artifact-{artifact_id}.zip"))
            out_path = dest_dir / info.filename
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_bytes(zf.read(info))


def find_release_by_tag(
    repo: str, tag_name: str, gh_json: Callable[[str], Any]
) -> dict[str, Any] | None:
    """Locate a draft or published GitHub Release for `tag_name`.

    GitHub's `/releases/tags/{tag}` endpoint returns 404 for draft releases, so
    we list `repos/{repo}/releases` first (visible to push/write tokens) and
    fall back to `/releases/tags/{tag}` for published releases beyond page 1.
    """
    releases_doc = gh_json(f"repos/{repo}/releases?per_page=100")
    if isinstance(releases_doc, list):
        matches = [r for r in releases_doc if isinstance(r, dict) and r.get("tag_name") == tag_name]
        if len(matches) > 1:
            raise ValueError(f"Multiple GitHub releases/drafts found for tag {tag_name!r}: {len(matches)}")
        if len(matches) == 1:
            return matches[0]
    try:
        rel_doc = gh_json(f"repos/{repo}/releases/tags/{urllib.parse.quote(tag_name, safe='')}")
        if isinstance(rel_doc, dict):
            return rel_doc
    except RuntimeError:
        return None
    return None


def resolve_tag_commit_sha(repo: str, tag_name: str, gh_json: Callable[[str], Any]) -> str:
    ref_doc = gh_json(f"repos/{repo}/git/ref/tags/{urllib.parse.quote(tag_name, safe='')}")
    obj = ref_doc.get("object") or {}
    obj_type = obj.get("type")
    obj_sha = obj.get("sha")
    if obj_type == "commit" and isinstance(obj_sha, str):
        return obj_sha
    if obj_type == "tag" and isinstance(obj_sha, str):
        tag_doc = gh_json(f"repos/{repo}/git/tags/{obj_sha}")
        inner = tag_doc.get("object") or {}
        if inner.get("type") == "commit" and isinstance(inner.get("sha"), str):
            return inner["sha"]
    raise ValueError(f"Could not resolve tag {tag_name!r} to a commit SHA: {ref_doc!r}")


def verify_commit_on_main(repo: str, commit_sha: str, gh_json: Callable[[str], Any]) -> None:
    cmp_doc = gh_json(f"repos/{repo}/compare/main...{commit_sha}")
    status = cmp_doc.get("status")
    ahead_by = cmp_doc.get("ahead_by")
    if ahead_by != 0 or status not in ("identical", "behind"):
        raise ValueError(
            f"Commit {commit_sha} is not reachable on refs/heads/main (status={status!r}, ahead_by={ahead_by!r})"
        )


def verify_exact_sha_source_ci(repo: str, commit_sha: str, gh_json: Callable[[str], Any]) -> dict[str, Any]:
    runs_doc = gh_json(
        f"repos/{repo}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha={commit_sha}&per_page=20"
    )
    for run in runs_doc.get("workflow_runs", []):
        if (
            run.get("head_sha") == commit_sha
            and run.get("head_branch") == "main"
            and run.get("event") == "push"
            and run.get("status") == "completed"
            and run.get("conclusion") == "success"
        ):
            run_id = run["id"]
            attempt = run.get("run_attempt", 1)
            jobs_doc = gh_json(f"repos/{repo}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=50")
            jobs = {j["name"]: j.get("conclusion") for j in jobs_doc.get("jobs", [])}
            if all(jobs.get(name) == "success" for name in REQUIRED_CI_JOBS):
                return {"run_id": run_id, "run_attempt": attempt, "url": run.get("html_url")}
    raise ValueError(f"No passing 4/4 push CI run on main found for exact SHA {commit_sha}")


def verify_exact_sha_rehearsal(repo: str, commit_sha: str, gh_json: Callable[[str], Any]) -> dict[str, Any]:
    runs_doc = gh_json(
        f"repos/{repo}/actions/workflows/release.yml/runs?event=workflow_dispatch&branch=main&head_sha={commit_sha}&per_page=20"
    )
    for run in runs_doc.get("workflow_runs", []):
        if (
            run.get("head_sha") == commit_sha
            and run.get("head_branch") == "main"
            and run.get("event") == "workflow_dispatch"
            and run.get("status") == "completed"
            and run.get("conclusion") == "success"
        ):
            run_id = run["id"]
            attempt = run.get("run_attempt", 1)
            jobs_doc = gh_json(f"repos/{repo}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=50")
            jobs = {j["name"]: j.get("conclusion") for j in jobs_doc.get("jobs", [])}
            if (
                jobs.get("Release Readiness Aggregate Gate") == "success"
                and jobs.get("Create Draft GitHub Release (Tag Push Only)") == "skipped"
                and all(
                    jobs.get(name) == "success"
                    for name in REQUIRED_TAG_JOBS
                    if name != "Create Draft GitHub Release (Tag Push Only)"
                )
            ):
                return {"run_id": run_id, "run_attempt": attempt, "url": run.get("html_url")}
    raise ValueError(f"No passing non-publishing Release rehearsal on main found for exact SHA {commit_sha}")


def verify_registry_package_state(
    pkg_name: str,
    *,
    expected_version: str,
    expected_tarball_rec: dict[str, Any],
    expected_manifest_target: dict[str, Any] | None = None,
    registry_base: str = OFFICIAL_NPM_REGISTRY,
    http_fetch: Callable[[str], tuple[int, bytes]] | None = None,
    forbid_latest: bool = False,
    expect_latest: bool = False,
    require_version_present: bool = False,
    source_root: pathlib.Path = ROOT_DIR,
) -> dict[str, Any]:
    fetcher = http_fetch or (lambda u: default_http_fetch(u, allow_test_http=False))
    encoded = urllib.parse.quote(pkg_name, safe="")
    status, raw = fetcher(f"{registry_base.rstrip('/')}/{encoded}")
    if status == 404:
        if require_version_present:
            raise ValueError(f"Public npm package {pkg_name!r} returned HTTP 404")
        return {"name": pkg_name, "exists": False, "version_exists": False, "dist_tags": {}}
    if status != 200:
        raise ValueError(f"Unexpected npm registry HTTP {status} for {pkg_name!r}")

    packument = json.loads(raw.decode("utf-8"))
    if packument.get("name") != pkg_name:
        raise ValueError(f"Registry packument name mismatch: {packument.get('name')!r} != {pkg_name!r}")
    dist_tags = packument.get("dist-tags") or {}
    versions = packument.get("versions") or {}

    if forbid_latest and dist_tags.get("latest") == expected_version:
        raise ValueError(
            f"Unexpected public 'latest' dist-tag pointing to candidate {pkg_name}@{expected_version}: {dist_tags}"
        )
    if expect_latest and dist_tags.get("latest") != expected_version:
        raise ValueError(
            f"Expected 'latest' dist-tag on {pkg_name} to be {expected_version!r}, got {dist_tags.get('latest')!r}"
        )

    if expected_version not in versions:
        if require_version_present:
            raise ValueError(f"Public npm registry missing {pkg_name}@{expected_version}")
        return {
            "name": pkg_name,
            "exists": True,
            "version_exists": False,
            "dist_tags": dist_tags,
        }

    vdoc = versions[expected_version]
    dist = vdoc.get("dist") or {}
    if dist.get("integrity") != expected_tarball_rec["integrity"]:
        raise ValueError(
            f"Registry {pkg_name}@{expected_version} dist.integrity mismatch: "
            f"{dist.get('integrity')!r} != {expected_tarball_rec['integrity']!r}"
        )
    tarball_url = dist.get("tarball")
    if not isinstance(tarball_url, str) or not tarball_url.startswith(f"{registry_base.rstrip('/')}/"):
        raise ValueError(f"Unexpected registry tarball URL for {pkg_name}@{expected_version}: {tarball_url!r}")

    t_status, t_bytes = fetcher(tarball_url)
    if t_status != 200:
        raise ValueError(f"Failed fetching public tarball {tarball_url} (HTTP {t_status})")
    actual_sha256 = gd.compute_sha256_bytes(t_bytes)
    actual_sri = gd.compute_sha512_sri_bytes(t_bytes)
    if actual_sha256 != expected_tarball_rec["sha256"] or len(t_bytes) != expected_tarball_rec["size_bytes"]:
        raise ValueError(
            f"Public tarball byte/SHA mismatch for {pkg_name}@{expected_version}: "
            f"sha={actual_sha256} len={len(t_bytes)} != sha={expected_tarball_rec['sha256']} len={expected_tarball_rec['size_bytes']}"
        )
    if actual_sri != expected_tarball_rec["integrity"]:
        raise ValueError(f"Public tarball SRI mismatch for {pkg_name}@{expected_version}")

    # Verify full packed tarball contents & metadata
    with tempfile.TemporaryDirectory(prefix="prebase-pub-verify-") as tmp:
        tgz_path = pathlib.Path(tmp) / expected_tarball_rec["tarball"]
        tgz_path.write_bytes(t_bytes)
        if pkg_name == gd.LAUNCHER_PKG_NAME:
            gd.verify_npm_tarball(
                tgz_path,
                expected_name=gd.LAUNCHER_PKG_NAME,
                expected_version=expected_version,
                expected_files=["package.json", "bin/prebase.js", "README.md", "LICENSE", "NOTICE.md"],
                expected_exec_paths={"package/bin/prebase.js"},
                expected_opt_deps={spec["npm_pkg"]: expected_version for spec in gd.TARGETS.values()},
                source_root=source_root,
                verify_launcher_bytes=(expected_version == gd.read_cargo_version(source_root)),
            )
        else:
            triple = next(t for t, s in gd.TARGETS.items() if s["npm_pkg"] == pkg_name)
            spec = gd.TARGETS[triple]
            exec_paths = {f"package/bin/{spec['bin']}"} if spec["format"] == "tar.gz" else set()
            expected_bin_sha = (
                expected_manifest_target.get("binary_sha256")
                if expected_manifest_target
                else expected_tarball_rec.get("binary_sha256")
            )
            gd.verify_npm_tarball(
                tgz_path,
                expected_name=pkg_name,
                expected_version=expected_version,
                expected_files=["package.json", f"bin/{spec['bin']}", "LICENSE", "NOTICE.md"],
                expected_exec_paths=exec_paths,
                expected_binary_member=f"package/bin/{spec['bin']}",
                expected_binary_sha256=expected_bin_sha,
                expected_target=triple,
                expected_os=spec["npm_os"],
                expected_cpu=spec["npm_cpu"],
                expected_libc=spec["npm_libc"],
                source_root=source_root,
            )

    return {
        "name": pkg_name,
        "exists": True,
        "version_exists": True,
        "dist_tags": dist_tags,
        "tarball_url": tarball_url,
        "sha256": actual_sha256,
        "integrity": actual_sri,
        "size_bytes": len(t_bytes),
    }


def run_publish_preflight(
    *,
    repo: str,
    version: str,
    tag_run_id: int,
    tag_run_attempt: int,
    expected_manifest_sha256: str,
    work_dir: pathlib.Path,
    gh_json: Callable[[str], Any] = default_gh_api_json,
    gh_download: Callable[[str, int, pathlib.Path], None] = default_gh_download_artifact,
    registry_base: str = OFFICIAL_NPM_REGISTRY,
    http_fetch: Callable[[str], tuple[int, bytes]] | None = None,
    check_registry: bool = True,
    source_root: pathlib.Path = ROOT_DIR,
) -> dict[str, Any]:
    ver = gd.validate_strict_semver(version)
    tag_name = f"v{ver}"
    run_id = _validate_pos_int(tag_run_id, "tag_run_id")
    attempt = _validate_pos_int(tag_run_attempt, "tag_run_attempt")
    manifest_sha = _validate_sha256_hex(expected_manifest_sha256, "manifest_sha256")

    # 1. Tag -> commit SHA -> main reachability
    approved_sha = resolve_tag_commit_sha(repo, tag_name, gh_json)
    verify_commit_on_main(repo, approved_sha, gh_json)

    # 2. Exact-SHA source CI and manual non-publishing rehearsal
    ci_info = verify_exact_sha_source_ci(repo, approved_sha, gh_json)
    rehearsal_info = verify_exact_sha_rehearsal(repo, approved_sha, gh_json)

    # 3. Exact tag-run attempt verification
    latest_run = gh_json(f"repos/{repo}/actions/runs/{run_id}")
    if int(latest_run.get("run_attempt", 0)) != attempt:
        raise ValueError(
            f"Tag run {run_id} current run_attempt={latest_run.get('run_attempt')!r} != requested attempt={attempt}"
        )
    attempt_run = gh_json(f"repos/{repo}/actions/runs/{run_id}/attempts/{attempt}")
    if attempt_run.get("event") != "push" or attempt_run.get("head_branch") != tag_name:
        raise ValueError(
            f"Tag run {run_id} must be a push on {tag_name!r}, got event={attempt_run.get('event')!r} branch={attempt_run.get('head_branch')!r}"
        )
    if attempt_run.get("head_sha") != approved_sha:
        raise ValueError(
            f"Tag run {run_id} head_sha {attempt_run.get('head_sha')!r} != tag SHA {approved_sha!r}"
        )
    if attempt_run.get("status") != "completed" or attempt_run.get("conclusion") != "success":
        raise ValueError(
            f"Tag run {run_id} attempt {attempt} is not passing: status={attempt_run.get('status')!r} conclusion={attempt_run.get('conclusion')!r}"
        )
    if not str(attempt_run.get("path", "")).endswith(".github/workflows/release.yml"):
        raise ValueError(f"Tag run {run_id} unexpected workflow path: {attempt_run.get('path')!r}")

    tag_jobs_doc = gh_json(f"repos/{repo}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=50")
    tag_jobs = {j["name"]: j.get("conclusion") for j in tag_jobs_doc.get("jobs", [])}
    missing_tag_jobs = [name for name in sorted(REQUIRED_TAG_JOBS) if tag_jobs.get(name) != "success"]
    if missing_tag_jobs:
        raise ValueError(f"Tag run {run_id} attempt {attempt} failed/missing required jobs: {missing_tag_jobs}")

    # 4. Exact immutable artifacts from that attempt
    arts_doc = gh_json(f"repos/{repo}/actions/runs/{run_id}/attempts/{attempt}/artifacts?per_page=50")
    artifacts_by_name: dict[str, dict[str, Any]] = {}
    for art in arts_doc.get("artifacts", []):
        if art.get("expired"):
            raise ValueError(f"Tag run {run_id} artifact {art.get('name')!r} has expired")
        artifacts_by_name[art["name"]] = art

    required_gate_arts = (
        "release-distribution-manifests",
        "npm-rehearsal-linux-x64",
        "npm-rehearsal-macos-arm64",
        "npm-rehearsal-windows-x64",
    )
    for req_name in required_gate_arts:
        if req_name not in artifacts_by_name:
            raise ValueError(f"Tag run {run_id} attempt {attempt} missing required artifact {req_name!r}")

    audit_dir = work_dir / "gate-audit"
    if audit_dir.exists():
        shutil.rmtree(audit_dir)
    for art_name in required_gate_arts:
        gh_download(repo, int(artifacts_by_name[art_name]["id"]), audit_dir / art_name)

    gate_res = vra.verify_release_gate_bundle(
        audit_dir,
        expected_sha=approved_sha,
        expected_version=ver,
        source_root=source_root,
    )
    if gate_res["manifest_sha256"] != manifest_sha:
        raise ValueError(
            f"Tag run manifest SHA-256 {gate_res['manifest_sha256']} != expected {manifest_sha}"
        )

    manifest_path = audit_dir / "release-distribution-manifests" / "release-manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    # 5. Verify draft release asset inventory & sizes/digests when visible to caller token
    draft_verified = False
    rel_doc = find_release_by_tag(repo, tag_name, gh_json)
    if rel_doc is not None:
        if not rel_doc.get("draft"):
            raise ValueError(f"GitHub Release {tag_name} is already published (draft=false)")
        expected_asset_sizes: dict[str, int] = {
            "release-manifest.json": len(manifest_path.read_bytes()),
        }
        for t in manifest["targets"].values():
            expected_asset_sizes[t["archive_name"]] = int(t["size_bytes"])
            # .sha256 sidecar is small text; check presence
            expected_asset_sizes[f"{t['archive_name']}.sha256"] = -1
        for p in manifest["npm_packages"].values():
            expected_asset_sizes[p["tarball"]] = int(p["size_bytes"])

        draft_assets = {a["name"]: a for a in rel_doc.get("assets", [])}
        if set(draft_assets.keys()) != set(expected_asset_sizes.keys()):
            raise ValueError(
                f"Draft GitHub release assets mismatch: {sorted(draft_assets.keys())} != {sorted(expected_asset_sizes.keys())}"
            )
        for aname, exp_size in expected_asset_sizes.items():
            if exp_size >= 0 and int(draft_assets[aname].get("size", -1)) != exp_size:
                raise ValueError(f"Draft asset {aname} size mismatch")
        draft_verified = True

    # 6. Read-only public registry collision/state check
    registry_states: dict[str, Any] = {}
    if check_registry:
        for pkg_name in PUBLISH_ORDER:
            triple_target = next(
                (manifest["targets"][t] for t, s in gd.TARGETS.items() if s["npm_pkg"] == pkg_name),
                None,
            )
            registry_states[pkg_name] = verify_registry_package_state(
                pkg_name,
                expected_version=ver,
                expected_tarball_rec=manifest["npm_packages"][pkg_name],
                expected_manifest_target=triple_target,
                registry_base=registry_base,
                http_fetch=http_fetch,
                source_root=source_root,
            )

    return {
        "passed": True,
        "repo": repo,
        "version": ver,
        "tag": tag_name,
        "approved_sha": approved_sha,
        "ci_run": ci_info,
        "rehearsal_run": rehearsal_info,
        "tag_run_id": run_id,
        "tag_run_attempt": attempt,
        "manifest_sha256": manifest_sha,
        "manifest_artifact_id": int(artifacts_by_name["release-distribution-manifests"]["id"]),
        "manifest_artifact_digest": artifacts_by_name["release-distribution-manifests"].get("digest"),
        "draft_verified": draft_verified,
        "publish_order": list(PUBLISH_ORDER),
        "registry_states": registry_states,
    }


def verify_tarball_dir_for_publish(
    *,
    manifests_dir: pathlib.Path,
    expected_version: str,
    expected_sha: str,
    expected_manifest_sha256: str,
    source_root: pathlib.Path = ROOT_DIR,
) -> dict[str, Any]:
    manifest_path = manifests_dir / "release-manifest.json"
    tarballs_dir = manifests_dir / "npm"
    manifest, verified, actual_sha = rnd.validate_tarballs_set(
        tarballs_dir=tarballs_dir,
        expected_version=expected_version,
        manifest_path=manifest_path,
        expected_sha=expected_sha,
        source_root=source_root,
    )
    exp_msha = _validate_sha256_hex(expected_manifest_sha256, "manifest_sha256")
    if actual_sha != exp_msha:
        raise ValueError(f"Offline manifest SHA-256 mismatch: {actual_sha} != {exp_msha}")
    ordered_tarballs = [
        {"name": pkg, "tarball": str(tarballs_dir / verified[pkg]["tarball"]), **verified[pkg]}
        for pkg in PUBLISH_ORDER
    ]
    return {
        "passed": True,
        "version": expected_version,
        "source_commit": expected_sha,
        "manifest_sha256": actual_sha,
        "ordered_tarballs": ordered_tarballs,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="PreBase CLI Publication Preflight & Public Registry Verifier")
    parser.add_argument("--check-preflight", action="store_true", help="Run read-only GitHub + manifest + registry preflight")
    parser.add_argument("--verify-tarball-dir", type=pathlib.Path, default=None, help="Verify offline manifests dir prior to publish")
    parser.add_argument("--verify-public-package", default=None, help="Verify a single published npm package against manifest")
    parser.add_argument("--repo", default="Qtrick/prebase-cli", help="GitHub owner/repo")
    parser.add_argument("--version", default=None, help="Release version (X.Y.Z)")
    parser.add_argument("--tag-run-id", default=None, help="Approved tag release.yml run ID")
    parser.add_argument("--tag-run-attempt", default="1", help="Approved tag release.yml run attempt")
    parser.add_argument("--manifest-sha256", default=None, help="Expected release-manifest.json SHA-256")
    parser.add_argument("--expected-sha", default=None, help="Expected source commit SHA")
    parser.add_argument("--manifest", type=pathlib.Path, default=None, help="Path to release-manifest.json for --verify-public-package")
    parser.add_argument("--work-dir", type=pathlib.Path, default=None, help="Working directory for preflight downloads")
    parser.add_argument("--forbid-latest", action="store_true", help="Fail if public 'latest' dist-tag points to expected version")
    parser.add_argument("--expect-latest", action="store_true", help="Require public 'latest' dist-tag to point to expected version")
    args = parser.parse_args()

    if args.check_preflight:
        if not args.version or not args.tag_run_id or not args.manifest_sha256:
            parser.error("--check-preflight requires --version, --tag-run-id, and --manifest-sha256")
        wd = args.work_dir or pathlib.Path(tempfile.mkdtemp(prefix="prebase-preflight-"))
        res = run_publish_preflight(
            repo=args.repo,
            version=args.version,
            tag_run_id=int(args.tag_run_id),
            tag_run_attempt=int(args.tag_run_attempt),
            expected_manifest_sha256=args.manifest_sha256,
            work_dir=wd,
        )
        print(json.dumps(res, indent=2))
        return

    if args.verify_tarball_dir:
        if not args.version or not args.expected_sha or not args.manifest_sha256:
            parser.error("--verify-tarball-dir requires --version, --expected-sha, and --manifest-sha256")
        res = verify_tarball_dir_for_publish(
            manifests_dir=args.verify_tarball_dir,
            expected_version=args.version,
            expected_sha=args.expected_sha,
            expected_manifest_sha256=args.manifest_sha256,
        )
        print(json.dumps(res, indent=2))
        return

    if args.verify_public_package:
        if not args.manifest or not args.version:
            parser.error("--verify-public-package requires --manifest and --version")
        manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
        pkg_name = args.verify_public_package
        triple_target = next(
            (manifest["targets"][t] for t, s in gd.TARGETS.items() if s["npm_pkg"] == pkg_name),
            None,
        )
        res = verify_registry_package_state(
            pkg_name,
            expected_version=args.version,
            expected_tarball_rec=manifest["npm_packages"][pkg_name],
            expected_manifest_target=triple_target,
            registry_base=OFFICIAL_NPM_REGISTRY,
            forbid_latest=args.forbid_latest,
            expect_latest=args.expect_latest,
            require_version_present=True,
        )
        print(json.dumps(res, indent=2))
        return

    parser.print_help()


if __name__ == "__main__":
    main()
