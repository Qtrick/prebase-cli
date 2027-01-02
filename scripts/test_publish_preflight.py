#!/usr/bin/env python3
"""
Offline Negative & Positive Tests for Publication Preflight and Public Registry Verification.
Uses in-memory mock GitHub API & loopback test HTTP registry (zero real npm/GitHub mutations).
"""

from __future__ import annotations

import hashlib
import http.server
import json
import os
import pathlib
import shutil
import socketserver
import sys
import tempfile
import threading
import unittest.mock
import urllib.parse
import urllib.request
import zipfile
from typing import Any

ROOT_DIR = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "scripts"))
import generate_distribution as gd  # noqa: E402
import publish_preflight as pp  # noqa: E402
import rehearse_npm_distribution as rnd  # noqa: E402
import smoke_test_release_binary as smoke  # noqa: E402
import verify_public_npm as vpn  # noqa: E402
import verify_release_artifacts as vra  # noqa: E402


def _build_mock_env(tmp_path: pathlib.Path) -> tuple[dict[str, Any], dict[int, pathlib.Path], str, str, str]:
    gate_parent, sha, version = vra._make_valid_gate_fixture(tmp_path)
    audit_root = gate_parent / "gate-audit"
    manifest_path = audit_root / "release-distribution-manifests" / "release-manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest_sha = hashlib.sha256(manifest_path.read_bytes()).hexdigest()

    tag_name = f"v{version}"
    tag_obj_sha = "t" * 40
    ci_run_id = 1001
    reh_run_id = 1002
    tag_run_id = 1003

    draft_dir = audit_root / "draft-release-receipt"
    draft_dir.mkdir(parents=True)
    draft_assets: list[dict[str, Any]] = []
    draft_receipt_assets: dict[str, dict[str, Any]] = {}

    def _add_asset(name: str, raw: bytes) -> None:
        digest = hashlib.sha256(raw).hexdigest()
        draft_assets.append({"name": name, "size": len(raw), "digest": f"sha256:{digest}"})
        draft_receipt_assets[name] = {"size_bytes": len(raw), "sha256": digest}

    _add_asset("release-manifest.json", manifest_path.read_bytes())
    assets_parent = gate_parent / "release-assets"
    for t in manifest["targets"].values():
        arch_path = assets_parent / t["archive_name"]
        sidecar_path = assets_parent / f"{t['archive_name']}.sha256"
        _add_asset(t["archive_name"], arch_path.read_bytes())
        _add_asset(f"{t['archive_name']}.sha256", sidecar_path.read_bytes())
    npm_parent = audit_root / "release-distribution-manifests" / "npm"
    for p in manifest["npm_packages"].values():
        _add_asset(p["tarball"], (npm_parent / p["tarball"]).read_bytes())

    draft_receipt = {
        "repo": "Qtrick/prebase-cli",
        "tag": tag_name,
        "version": version,
        "source_commit": sha,
        "run_id": tag_run_id,
        "run_attempt": 1,
        "manifest_sha256": manifest_sha,
        "release_id": 9001,
        "draft": True,
        "digest_verified": True,
        "assets": draft_receipt_assets,
    }
    (draft_dir / "draft-release-receipt.json").write_text(json.dumps(draft_receipt, indent=2) + "\n", encoding="utf-8")

    artifact_dirs = {
        2001: audit_root / "release-distribution-manifests",
        2002: audit_root / "npm-rehearsal-linux-x64",
        2003: audit_root / "npm-rehearsal-macos-arm64",
        2004: audit_root / "npm-rehearsal-windows-x64",
        2005: draft_dir,
    }

    routes: dict[str, Any] = {
        f"repos/Qtrick/prebase-cli/git/ref/tags/{tag_name}": {
            "object": {"type": "tag", "sha": tag_obj_sha},
        },
        f"repos/Qtrick/prebase-cli/git/tags/{tag_obj_sha}": {
            "object": {"type": "commit", "sha": sha},
        },
        f"repos/Qtrick/prebase-cli/compare/main...{sha}": {
            "status": "identical",
            "ahead_by": 0,
        },
        f"repos/Qtrick/prebase-cli/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha={sha}&per_page=20": {
            "workflow_runs": [
                {
                    "id": ci_run_id,
                    "run_attempt": 1,
                    "head_sha": sha,
                    "head_branch": "main",
                    "event": "push",
                    "status": "completed",
                    "conclusion": "success",
                    "html_url": f"https://github.com/Qtrick/prebase-cli/actions/runs/{ci_run_id}",
                }
            ]
        },
        f"repos/Qtrick/prebase-cli/actions/runs/{ci_run_id}/attempts/1/jobs?per_page=50": {
            "jobs": [{"name": n, "conclusion": "success"} for n in sorted(pp.REQUIRED_CI_JOBS)]
        },
        f"repos/Qtrick/prebase-cli/actions/workflows/release.yml/runs?event=workflow_dispatch&branch=main&head_sha={sha}&per_page=20": {
            "workflow_runs": [
                {
                    "id": reh_run_id,
                    "run_attempt": 1,
                    "head_sha": sha,
                    "head_branch": "main",
                    "event": "workflow_dispatch",
                    "status": "completed",
                    "conclusion": "success",
                    "html_url": f"https://github.com/Qtrick/prebase-cli/actions/runs/{reh_run_id}",
                }
            ]
        },
        f"repos/Qtrick/prebase-cli/actions/runs/{reh_run_id}/attempts/1/jobs?per_page=50": {
            "jobs": [
                {
                    "name": n,
                    "conclusion": "skipped" if n == "Create Draft GitHub Release (Tag Push Only)" else "success",
                }
                for n in sorted(pp.REQUIRED_TAG_JOBS)
            ]
        },
        f"repos/Qtrick/prebase-cli/actions/runs/{tag_run_id}": {
            "id": tag_run_id,
            "run_attempt": 1,
        },
        f"repos/Qtrick/prebase-cli/actions/runs/{tag_run_id}/attempts/1": {
            "id": tag_run_id,
            "run_attempt": 1,
            "event": "push",
            "head_branch": tag_name,
            "head_sha": sha,
            "status": "completed",
            "conclusion": "success",
            "path": ".github/workflows/release.yml",
        },
        f"repos/Qtrick/prebase-cli/actions/runs/{tag_run_id}/attempts/1/jobs?per_page=50": {
            "jobs": [{"name": n, "conclusion": "success"} for n in sorted(pp.REQUIRED_TAG_JOBS)]
        },
        f"repos/Qtrick/prebase-cli/actions/runs/{tag_run_id}/artifacts?per_page=100&page=1": {
            "total_count": 5,
            "artifacts": [
                {
                    "id": 2001,
                    "name": "release-distribution-manifests-a1",
                    "expired": False,
                    "digest": "sha256:" + "1" * 64,
                    "workflow_run": {"id": tag_run_id, "head_sha": sha, "head_branch": tag_name},
                },
                {
                    "id": 2002,
                    "name": "npm-rehearsal-linux-x64-a1",
                    "expired": False,
                    "digest": "sha256:" + "2" * 64,
                    "workflow_run": {"id": tag_run_id, "head_sha": sha, "head_branch": tag_name},
                },
                {
                    "id": 2003,
                    "name": "npm-rehearsal-macos-arm64-a1",
                    "expired": False,
                    "digest": "sha256:" + "3" * 64,
                    "workflow_run": {"id": tag_run_id, "head_sha": sha, "head_branch": tag_name},
                },
                {
                    "id": 2004,
                    "name": "npm-rehearsal-windows-x64-a1",
                    "expired": False,
                    "digest": "sha256:" + "4" * 64,
                    "workflow_run": {"id": tag_run_id, "head_sha": sha, "head_branch": tag_name},
                },
                {
                    "id": 2005,
                    "name": "draft-release-receipt-a1",
                    "expired": False,
                    "digest": "sha256:" + "5" * 64,
                    "workflow_run": {"id": tag_run_id, "head_sha": sha, "head_branch": tag_name},
                },
            ],
        },
        "repos/Qtrick/prebase-cli/releases?per_page=100": [
            {
                "tag_name": tag_name,
                "draft": True,
                "assets": draft_assets,
            }
        ],
    }
    return routes, artifact_dirs, sha, version, manifest_sha


class _MockRegistryServer:
    def __init__(self) -> None:
        self.packuments: dict[str, dict[str, Any]] = {}
        self.tarballs: dict[str, bytes] = {}
        self._server: socketserver.TCPServer | None = None
        self._thread: threading.Thread | None = None
        self.base_url: str = ""

    def start(self) -> str:
        srv = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_GET(self) -> None:  # noqa: N802
                path = urllib.parse.unquote(urllib.parse.urlparse(self.path).path)
                if path.startswith("/-/tarballs/"):
                    fname = path[len("/-/tarballs/") :]
                    blob = srv.tarballs.get(fname)
                    if blob is not None:
                        self.send_response(200)
                        self.send_header("Content-Type", "application/octet-stream")
                        self.send_header("Content-Length", str(len(blob)))
                        self.end_headers()
                        self.wfile.write(blob)
                        return
                else:
                    pkg = path.lstrip("/")
                    doc = srv.packuments.get(pkg)
                    if doc is not None:
                        body = json.dumps(doc).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                self.send_response(404)
                self.end_headers()

        class Reusable(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True
            allow_reuse_address = True

        self._server = Reusable(("127.0.0.1", 0), Handler)
        port = int(self._server.server_address[1])
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        self.base_url = f"http://127.0.0.1:{port}"
        return self.base_url

    def stop(self) -> None:
        if self._server:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread:
            self._thread.join(timeout=2)
            self._thread = None


def run_tests() -> None:
    with tempfile.TemporaryDirectory(prefix="prebase-preflight-test-") as tmp:
        tmp_path = pathlib.Path(tmp)
        routes, art_dirs, sha, version, manifest_sha = _build_mock_env(tmp_path)
        mock_reg = _MockRegistryServer()
        reg_url = mock_reg.start()
        try:
            def gh_json(endpoint: str) -> Any:
                # F04: Fail hard if any caller attempts the invented /attempts/{n}/artifacts route.
                if "/attempts/" in endpoint and endpoint.endswith("/artifacts") or "/attempts/" in endpoint and "/artifacts?" in endpoint:
                    raise AssertionError(f"Invented GitHub API route used: {endpoint}")
                if endpoint not in routes:
                    raise RuntimeError(f"404 Not Found: {endpoint}")
                return routes[endpoint]

            def gh_download(_repo: str, artifact_id: int, dest: pathlib.Path) -> None:
                shutil.copytree(art_dirs[artifact_id], dest)

            def fetch(url: str) -> tuple[int, bytes]:
                return pp.default_http_fetch(url, allow_test_http=True)

            # 1. Positive preflight passes (404 fresh registry + annotated tag + exact order)
            res = pp.run_publish_preflight(
                repo="Qtrick/prebase-cli",
                version=version,
                tag_run_id=1003,
                tag_run_attempt=1,
                expected_manifest_sha256=manifest_sha,
                work_dir=tmp_path / "pf-ok",
                gh_json=gh_json,
                gh_download=gh_download,
                registry_base=reg_url,
                http_fetch=fetch,
            )
            assert res["passed"] is True
            assert res["approved_sha"] == sha
            assert res["draft_verified"] is True
            assert res["publish_order"] == [
                "@prebase/cli-darwin-arm64",
                "@prebase/cli-linux-x64-gnu",
                "@prebase/cli-win32-x64",
                "@prebase/cli",
            ]

            # 2. Offline tarball dir verification passes, orders native first, and exposes real tarball_path (F03)
            tb_res = pp.verify_tarball_dir_for_publish(
                manifests_dir=art_dirs[2001],
                expected_version=version,
                expected_sha=sha,
                expected_manifest_sha256=manifest_sha,
            )
            assert [t["name"] for t in tb_res["ordered_tarballs"]] == list(pp.PUBLISH_ORDER)
            unrelated_cwd = tmp_path / "unrelated cwd with spaces"
            unrelated_cwd.mkdir()
            old_cwd = os.getcwd()
            try:
                os.chdir(unrelated_cwd)
                for entry in tb_res["ordered_tarballs"]:
                    assert "/" not in entry["tarball"] and "\\" not in entry["tarball"]
                    tpath = pathlib.Path(entry["tarball_path"])
                    assert tpath.is_absolute() and tpath.is_file()
                    assert hashlib.sha256(tpath.read_bytes()).hexdigest() == entry["sha256"]
            finally:
                os.chdir(old_cwd)

            # 3. Non-official registry URL rejected by default_http_fetch
            try:
                pp.default_http_fetch("https://evil.example.com/@prebase/cli")
                raise AssertionError("Expected non-official registry URL rejection")
            except ValueError as exc:
                assert "Refusing non-official registry URL" in str(exc)

            # 4. Candidate public verification: forbids latest, verifies exact tarball bytes + metadata (F09)
            manifest = json.loads((art_dirs[2001] / "release-manifest.json").read_text(encoding="utf-8"))
            npm_dir = art_dirs[2001] / "npm"
            for pkg_name in pp.PUBLISH_ORDER:
                prec = manifest["npm_packages"][pkg_name]
                tpath = npm_dir / prec["tarball"]
                tmeta = rnd.load_tarball_metadata(tpath)
                mock_reg.tarballs[prec["tarball"]] = tpath.read_bytes()
                vdoc = dict(tmeta["pkg_json"])
                vdoc["dist"] = {
                    "tarball": f"{reg_url}/-/tarballs/{prec['tarball']}",
                    "shasum": tmeta["shasum"],
                    "integrity": prec["integrity"],
                }
                mock_reg.packuments[pkg_name] = {
                    "name": pkg_name,
                    "dist-tags": {"candidate": version},
                    "versions": {version: vdoc},
                }
                v_pub = pp.verify_registry_package_state(
                    pkg_name,
                    expected_version=version,
                    expected_tarball_rec=prec,
                    registry_base=reg_url,
                    http_fetch=fetch,
                    forbid_latest=True,
                    expect_candidate=True,
                    require_version_present=True,
                )
                assert v_pub["sha256"] == prec["sha256"]

            # F09: Packument metadata tampering & forbidden scripts/dependencies rejected
            for bad_field, bad_val, exp_err in (
                ("license", "MIT", "license mismatch"),
                ("scripts", {"postinstall": "evil"}, "forbidden lifecycle scripts"),
                ("dependencies", {"left-pad": "1.0.0"}, "forbidden dependencies"),
            ):
                orig_val = mock_reg.packuments["@prebase/cli"]["versions"][version].get(bad_field)
                mock_reg.packuments["@prebase/cli"]["versions"][version][bad_field] = bad_val
                try:
                    pp.verify_registry_package_state(
                        "@prebase/cli",
                        expected_version=version,
                        expected_tarball_rec=manifest["npm_packages"]["@prebase/cli"],
                        registry_base=reg_url,
                        http_fetch=fetch,
                        require_version_present=True,
                    )
                    raise AssertionError(f"Expected metadata rejection for {bad_field}")
                except ValueError as exc:
                    assert exp_err in str(exc), f"Expected {exp_err!r} in {exc!r}"
                if orig_val is None:
                    mock_reg.packuments["@prebase/cli"]["versions"][version].pop(bad_field, None)
                else:
                    mock_reg.packuments["@prebase/cli"]["versions"][version][bad_field] = orig_val

            # F09: Partial-publish resume planning
            fresh_states = {p: {"version_exists": False, "dist_tags": {}} for p in pp.PUBLISH_ORDER}
            assert list(pp.build_publish_plan(fresh_states, version).values()) == ["publish"] * 4
            partial_states = {
                "@prebase/cli-darwin-arm64": {"version_exists": True, "dist_tags": {"candidate": version}},
                "@prebase/cli-linux-x64-gnu": {"version_exists": False, "dist_tags": {}},
                "@prebase/cli-win32-x64": {"version_exists": False, "dist_tags": {}},
                "@prebase/cli": {"version_exists": False, "dist_tags": {}},
            }
            try:
                pp.build_publish_plan(partial_states, version, allow_resume=False)
                raise AssertionError("Expected default refusal on existing candidate version")
            except ValueError as exc:
                assert "already exists" in str(exc)
            resume_plan = pp.build_publish_plan(partial_states, version, allow_resume=True)
            assert resume_plan["@prebase/cli-darwin-arm64"] == "skip_verified"
            assert resume_plan["@prebase/cli-linux-x64-gnu"] == "publish"
            inconsistent_states = dict(partial_states)
            inconsistent_states["@prebase/cli"] = {"version_exists": True, "dist_tags": {"candidate": version}}
            try:
                pp.build_publish_plan(inconsistent_states, version, allow_resume=True)
                raise AssertionError("Expected refusal when launcher exists without native")
            except ValueError as exc:
                assert "Inconsistent partial publish" in str(exc)

            # Candidate unexpectedly tagged 'latest' must fail!
            mock_reg.packuments["@prebase/cli"]["dist-tags"]["latest"] = version
            try:
                pp.verify_registry_package_state(
                    "@prebase/cli",
                    expected_version=version,
                    expected_tarball_rec=manifest["npm_packages"]["@prebase/cli"],
                    registry_base=reg_url,
                    http_fetch=fetch,
                    forbid_latest=True,
                    require_version_present=True,
                )
                raise AssertionError("Expected forbid_latest to fail")
            except ValueError as exc:
                assert "Unexpected public 'latest' dist-tag" in str(exc)

            # Foreign collision / corrupted integrity on registry must fail closed!
            mock_reg.packuments["@prebase/cli"]["dist-tags"] = {"candidate": version}
            mock_reg.packuments["@prebase/cli"]["versions"][version]["dist"]["integrity"] = "sha512-BAD"
            try:
                pp.run_publish_preflight(
                    repo="Qtrick/prebase-cli",
                    version=version,
                    tag_run_id=1003,
                    tag_run_attempt=1,
                    expected_manifest_sha256=manifest_sha,
                    work_dir=tmp_path / "pf-collision",
                    gh_json=gh_json,
                    gh_download=gh_download,
                    registry_base=reg_url,
                    http_fetch=fetch,
                )
                raise AssertionError("Expected foreign registry collision failure")
            except ValueError as exc:
                assert "dist.integrity mismatch" in str(exc)

            # 5. Negative GitHub preflight mutations
            def expect_pf_fail(mut_routes: dict[str, Any], substr: str, *, attempt: int = 1, msha: str = manifest_sha) -> None:
                def _gh(ep: str) -> Any:
                    if ep not in mut_routes:
                        raise RuntimeError(f"404 Not Found: {ep}")
                    return mut_routes[ep]

                try:
                    pp.run_publish_preflight(
                        repo="Qtrick/prebase-cli",
                        version=version,
                        tag_run_id=1003,
                        tag_run_attempt=attempt,
                        expected_manifest_sha256=msha,
                        work_dir=tmp_path / "pf-neg",
                        gh_json=_gh,
                        gh_download=gh_download,
                        check_registry=False,
                    )
                except (ValueError, RuntimeError) as exc:
                    assert substr in str(exc), f"Expected {substr!r} in {exc!r}"
                    return
                raise AssertionError(f"Expected preflight failure containing {substr!r}")

            # Wrong manifest SHA
            expect_pf_fail(dict(routes), "Tag run manifest SHA-256", msha="0" * 64)

            # Commit not on main
            r_unmerged = json.loads(json.dumps(routes))
            r_unmerged[f"repos/Qtrick/prebase-cli/compare/main...{sha}"]["ahead_by"] = 1
            expect_pf_fail(r_unmerged, "not reachable on refs/heads/main")

            # Missing CI run
            r_no_ci = json.loads(json.dumps(routes))
            r_no_ci[f"repos/Qtrick/prebase-cli/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha={sha}&per_page=20"]["workflow_runs"] = []
            expect_pf_fail(r_no_ci, "No passing 4/4 push CI run")

            # Missing rehearsal run
            r_no_reh = json.loads(json.dumps(routes))
            r_no_reh[f"repos/Qtrick/prebase-cli/actions/workflows/release.yml/runs?event=workflow_dispatch&branch=main&head_sha={sha}&per_page=20"]["workflow_runs"] = []
            expect_pf_fail(r_no_reh, "No passing non-publishing Release rehearsal")

            # Stale attempt when run was rerun
            r_rerun = json.loads(json.dumps(routes))
            r_rerun["repos/Qtrick/prebase-cli/actions/runs/1003"]["run_attempt"] = 2
            expect_pf_fail(r_rerun, "current run_attempt=2 != requested attempt=1", attempt=1)

            # Wrong tag run SHA / event / workflow path
            r_wrong_sha = json.loads(json.dumps(routes))
            r_wrong_sha["repos/Qtrick/prebase-cli/actions/runs/1003/attempts/1"]["head_sha"] = "b" * 40
            expect_pf_fail(r_wrong_sha, "head_sha")

            r_wrong_wf = json.loads(json.dumps(routes))
            r_wrong_wf["repos/Qtrick/prebase-cli/actions/runs/1003/attempts/1"]["path"] = ".github/workflows/evil.yml"
            expect_pf_fail(r_wrong_wf, "unexpected workflow path")

            # Expired artifact
            r_expired = json.loads(json.dumps(routes))
            r_expired["repos/Qtrick/prebase-cli/actions/runs/1003/artifacts?per_page=100&page=1"]["artifacts"][0]["expired"] = True
            expect_pf_fail(r_expired, "has expired")

            # F06: Equal-size tampered draft asset SHA-256 digest & missing digest rejected
            r_draft_digest_bad = json.loads(json.dumps(routes))
            r_draft_digest_bad["repos/Qtrick/prebase-cli/releases?per_page=100"][0]["assets"][0]["digest"] = "sha256:" + "0" * 64
            expect_pf_fail(r_draft_digest_bad, "SHA-256 digest mismatch")

            r_draft_no_digest = json.loads(json.dumps(routes))
            del r_draft_no_digest["repos/Qtrick/prebase-cli/releases?per_page=100"][0]["assets"][0]["digest"]
            expect_pf_fail(r_draft_no_digest, "missing SHA-256 digest")

            # Draft release asset mismatch & duplicate draft / already-published rejection
            r_draft_bad = json.loads(json.dumps(routes))
            r_draft_bad["repos/Qtrick/prebase-cli/releases?per_page=100"][0]["assets"][0]["size"] = 999999
            expect_pf_fail(r_draft_bad, "size mismatch")

            r_dup_draft = json.loads(json.dumps(routes))
            r_dup_draft["repos/Qtrick/prebase-cli/releases?per_page=100"].append(
                json.loads(json.dumps(r_dup_draft["repos/Qtrick/prebase-cli/releases?per_page=100"][0]))
            )
            expect_pf_fail(r_dup_draft, "Multiple GitHub releases/drafts")

            r_published = json.loads(json.dumps(routes))
            r_published["repos/Qtrick/prebase-cli/releases?per_page=100"][0]["draft"] = False
            expect_pf_fail(r_published, "already published")

            # F07: Shared authority helper allows published release for post-promotion verification
            res_auth_pub = pp.resolve_authority_manifest_artifact(
                repo="Qtrick/prebase-cli",
                version=version,
                tag_run_id=1003,
                tag_run_attempt=1,
                expected_manifest_sha256=manifest_sha,
                gh_json=lambda ep: (_ for _ in ()).throw(RuntimeError(f"404: {ep}")) if ep not in r_published else r_published[ep],
                gh_download=gh_download,
            )
            assert res_auth_pub["passed"] is True and res_auth_pub["approved_sha"] == sha

            # Draft release missing an asset must fail
            r_draft_missing = json.loads(json.dumps(routes))
            r_draft_missing["repos/Qtrick/prebase-cli/releases?per_page=100"][0]["assets"].pop()
            expect_pf_fail(r_draft_missing, "GitHub Release assets mismatch")

            # 6. Lightweight tag resolution & invalid tag object rejection
            r_lightweight = json.loads(json.dumps(routes))
            r_lightweight[f"repos/Qtrick/prebase-cli/git/ref/tags/v{version}"] = {
                "object": {"type": "commit", "sha": sha}
            }
            del r_lightweight[f"repos/Qtrick/prebase-cli/git/tags/{'t' * 40}"]
            res_lw = pp.run_publish_preflight(
                repo="Qtrick/prebase-cli",
                version=version,
                tag_run_id=1003,
                tag_run_attempt=1,
                expected_manifest_sha256=manifest_sha,
                work_dir=tmp_path / "pf-lw",
                gh_json=lambda ep: (_ for _ in ()).throw(RuntimeError(f"404: {ep}")) if ep not in r_lightweight else r_lightweight[ep],
                gh_download=gh_download,
                check_registry=False,
            )
            assert res_lw["passed"] is True and res_lw["approved_sha"] == sha

            # Absent draft release (e.g. invisible to read-only token) verifies via bound tag-job receipt
            r_no_draft = json.loads(json.dumps(r_lightweight))
            r_no_draft["repos/Qtrick/prebase-cli/releases?per_page=100"] = []
            res_no_draft = pp.run_publish_preflight(
                repo="Qtrick/prebase-cli",
                version=version,
                tag_run_id=1003,
                tag_run_attempt=1,
                expected_manifest_sha256=manifest_sha,
                work_dir=tmp_path / "pf-nodraft",
                gh_json=lambda ep: (_ for _ in ()).throw(RuntimeError(f"HTTP 404: Not Found: {ep}")) if ep not in r_no_draft else r_no_draft[ep],
                gh_download=gh_download,
                check_registry=False,
            )
            assert res_no_draft["draft_verified"] is True
            assert res_no_draft["draft_proof_source"] == "tag_job_receipt_only"

            # Without receipt and without visible draft, draft_verified is strictly False
            r_no_draft_no_rcpt = json.loads(json.dumps(r_no_draft))
            r_no_draft_no_rcpt["repos/Qtrick/prebase-cli/actions/runs/1003/artifacts?per_page=100&page=1"]["artifacts"] = [
                a for a in r_no_draft_no_rcpt["repos/Qtrick/prebase-cli/actions/runs/1003/artifacts?per_page=100&page=1"]["artifacts"]
                if a["name"] != "draft-release-receipt-a1"
            ]
            res_no_draft_no_rcpt = pp.run_publish_preflight(
                repo="Qtrick/prebase-cli",
                version=version,
                tag_run_id=1003,
                tag_run_attempt=1,
                expected_manifest_sha256=manifest_sha,
                work_dir=tmp_path / "pf-nodraft2",
                gh_json=lambda ep: (_ for _ in ()).throw(RuntimeError(f"HTTP 404: Not Found: {ep}")) if ep not in r_no_draft_no_rcpt else r_no_draft_no_rcpt[ep],
                gh_download=gh_download,
                check_registry=False,
            )
            assert res_no_draft_no_rcpt["draft_verified"] is False

            # F06: HTTP 403/500 on /releases/tags/{tag} must propagate, never collapse to None
            r_api_err = json.loads(json.dumps(r_no_draft))
            try:
                pp.find_release_by_tag(
                    "Qtrick/prebase-cli",
                    f"v{version}",
                    lambda ep: (_ for _ in ()).throw(RuntimeError(f"HTTP 403: Forbidden: {ep}")) if ep not in r_api_err else r_api_err[ep],
                )
                raise AssertionError("Expected HTTP 403 to propagate from find_release_by_tag")
            except RuntimeError as exc:
                assert "HTTP 403" in str(exc)

            # Non-commit/non-tag object ref fails closed
            r_blob_tag = json.loads(json.dumps(routes))
            r_blob_tag[f"repos/Qtrick/prebase-cli/git/ref/tags/v{version}"] = {
                "object": {"type": "blob", "sha": "c" * 40}
            }
            expect_pf_fail(r_blob_tag, "Could not resolve tag")

            # 7. CI / Rehearsal / Tag-run partial job & input validation failures
            r_ci_3of4 = json.loads(json.dumps(routes))
            r_ci_3of4["repos/Qtrick/prebase-cli/actions/runs/1001/attempts/1/jobs?per_page=50"]["jobs"].pop()
            expect_pf_fail(r_ci_3of4, "No passing 4/4 push CI run")

            r_reh_bad_draft = json.loads(json.dumps(routes))
            for job in r_reh_bad_draft["repos/Qtrick/prebase-cli/actions/runs/1002/attempts/1/jobs?per_page=50"]["jobs"]:
                if job["name"] == "Create Draft GitHub Release (Tag Push Only)":
                    job["conclusion"] = "success"
            expect_pf_fail(r_reh_bad_draft, "No passing non-publishing Release rehearsal")

            r_tag_missing_job = json.loads(json.dumps(routes))
            r_tag_missing_job["repos/Qtrick/prebase-cli/actions/runs/1003/attempts/1/jobs?per_page=50"]["jobs"][0]["conclusion"] = "failure"
            expect_pf_fail(r_tag_missing_job, "failed/missing required jobs")

            r_tag_missing_art = json.loads(json.dumps(routes))
            r_tag_missing_art["repos/Qtrick/prebase-cli/actions/runs/1003/artifacts?per_page=100&page=1"]["artifacts"] = [
                a for a in r_tag_missing_art["repos/Qtrick/prebase-cli/actions/runs/1003/artifacts?per_page=100&page=1"]["artifacts"]
                if a["name"] != "npm-rehearsal-windows-x64-a1"
            ]
            expect_pf_fail(r_tag_missing_art, "missing required artifact")

            # F08: Bounded ZIP artifact validation rejects duplicate raw members, case collisions, symlinks, digest mismatch
            def _make_zip(path: pathlib.Path, entries: list[tuple[str, bytes, int]]) -> str:
                with zipfile.ZipFile(path, "w") as zf:
                    for name, data, mode in entries:
                        zi = zipfile.ZipInfo(name)
                        zi.external_attr = mode << 16
                        zf.writestr(zi, data)
                return hashlib.sha256(path.read_bytes()).hexdigest()

            z_dup = tmp_path / "dup.zip"
            _make_zip(z_dup, [("a.txt", b"1", 0o100644), ("a.txt", b"2", 0o100644)])
            try:
                pp.validate_and_extract_artifact_zip(z_dup, tmp_path / "out-dup")
                raise AssertionError("Expected duplicate ZIP member rejection")
            except ValueError as exc:
                assert "Duplicate raw member" in str(exc)

            z_case = tmp_path / "case.zip"
            _make_zip(z_case, [("File.txt", b"1", 0o100644), ("file.txt", b"2", 0o100644)])
            try:
                pp.validate_and_extract_artifact_zip(z_case, tmp_path / "out-case")
                raise AssertionError("Expected case-colliding ZIP member rejection")
            except ValueError as exc:
                assert "Case-colliding member" in str(exc)

            z_sym = tmp_path / "sym.zip"
            _make_zip(z_sym, [("link", b"/etc/passwd", 0o120777)])
            try:
                pp.validate_and_extract_artifact_zip(z_sym, tmp_path / "out-sym")
                raise AssertionError("Expected symlink ZIP member rejection")
            except ValueError as exc:
                assert "Forbidden non-regular entry" in str(exc)

            z_ok = tmp_path / "ok.zip"
            _make_zip(z_ok, [("ok.txt", b"hello", 0o100644)])
            try:
                pp.validate_and_extract_artifact_zip(z_ok, tmp_path / "out-badsha", expected_digest="sha256:" + "0" * 64)
                raise AssertionError("Expected artifact ZIP digest mismatch rejection")
            except ValueError as exc:
                assert "SHA-256 mismatch" in str(exc)

            r_tag_wrong_event = json.loads(json.dumps(routes))
            r_tag_wrong_event["repos/Qtrick/prebase-cli/actions/runs/1003/attempts/1"]["event"] = "workflow_dispatch"
            expect_pf_fail(r_tag_wrong_event, "must be a push")

            try:
                pp.run_publish_preflight(
                    repo="Qtrick/prebase-cli",
                    version="0.1.0-rc.1",
                    tag_run_id=1003,
                    tag_run_attempt=1,
                    expected_manifest_sha256=manifest_sha,
                    work_dir=tmp_path / "pf-badver",
                    gh_json=gh_json,
                    gh_download=gh_download,
                    check_registry=False,
                )
                raise AssertionError("Expected prerelease version to fail strict semver")
            except ValueError as exc:
                assert "semver" in str(exc).lower()

            try:
                pp.run_publish_preflight(
                    repo="Qtrick/prebase-cli",
                    version=version,
                    tag_run_id=0,
                    tag_run_attempt=1,
                    expected_manifest_sha256=manifest_sha,
                    work_dir=tmp_path / "pf-badid",
                    gh_json=gh_json,
                    gh_download=gh_download,
                    check_registry=False,
                )
                raise AssertionError("Expected tag_run_id=0 to fail")
            except ValueError as exc:
                assert "must be > 0" in str(exc)

            # 8. verify_tarball_dir_for_publish mismatch & tamper tests
            def expect_tb_fail(mdir: pathlib.Path, substr: str, *, ver: str = version, esha: str = sha, msha: str = manifest_sha) -> None:
                try:
                    pp.verify_tarball_dir_for_publish(
                        manifests_dir=mdir,
                        expected_version=ver,
                        expected_sha=esha,
                        expected_manifest_sha256=msha,
                    )
                except (ValueError, FileNotFoundError) as exc:
                    assert substr in str(exc), f"Expected {substr!r} in {exc!r}"
                    return
                raise AssertionError(f"Expected verify_tarball_dir_for_publish failure containing {substr!r}")

            expect_tb_fail(art_dirs[2001], "Offline manifest SHA-256 mismatch", msha="f" * 64)
            expect_tb_fail(art_dirs[2001], "Invalid manifest_sha256", msha="not-hex")
            expect_tb_fail(art_dirs[2001], "source_commit", esha="b" * 40)
            expect_tb_fail(art_dirs[2001], "version", ver="9.9.9")

            tb_clone = tmp_path / "tb-clone"
            shutil.copytree(art_dirs[2001], tb_clone)
            cli_prec = manifest["npm_packages"]["@prebase/cli"]
            cli_tb_path = tb_clone / "npm" / cli_prec["tarball"]
            cli_bak_path = tmp_path / "cli-tb.bak"
            shutil.copy2(cli_tb_path, cli_bak_path)
            gd._rewrite_tarball_fixture(
                cli_bak_path,
                cli_tb_path,
                replace_bytes={"package/README.md": b"# Tampered\n"},
            )
            expect_tb_fail(tb_clone, "README.md bytes mismatch")
            cli_tb_path.unlink()
            expect_tb_fail(tb_clone, "Expected 4 npm tarballs")

            # 9. Redirect handler & registry package verification negative cases
            redir = pp._NoUnexpectedRedirectHandler({"registry.npmjs.org"})
            dummy_req = urllib.request.Request("https://registry.npmjs.org/@prebase/cli")
            for bad_redir in ("https://evil.example.com/pkg.tgz", "http://registry.npmjs.org/pkg.tgz"):
                try:
                    redir.redirect_request(dummy_req, None, 302, "Found", {}, bad_redir)
                    raise AssertionError(f"Expected redirect block for {bad_redir}")
                except ValueError as exc:
                    assert "Blocked unexpected redirect" in str(exc)

            try:
                pp.default_http_fetch("http://127.0.0.1:8080/@prebase/cli", allow_test_http=False)
                raise AssertionError("Expected 127.0.0.1 HTTP rejection when allow_test_http=False")
            except ValueError as exc:
                assert "Refusing non-official registry URL" in str(exc)

            # Reset mock_reg to clean candidate state before negative & verify_public_npm tests
            mock_reg.packuments.clear()
            mock_reg.tarballs.clear()

            # 404 with require_version_present=True fails
            try:
                pp.verify_registry_package_state(
                    "@prebase/cli",
                    expected_version=version,
                    expected_tarball_rec=manifest["npm_packages"]["@prebase/cli"],
                    registry_base=reg_url,
                    http_fetch=fetch,
                    require_version_present=True,
                )
                raise AssertionError("Expected 404 rejection with require_version_present=True")
            except ValueError as exc:
                assert "returned HTTP 404" in str(exc)

            # Seed valid packuments & tarballs (full package.json fields like real npm registry)
            for pkg_name in pp.PUBLISH_ORDER:
                prec = manifest["npm_packages"][pkg_name]
                tpath = npm_dir / prec["tarball"]
                tmeta = rnd.load_tarball_metadata(tpath)
                mock_reg.tarballs[prec["tarball"]] = tpath.read_bytes()
                vdoc = dict(tmeta["pkg_json"])
                vdoc["dist"] = {
                    "tarball": f"{reg_url}/-/tarballs/{prec['tarball']}",
                    "shasum": tmeta["shasum"],
                    "integrity": prec["integrity"],
                }
                mock_reg.packuments[pkg_name] = {
                    "name": pkg_name,
                    "dist-tags": {"candidate": version},
                    "versions": {version: vdoc},
                }

            # expect_latest=True fails when latest is absent or older
            mock_reg.packuments["@prebase/cli"]["dist-tags"]["latest"] = "0.0.1"
            try:
                pp.verify_registry_package_state(
                    "@prebase/cli",
                    expected_version=version,
                    expected_tarball_rec=manifest["npm_packages"]["@prebase/cli"],
                    registry_base=reg_url,
                    http_fetch=fetch,
                    expect_latest=True,
                    require_version_present=True,
                )
                raise AssertionError("Expected expect_latest mismatch failure")
            except ValueError as exc:
                assert "Expected 'latest' dist-tag" in str(exc)

            # Missing expected_version inside existing packument
            saved_ver_doc = mock_reg.packuments["@prebase/cli"]["versions"].pop(version)
            try:
                pp.verify_registry_package_state(
                    "@prebase/cli",
                    expected_version=version,
                    expected_tarball_rec=manifest["npm_packages"]["@prebase/cli"],
                    registry_base=reg_url,
                    http_fetch=fetch,
                    require_version_present=True,
                )
                raise AssertionError("Expected missing version failure")
            except ValueError as exc:
                assert "Public npm registry missing" in str(exc)
            mock_reg.packuments["@prebase/cli"]["versions"][version] = saved_ver_doc

            # Packument name mismatch
            mock_reg.packuments["@prebase/cli"]["name"] = "@evil/cli"
            try:
                pp.verify_registry_package_state(
                    "@prebase/cli",
                    expected_version=version,
                    expected_tarball_rec=manifest["npm_packages"]["@prebase/cli"],
                    registry_base=reg_url,
                    http_fetch=fetch,
                    require_version_present=True,
                )
                raise AssertionError("Expected packument name mismatch")
            except ValueError as exc:
                assert "Registry packument name mismatch" in str(exc)
            mock_reg.packuments["@prebase/cli"]["name"] = "@prebase/cli"

            # External tarball URL rejected
            orig_tar_url = mock_reg.packuments["@prebase/cli"]["versions"][version]["dist"]["tarball"]
            mock_reg.packuments["@prebase/cli"]["versions"][version]["dist"]["tarball"] = "https://evil.example.com/cli.tgz"
            try:
                pp.verify_registry_package_state(
                    "@prebase/cli",
                    expected_version=version,
                    expected_tarball_rec=manifest["npm_packages"]["@prebase/cli"],
                    registry_base=reg_url,
                    http_fetch=fetch,
                    require_version_present=True,
                )
                raise AssertionError("Expected external tarball URL rejection")
            except ValueError as exc:
                assert "Unexpected registry tarball URL" in str(exc)
            mock_reg.packuments["@prebase/cli"]["versions"][version]["dist"]["tarball"] = orig_tar_url

            # Tampered tarball bytes in registry detected via SHA-256/size mismatch
            orig_cli_bytes = mock_reg.tarballs[manifest["npm_packages"]["@prebase/cli"]["tarball"]]
            mock_reg.tarballs[manifest["npm_packages"]["@prebase/cli"]["tarball"]] = b"corrupted-tarball"
            try:
                pp.verify_registry_package_state(
                    "@prebase/cli",
                    expected_version=version,
                    expected_tarball_rec=manifest["npm_packages"]["@prebase/cli"],
                    registry_base=reg_url,
                    http_fetch=fetch,
                    require_version_present=True,
                )
                raise AssertionError("Expected tarball byte/SHA mismatch")
            except ValueError as exc:
                assert "Public tarball byte/SHA mismatch" in str(exc)
            mock_reg.tarballs[manifest["npm_packages"]["@prebase/cli"]["tarball"]] = orig_cli_bytes

            # 10. verify_public_npm.py unit & mock-registry end-to-end coverage
            manifest_path = art_dirs[2001] / "release-manifest.json"
            clean_tmp = tmp_path / "vpn-env"
            for sub in ("home", "prefix", "cache", "hooks"):
                (clean_tmp / sub).mkdir(parents=True)
            with unittest.mock.patch.dict(
                os.environ,
                {
                    "npm_config_registry": "https://evil.example.com/",
                    "NPM_CONFIG_PREFIX": "/tmp/evil-prefix",
                    "GIT_DIR": "/tmp/evil-git",
                    "NODE_PATH": "/tmp/evil-node",
                    "NODE_OPTIONS": "--require=/tmp/evil.js",
                    "PREBASE_BIN": "/tmp/evil-prebase",
                    "NODE_AUTH_TOKEN": "fake-npm-auth",
                    "NPM_TOKEN": "fake-npm-tok",
                    "GH_TOKEN": "fake-gh-tok",
                    "GITHUB_TOKEN": "fake-github-tok",
                    "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "fake-oidc-tok",
                    "OPENAI_API_KEY": "fake-openai",
                    "PATH": os.pathsep.join([
                        str(pathlib.Path.home() / ".local" / "bin"),
                        str(ROOT_DIR / "target" / "debug"),
                        os.environ.get("PATH", ""),
                    ]),
                },
                clear=False,
            ):
                pub_env, pub_bin_dir = vpn.build_public_clean_env(
                    home_dir=clean_tmp / "home",
                    prefix_dir=clean_tmp / "prefix",
                    cache_dir=clean_tmp / "cache",
                    user_npmrc_path=clean_tmp / "user.npmrc",
                    global_npmrc_path=clean_tmp / "global.npmrc",
                    empty_git_hooks_dir=clean_tmp / "hooks",
                )
            assert pub_env["NPM_CONFIG_REGISTRY"] == f"{pp.OFFICIAL_NPM_REGISTRY}/"
            assert pub_env["NPM_CONFIG_PREFIX"] == str(clean_tmp / "prefix")
            assert "GIT_DIR" not in pub_env
            for forbidden in (
                "NODE_PATH",
                "NODE_OPTIONS",
                "PREBASE_BIN",
                "NODE_AUTH_TOKEN",
                "NPM_TOKEN",
                "GH_TOKEN",
                "GITHUB_TOKEN",
                "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
                "OPENAI_API_KEY",
            ):
                assert forbidden not in pub_env, f"Expected {forbidden} stripped from clean env"
            assert str(ROOT_DIR / "target" / "debug") not in pub_env["PATH"].split(os.pathsep)
            assert str(pub_bin_dir) == pub_env["PATH"].split(os.pathsep)[0]

            # Invalid mode & mismatched lane fail fast
            try:
                vpn.run_public_verification(
                    manifest_path=manifest_path,
                    expected_manifest_sha256=manifest_sha,
                    expected_version=version,
                    mode="beta",
                )
                raise AssertionError("Expected invalid mode failure")
            except ValueError as exc:
                assert "Invalid mode" in str(exc)

            other_lane = "linux-x64" if rnd.host_platform_spec()["triple"] != "x86_64-unknown-linux-gnu" else "macos-arm64"
            try:
                vpn.run_public_verification(
                    manifest_path=manifest_path,
                    expected_manifest_sha256=manifest_sha,
                    expected_version=version,
                    mode="candidate",
                    expected_lane=other_lane,
                )
                raise AssertionError("Expected wrong lane failure")
            except RuntimeError as exc:
                assert "!= expected lane" in str(exc)

            orig_default_fetch = pp.default_http_fetch

            def loopback_fetch(url: str, *, allow_test_http: bool = False) -> tuple[int, bytes]:
                return orig_default_fetch(url, allow_test_http=True)

            # Negative public verification against mock registry writes failure receipt before npm install
            with (
                unittest.mock.patch.object(pp, "OFFICIAL_NPM_REGISTRY", reg_url),
                unittest.mock.patch.object(pp, "default_http_fetch", side_effect=loopback_fetch),
            ):
                bad_sha_receipt = tmp_path / "vpn-bad-sha.json"
                try:
                    vpn.run_public_verification(
                        manifest_path=manifest_path,
                        expected_manifest_sha256="0" * 64,
                        expected_version=version,
                        mode="candidate",
                        summary_json=bad_sha_receipt,
                    )
                    raise AssertionError("Expected manifest SHA mismatch failure")
                except ValueError as exc:
                    assert "Manifest SHA-256 mismatch" in str(exc)
                rec_bad_sha = json.loads(bad_sha_receipt.read_text(encoding="utf-8"))
                assert rec_bad_sha["passed"] is False and rec_bad_sha["phase"] == "verify_manifest_and_registry"

                # Candidate mode refuses registry when 'latest' already points to candidate version
                mock_reg.packuments["@prebase/cli"]["dist-tags"] = {"candidate": version, "latest": version}
                cand_leak_receipt = tmp_path / "vpn-cand-leak.json"
                try:
                    vpn.run_public_verification(
                        manifest_path=manifest_path,
                        expected_manifest_sha256=manifest_sha,
                        expected_version=version,
                        mode="candidate",
                        summary_json=cand_leak_receipt,
                    )
                    raise AssertionError("Expected candidate mode to reject public 'latest' tag")
                except ValueError as exc:
                    assert "Unexpected public 'latest' dist-tag" in str(exc)
                assert json.loads(cand_leak_receipt.read_text(encoding="utf-8"))["passed"] is False

                # Latest mode refuses registry when 'latest' points to older version
                mock_reg.packuments["@prebase/cli"]["dist-tags"] = {"candidate": version, "latest": "0.0.1"}
                try:
                    vpn.run_public_verification(
                        manifest_path=manifest_path,
                        expected_manifest_sha256=manifest_sha,
                        expected_version=version,
                        mode="latest",
                    )
                    raise AssertionError("Expected latest mode to reject stale 'latest' tag")
                except ValueError as exc:
                    assert "Expected 'latest' dist-tag" in str(exc)

                # Positive end-to-end mock-registry install/verify/uninstall for both candidate & latest modes
                def fake_exercise(command_path: str, *, repo_dir: pathlib.Path, home_dir: pathlib.Path, env: dict[str, str], cwd: pathlib.Path, expected_version: str, write_settings: bool) -> dict[str, Any]:
                    assert pathlib.Path(command_path).is_file()
                    settings_dir = home_dir / ".config" / "prebase"
                    settings_dir.mkdir(parents=True, exist_ok=True)
                    (settings_dir / "ai_settings.json").write_text('{"input_token_budget":12345}\n', encoding="utf-8")
                    return {"version": expected_version, "mocked_runtime": True}

                with (
                    unittest.mock.patch.object(smoke, "run_smoke_test", return_value=None) as mock_smoke,
                    unittest.mock.patch.object(rnd, "exercise_repo_and_settings", side_effect=fake_exercise),
                ):
                    # Candidate mode: latest stays absent, install uses @prebase/cli@<version>
                    for pkg_name in pp.PUBLISH_ORDER:
                        mock_reg.packuments[pkg_name]["dist-tags"] = {"candidate": version}
                    cand_receipt_path = tmp_path / "vpn-cand-ok.json"
                    cand_res = vpn.run_public_verification(
                        manifest_path=manifest_path,
                        expected_manifest_sha256=manifest_sha,
                        expected_version=version,
                        mode="candidate",
                        summary_json=cand_receipt_path,
                    )
                    assert cand_res["passed"] is True
                    assert cand_res["install_spec"] == f"@prebase/cli@{version}"
                    assert cand_res["uninstall_verified"] is True
                    assert cand_res["smoke_verified"] is True
                    assert json.loads(cand_receipt_path.read_text(encoding="utf-8"))["passed"] is True

                    # Latest mode: latest points to expected_version, install uses unqualified @prebase/cli
                    for pkg_name in pp.PUBLISH_ORDER:
                        mock_reg.packuments[pkg_name]["dist-tags"] = {"candidate": version, "latest": version}
                    lat_receipt_path = tmp_path / "vpn-lat-ok.json"
                    lat_res = vpn.run_public_verification(
                        manifest_path=manifest_path,
                        expected_manifest_sha256=manifest_sha,
                        expected_version=version,
                        mode="latest",
                        summary_json=lat_receipt_path,
                    )
                    assert lat_res["passed"] is True
                    assert lat_res["install_spec"] == "@prebase/cli"
                    assert lat_res["uninstall_verified"] is True
                    assert mock_smoke.call_count == 2

        finally:
            mock_reg.stop()

    print("[PASS] Publication preflight & public registry integrity tests verified")


if __name__ == "__main__":
    run_tests()
