use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use prebase_server::architecture::{
    compute_branch_similarity, BranchSimilarityInput, BranchSimilarityRequest, SimilarityLensKind,
};
use prebase_server::state::AppState;

fn git(root: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[tokio::test]
async fn test_branch_similarity_git_dag_invariants_and_non_mutation() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();

    git(root, &["init", "-b", "main"]);
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/a.ts"), "export const a = 1;\n").unwrap();
    std::fs::write(
        root.join("src/b.ts"),
        "import { a } from './a';\nexport const b = a + 1;\n",
    )
    .unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "initial"]);
    let base_sha = git(root, &["rev-parse", "HEAD"]);

    // Branch 1: comment-only change (tree_identity > 0, architecture_edge == 0)
    git(root, &["checkout", "-b", "feat-comment", &base_sha]);
    std::fs::write(
        root.join("src/b.ts"),
        "// comment only\nimport { a } from './a';\nexport const b = a + 1;\n",
    )
    .unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "comment only"]);
    let comment_sha = git(root, &["rev-parse", "HEAD"]);

    // Branch 2: structural import edge change (architecture_edge > 0)
    git(root, &["checkout", "-b", "feat-arch", &base_sha]);
    std::fs::write(root.join("src/c.ts"), "export const c = 2;\n").unwrap();
    std::fs::write(
        root.join("src/b.ts"),
        "import { a } from './a';\nimport { c } from './c';\nexport const b = a + c;\n",
    )
    .unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "add c dependency"]);
    let arch_sha = git(root, &["rev-parse", "HEAD"]);

    // Branch 3: orphan root (ancestry_jaccard == 1.0)
    git(root, &["checkout", "--orphan", "orphan-root"]);
    git(root, &["rm", "-rf", "."]);
    std::fs::write(root.join("README.md"), "# orphan\n").unwrap();
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "orphan"]);
    let orphan_sha = git(root, &["rev-parse", "HEAD"]);

    git(root, &["checkout", "main"]);
    let head_before = git(root, &["rev-parse", "HEAD"]);

    let state = Arc::new(AppState::new(
        root.to_path_buf(),
        "Similarity Test".into(),
        "repo-sim-test".into(),
        "tok".into(),
        None,
        0,
        false,
    ));

    let resp = compute_branch_similarity(
        &state,
        BranchSimilarityRequest {
            branches: vec![
                BranchSimilarityInput {
                    branch_id: "refs/heads/main".into(),
                    label: "main".into(),
                    commit: base_sha.clone(),
                },
                BranchSimilarityInput {
                    branch_id: "refs/heads/main-alias".into(),
                    label: "main-alias".into(),
                    commit: base_sha.clone(),
                },
                BranchSimilarityInput {
                    branch_id: "refs/heads/feat-comment".into(),
                    label: "feat-comment".into(),
                    commit: comment_sha.clone(),
                },
                BranchSimilarityInput {
                    branch_id: "refs/heads/feat-arch".into(),
                    label: "feat-arch".into(),
                    commit: arch_sha.clone(),
                },
                BranchSimilarityInput {
                    branch_id: "refs/heads/orphan-root".into(),
                    label: "orphan-root".into(),
                    commit: orphan_sha.clone(),
                },
            ],
            metrics: None,
        },
    )
    .await
    .unwrap();

    assert_eq!(resp.metric_version, "sim-v1");
    // main and main-alias grouped into 1 node -> 4 unique nodes
    assert_eq!(resp.nodes.len(), 4);
    assert_eq!(resp.nodes[0].labels, vec!["main", "main-alias"]);
    // 4 choose 2 = 6 pairs
    assert_eq!(resp.pairs.len(), 6);

    // Pair (0: main, 1: feat-comment): architecture_edge_jaccard == 0.0, tree > 0.0, ancestry > 0.0
    let p_main_comment = resp
        .pairs
        .iter()
        .find(|p| p.a_index == 0 && p.b_index == 1)
        .unwrap();
    assert_eq!(p_main_comment.architecture_edge_jaccard, 0.0);
    assert!(p_main_comment.tree_identity_jaccard > 0.0);
    assert!(p_main_comment.ancestry_jaccard > 0.0);

    // Pair (0: main, 2: feat-arch): architecture_edge_jaccard > 0.0
    let p_main_arch = resp
        .pairs
        .iter()
        .find(|p| p.a_index == 0 && p.b_index == 2)
        .unwrap();
    assert!(p_main_arch.architecture_edge_jaccard > 0.0);

    // Pair (0: main, 3: orphan-root): ancestry_jaccard == 1.0
    let p_main_orphan = resp
        .pairs
        .iter()
        .find(|p| p.a_index == 0 && p.b_index == 3)
        .unwrap();
    assert_eq!(p_main_orphan.ancestry_jaccard, 1.0);

    // Lazy lens selection: History + Tree only must NOT trigger Architecture AST revision analysis
    let lazy_resp = compute_branch_similarity(
        &state,
        BranchSimilarityRequest {
            branches: vec![
                BranchSimilarityInput {
                    branch_id: "refs/heads/main".into(),
                    label: "main".into(),
                    commit: base_sha.clone(),
                },
                BranchSimilarityInput {
                    branch_id: "refs/heads/feat-comment".into(),
                    label: "feat-comment".into(),
                    commit: comment_sha.clone(),
                },
                BranchSimilarityInput {
                    branch_id: "refs/heads/feat-arch".into(),
                    label: "feat-arch".into(),
                    commit: arch_sha.clone(),
                },
            ],
            metrics: Some(vec![SimilarityLensKind::History, SimilarityLensKind::Tree]),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        lazy_resp.computed_metrics,
        vec![SimilarityLensKind::History, SimilarityLensKind::Tree]
    );
    assert!(lazy_resp
        .nodes
        .iter()
        .all(|n| n.analyzed_files == 0 && n.discovered_files == 0 && n.edge_count == 0));
    assert!(lazy_resp
        .pairs
        .iter()
        .all(|p| p.architecture_edge_jaccard == 0.0));
    assert!(lazy_resp.pairs[0].ancestry_jaccard > 0.0);

    // Git non-mutation check
    assert_eq!(git(root, &["rev-parse", "HEAD"]), head_before);
    assert!(git(root, &["status", "--porcelain"]).is_empty());
}
