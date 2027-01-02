# PreBase CLI — Canonical Owner Release, Publication & Rollback Runbook

This is the single canonical operational runbook for preparing, verifying, publishing, promoting, and rolling back public PreBase CLI releases (`Qtrick/prebase-cli`).

> **Governance boundary:** Coding agents never stage, commit, tag, push, configure npm/GitHub accounts, or publish packages. Every mutation checkpoint below requires explicit owner execution or authorization.

---

## 1. Prerequisites & Account Ownership Bootstrap (Owner Checkpoint)

Before publishing any version:

1. **Confirm npm scope & package ownership (`https://www.npmjs.com/`):**
   - Sign in with 2FA enabled (Authenticator/WebAuthn; never disable 2FA or store tokens in the repo).
   - Verify your account or organization owns `@prebase` and can publish public packages for all four exact names:
     - `@prebase/cli-darwin-arm64`
     - `@prebase/cli-linux-x64-gnu`
     - `@prebase/cli-win32-x64`
     - `@prebase/cli`
   - Public HTTP 404 on `registry.npmjs.org` does **not** prove `@prebase` is claimable. If `@prebase` is unavailable or disputed, stop and rename consistently across all four `packaging/npm/**/package.json`, `packaging/npm/prebase-cli/bin/prebase.js`, `scripts/generate_distribution.py`, `scripts/publish_preflight.py`, `scripts/rehearse_npm_distribution.py`, `scripts/test_npm_launcher.js`, `scripts/verify_license_compliance.py`, workflows, and docs, then re-run full exact-SHA CI and Release rehearsal.

2. **Protected GitHub Deployment Environment (`npm-release`):**
   - In GitHub repository **Settings -> Environments**, create `npm-release` (referenced by `.github/workflows/publish.yml`) with required reviewers.
   - Note: `Qtrick/prebase-cli` is a personal user-owned public repository; if only one owner reviewer is configured, GitHub cannot enforce separation of review against self-approval. Treat `confirm_publish: publish-candidate:<VERSION>` + interactive MFA promotion as the explicit owner gate.

3. **OIDC Trusted Publishing (`npm >= 11.5.1`, `Node >= 22.14.0`):**
   - In `.github/workflows/publish.yml`, the `publish` job uses `node-version: '22'` (`>= 22.14.0`), pinned `npm@11.21.3`, `id-token: write`, `environment: npm-release`, and fixed `https://registry.npmjs.org/`.
   - On npmjs.com, under each package's **Settings -> Trusted Publisher -> GitHub Actions**, configure:
     - **Organization / user:** `Qtrick` (exact case)
     - **Repository:** `prebase-cli` (exact case)
     - **Workflow filename:** `publish.yml`
     - **Environment name:** `npm-release`
     - **Allow `npm dist-tag`:** leave **disabled** (keep `latest` promotion manual via owner MFA CLI).
   - **Important npm expiry rule:** Newly configured Trusted Publishers expire if no successful trusted publish occurs within ~2 days. If npm requires the initial package to exist before configuring Trusted Publishing, bootstrap `0.1.0` using your interactive MFA terminal from the verified tag-run `.tgz` files (Section 3, Option B), then configure Trusted Publishing right before the next legitimate `0.1.x` release.

---

## 2. Repeatable Release Preparation & Verification (e.g. `0.1.0` -> `0.1.1`)

PreBase follows pre-1.0 SemVer:
- **Patch (`0.1.x`)**: bug fixes, security/reliability fixes, packaging fixes.
- **Minor (`0.x.0`)**: backward-compatible features or schema/CLI changes.
- **Never reuse a version number** or overwrite/retag an existing public release.

### Step 1 — Prepare coherent version (when bumping for a legitimate release)
```bash
# Preview changes without modifying disk
python3 scripts/generate_distribution.py --prepare-version 0.1.1 --dry-run

# Apply coherent update across Cargo.toml, Cargo.lock (workspace crates only),
# frontend/package.json, frontend/package-lock.json, and all 4 npm manifests
python3 scripts/generate_distribution.py --prepare-version 0.1.1

# Verify zero version drift against expected tag
python3 scripts/generate_distribution.py --check-versions --expected-tag v0.1.1
```

### Step 2 — Local verification & owner commit/push
Run `./scripts/check.sh`, `./scripts/build.sh`, `./scripts/package.sh`, `python3 scripts/generate_distribution.py --self-test`, `python3 scripts/verify_release_artifacts.py --self-test`, `python3 scripts/test_publish_preflight.py`, and `python3 scripts/ci_suite_runner.py --os macos --bin "$PWD/target/release/prebase"`.
Owner reviews `git status --short` and `git diff`, manually commits and pushes to `main`, and confirms all 4 jobs in **Continuous Integration** pass on that exact `HEAD` SHA (`ubuntu-latest` 66/66, `macos-latest` 66/66, `windows-latest` 54/54, `CI Aggregate Gate`).

### Step 3 — Manual Read-Only Release Rehearsal (No Public Mutation)
1. In GitHub: **Actions -> Release -> Run workflow** on `main` with `rehearsal: true`.
2. Confirm all 9 required jobs succeed (`verify`, 3x `build-release`, `assemble-release`, 3x `verify-npm-install` including Linux & Windows compiled `A -> B -> A`, `release-gate`), and `create-release` is **skipped**.
3. Download `release-distribution-manifests-a<ATTEMPT>` and all 3 `npm-rehearsal-*-a<ATTEMPT>` flat receipts/screenshots; verify `release-manifest.json` SHA-256 and `status == "complete"`.

### Step 4 — Tag Approved Commit & Verify Tag-Run Draft Release
Only after Step 2 and Step 3 pass on the **exact same SHA** (`<APPROVED_SHA>`):
```bash
git tag -a v0.1.0 <APPROVED_SHA> -m "Release v0.1.0"
git push origin v0.1.0
```
Wait for the tag-triggered `Release` workflow to complete all 10 jobs (`verify` through `create-release`). Note that `verify` also enforces that a passing exact-SHA manual rehearsal already exists on `main`.
Record from the tag run:
- `TAG_RUN_ID` (and `TAG_RUN_ATTEMPT`, usually `1`)
- `MANIFEST_SHA256` (from `release-manifest.json` in `release-distribution-manifests-a<TAG_RUN_ATTEMPT>`)
- Artifact IDs & digests (30-day retention), `draft-release-receipt-a<TAG_RUN_ATTEMPT>`, and verify the GitHub Draft Release holds strictly the 11 manifest-validated files (3 native archives, 3 `.sha256` sidecars, `release-manifest.json`, 4 `.tgz` tarballs) with `overwrite_files: false` and SHA-256 API digests.

**Do NOT rebuild or re-pack tarballs after this point.** All npm publications must use the exact `.tgz` bytes from `TAG_RUN_ID`.

---

## 3. Candidate Publication (`--tag candidate`, Native-First, Launcher-Last)

First run read-only preflight via **Actions -> Publish Candidate npm Packages -> Run workflow** with `confirm_publish: preflight-only`, or locally with `gh` authenticated:
```bash
python3 scripts/publish_preflight.py \
  --check-preflight \
  --repo Qtrick/prebase-cli \
  --version 0.1.0 \
  --tag-run-id <TAG_RUN_ID> \
  --tag-run-attempt <TAG_RUN_ATTEMPT> \
  --manifest-sha256 <MANIFEST_SHA256>
```

### Option A — Trusted Publishing (OIDC Workflow, once configured on npmjs.com)
Run **Actions -> Publish Candidate npm Packages -> Run workflow** on `main` or `refs/tags/v0.1.0` with:
- `version`: `0.1.0`
- `tag_run_id`: `<TAG_RUN_ID>`
- `tag_run_attempt`: `<TAG_RUN_ATTEMPT>`
- `manifest_sha256`: `<MANIFEST_SHA256>`
- `confirm_publish`: `publish-candidate:0.1.0`
- `allow_resume`: `false` (set `true` **only** when resuming a partial publish after verifying already-published candidate packages)

The workflow re-verifies authority after `npm-release` approval, uses verified resolved `tarball_path` values (never bare basenames), checks registry metadata + SRI + `candidate` dist-tag, and runs `npm audit signatures` inside an isolated lock-only temp directory (nonzero failures block).

### Option B — Interactive Owner MFA Bootstrap (for initial `0.1.0` if OIDC requires existing packages)
Record `BOOTSTRAP_NO_OIDC_PROVENANCE` in the release log when using interactive MFA bootstrap (OIDC provenance is exercised on the first subsequent Trusted Publishing release).
Download `release-distribution-manifests-a<TAG_RUN_ATTEMPT>` from `<TAG_RUN_ID>` into `./approved-manifests`, verify offline first, then publish **the 3 native packages first** and `@prebase/cli` **last**:
```bash
# 0. Verify exact manifest SHA-256 and tarball hashes offline
python3 scripts/publish_preflight.py \
  --verify-tarball-dir ./approved-manifests \
  --version 0.1.0 \
  --expected-sha <APPROVED_SHA> \
  --manifest-sha256 <MANIFEST_SHA256>

# 1. Interactive login with 2FA/MFA
npm login --registry https://registry.npmjs.org/

# 2. Publish 3 native packages FIRST under --tag candidate (NEVER latest)
npm publish ./approved-manifests/npm/prebase-cli-darwin-arm64-0.1.0.tgz --access public --tag candidate --registry https://registry.npmjs.org/
npm publish ./approved-manifests/npm/prebase-cli-linux-x64-gnu-0.1.0.tgz --access public --tag candidate --registry https://registry.npmjs.org/
npm publish ./approved-manifests/npm/prebase-cli-win32-x64-0.1.0.tgz --access public --tag candidate --registry https://registry.npmjs.org/

# 3. Byte-verify all 3 native packages on public registry before touching launcher
for pkg in @prebase/cli-darwin-arm64 @prebase/cli-linux-x64-gnu @prebase/cli-win32-x64; do
  python3 scripts/publish_preflight.py \
    --verify-public-package "$pkg" \
    --manifest ./approved-manifests/release-manifest.json \
    --version 0.1.0 \
    --forbid-latest
done

# 4. Publish launcher LAST under --tag candidate
npm publish ./approved-manifests/npm/prebase-cli-0.1.0.tgz --access public --tag candidate --registry https://registry.npmjs.org/

# 5. Byte-verify launcher & confirm 'latest' was NOT prematurely set
python3 scripts/publish_preflight.py \
  --verify-public-package @prebase/cli \
  --manifest ./approved-manifests/release-manifest.json \
  --version 0.1.0 \
  --forbid-latest
```
If npm's first-publish behavior sets `latest` despite `--tag candidate`, **halt promotion/announcement** and inspect `npm dist-tag ls` on each package immediately.

---

## 4. Public Candidate Verification & Desktop Acceptance

1. **Automated 3-OS public registry verification:**
   Run **Actions -> Verify Public npm Install -> Run workflow** with:
   - `mode`: `candidate`
   - `expected_version`: `0.1.0`
   - `tag_run_id`: `<TAG_RUN_ID>`
   - `tag_run_attempt`: `<TAG_RUN_ATTEMPT>`
   - `manifest_sha256`: `<MANIFEST_SHA256>`
   Confirm all 3 lanes (`linux-x64`, `macos-arm64`, `windows-x64`) pass and upload sanitized receipts + screenshots.

2. **Real Desktop & Independent First-User Proof (before `latest` promotion):**
   - **Apple Silicon Mac** (native ARM64 Node >= 22 + Git): `npm install -g @prebase/cli@0.1.0`, `prebase --version`, `cd <nonsecret-repo>`, `prebase map` (default browser opens, Network/History/Analysis work, `Ctrl+C` or `prebase stop` exits cleanly, `npm uninstall -g @prebase/cli` removes shim).
   - **Windows 11 x64 client** (ordinary PowerShell/CMD, Node >= 22, Git, no Rust toolchain): same steps including spaced/non-ASCII repo path if feasible.
   - **Independent user on a separate device:** follows short README instructions without handholding.

---

## 5. Promoting `latest` & Publishing the GitHub Release

Only after Section 4 passes:

```bash
# Inspect current dist-tags on all 4 packages before changing anything
for pkg in @prebase/cli-darwin-arm64 @prebase/cli-linux-x64-gnu @prebase/cli-win32-x64 @prebase/cli; do
  echo "=== $pkg ==="
  npm dist-tag ls "$pkg" --registry https://registry.npmjs.org/
done

# Promote 3 native packages FIRST
npm dist-tag add @prebase/cli-darwin-arm64@0.1.0 latest --registry https://registry.npmjs.org/
npm dist-tag add @prebase/cli-linux-x64-gnu@0.1.0 latest --registry https://registry.npmjs.org/
npm dist-tag add @prebase/cli-win32-x64@0.1.0 latest --registry https://registry.npmjs.org/

# Verify each native package 'latest' tag points to 0.1.0 before promoting launcher
for pkg in @prebase/cli-darwin-arm64 @prebase/cli-linux-x64-gnu @prebase/cli-win32-x64; do
  python3 scripts/publish_preflight.py \
    --verify-public-package "$pkg" \
    --manifest ./approved-manifests/release-manifest.json \
    --version 0.1.0 \
    --expect-latest
done

# Promote launcher LAST
npm dist-tag add @prebase/cli@0.1.0 latest --registry https://registry.npmjs.org/
python3 scripts/publish_preflight.py \
  --verify-public-package @prebase/cli \
  --manifest ./approved-manifests/release-manifest.json \
  --version 0.1.0 \
  --expect-latest
```

Then:
1. Run **Actions -> Verify Public npm Install -> Run workflow** with `mode: latest` (`npm install -g @prebase/cli`, unqualified) across all 3 lanes.
2. In GitHub Releases, inspect and manually publish the verified `v0.1.0` Draft Release (do not modify or re-upload assets).
3. Record nonsecret release identifiers (tag, SHA, run IDs, manifest SHA-256, public tarball hashes, provenance/audit-signatures output, known-good version, approval timestamps).

---

## 6. Rollback & Partial-Failure Playbook

Registry versions are **immutable**. Never unpublish, overwrite bytes, reuse a version number, or move a published Git tag.

- **Partial candidate publish failure:**
  1. Stop immediately; inspect `npm view <pkg> versions dist-tags` on all 4 packages.
  2. Never publish or promote `@prebase/cli` if any native package is missing or fails byte verification.
  3. Only skip an already-published package if `publish_preflight.py --verify-public-package` (or `publish.yml` with `allow_resume: true`) proves its public bytes, SHA-256, SHA-512 SRI, and normalized packument metadata match the approved manifest identically and `candidate` points to it; if bytes differ, `latest` moved, or ownership is foreign, stop and investigate.

- **Expired proof artifacts or partial GitHub Draft Release (F21):**
  - Proof artifacts are retained for 30 days (`release-distribution-manifests-a<attempt>`, `npm-rehearsal-*-a<attempt>`, `draft-release-receipt-a<attempt>`).
  - If tag-run artifacts expire before publication, **do not** fabricate receipts or silently overwrite the draft. Either verify the immutable GitHub Draft Release assets directly against the recorded `MANIFEST_SHA256`, or re-run the full tag workflow attempt (`Re-run all jobs`, never partial failed-jobs mix) and review the new attempt before approving.
  - If a draft upload stops partially (`overwrite_files: false` prevents silent replacement), delete the incomplete **unpublished** draft manually in the GitHub UI after inspecting it, verify no public release exists, then re-run the full tag workflow attempt.

- **Unhealthy promoted version `B` when a prior known-good version `A` exists (e.g. `0.1.1` -> rollback `latest` to `0.1.0`):**
  1. Halt public announcements and capture current `npm dist-tag ls` for all 4 packages.
  2. Verify all 4 `A` packages still exist on `https://registry.npmjs.org/` and match `A`'s approved manifest.
  3. Restore `latest` on the 3 native packages to `A` first, verify them, then restore `latest` on `@prebase/cli` to `A` last:
     ```bash
     npm dist-tag add @prebase/cli-darwin-arm64@<A> latest --registry https://registry.npmjs.org/
     npm dist-tag add @prebase/cli-linux-x64-gnu@<A> latest --registry https://registry.npmjs.org/
     npm dist-tag add @prebase/cli-win32-x64@<A> latest --registry https://registry.npmjs.org/
     npm dist-tag add @prebase/cli@<A> latest --registry https://registry.npmjs.org/
     ```
  4. Re-run `verify-public-npm.yml` with `mode: latest`, `expected_version: <A>`, and `A`'s `tag_run_id`/`manifest_sha256`.
  5. Advise affected users to stop running servers (`prebase stop`) and pin `npm install -g @prebase/cli@<A>`.
  6. With owner approval, deprecate unhealthy `B` (`npm deprecate @prebase/cli@<B> "<reason>"`) and fix forward with `C` through full gates.

- **First release (`0.1.0`) defect (no prior known-good version exists):**
  - Do **not** claim rollback can restore a nonexistent earlier version.
  - Halt promotion/announcement immediately, coordinate owner-approved deprecation/status notice on npm/GitHub as supported, and ship fixed `0.1.1` through full source CI + Release rehearsal + tag gates.

- **Security incident:**
  - Stop publication immediately, preserve workflow logs/receipts, notify owner/security reviewer, and rotate/revoke only authorized npm/GitHub credentials without exposing secret values.
