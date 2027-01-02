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

    artifact_dirs = {
        2001: audit_root / "release-distribution-manifests",
        2002: audit_root / "npm-rehearsal-linux-x64",
        2003: audit_root / "npm-rehearsal-macos-arm64",
        2004: audit_root / "npm-rehearsal-windows-x64",
    }

    draft_assets: list[dict[str, Any]] = [
        {"name": "release-manifest.json", "size": len(manifest_path.read_bytes())},
    ]
    for t in manifest["targets"].values():
        draft_assets.append({"name": t["archive_name"], "size": t["size_bytes"]})
        draft_assets.append({"name": f"{t['archive_name']}.sha256", "size": 90})
    for p in manifest["npm_packages"].values():
        draft_assets.append({"name": p["tarball"], "size": p["size_bytes"]})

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
        f"repos/Qtrick/prebase-cli/actions/runs/{tag_run_id}/attempts/1/artifacts?per_page=50": {
            "artifacts": [
                {"id": 2001, "name": "release-distribution-manifests", "expired": False, "digest": "sha256:1111"},
                {"id": 2002, "name": "npm-rehearsal-linux-x64", "expired": False, "digest": "sha256:2222"},
                {"id": 2003, "name": "npm-rehearsal-macos-arm64", "expired": False, "digest": "sha256:3333"},
                {"id": 2004, "name": "npm-rehearsal-windows-x64", "expired": False, "digest": "sha256:4444"},
            ]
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

            # 2. Offline tarball dir verification passes and orders native first, launcher last
            tb_res = pp.verify_tarball_dir_for_publish(
                manifests_dir=art_dirs[2001],
                expected_version=version,
                expected_sha=sha,
                expected_manifest_sha256=manifest_sha,
            )
            assert [t["name"] for t in tb_res["ordered_tarballs"]] == list(pp.PUBLISH_ORDER)

            # 3. Non-official registry URL rejected by default_http_fetch
            try:
                pp.default_http_fetch("https://evil.example.com/@prebase/cli")
                raise AssertionError("Expected non-official registry URL rejection")
            except ValueError as exc:
                assert "Refusing non-official registry URL" in str(exc)

            # 4. Candidate public verification: forbids latest, verifies exact tarball bytes
            manifest = json.loads((art_dirs[2001] / "release-manifest.json").read_text(encoding="utf-8"))
            npm_dir = art_dirs[2001] / "npm"
            for pkg_name in pp.PUBLISH_ORDER:
                prec = manifest["npm_packages"][pkg_name]
                tbytes = (npm_dir / prec["tarball"]).read_bytes()
                mock_reg.tarballs[prec["tarball"]] = tbytes
                mock_reg.packuments[pkg_name] = {
                    "name": pkg_name,
                    "dist-tags": {"candidate": version},
                    "versions": {
                        version: {
                            "name": pkg_name,
                            "version": version,
                            "dist": {
                                "tarball": f"{reg_url}/-/tarballs/{prec['tarball']}",
                                "integrity": prec["integrity"],
                            },
                        }
                    },
                }
                v_pub = pp.verify_registry_package_state(
                    pkg_name,
                    expected_version=version,
                    expected_tarball_rec=prec,
                    registry_base=reg_url,
                    http_fetch=fetch,
                    forbid_latest=True,
                    require_version_present=True,
                )
                assert v_pub["sha256"] == prec["sha256"]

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
            r_expired["repos/Qtrick/prebase-cli/actions/runs/1003/attempts/1/artifacts?per_page=50"]["artifacts"][0]["expired"] = True
            expect_pf_fail(r_expired, "has expired")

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

            # Draft release missing an asset must fail
            r_draft_missing = json.loads(json.dumps(routes))
            r_draft_missing["repos/Qtrick/prebase-cli/releases?per_page=100"][0]["assets"].pop()
            expect_pf_fail(r_draft_missing, "Draft GitHub release assets mismatch")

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

            # Absent draft release (empty list) is tolerated with draft_verified=False
            r_no_draft = json.loads(json.dumps(r_lightweight))
            r_no_draft["repos/Qtrick/prebase-cli/releases?per_page=100"] = []
            res_no_draft = pp.run_publish_preflight(
                repo="Qtrick/prebase-cli",
                version=version,
                tag_run_id=1003,
                tag_run_attempt=1,
                expected_manifest_sha256=manifest_sha,
                work_dir=tmp_path / "pf-nodraft",
                gh_json=lambda ep: (_ for _ in ()).throw(RuntimeError(f"404: {ep}")) if ep not in r_no_draft else r_no_draft[ep],
                gh_download=gh_download,
                check_registry=False,
            )
            assert res_no_draft["draft_verified"] is False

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
            r_tag_missing_art["repos/Qtrick/prebase-cli/actions/runs/1003/attempts/1/artifacts?per_page=50"]["artifacts"].pop()
            expect_pf_fail(r_tag_missing_art, "missing required artifact")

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
            assert "NODE_PATH" not in pub_env and "NODE_OPTIONS" not in pub_env and "PREBASE_BIN" not in pub_env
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
