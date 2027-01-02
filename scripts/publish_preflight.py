#!/usr/bin/env python3
"""
PreBase CLI — Fail-Closed Publication Preflight & Public Registry Integrity Verifier

Pure/read-only verification of:
1. Exact tag -> commit SHA -> main reachability -> exact-SHA source CI -> exact-SHA rehearsal ->
   exact tag-run attempt -> documented run-scoped artifact API with attempt-aware names & digests
   -> release gate -> draft release SHA-256 asset verification.
2. Shared authority resolution for both `publish.yml` and `verify-public-npm.yml`.
3. Offline manifest & 4-tarball verification keeping canonical basename `tarball` separate from
   resolved regular-file `tarball_path` (prevents dict-expansion overwrite bug).
4. Public npm registry (`https://registry.npmjs.org/`) packument metadata parity, byte-for-byte
   SHA-256, SHA-512 SRI, dist-tag checks, and explicit resumable candidate publish planning.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import re
import shutil
import subprocess
import sys
import tarfile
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

FORBIDDEN_DEP_FIELDS = (
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "bundleDependencies",
    "bundledDependencies",
)

MAX_API_JSON_BYTES = 16 * 1024 * 1024
MAX_ARTIFACT_ZIP_BYTES = 256 * 1024 * 1024
MAX_ARTIFACT_MEMBER_BYTES = 128 * 1024 * 1024
MAX_ARTIFACT_EXPANDED_BYTES = 512 * 1024 * 1024
MAX_ARTIFACT_MEMBERS = 64
MAX_HTTP_JSON_BYTES = 16 * 1024 * 1024
MAX_HTTP_TARBALL_BYTES = 128 * 1024 * 1024
MAX_HTTP_ERROR_BYTES = 64 * 1024
MAX_PAGINATION_PAGES = 10


def _validate_sha256_hex(val: str, label: str) -> str:
    cleaned = val.strip().lower()
    if not re.fullmatch(r"[0-9a-f]{64}", cleaned):
        raise ValueError(f"Invalid {label} SHA-256 hex digest: {val!r}")
    return cleaned


def _normalize_api_sha256_digest(val: Any, label: str) -> str | None:
    if val is None:
        return None
    if not isinstance(val, str):
        raise ValueError(f"Invalid {label} digest type: {val!r}")
    cleaned = val.strip().lower()
    if cleaned.startswith("sha256:"):
        cleaned = cleaned[len("sha256:") :]
    if not re.fullmatch(r"[0-9a-f]{64}", cleaned):
        raise ValueError(f"Invalid {label} SHA-256 digest: {val!r}")
    return cleaned


def _validate_pos_int(val: Any, label: str) -> int:
    if isinstance(val, bool):
        raise ValueError(f"Invalid positive integer for {label}: {val!r}")
    try:
        num = int(str(val).strip())
    except ValueError as exc:
        raise ValueError(f"Invalid positive integer for {label}: {val!r}") from exc
    if num <= 0:
        raise ValueError(f"{label} must be > 0, got {num}")
    return num


def _is_http_404_error(exc: Exception) -> bool:
    msg = str(exc)
    return "HTTP 404" in msg or "404 Not Found" in msg or "(status 404)" in msg


def attempt_artifact_name(base_name: str, attempt: int) -> str:
    return f"{base_name}-a{attempt}"


class _NoUnexpectedRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, allowed_hosts: set[str]) -> None:
        self.allowed_hosts = allowed_hosts

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        parsed = urllib.parse.urlparse(newurl)
        if parsed.scheme != "https" or parsed.netloc not in self.allowed_hosts:
            raise ValueError(f"Blocked unexpected redirect to untrusted host: {newurl}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _read_bounded(stream: Any, max_bytes: int, label: str) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = stream.read(65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise ValueError(f"{label}: response exceeded {max_bytes} byte limit")
        chunks.append(chunk)
    return b"".join(chunks)


def default_http_fetch(
    url: str,
    *,
    allow_test_http: bool = False,
    max_bytes: int = MAX_HTTP_TARBALL_BYTES,
) -> tuple[int, bytes]:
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
            content_len = resp.headers.get("Content-Length")
            if content_len and content_len.isdigit() and int(content_len) > max_bytes:
                raise ValueError(f"HTTP Content-Length {content_len} exceeds {max_bytes} bytes for {url}")
            return int(resp.status), _read_bounded(resp, max_bytes, url)
    except urllib.error.HTTPError as err:
        return int(err.code), _read_bounded(err, MAX_HTTP_ERROR_BYTES, f"{url} error")


def default_gh_api_json(endpoint: str) -> Any:
    res = subprocess.run(
        ["gh", "api", endpoint],
        capture_output=True,
        timeout=30,
        check=False,
    )
    if res.returncode != 0:
        err_text = res.stderr.decode("utf-8", errors="replace").strip()[:500]
        raise RuntimeError(f"gh api {endpoint} failed ({res.returncode}): {err_text}")
    if len(res.stdout) > MAX_API_JSON_BYTES:
        raise ValueError(f"gh api {endpoint} response exceeded {MAX_API_JSON_BYTES} bytes")
    return gd.load_strict_json(res.stdout, f"gh:{endpoint}", max_bytes=MAX_API_JSON_BYTES)


def validate_and_extract_artifact_zip(
    zip_path: pathlib.Path,
    dest_dir: pathlib.Path,
    *,
    expected_digest: str | None = None,
    allowed_names: set[str] | None = None,
) -> None:
    """Validate ZIP digest, size/member caps, raw member paths, duplicates, and symlinks before extracting."""
    if dest_dir.exists() or dest_dir.is_symlink():
        raise ValueError(f"Refusing to extract artifact into existing path: {dest_dir}")
    zip_size = zip_path.stat().st_size
    if zip_size > MAX_ARTIFACT_ZIP_BYTES:
        raise ValueError(f"Artifact ZIP {zip_path} exceeds {MAX_ARTIFACT_ZIP_BYTES} bytes ({zip_size})")

    h = hashlib.sha256()
    with zip_path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    actual_sha = h.hexdigest()
    exp_sha = _normalize_api_sha256_digest(expected_digest, "artifact")
    if exp_sha is not None and actual_sha != exp_sha:
        raise ValueError(f"Artifact ZIP SHA-256 mismatch: {actual_sha} != {exp_sha}")

    with zipfile.ZipFile(zip_path, "r") as zf:
        infos = [i for i in zf.infolist() if not i.is_dir()]
        if len(infos) > MAX_ARTIFACT_MEMBERS:
            raise ValueError(f"Artifact ZIP member count {len(infos)} exceeds limit {MAX_ARTIFACT_MEMBERS}")
        seen_raw: set[str] = set()
        seen_casefold: set[str] = set()
        total_expanded = 0
        for info in infos:
            # Reject symlinks / special POSIX modes in external_attr
            mode = (info.external_attr >> 16) & 0o170000
            if mode != 0 and mode != 0o100000:
                raise ValueError(f"Forbidden non-regular entry in artifact ZIP: {info.filename!r} (mode={oct(mode)})")
            gd._validate_archive_member_path(info.filename, info.filename, zip_path)
            if info.filename in seen_raw:
                raise ValueError(f"Duplicate raw member in artifact ZIP: {info.filename!r}")
            folded = info.filename.casefold()
            if folded in seen_casefold:
                raise ValueError(f"Case-colliding member in artifact ZIP: {info.filename!r}")
            seen_raw.add(info.filename)
            seen_casefold.add(folded)
            if allowed_names is not None and info.filename not in allowed_names:
                raise ValueError(f"Unexpected member {info.filename!r} in artifact ZIP")
            if info.file_size < 0 or info.file_size > MAX_ARTIFACT_MEMBER_BYTES:
                raise ValueError(f"Artifact member {info.filename!r} size {info.file_size} exceeds limit")
            total_expanded += info.file_size
            if total_expanded > MAX_ARTIFACT_EXPANDED_BYTES:
                raise ValueError(f"Artifact ZIP expanded size {total_expanded} exceeds limit")

        dest_dir.mkdir(parents=True)
        for info in infos:
            out_path = dest_dir / info.filename
            out_path.parent.mkdir(parents=True, exist_ok=True)
            written = 0
            with zf.open(info, "r") as src, out_path.open("wb") as dst:
                for chunk in iter(lambda: src.read(65536), b""):
                    written += len(chunk)
                    if written > MAX_ARTIFACT_MEMBER_BYTES:
                        raise ValueError(f"Artifact member {info.filename!r} exceeded expanded byte cap")
                    dst.write(chunk)


def default_gh_download_artifact(
    repo: str,
    artifact_id: int,
    dest_dir: pathlib.Path,
    *,
    expected_digest: str | None = None,
    allowed_names: set[str] | None = None,
) -> None:
    art_id = _validate_pos_int(artifact_id, "artifact_id")
    tmp_zip = pathlib.Path(tempfile.NamedTemporaryFile(prefix=f"prebase-art-{art_id}-", suffix=".zip", delete=False).name)
    try:
        total = 0
        with tmp_zip.open("wb") as out_fh:
            proc = subprocess.Popen(
                ["gh", "api", f"repos/{repo}/actions/artifacts/{art_id}/zip"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            assert proc.stdout is not None and proc.stderr is not None
            try:
                for chunk in iter(lambda: proc.stdout.read(65536), b""):
                    total += len(chunk)
                    if total > MAX_ARTIFACT_ZIP_BYTES:
                        proc.kill()
                        raise ValueError(f"Artifact {art_id} ZIP download exceeded {MAX_ARTIFACT_ZIP_BYTES} bytes")
                    out_fh.write(chunk)
                stderr_data = proc.stderr.read(4096)
                rc = proc.wait(timeout=120)
            except Exception:
                proc.kill()
                proc.wait(timeout=5)
                raise
            if rc != 0:
                err_text = stderr_data.decode("utf-8", errors="replace").strip()[:500]
                raise RuntimeError(f"Failed downloading artifact {art_id}: {err_text}")
        validate_and_extract_artifact_zip(
            tmp_zip,
            dest_dir,
            expected_digest=expected_digest,
            allowed_names=allowed_names,
        )
    finally:
        tmp_zip.unlink(missing_ok=True)


def list_run_artifacts_paginated(repo: str, run_id: int, gh_json: Callable[[str], Any]) -> list[dict[str, Any]]:
    """Use the documented run-scoped GitHub REST endpoint (never /attempts/{n}/artifacts)."""
    all_items: list[dict[str, Any]] = []
    for page in range(1, MAX_PAGINATION_PAGES + 1):
        doc = gh_json(f"repos/{repo}/actions/runs/{run_id}/artifacts?per_page=100&page={page}")
        if not isinstance(doc, dict):
            raise ValueError(f"Unexpected artifacts API response shape for run {run_id}")
        batch = doc.get("artifacts")
        if not isinstance(batch, list):
            raise ValueError(f"Missing artifacts list for run {run_id}")
        all_items.extend(a for a in batch if isinstance(a, dict))
        total_count = doc.get("total_count")
        if len(batch) < 100 or (isinstance(total_count, int) and len(all_items) >= total_count):
            break
    return all_items


def find_release_by_tag(
    repo: str, tag_name: str, gh_json: Callable[[str], Any]
) -> dict[str, Any] | None:
    """Locate a draft or published GitHub Release for `tag_name` with pagination.

    Distinguishes 404/absent from API, auth, or ambiguity errors (never swallows RuntimeError blindly).
    """
    for page in range(1, MAX_PAGINATION_PAGES + 1):
        endpoint = f"repos/{repo}/releases?per_page=100" if page == 1 else f"repos/{repo}/releases?per_page=100&page={page}"
        releases_doc = gh_json(endpoint)
        if not isinstance(releases_doc, list):
            raise ValueError(f"Unexpected releases API response shape for {repo}")
        matches = [r for r in releases_doc if isinstance(r, dict) and r.get("tag_name") == tag_name]
        if len(matches) > 1:
            raise ValueError(f"Multiple GitHub releases/drafts found for tag {tag_name!r}: {len(matches)}")
        if len(matches) == 1:
            return matches[0]
        if len(releases_doc) < 100:
            break
    try:
        rel_doc = gh_json(f"repos/{repo}/releases/tags/{urllib.parse.quote(tag_name, safe='')}")
        if isinstance(rel_doc, dict):
            return rel_doc
        return None
    except RuntimeError as exc:
        if _is_http_404_error(exc):
            return None
        raise


def verify_release_assets_exact(
    rel_doc: dict[str, Any],
    expected_files: dict[str, dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    """Verify exact asset filenames, no duplicates, exact sizes, and exact SHA-256 digests."""
    raw_assets = rel_doc.get("assets")
    if not isinstance(raw_assets, list):
        raise ValueError("GitHub Release missing assets list")
    assets_by_name: dict[str, dict[str, Any]] = {}
    for asset in raw_assets:
        if not isinstance(asset, dict) or not isinstance(asset.get("name"), str):
            raise ValueError(f"Malformed GitHub Release asset record: {asset!r}")
        name = asset["name"]
        if name in assets_by_name:
            raise ValueError(f"Duplicate GitHub Release asset name: {name!r}")
        assets_by_name[name] = asset

    if set(assets_by_name.keys()) != set(expected_files.keys()):
        raise ValueError(
            f"GitHub Release assets mismatch: {sorted(assets_by_name.keys())} != {sorted(expected_files.keys())}"
        )

    verified: dict[str, dict[str, Any]] = {}
    for name, exp in expected_files.items():
        asset = assets_by_name[name]
        actual_size = asset.get("size")
        if isinstance(actual_size, bool) or not isinstance(actual_size, int) or actual_size != int(exp["size_bytes"]):
            raise ValueError(f"Release asset {name!r} size mismatch: {actual_size!r} != {exp['size_bytes']!r}")
        api_digest = _normalize_api_sha256_digest(asset.get("digest"), f"asset {name}")
        if api_digest is None:
            raise ValueError(f"Release asset {name!r} missing SHA-256 digest from GitHub API (refusing size-only check)")
        exp_sha = _validate_sha256_hex(str(exp["sha256"]), f"expected asset {name}")
        if api_digest != exp_sha:
            raise ValueError(f"Release asset {name!r} SHA-256 digest mismatch: {api_digest} != {exp_sha}")
        verified[name] = {"size_bytes": actual_size, "sha256": api_digest}
    return verified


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


def _jobs_map_strict(jobs_doc: dict[str, Any], required: frozenset[str], context: str) -> dict[str, str | None]:
    raw_jobs = jobs_doc.get("jobs")
    if not isinstance(raw_jobs, list):
        raise ValueError(f"{context}: missing jobs list")
    out: dict[str, str | None] = {}
    for job in raw_jobs:
        if not isinstance(job, dict) or not isinstance(job.get("name"), str):
            continue
        name = job["name"]
        if name in out and name in required:
            raise ValueError(f"{context}: duplicate required job entry {name!r}")
        out[name] = job.get("conclusion")
    return out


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
            jobs = _jobs_map_strict(jobs_doc, REQUIRED_CI_JOBS, f"CI run {run_id}")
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
            jobs = _jobs_map_strict(jobs_doc, REQUIRED_TAG_JOBS, f"Rehearsal run {run_id}")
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


def _normalize_repo_url(val: Any) -> str | None:
    if isinstance(val, dict):
        val = val.get("url")
    if not isinstance(val, str):
        return None
    cleaned = val.strip()
    if cleaned.startswith("git+"):
        cleaned = cleaned[4:]
    return cleaned.rstrip("/")


def _normalize_bin_map(val: Any) -> dict[str, str] | None:
    if not isinstance(val, dict):
        return None
    out: dict[str, str] = {}
    for k, v in val.items():
        if not isinstance(k, str) or not isinstance(v, str):
            return None
        norm = v[2:] if v.startswith("./") else v
        out[k] = norm
    return out


def _verify_packument_version_metadata(
    pkg_name: str,
    expected_version: str,
    vdoc: dict[str, Any],
    tgz_path: pathlib.Path,
) -> None:
    with tarfile.open(tgz_path, "r:gz") as tf:
        pkg_member = tf.extractfile("package/package.json")
        if pkg_member is None:
            raise ValueError(f"{pkg_name}: missing package/package.json in tarball")
        tpkg = gd.load_strict_json(pkg_member.read(), f"{pkg_name}:package.json")

    if vdoc.get("name") != pkg_name or vdoc.get("version") != expected_version:
        raise ValueError(f"Registry metadata name/version mismatch for {pkg_name}@{expected_version}")
    if vdoc.get("license") != tpkg.get("license"):
        raise ValueError(f"Registry metadata license mismatch for {pkg_name}: {vdoc.get('license')!r} != {tpkg.get('license')!r}")
    if _normalize_repo_url(vdoc.get("repository")) != _normalize_repo_url(tpkg.get("repository")):
        raise ValueError(f"Registry metadata repository mismatch for {pkg_name}")
    if vdoc.get("engines") != tpkg.get("engines"):
        raise ValueError(f"Registry metadata engines mismatch for {pkg_name}: {vdoc.get('engines')!r} != {tpkg.get('engines')!r}")
    if pkg_name == gd.LAUNCHER_PKG_NAME:
        if _normalize_bin_map(vdoc.get("bin")) != _normalize_bin_map(tpkg.get("bin")):
            raise ValueError(f"Registry metadata bin mismatch for {pkg_name}: {vdoc.get('bin')!r} != {tpkg.get('bin')!r}")
        if vdoc.get("optionalDependencies") != tpkg.get("optionalDependencies"):
            raise ValueError(
                f"Registry metadata optionalDependencies mismatch for {pkg_name}: "
                f"{vdoc.get('optionalDependencies')!r} != {tpkg.get('optionalDependencies')!r}"
            )
    else:
        for field in ("os", "cpu", "libc"):
            if vdoc.get(field) != tpkg.get(field):
                raise ValueError(
                    f"Registry metadata {field} mismatch for {pkg_name}: {vdoc.get(field)!r} != {tpkg.get(field)!r}"
                )
    scripts = vdoc.get("scripts")
    if scripts:
        raise ValueError(f"Registry metadata for {pkg_name} contains forbidden lifecycle scripts: {sorted(scripts.keys())}")
    for dep_field in FORBIDDEN_DEP_FIELDS:
        if vdoc.get(dep_field):
            raise ValueError(f"Registry metadata for {pkg_name} contains forbidden {dep_field}")


def verify_registry_package_state(
    pkg_name: str,
    *,
    expected_version: str,
    expected_tarball_rec: dict[str, Any],
    expected_manifest_target: dict[str, Any] | None = None,
    registry_base: str = OFFICIAL_NPM_REGISTRY,
    http_fetch: Callable[[str], tuple[int, bytes]] | None = None,
    forbid_latest: bool = False,
    expect_candidate: bool = False,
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

    packument = gd.load_strict_json(raw, f"npm:{pkg_name}", max_bytes=MAX_HTTP_JSON_BYTES)
    if not isinstance(packument, dict) or packument.get("name") != pkg_name:
        raise ValueError(f"Registry packument name mismatch: {packument.get('name') if isinstance(packument, dict) else packument!r} != {pkg_name!r}")
    dist_tags = packument.get("dist-tags") or {}
    if not isinstance(dist_tags, dict):
        raise ValueError(f"Invalid dist-tags map for {pkg_name!r}")
    versions = packument.get("versions") or {}
    if not isinstance(versions, dict):
        raise ValueError(f"Invalid versions map for {pkg_name!r}")

    if forbid_latest and dist_tags.get("latest") == expected_version:
        raise ValueError(
            f"Unexpected public 'latest' dist-tag pointing to candidate {pkg_name}@{expected_version}: {dist_tags}"
        )
    if expect_candidate and dist_tags.get("candidate") != expected_version:
        raise ValueError(
            f"Expected 'candidate' dist-tag on {pkg_name} to be {expected_version!r}, got {dist_tags.get('candidate')!r}"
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
    if not isinstance(vdoc, dict):
        raise ValueError(f"Invalid version document for {pkg_name}@{expected_version}")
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

    # Verify full packed tarball contents, legal bytes, and normalized packument metadata parity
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
        _verify_packument_version_metadata(pkg_name, expected_version, vdoc, tgz_path)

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


def build_publish_plan(
    registry_states: dict[str, dict[str, Any]],
    expected_version: str,
    *,
    allow_resume: bool = False,
) -> dict[str, str]:
    """Produce ordered per-package action ('publish' | 'skip_verified'), failing closed on collisions."""
    plan: dict[str, str] = {}
    launcher_exists = bool(registry_states.get(gd.LAUNCHER_PKG_NAME, {}).get("version_exists"))
    for pkg_name in PUBLISH_ORDER:
        st = registry_states[pkg_name]
        dist_tags = st.get("dist_tags") or {}
        if dist_tags.get("latest") == expected_version:
            raise ValueError(f"Refusing candidate publish: 'latest' already points to {pkg_name}@{expected_version}")
        if st.get("version_exists"):
            if not allow_resume:
                raise ValueError(
                    f"Package {pkg_name}@{expected_version} already exists on registry "
                    "(re-run with explicit owner-approved resume only after verifying candidate state)"
                )
            if dist_tags.get("candidate") != expected_version:
                raise ValueError(
                    f"Cannot resume {pkg_name}@{expected_version}: 'candidate' dist-tag is {dist_tags.get('candidate')!r}"
                )
            plan[pkg_name] = "skip_verified"
        else:
            if launcher_exists and pkg_name != gd.LAUNCHER_PKG_NAME:
                raise ValueError(
                    f"Inconsistent partial publish: launcher {gd.LAUNCHER_PKG_NAME}@{expected_version} "
                    f"already exists while native dependency {pkg_name}@{expected_version} is missing"
                )
            plan[pkg_name] = "publish"
    return plan


def _select_attempt_artifacts(
    artifacts: list[dict[str, Any]],
    *,
    run_id: int,
    attempt: int,
    approved_sha: str,
    tag_name: str,
    required_bases: tuple[str, ...],
    optional_bases: tuple[str, ...] = (),
) -> dict[str, dict[str, Any]]:
    selected: dict[str, dict[str, Any]] = {}
    wanted = {attempt_artifact_name(b, attempt): b for b in (*required_bases, *optional_bases)}
    for art in artifacts:
        name = art.get("name")
        if name not in wanted:
            continue
        base = wanted[name]
        if base in selected:
            raise ValueError(f"Duplicate artifact {name!r} found on tag run {run_id}")
        if art.get("expired") is True:
            raise ValueError(f"Tag run {run_id} artifact {name!r} has expired")
        wr = art.get("workflow_run")
        if isinstance(wr, dict):
            if wr.get("id") is not None and int(wr["id"]) != run_id:
                raise ValueError(f"Artifact {name!r} belongs to wrong run {wr.get('id')!r} != {run_id}")
            if wr.get("head_sha") is not None and wr["head_sha"] != approved_sha:
                raise ValueError(f"Artifact {name!r} head_sha {wr.get('head_sha')!r} != {approved_sha!r}")
            if wr.get("head_branch") is not None and wr["head_branch"] != tag_name:
                raise ValueError(f"Artifact {name!r} head_branch {wr.get('head_branch')!r} != {tag_name!r}")
        selected[base] = art

    for req_base in required_bases:
        if req_base not in selected:
            raise ValueError(
                f"Tag run {run_id} attempt {attempt} missing required artifact {attempt_artifact_name(req_base, attempt)!r}"
            )
    return selected


def run_publish_preflight(
    *,
    repo: str,
    version: str,
    tag_run_id: int,
    tag_run_attempt: int,
    expected_manifest_sha256: str,
    work_dir: pathlib.Path,
    gh_json: Callable[[str], Any] = default_gh_api_json,
    gh_download: Callable[..., None] = default_gh_download_artifact,
    registry_base: str = OFFICIAL_NPM_REGISTRY,
    http_fetch: Callable[[str], tuple[int, bytes]] | None = None,
    check_registry: bool = True,
    allow_resume: bool = False,
    allow_published_release: bool = False,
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
    tag_jobs = _jobs_map_strict(tag_jobs_doc, REQUIRED_TAG_JOBS, f"Tag run {run_id}")
    missing_tag_jobs = [name for name in sorted(REQUIRED_TAG_JOBS) if tag_jobs.get(name) != "success"]
    if missing_tag_jobs:
        raise ValueError(f"Tag run {run_id} attempt {attempt} failed/missing required jobs: {missing_tag_jobs}")

    # 4. Documented run-scoped artifact API with attempt-aware names & digest validation
    required_gate_arts = (
        "release-distribution-manifests",
        "npm-rehearsal-linux-x64",
        "npm-rehearsal-macos-arm64",
        "npm-rehearsal-windows-x64",
    )
    all_arts = list_run_artifacts_paginated(repo, run_id, gh_json)
    artifacts_by_base = _select_attempt_artifacts(
        all_arts,
        run_id=run_id,
        attempt=attempt,
        approved_sha=approved_sha,
        tag_name=tag_name,
        required_bases=required_gate_arts,
        optional_bases=("draft-release-receipt",),
    )

    def _call_download(art_name: str, dest: pathlib.Path) -> None:
        art = artifacts_by_base[art_name]
        try:
            gh_download(repo, int(art["id"]), dest, expected_digest=art.get("digest"))
        except TypeError:
            gh_download(repo, int(art["id"]), dest)

    with tempfile.TemporaryDirectory(prefix="prebase-gate-audit-", dir=str(work_dir) if work_dir.exists() else None) as tmp_audit:
        audit_dir = pathlib.Path(tmp_audit) / "gate-audit"
        audit_dir.mkdir(parents=True)
        for art_name in required_gate_arts:
            _call_download(art_name, audit_dir / art_name)

        gate_res = vra.verify_release_gate_bundle(
            audit_dir,
            expected_sha=approved_sha,
            expected_version=ver,
            expected_run_id=run_id,
            expected_run_attempt=attempt,
            expected_event="push",
            source_root=source_root,
        )
        if gate_res["manifest_sha256"] != manifest_sha:
            raise ValueError(
                f"Tag run manifest SHA-256 {gate_res['manifest_sha256']} != expected {manifest_sha}"
            )

        manifest_path = audit_dir / "release-distribution-manifests" / "release-manifest.json"
        manifest = gd.load_strict_json(manifest_path.read_bytes(), str(manifest_path))

        # 5. Strict draft asset digest verification (API and/or bound tag-job draft-release-receipt)
        expected_draft_files: dict[str, dict[str, Any]] = {
            "release-manifest.json": {
                "size_bytes": len(manifest_path.read_bytes()),
                "sha256": manifest_sha,
            },
        }
        for t in manifest["targets"].values():
            expected_draft_files[t["archive_name"]] = {
                "size_bytes": int(t["size_bytes"]),
                "sha256": t["sha256"],
            }
            # sidecar size/hash verified when draft receipt exists; here validate exact content rule
            expected_draft_files[f"{t['archive_name']}.sha256"] = {
                "size_bytes": None,
                "sha256": None,
            }
        for p in manifest["npm_packages"].values():
            expected_draft_files[p["tarball"]] = {
                "size_bytes": int(p["size_bytes"]),
                "sha256": p["sha256"],
            }

        def _load_and_bind_draft_receipt() -> dict[str, Any]:
            d_dir = pathlib.Path(tmp_audit) / "draft-receipt"
            _call_download("draft-release-receipt", d_dir)
            dr = gd.load_strict_json(
                (d_dir / "draft-release-receipt.json").read_bytes(), "draft-release-receipt.json"
            )
            if (
                dr.get("repo") != repo
                or dr.get("tag") != tag_name
                or dr.get("version") != ver
                or dr.get("source_commit") != approved_sha
                or dr.get("run_id") != run_id
                or dr.get("run_attempt") != attempt
                or dr.get("manifest_sha256") != manifest_sha
                or dr.get("digest_verified") is not True
                or not isinstance(dr.get("assets"), dict)
                or set(dr["assets"].keys()) != set(expected_draft_files.keys())
            ):
                raise ValueError("Draft release receipt authority binding or asset list mismatch")
            for fname, exp in expected_draft_files.items():
                if exp["sha256"] is not None:
                    got = dr["assets"][fname]
                    if got.get("sha256") != exp["sha256"] or got.get("size_bytes") != exp["size_bytes"]:
                        raise ValueError(f"Draft release receipt asset {fname!r} mismatch against manifest")
            return dr

        draft_verified = False
        draft_proof_source = "none"
        rel_doc = find_release_by_tag(repo, tag_name, gh_json)
        if rel_doc is not None:
            is_draft = bool(rel_doc.get("draft"))
            if not is_draft and not allow_published_release:
                raise ValueError(f"GitHub Release {tag_name} is already published (draft=false)")
            if "draft-release-receipt" in artifacts_by_base:
                dr = _load_and_bind_draft_receipt()
                verify_release_assets_exact(rel_doc, dr["assets"])
                draft_verified = True
                draft_proof_source = "api_and_receipt"
            else:
                raise ValueError(
                    f"Release {tag_name} visible via API but tag run {run_id} lacks draft-release-receipt-a{attempt} "
                    "for sidecar SHA-256 verification"
                )
        elif "draft-release-receipt" in artifacts_by_base:
            _load_and_bind_draft_receipt()
            draft_verified = True
            draft_proof_source = "tag_job_receipt_only"

        # 6. Read-only public registry collision/state check & resumable publish plan
        registry_states: dict[str, Any] = {}
        publish_plan: dict[str, str] | None = None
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
            publish_plan = build_publish_plan(registry_states, ver, allow_resume=allow_resume)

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
        "manifest_artifact_id": int(artifacts_by_base["release-distribution-manifests"]["id"]),
        "manifest_artifact_digest": artifacts_by_base["release-distribution-manifests"].get("digest"),
        "manifest_artifact_expires_at": artifacts_by_base["release-distribution-manifests"].get("expires_at"),
        "draft_verified": draft_verified,
        "draft_proof_source": draft_proof_source,
        "publish_order": list(PUBLISH_ORDER),
        "publish_plan": publish_plan,
        "registry_states": registry_states,
    }


def resolve_authority_manifest_artifact(
    *,
    repo: str,
    version: str,
    tag_run_id: int,
    tag_run_attempt: int,
    expected_manifest_sha256: str,
    gh_json: Callable[[str], Any] = default_gh_api_json,
    gh_download: Callable[..., None] = default_gh_download_artifact,
    allow_published_release: bool = True,
    source_root: pathlib.Path = ROOT_DIR,
) -> dict[str, Any]:
    """Shared read-only authority check for verify-public-npm.yml (supports draft & published release)."""
    with tempfile.TemporaryDirectory(prefix="prebase-auth-resolve-") as tmp:
        return run_publish_preflight(
            repo=repo,
            version=version,
            tag_run_id=tag_run_id,
            tag_run_attempt=tag_run_attempt,
            expected_manifest_sha256=expected_manifest_sha256,
            work_dir=pathlib.Path(tmp),
            gh_json=gh_json,
            gh_download=gh_download,
            check_registry=False,
            allow_published_release=allow_published_release,
            source_root=source_root,
        )


def verify_tarball_dir_for_publish(
    *,
    manifests_dir: pathlib.Path,
    expected_version: str,
    expected_sha: str,
    expected_manifest_sha256: str,
    source_root: pathlib.Path = ROOT_DIR,
) -> dict[str, Any]:
    manifest_path = manifests_dir / "release-manifest.json"
    tarballs_dir = (manifests_dir / "npm").resolve()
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

    ordered_tarballs: list[dict[str, Any]] = []
    for pkg in PUBLISH_ORDER:
        rec = dict(verified[pkg])
        basename = rec["tarball"]
        if "/" in basename or "\\" in basename or ".." in basename:
            raise ValueError(f"Invalid tarball basename for {pkg}: {basename!r}")
        resolved_path = (tarballs_dir / basename).resolve()
        if resolved_path.parent != tarballs_dir or resolved_path.is_symlink() or not resolved_path.is_file():
            raise ValueError(f"Tarball path missing or invalid for {pkg}: {resolved_path}")
        if gd.compute_sha256_bytes(resolved_path.read_bytes()) != rec["sha256"]:
            raise ValueError(f"Tarball SHA-256 changed before publish for {pkg}: {resolved_path}")
        # Preserve canonical basename in 'tarball' and expose resolved path in 'tarball_path' (F03).
        ordered_tarballs.append({"name": pkg, **rec, "tarball": basename, "tarball_path": str(resolved_path)})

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
    parser.add_argument("--resolve-authority", action="store_true", help="Shared read-only authority check (allows published release)")
    parser.add_argument("--allow-resume", action="store_true", help="Allow skipping exact verified existing candidate packages")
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
    parser.add_argument("--expect-candidate", action="store_true", help="Require public 'candidate' dist-tag to point to expected version")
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
            allow_resume=args.allow_resume,
        )
        print(json.dumps(res, indent=2))
        return

    if args.resolve_authority:
        if not args.version or not args.tag_run_id or not args.manifest_sha256:
            parser.error("--resolve-authority requires --version, --tag-run-id, and --manifest-sha256")
        res = resolve_authority_manifest_artifact(
            repo=args.repo,
            version=args.version,
            tag_run_id=int(args.tag_run_id),
            tag_run_attempt=int(args.tag_run_attempt),
            expected_manifest_sha256=args.manifest_sha256,
            allow_published_release=True,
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
        manifest = gd.load_strict_json(args.manifest.read_bytes(), str(args.manifest))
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
            expect_candidate=args.expect_candidate,
            expect_latest=args.expect_latest,
            require_version_present=True,
        )
        print(json.dumps(res, indent=2))
        return

    parser.print_help()


if __name__ == "__main__":
    main()
