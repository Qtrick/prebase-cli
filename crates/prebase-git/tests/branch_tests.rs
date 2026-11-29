use prebase_git::engine::parse_for_each_ref_output;
use prebase_git::{BranchKind, GitEngine};
use std::fs;
use std::path::Path;
use std::process::Command;
use tempfile::tempdir;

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

fn init_repo_with_commit(dir: &Path, branch: &str) {
    git_cmd(dir, &["init", "-b", branch]);
    git_cmd(dir, &["config", "user.name", "PreBase Test"]);
    git_cmd(dir, &["config", "user.email", "test@prebase.dev"]);
    fs::write(dir.join("README.md"), "# Test Repo\n").unwrap();
    git_cmd(dir, &["add", "README.md"]);
    git_cmd(dir, &["commit", "-m", "Initial commit"]);
}

#[test]
fn test_single_multiple_and_nested_local_branches() {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    init_repo_with_commit(repo, "main");

    let engine = GitEngine::new(repo.to_path_buf());
    let single = engine.get_branches().expect("get_branches single");
    assert!(single.is_git_repo);
    assert!(!single.is_worktree);
    assert!(!single.is_detached);
    assert!(!single.is_unborn);
    assert_eq!(single.current_branch.as_deref(), Some("main"));
    assert_eq!(single.current_ref.as_deref(), Some("refs/heads/main"));
    assert!(single.head_commit.is_some());
    assert_eq!(single.branches.len(), 1);
    assert_eq!(single.branches[0].name, "main");
    assert_eq!(single.branches[0].kind, BranchKind::Local);
    assert!(single.branches[0].is_current);
    assert_eq!(single.branches[0].remote_name, None);
    assert_eq!(
        single.branches[0].commit_summary.as_deref(),
        Some("Initial commit")
    );

    // Create multiple branches including a nested branch name
    git_cmd(repo, &["checkout", "-b", "feature/nav/ui"]);
    fs::write(repo.join("nav.txt"), "nav ui\n").unwrap();
    git_cmd(repo, &["add", "nav.txt"]);
    git_cmd(repo, &["commit", "-m", "Add nav ui"]);
    git_cmd(repo, &["branch", "develop"]);

    let multi = engine.get_branches().expect("get_branches multi");
    assert_eq!(multi.current_branch.as_deref(), Some("feature/nav/ui"));
    assert_eq!(multi.branches.len(), 3);

    let current_count = multi.branches.iter().filter(|b| b.is_current).count();
    assert_eq!(current_count, 1);

    let nav = multi
        .branches
        .iter()
        .find(|b| b.name == "feature/nav/ui")
        .expect("nested branch missing");
    assert_eq!(nav.full_ref, "refs/heads/feature/nav/ui");
    assert_eq!(nav.kind, BranchKind::Local);
    assert!(nav.is_current);
    assert_eq!(nav.commit_summary.as_deref(), Some("Add nav ui"));
    assert_eq!(nav.short_commit_id.len(), 7);
}

#[test]
fn test_remote_tracking_multiple_remotes_excludes_remote_head_and_keeps_same_short_name_distinct() {
    let origin_dir = tempdir().unwrap();
    let upstream_dir = tempdir().unwrap();
    let local_dir = tempdir().unwrap();

    // Setup origin bare-like source repo
    init_repo_with_commit(origin_dir.path(), "main");
    // Setup upstream source repo with a different branch
    init_repo_with_commit(upstream_dir.path(), "dev");

    // Setup local repo and fetch from both remotes
    init_repo_with_commit(local_dir.path(), "main");
    git_cmd(
        local_dir.path(),
        &[
            "remote",
            "add",
            "origin",
            origin_dir.path().to_str().unwrap(),
        ],
    );
    git_cmd(
        local_dir.path(),
        &[
            "remote",
            "add",
            "upstream",
            upstream_dir.path().to_str().unwrap(),
        ],
    );
    git_cmd(local_dir.path(), &["fetch", "origin"]);
    git_cmd(local_dir.path(), &["fetch", "upstream"]);
    // Create symbolic refs/remotes/origin/HEAD -> refs/remotes/origin/main
    git_cmd(
        local_dir.path(),
        &[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
        ],
    );

    let engine = GitEngine::new(local_dir.path().to_path_buf());
    let catalog = engine.get_branches().expect("get_branches with remotes");

    // Symbolic refs/remotes/origin/HEAD must be excluded
    assert!(
        !catalog
            .branches
            .iter()
            .any(|b| b.full_ref == "refs/remotes/origin/HEAD" || b.name == "origin/HEAD"),
        "origin/HEAD symbolic ref must be excluded"
    );

    // Local `main` and remote `origin/main` must both exist as distinct entries
    let local_main = catalog
        .branches
        .iter()
        .find(|b| b.full_ref == "refs/heads/main")
        .expect("local main missing");
    assert_eq!(local_main.kind, BranchKind::Local);
    assert_eq!(local_main.name, "main");
    assert_eq!(local_main.remote_name, None);
    assert!(local_main.is_current);

    let origin_main = catalog
        .branches
        .iter()
        .find(|b| b.full_ref == "refs/remotes/origin/main")
        .expect("origin/main missing");
    assert_eq!(origin_main.kind, BranchKind::RemoteTracking);
    assert_eq!(origin_main.name, "origin/main");
    assert_eq!(origin_main.remote_name.as_deref(), Some("origin"));
    assert!(!origin_main.is_current);

    let upstream_dev = catalog
        .branches
        .iter()
        .find(|b| b.full_ref == "refs/remotes/upstream/dev")
        .expect("upstream/dev missing");
    assert_eq!(upstream_dev.kind, BranchKind::RemoteTracking);
    assert_eq!(upstream_dev.name, "upstream/dev");
    assert_eq!(upstream_dev.remote_name.as_deref(), Some("upstream"));
}

#[test]
fn test_packed_refs_enumerated() {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    init_repo_with_commit(repo, "main");
    git_cmd(repo, &["branch", "release/v1"]);
    git_cmd(repo, &["pack-refs", "--all"]);

    let engine = GitEngine::new(repo.to_path_buf());
    let catalog = engine.get_branches().expect("get_branches packed refs");
    let names: Vec<&str> = catalog.branches.iter().map(|b| b.name.as_str()).collect();
    assert!(names.contains(&"main"));
    assert!(names.contains(&"release/v1"));
}

#[test]
fn test_detached_head_marks_no_branch_current() {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    init_repo_with_commit(repo, "main");
    git_cmd(repo, &["checkout", "--detach", "HEAD"]);

    let engine = GitEngine::new(repo.to_path_buf());
    let catalog = engine.get_branches().expect("get_branches detached");
    assert!(catalog.is_git_repo);
    assert!(catalog.is_detached);
    assert!(!catalog.is_unborn);
    assert_eq!(catalog.current_branch, None);
    assert_eq!(catalog.current_ref, None);
    assert!(catalog.head_commit.is_some());
    assert_eq!(catalog.branches.len(), 1);
    assert!(
        catalog.branches.iter().all(|b| !b.is_current),
        "no branch may be marked is_current when HEAD is detached, even if pointing to same commit"
    );
}

#[test]
fn test_unborn_branch_and_non_git_directory() {
    let unborn_dir = tempdir().unwrap();
    git_cmd(unborn_dir.path(), &["init", "-b", "main"]);

    let unborn_engine = GitEngine::new(unborn_dir.path().to_path_buf());
    let unborn = unborn_engine.get_branches().expect("get_branches unborn");
    assert!(unborn.is_git_repo);
    assert!(unborn.is_unborn);
    assert!(!unborn.is_detached);
    assert_eq!(unborn.head_commit, None);
    assert_eq!(unborn.current_branch.as_deref(), Some("main"));
    assert_eq!(unborn.current_ref.as_deref(), Some("refs/heads/main"));
    assert!(unborn.branches.is_empty());

    let non_git_dir = tempdir().unwrap();
    let non_git_engine = GitEngine::new(non_git_dir.path().to_path_buf());
    let non_git = non_git_engine.get_branches().expect("get_branches non-git");
    assert!(!non_git.is_git_repo);
    assert!(!non_git.is_unborn);
    assert!(!non_git.is_detached);
    assert_eq!(non_git.head_commit, None);
    assert_eq!(non_git.current_branch, None);
    assert!(non_git.branches.is_empty());
}

#[test]
fn test_linked_worktree_branches() {
    let main_dir = tempdir().unwrap();
    init_repo_with_commit(main_dir.path(), "main");

    let wt_parent = tempdir().unwrap();
    let wt_path = wt_parent.path().join("wt-feature");
    git_cmd(
        main_dir.path(),
        &[
            "worktree",
            "add",
            "-b",
            "feature/wt",
            wt_path.to_str().unwrap(),
        ],
    );

    let wt_engine = GitEngine::new(wt_path);
    let catalog = wt_engine.get_branches().expect("get_branches worktree");
    assert!(catalog.is_git_repo);
    assert!(catalog.is_worktree);
    assert!(!catalog.is_detached);
    assert_eq!(catalog.current_branch.as_deref(), Some("feature/wt"));
    assert!(catalog
        .branches
        .iter()
        .any(|b| b.name == "feature/wt" && b.is_current));
    assert!(catalog
        .branches
        .iter()
        .any(|b| b.name == "main" && !b.is_current));
}

#[test]
fn test_parse_for_each_ref_output_malformed_tabs_and_bidi_sanitization() {
    let raw = concat!(
        // Empty / malformed records (should be ignored)
        "\0",
        "   \t\t\t\0",
        "refs/heads/no-commit\t\t\t\t1700000000\tsubject\0",
        "refs/tags/v1.0.0\t\t\t0123456789abcdef0123456789abcdef01234567\t1700000000\ttag\0",
        "refs/remotes/origin/HEAD\trefs/remotes/origin/main\t\t0123456789abcdef0123456789abcdef01234567\t1700000000\tsym\0",
        // Valid record with tab in subject + BiDi & control chars in ref/upstream/subject
        "refs/heads/feat/\u{202E}bidi\u{2066}\t\trefs/remotes/origin/\u{200F}main\t0123456789abcdef0123456789abcdef01234567\t1700000123\tFix\tbug \u{202E}now\x07!\0\n",
    );

    let branches =
        parse_for_each_ref_output(raw.as_bytes(), Some("refs/heads/feat/\u{202E}bidi\u{2066}"));
    assert_eq!(branches.len(), 1);
    let b = &branches[0];
    assert_eq!(b.name, "feat/bidi");
    assert_eq!(b.full_ref, "refs/heads/feat/\u{202E}bidi\u{2066}");
    assert_eq!(b.kind, BranchKind::Local);
    assert_eq!(b.upstream.as_deref(), Some("refs/remotes/origin/main"));
    assert_eq!(b.short_commit_id, "0123456");
    assert_eq!(b.commit_timestamp, Some(1700000123));
    // Control chars (including \t and \x07) and BiDi chars are stripped from subject
    assert_eq!(b.commit_summary.as_deref(), Some("Fixbug now!"));
    assert!(b.is_current);
}

#[test]
fn test_get_branches_non_mutation_proof() {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    init_repo_with_commit(repo, "main");
    git_cmd(repo, &["branch", "side"]);

    // Create staged, unstaged, and untracked changes
    let staged_path = repo.join("staged.txt");
    fs::write(&staged_path, "staged v1\n").unwrap();
    git_cmd(repo, &["add", "staged.txt"]);
    // Also modify staged.txt in working tree without staging to have both index & worktree diff
    fs::write(&staged_path, "staged v1 + unstaged edit\n").unwrap();

    let tracked_path = repo.join("README.md");
    fs::write(&tracked_path, "# Modified unstaged\n").unwrap();

    let untracked_path = repo.join("untracked.txt");
    fs::write(&untracked_path, "untracked content\n").unwrap();

    // Snapshot state BEFORE get_branches()
    let head_before = git_cmd(repo, &["rev-parse", "HEAD"]);
    let sym_before = git_cmd(repo, &["symbolic-ref", "-q", "HEAD"]);
    let refs_before = git_cmd(repo, &["for-each-ref"]);
    let status_before = git_cmd(repo, &["status", "--porcelain=v1"]);
    let staged_content_before = fs::read_to_string(&staged_path).unwrap();
    let tracked_content_before = fs::read_to_string(&tracked_path).unwrap();
    let untracked_content_before = fs::read_to_string(&untracked_path).unwrap();

    let engine = GitEngine::new(repo.to_path_buf());
    let catalog = engine.get_branches().expect("get_branches");
    assert_eq!(catalog.branches.len(), 2);

    // Snapshot state AFTER get_branches() and assert zero mutations
    assert_eq!(git_cmd(repo, &["rev-parse", "HEAD"]), head_before);
    assert_eq!(git_cmd(repo, &["symbolic-ref", "-q", "HEAD"]), sym_before);
    assert_eq!(git_cmd(repo, &["for-each-ref"]), refs_before);
    assert_eq!(git_cmd(repo, &["status", "--porcelain=v1"]), status_before);
    assert_eq!(
        fs::read_to_string(&staged_path).unwrap(),
        staged_content_before
    );
    assert_eq!(
        fs::read_to_string(&tracked_path).unwrap(),
        tracked_content_before
    );
    assert_eq!(
        fs::read_to_string(&untracked_path).unwrap(),
        untracked_content_before
    );
}
