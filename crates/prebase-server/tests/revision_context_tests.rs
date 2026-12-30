use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use prebase_core::model::GraphSnapshot;
use prebase_git::{BranchComparisonResult, CommitComparisonResult, FileDiffPatch, HistoryPage};
use prebase_server::architecture::ArchitectureComparison;
use prebase_server::{create_router, AppState};
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use tempfile::tempdir;
use tower::ServiceExt;

const TEST_SESSION_TOKEN: &str = "test-session-token-rev-ctx";
const TEST_PORT: u16 = 8080;

fn git_cmd(dir: &Path, args: &[&str]) -> String {
    let mut cmd = Command::new("git");
    cmd.current_dir(dir)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
        .args(args);
    let output = cmd.output().expect("failed to execute git command");
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).to_string()
}

fn commit_all(dir: &Path, msg: &str) -> String {
    git_cmd(dir, &["add", "-A"]);
    git_cmd(dir, &["commit", "-m", msg]);
    git_cmd(dir, &["rev-parse", "HEAD"]).trim().to_string()
}

fn authed_get(uri: &str) -> Request<Body> {
    Request::builder()
        .uri(uri)
        .header(header::HOST, format!("127.0.0.1:{TEST_PORT}"))
        .header("x-prebase-session", TEST_SESSION_TOKEN)
        .body(Body::empty())
        .unwrap()
}

fn unauthed_get(uri: &str) -> Request<Body> {
    Request::builder()
        .uri(uri)
        .header(header::HOST, format!("127.0.0.1:{TEST_PORT}"))
        .body(Body::empty())
        .unwrap()
}

struct TestRepo {
    _dir: tempfile::TempDir,
    root: std::path::PathBuf,
    main_commit: String,
    alt_commit: String,
}

fn setup_divergent_repo() -> TestRepo {
    let dir = tempdir().unwrap();
    let root = dir.path().to_path_buf();

    git_cmd(&root, &["init", "-b", "main"]);
    git_cmd(&root, &["config", "user.name", "PreBase Test"]);
    git_cmd(&root, &["config", "user.email", "test@prebase.dev"]);

    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(
        root.join("package.json"),
        r#"{"name": "app-main", "version": "1.0.0"}"#,
    )
    .unwrap();
    fs::write(
        root.join("Cargo.toml"),
        "[package]\nname = \"app-main\"\nversion = \"0.1.0\"\n",
    )
    .unwrap();
    fs::write(
        root.join("tsconfig.json"),
        r#"{"compilerOptions": {"baseUrl": ".", "paths": {"@impl": ["src/impl_a.ts"]}}}"#,
    )
    .unwrap();
    fs::write(
        root.join("src/impl_a.ts"),
        "export const implName = 'impl_a';\n",
    )
    .unwrap();
    fs::write(
        root.join("src/main-only.ts"),
        "export const mainOnly = true;\n",
    )
    .unwrap();
    fs::write(
        root.join("src/main.ts"),
        "import { implName } from '@impl';\nimport { mainOnly } from './main-only';\nexport const out = implName + String(mainOnly);\n",
    )
    .unwrap();

    let main_commit = commit_all(&root, "main base commit");

    // Create feature/alt branch with different tsconfig alias, package.json, Cargo.toml,
    // alt-only.ts, and a committed .env secret.
    git_cmd(&root, &["checkout", "-b", "feature/alt"]);
    fs::write(
        root.join("package.json"),
        r#"{"name": "app-alt", "version": "2.0.0"}"#,
    )
    .unwrap();
    fs::write(
        root.join("Cargo.toml"),
        "[package]\nname = \"app-alt\"\nversion = \"0.2.0\"\n",
    )
    .unwrap();
    fs::write(
        root.join("tsconfig.json"),
        r#"{"compilerOptions": {"baseUrl": ".", "paths": {"@impl": ["src/impl_b.ts"]}}}"#,
    )
    .unwrap();
    fs::remove_file(root.join("src/main-only.ts")).unwrap();
    fs::write(
        root.join("src/impl_b.ts"),
        "export const implName = 'impl_b';\n",
    )
    .unwrap();
    fs::write(
        root.join("src/alt-only.ts"),
        "export const altOnly = true;\n",
    )
    .unwrap();
    fs::write(
        root.join("src/main.ts"),
        "import { implName } from '@impl';\nimport { altOnly } from './alt-only';\nexport const out = implName + String(altOnly);\n// feature/alt version\n",
    )
    .unwrap();
    fs::write(root.join(".env"), "TOP_SECRET=do_not_leak\n").unwrap();

    let alt_commit = commit_all(&root, "feature/alt commit");

    // Checkout main and make the working tree dirty
    git_cmd(&root, &["checkout", "main"]);
    fs::write(
        root.join("src/main.ts"),
        "// DIRTY WORKING TREE MODIFICATION\nexport const dirty = true;\n",
    )
    .unwrap();
    fs::write(
        root.join("src/dirty-untracked.ts"),
        "export const untracked = true;\n",
    )
    .unwrap();

    TestRepo {
        _dir: dir,
        root,
        main_commit,
        alt_commit,
    }
}

fn build_state(root: &Path) -> Arc<AppState> {
    Arc::new(AppState::new(
        root.to_path_buf(),
        "test-repo".into(),
        "repo-rev-ctx".into(),
        TEST_SESSION_TOKEN.into(),
        None,
        TEST_PORT,
        false,
    ))
}

#[tokio::test]
async fn test_architecture_pair_alias_resolution_root_security_and_read_only() {
    let repo = setup_divergent_repo();
    let before = git_cmd(
        &repo.root,
        &["status", "--porcelain=v1", "--untracked-files=all"],
    );
    let head_before = git_cmd(&repo.root, &["rev-parse", "HEAD"]);
    let state = build_state(&repo.root);
    let app = create_router(state);
    let uri = format!(
        "/api/v1/git/compare/architecture?base={}&target={}",
        repo.main_commit, repo.alt_commit
    );
    assert_eq!(
        app.clone()
            .oneshot(unauthed_get(&uri))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    for invalid in [
        "/api/v1/git/compare/architecture?base=main&target=feature/alt",
        "/api/v1/git/compare/architecture?commit=HEAD",
    ] {
        assert_eq!(
            app.clone()
                .oneshot(authed_get(invalid))
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    for extra in [
        "mode=tip",
        "merge_base=0000000000000000000000000000000000000000",
    ] {
        let invalid = format!(
            "/api/v1/git/compare/architecture?commit={}&{extra}",
            repo.alt_commit
        );
        assert_eq!(
            app.clone()
                .oneshot(authed_get(&invalid))
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    let read = |uri: String| {
        let app = app.clone();
        async move {
            let response = app.oneshot(authed_get(&uri)).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
                .await
                .unwrap();
            serde_json::from_slice::<ArchitectureComparison>(&bytes).unwrap()
        }
    };
    let cmp = read(uri.clone()).await;
    assert_eq!(
        cmp.effective_base_commit.as_deref(),
        Some(repo.main_commit.as_str())
    );
    assert_eq!(cmp.effective_target_commit, repo.alt_commit);
    assert!(cmp.delta.files.iter().all(
        |f| f.base_path.as_deref() != Some(".env") && f.target_path.as_deref() != Some(".env")
    ));
    assert!(cmp.delta.relationship_counts.added > 0);
    assert!(cmp.delta.relationship_counts.removed > 0);
    let main_id = cmp
        .delta
        .files
        .iter()
        .find(|f| f.target_path.as_deref() == Some("src/main.ts"))
        .unwrap()
        .id;
    let impl_b = cmp
        .delta
        .files
        .iter()
        .find(|f| f.target_path.as_deref() == Some("src/impl_b.ts"))
        .unwrap()
        .id;
    assert!(cmp
        .delta
        .relationships
        .iter()
        .any(|r| r.source == main_id && r.target == impl_b && r.target_edge_id.is_some()));
    assert_eq!(
        read(uri).await.delta,
        cmp.delta,
        "immutable cache reproduces exact facts"
    );
    let root = read(format!(
        "/api/v1/git/compare/architecture?commit={}",
        repo.main_commit
    ))
    .await;
    assert_eq!(root.effective_base_commit, None);
    assert_eq!(root.delta.base_coverage.total_discovered, 0);
    assert!(root
        .delta
        .relationships
        .iter()
        .all(|r| r.base_edge_id.is_none()));
    let same = read(format!(
        "/api/v1/git/compare/architecture?base={0}&target={0}",
        repo.main_commit
    ))
    .await;
    assert_eq!(same.delta.relationship_counts.added, 0);
    assert_eq!(same.delta.relationship_counts.removed, 0);
    assert_eq!(same.delta.relationship_counts.changed, 0);
    assert_eq!(git_cmd(&repo.root, &["rev-parse", "HEAD"]), head_before);
    assert_eq!(
        git_cmd(
            &repo.root,
            &["status", "--porcelain=v1", "--untracked-files=all"]
        ),
        before
    );
}

#[tokio::test]
async fn test_revision_network_isolation_source_security_and_cache_hit() {
    let repo = setup_divergent_repo();
    let state = build_state(&repo.root);
    let app = create_router(state.clone());

    // 1. GET /api/v1/network?rev=refs/heads/feature/alt
    let net_resp = app
        .clone()
        .oneshot(authed_get("/api/v1/network?rev=refs/heads/feature/alt"))
        .await
        .unwrap();
    assert_eq!(net_resp.status(), StatusCode::OK);
    let net_bytes = axum::body::to_bytes(net_resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let snapshot: GraphSnapshot = serde_json::from_slice(&net_bytes).unwrap();

    let node_paths: Vec<&str> = snapshot
        .nodes
        .iter()
        .map(|n| n.relative_path.as_str())
        .collect();
    assert!(
        node_paths.contains(&"src/impl_b.ts"),
        "feature/alt must include src/impl_b.ts; got {node_paths:?}"
    );
    assert!(
        node_paths.contains(&"src/alt-only.ts"),
        "feature/alt must include src/alt-only.ts; got {node_paths:?}"
    );
    assert!(
        !node_paths.contains(&"src/main-only.ts"),
        "feature/alt must NOT include main's src/main-only.ts; got {node_paths:?}"
    );
    assert!(
        !node_paths.contains(&"src/dirty-untracked.ts"),
        "feature/alt must NOT include dirty working-tree files; got {node_paths:?}"
    );

    // Must resolve @impl -> src/impl_b.ts (NOT src/impl_a.ts)
    assert!(
        snapshot
            .edges
            .iter()
            .any(|e| e.source_file_id == "src/main.ts" && e.target_file_id == "src/impl_b.ts"),
        "expected edge src/main.ts -> src/impl_b.ts; got {:?}",
        snapshot.edges
    );
    assert!(
        !snapshot
            .edges
            .iter()
            .any(|e| e.source_file_id == "src/main.ts" && e.target_file_id == "src/impl_a.ts"),
        "must NOT resolve @impl to main's src/impl_a.ts"
    );

    // Verify revision_cache was populated and second request hits the exact same cached Arc
    let first_cached = state
        .revision_cache
        .lock()
        .unwrap()
        .get(&repo.alt_commit)
        .expect("feature/alt must be cached in revision_cache");

    // 2. GET /api/v1/source/src/main.ts?rev=refs/heads/feature/alt returns feature/alt blob,
    // NOT dirty working tree content, and reuses the cached revision.
    let src_resp = app
        .clone()
        .oneshot(authed_get(
            "/api/v1/source/src/main.ts?rev=refs/heads/feature/alt",
        ))
        .await
        .unwrap();
    assert_eq!(src_resp.status(), StatusCode::OK);
    let src_bytes = axum::body::to_bytes(src_resp.into_body(), 1024 * 64)
        .await
        .unwrap();
    let src_json: serde_json::Value = serde_json::from_slice(&src_bytes).unwrap();
    let content = src_json["content"].as_str().unwrap();
    assert!(content.contains("// feature/alt version"));
    assert!(!content.contains("DIRTY WORKING TREE"));

    let second_cached = state
        .revision_cache
        .lock()
        .unwrap()
        .get(&repo.alt_commit)
        .expect("cached entry must remain present");
    assert!(
        Arc::ptr_eq(&first_cached, &second_cached),
        "second request for feature/alt must hit revision_cache without re-analyzing"
    );

    // 3. GET /api/v1/source/src/main-only.ts?rev=refs/heads/feature/alt -> 404 (no working tree fallback)
    let missing_resp = app
        .clone()
        .oneshot(authed_get(
            "/api/v1/source/src/main-only.ts?rev=refs/heads/feature/alt",
        ))
        .await
        .unwrap();
    assert_eq!(missing_resp.status(), StatusCode::NOT_FOUND);

    // 4. GET /api/v1/source/.env?rev=refs/heads/feature/alt -> 403 Forbidden even though committed
    let env_resp = app
        .clone()
        .oneshot(authed_get("/api/v1/source/.env?rev=refs/heads/feature/alt"))
        .await
        .unwrap();
    assert_eq!(env_resp.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn test_git_compare_endpoints_auth_and_results() {
    let repo = setup_divergent_repo();
    let state = build_state(&repo.root);
    let app = create_router(state.clone());

    let compare_uri = "/api/v1/git/compare?base=main&target=refs/heads/feature/alt".to_string();
    let commits_uri =
        "/api/v1/git/compare/commits?base=main&target=refs/heads/feature/alt&side=target"
            .to_string();
    let commit_uri = format!("/api/v1/git/compare/commit?commit={}", repo.alt_commit);
    let diff_uri =
        "/api/v1/git/compare/diff?base=main&target=refs/heads/feature/alt&path=src/main.ts"
            .to_string();

    // 1. All 4 compare endpoints must return 401 when unauthenticated
    for uri in [&compare_uri, &commits_uri, &commit_uri, &diff_uri] {
        let resp = app.clone().oneshot(unauthed_get(uri)).await.unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::UNAUTHORIZED,
            "expected 401 for unauthenticated {uri}"
        );
    }

    // 2. Authenticated GET /api/v1/git/compare
    let cmp_resp = app.clone().oneshot(authed_get(&compare_uri)).await.unwrap();
    assert_eq!(cmp_resp.status(), StatusCode::OK);
    let cmp_bytes = axum::body::to_bytes(cmp_resp.into_body(), 1024 * 256)
        .await
        .unwrap();
    let cmp: BranchComparisonResult = serde_json::from_slice(&cmp_bytes).unwrap();
    assert_eq!(cmp.base_commit, repo.main_commit);
    assert_eq!(cmp.target_commit, repo.alt_commit);
    assert_eq!(cmp.unique_to_target_count, 1);
    assert!(cmp.summary.excluded_files_count >= 1);
    assert!(cmp.files.iter().all(|f| f.path != ".env"));
    assert!(cmp.files.iter().any(|f| f.path == "src/alt-only.ts"));
    assert!(cmp.files.iter().any(|f| f.path == "src/main-only.ts"));

    // 3. Authenticated GET /api/v1/git/compare/commits
    let commits_resp = app.clone().oneshot(authed_get(&commits_uri)).await.unwrap();
    assert_eq!(commits_resp.status(), StatusCode::OK);
    let commits_bytes = axum::body::to_bytes(commits_resp.into_body(), 1024 * 128)
        .await
        .unwrap();
    let commits: HistoryPage = serde_json::from_slice(&commits_bytes).unwrap();
    assert_eq!(commits.commits.len(), 1);
    assert_eq!(commits.commits[0].hash, repo.alt_commit);

    // 4. Authenticated GET /api/v1/git/compare/commit
    let commit_resp = app.clone().oneshot(authed_get(&commit_uri)).await.unwrap();
    assert_eq!(commit_resp.status(), StatusCode::OK);
    let commit_bytes = axum::body::to_bytes(commit_resp.into_body(), 1024 * 128)
        .await
        .unwrap();
    let commit_cmp: CommitComparisonResult = serde_json::from_slice(&commit_bytes).unwrap();
    assert_eq!(commit_cmp.commit_hash, repo.alt_commit);
    assert_eq!(
        commit_cmp.selected_parent_hash.as_deref(),
        Some(repo.main_commit.as_str())
    );
    assert!(commit_cmp.files.iter().all(|f| f.path != ".env"));

    // 5. Authenticated GET /api/v1/git/compare/diff
    let diff_resp = app.clone().oneshot(authed_get(&diff_uri)).await.unwrap();
    assert_eq!(diff_resp.status(), StatusCode::OK);
    let diff_bytes = axum::body::to_bytes(diff_resp.into_body(), 1024 * 128)
        .await
        .unwrap();
    let diff: FileDiffPatch = serde_json::from_slice(&diff_bytes).unwrap();
    assert_eq!(diff.path, "src/main.ts");
    assert!(!diff.is_binary);
    assert!(diff.patch.contains("feature/alt version"));
    assert!(!diff.patch.contains("DIRTY WORKING TREE"));
}

#[tokio::test]
async fn test_cochange_route_auth_concurrency_and_health_responsiveness() {
    let dir = tempdir().unwrap();
    let root = dir.path().to_path_buf();
    git_cmd(&root, &["init", "-b", "main"]);
    git_cmd(&root, &["config", "user.name", "PreBase Cochange"]);
    git_cmd(&root, &["config", "user.email", "cochange@prebase.dev"]);

    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/a.ts"), "export const a = 0;\n").unwrap();
    fs::write(root.join("src/b.ts"), "export const b = 0;\n").unwrap();
    commit_all(&root, "root");

    for i in 1..=3 {
        fs::write(root.join("src/a.ts"), format!("export const a = {i};\n")).unwrap();
        fs::write(root.join("src/b.ts"), format!("export const b = {i};\n")).unwrap();
        commit_all(&root, &format!("tx {i}"));
    }

    let state = Arc::new(AppState::new(
        root.clone(),
        "cochange-test".to_string(),
        "repo-cochange-test".to_string(),
        TEST_SESSION_TOKEN.to_string(),
        None,
        TEST_PORT,
        false,
    ));
    let app = create_router(state.clone());

    // Unauthenticated cochange rejected
    let unauth = app
        .clone()
        .oneshot(unauthed_get("/api/v1/cochange?kind=file&entity=src%2Fa.ts"))
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // Concurrent authenticated cochange + health requests succeed without permit leak or reactor stall
    let mut handles = Vec::new();
    for _ in 0..4 {
        let router = app.clone();
        handles.push(tokio::spawn(async move {
            router
                .oneshot(authed_get(
                    "/api/v1/cochange?kind=file&entity=src%2Fa.ts&min_support=2",
                ))
                .await
                .unwrap()
        }));
    }
    let health_resp = app
        .clone()
        .oneshot(unauthed_get("/api/v1/health"))
        .await
        .unwrap();
    assert_eq!(health_resp.status(), StatusCode::OK);

    for h in handles {
        let resp = h.await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 256)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["status"], "available");
        assert_eq!(body["associations"][0]["shared_changes"], 3);
    }

    // Wait: keep git and rev_input declarations right before spawn_blocking
    // All permits must have been returned cleanly and sample cache must hold 1 bounded entry
    assert_eq!(state.revision_semaphore.available_permits(), 2);
    assert_eq!(state.cochange_sample_cache.lock().unwrap().len(), 1);
    assert!(
        state.cochange_sample_cache.lock().unwrap().approx_bytes()
            <= prebase_server::revision::MAX_COCHANGE_SAMPLE_CACHE_BYTES
    );

    // Pinned ?rev= isolation: uncommitted dirty edits in working tree must not affect cochange
    let head_sha = git_cmd(&root, &["rev-parse", "HEAD"]).trim().to_string();
    fs::write(root.join("src/dirty_only.ts"), "export const dirty = 1;\n").unwrap();
    let pinned_resp = app
        .clone()
        .oneshot(authed_get(&format!(
            "/api/v1/cochange?kind=file&entity=src%2Fa.ts&min_support=2&rev={head_sha}"
        )))
        .await
        .unwrap();
    assert_eq!(pinned_resp.status(), StatusCode::OK);
    let dirty_resp = app
        .clone()
        .oneshot(authed_get(&format!(
            "/api/v1/cochange?kind=file&entity=src%2Fdirty_only.ts&rev={head_sha}"
        )))
        .await
        .unwrap();
    assert_eq!(dirty_resp.status(), StatusCode::NOT_FOUND);
}
