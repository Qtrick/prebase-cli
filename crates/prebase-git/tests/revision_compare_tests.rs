use prebase_git::{
    AncestryRelation, CommitMembershipStatus, ComparisonFileStatus, ComparisonMode, GitEngine,
    GitError, GitTreeEntryKind,
};
use std::collections::HashSet;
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

fn git_cmd_bytes(dir: &Path, args: &[&str], stdin_bytes: Option<&[u8]>) -> Vec<u8> {
    use std::io::Write;
    use std::process::Stdio;
    let mut cmd = Command::new("git");
    cmd.current_dir(dir)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if stdin_bytes.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    let mut child = cmd.spawn().expect("spawn git");
    if let Some(bytes) = stdin_bytes {
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(bytes).unwrap();
    }
    let output = child.wait_with_output().expect("wait git");
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

fn init_repo(dir: &Path, branch: &str) {
    git_cmd(dir, &["init", "-b", branch]);
    git_cmd(dir, &["config", "user.name", "PreBase Test"]);
    git_cmd(dir, &["config", "user.email", "test@prebase.dev"]);
}

fn commit_all(dir: &Path, msg: &str) -> String {
    git_cmd(dir, &["add", "-A"]);
    git_cmd(dir, &["commit", "-m", msg]);
    git_cmd(dir, &["rev-parse", "HEAD"]).trim().to_string()
}

fn is_sensitive(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower == ".env" || lower.ends_with("/.env") || lower.ends_with(".pem")
}

#[test]
fn test_resolve_revision_validation_and_resolution() {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    init_repo(repo, "main");
    fs::write(repo.join("a.txt"), "hello\n").unwrap();
    let main_sha = commit_all(repo, "init");

    git_cmd(repo, &["checkout", "-b", "feature/alt"]);
    fs::write(repo.join("b.txt"), "world\n").unwrap();
    let alt_sha = commit_all(repo, "alt");
    git_cmd(repo, &["checkout", "main"]);

    let engine = GitEngine::new(repo.to_path_buf());

    // Reject option-like strings
    for bad in [
        "-n",
        "--upload-pack=evil",
        " --upload-pack",
        "main ",
        " main",
        "",
        "main\0",
        "main\n",
        "main\r",
        "main\t",
        "main\u{202E}",
        "main\u{2066}",
        "refs/heads/does-not-exist",
        "0000000000000000000000000000000000000000",
    ] {
        let err = engine.resolve_revision(bad).unwrap_err();
        assert!(
            matches!(err, GitError::InvalidRevision(_)),
            "expected InvalidRevision for {bad:?}, got {err:?}"
        );
    }

    // Resolve valid branch, full ref, and commit hash
    let res_main = engine.resolve_revision("main").unwrap();
    assert_eq!(res_main.commit_id, main_sha);
    assert_eq!(res_main.short_commit_id, &main_sha[..7]);
    assert_eq!(res_main.tree_id.len(), 40);

    let res_alt = engine.resolve_revision("refs/heads/feature/alt").unwrap();
    assert_eq!(res_alt.commit_id, alt_sha);
    assert_ne!(res_alt.tree_id, res_main.tree_id);

    let res_sha = engine.resolve_revision(&alt_sha).unwrap();
    assert_eq!(res_sha.commit_id, alt_sha);
    assert_eq!(res_sha.tree_id, res_alt.tree_id);
}

#[test]
fn test_list_tree_entries_classification_whitespace_and_read_blobs_batch() {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    init_repo(repo, "main");

    fs::create_dir_all(repo.join("dir with spaces")).unwrap();
    fs::write(repo.join("regular.txt"), "regular content\n").unwrap();
    fs::write(
        repo.join("dir with spaces/file name.txt"),
        "space path content\n",
    )
    .unwrap();

    // Create a blob object for a symlink target and add via update-index as 120000
    let link_target_oid = String::from_utf8(git_cmd_bytes(
        repo,
        &["hash-object", "-w", "--stdin"],
        Some(b"regular.txt"),
    ))
    .unwrap()
    .trim()
    .to_string();

    git_cmd(
        repo,
        &["add", "regular.txt", "dir with spaces/file name.txt"],
    );
    git_cmd(
        repo,
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("120000,{link_target_oid},symlink.txt"),
        ],
    );

    // Add a tab-containing path in the index on Unix to verify real-tree parser resilience.
    // Git for Windows rejects control characters in index paths; unconditional raw
    // parse_ls_tree_output coverage below verifies the same guard on all platforms.
    #[cfg(not(windows))]
    {
        let tab_oid = String::from_utf8(git_cmd_bytes(
            repo,
            &["hash-object", "-w", "--stdin"],
            Some(b"tab content"),
        ))
        .unwrap()
        .trim()
        .to_string();
        git_cmd(
            repo,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("100644,{tab_oid},has\ttab.txt"),
            ],
        );
    }

    git_cmd(repo, &["commit", "-m", "initial tree"]);
    let first_sha = git_cmd(repo, &["rev-parse", "HEAD"]).trim().to_string();

    // Add a gitlink (160000) pointing to first_sha
    git_cmd(
        repo,
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{first_sha},submod"),
        ],
    );
    git_cmd(repo, &["commit", "-m", "add gitlink"]);
    let second_sha = git_cmd(repo, &["rev-parse", "HEAD"]).trim().to_string();

    let engine = GitEngine::new(repo.to_path_buf());
    let entries = engine.list_tree_entries(&second_sha).unwrap();

    let regular = entries
        .iter()
        .find(|e| e.relative_path == "regular.txt")
        .expect("regular.txt missing");
    assert_eq!(regular.kind, GitTreeEntryKind::Blob);
    assert_eq!(regular.mode, "100644");

    let spaced = entries
        .iter()
        .find(|e| e.relative_path == "dir with spaces/file name.txt")
        .expect("spaced path missing");
    assert_eq!(spaced.kind, GitTreeEntryKind::Blob);

    let symlink = entries
        .iter()
        .find(|e| e.relative_path == "symlink.txt")
        .expect("symlink.txt missing");
    assert_eq!(symlink.kind, GitTreeEntryKind::Symlink);
    assert_eq!(symlink.mode, "120000");

    let gitlink = entries
        .iter()
        .find(|e| e.relative_path == "submod")
        .expect("submod gitlink missing");
    assert_eq!(gitlink.kind, GitTreeEntryKind::Gitlink);
    assert_eq!(gitlink.mode, "160000");

    // Control characters like '\t' in tree paths are filtered out by is_safe_git_tree_path
    // without corrupting surrounding entries.
    assert!(entries.iter().all(|e| !e.relative_path.contains('\t')));

    // Batch read regular + spaced blobs
    let blobs = engine
        .read_blobs_batch(&[&regular.object_id, &spaced.object_id], 1024)
        .unwrap();
    assert_eq!(blobs.get(&regular.object_id).unwrap(), b"regular content\n");
    assert_eq!(
        blobs.get(&spaced.object_id).unwrap(),
        b"space path content\n"
    );

    // Oversized blob filtering in read_blobs_batch
    let small_limit = engine
        .read_blobs_batch(&[&regular.object_id, &spaced.object_id], 16)
        .unwrap();
    assert_eq!(
        small_limit.get(&regular.object_id).unwrap(),
        b"regular content\n"
    );
    assert!(!small_limit.contains_key(&spaced.object_id));
}

#[test]
fn test_parse_ls_tree_output_filters_unsafe_and_malformed_records() {
    use prebase_git::engine::parse_ls_tree_output;

    let oid_a = "1111111111111111111111111111111111111111";
    let oid_b = "2222222222222222222222222222222222222222";
    let oid_c = "3333333333333333333333333333333333333333";
    let oid_d = "4444444444444444444444444444444444444444";
    let oid_e = "5555555555555555555555555555555555555555";

    let mut raw = Vec::new();
    // Valid regular blob
    raw.extend_from_slice(format!("100644 blob {oid_a}      16\tregular.txt\0").as_bytes());
    // Unsafe control characters after first TAB (tab and bell)
    raw.extend_from_slice(format!("100644 blob {oid_b}      11\thas\ttab.txt\0").as_bytes());
    raw.extend_from_slice(format!("100644 blob {oid_b}      11\tbell\x07.txt\0").as_bytes());
    // Malformed: missing TAB delimiter
    raw.extend_from_slice(format!("100644 blob {oid_b}      11 no_tab.txt\0").as_bytes());
    // Unsafe: traversal, empty segment, absolute paths
    raw.extend_from_slice(format!("100644 blob {oid_b}      11\t../escape.txt\0").as_bytes());
    raw.extend_from_slice(format!("100644 blob {oid_b}      11\ta/../b.txt\0").as_bytes());
    raw.extend_from_slice(format!("100644 blob {oid_b}      11\ta//b.txt\0").as_bytes());
    raw.extend_from_slice(format!("100644 blob {oid_b}      11\t/abs.txt\0").as_bytes());
    raw.extend_from_slice(format!("100644 blob {oid_b}      11\t\\win_abs.txt\0").as_bytes());
    // Invalid UTF-8 path
    raw.extend_from_slice(format!("100644 blob {oid_b}      11\t").as_bytes());
    raw.extend_from_slice(b"bad_\xff_utf8.txt\0");
    // Unsupported mode (tree 040000) and invalid OID
    raw.extend_from_slice(format!("040000 tree {oid_b}       -\tsubdir\0").as_bytes());
    raw.extend_from_slice(b"100644 blob notanoid      11\tbad_oid.txt\0");
    // Valid spaced blob, symlink, and gitlink surrounding the unsafe records
    raw.extend_from_slice(
        format!("100644 blob {oid_c}      19\tdir with spaces/file name.txt\0").as_bytes(),
    );
    raw.extend_from_slice(format!("120000 blob {oid_d}      11\tsymlink.txt\0").as_bytes());
    raw.extend_from_slice(format!("160000 commit {oid_e}       -\tsubmod\0").as_bytes());

    let entries = parse_ls_tree_output(&raw);
    assert_eq!(entries.len(), 4);

    assert_eq!(entries[0].relative_path, "dir with spaces/file name.txt");
    assert_eq!(entries[0].object_id, oid_c);
    assert_eq!(entries[0].kind, GitTreeEntryKind::Blob);
    assert_eq!(entries[0].size_bytes, 19);

    assert_eq!(entries[1].relative_path, "regular.txt");
    assert_eq!(entries[1].object_id, oid_a);
    assert_eq!(entries[1].kind, GitTreeEntryKind::Blob);
    assert_eq!(entries[1].size_bytes, 16);

    assert_eq!(entries[2].relative_path, "submod");
    assert_eq!(entries[2].object_id, oid_e);
    assert_eq!(entries[2].kind, GitTreeEntryKind::Gitlink);
    assert_eq!(entries[2].mode, "160000");
    assert_eq!(entries[2].size_bytes, 0);

    assert_eq!(entries[3].relative_path, "symlink.txt");
    assert_eq!(entries[3].object_id, oid_d);
    assert_eq!(entries[3].kind, GitTreeEntryKind::Symlink);
    assert_eq!(entries[3].mode, "120000");
    assert_eq!(entries[3].size_bytes, 11);
}

#[test]
fn test_compare_commits_file_statuses_exclusions_and_reversal() {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    init_repo(repo, "main");

    fs::write(repo.join("keep_modified.txt"), "line1\nline2\n").unwrap();
    fs::write(repo.join("to_remove.txt"), "bye\n").unwrap();
    fs::write(
        repo.join("rename_pure.txt"),
        "alpha\nbeta\ngamma\ndelta\nepsilon\n",
    )
    .unwrap();
    fs::write(
        repo.join("rename_mod.txt"),
        "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n",
    )
    .unwrap();
    fs::write(repo.join("script.sh"), "#!/bin/sh\necho hi\n").unwrap();
    let base_sha = commit_all(repo, "base");

    git_cmd(repo, &["checkout", "-b", "target"]);
    fs::write(
        repo.join("keep_modified.txt"),
        "line1\nline2_changed\nline3\n",
    )
    .unwrap();
    fs::remove_file(repo.join("to_remove.txt")).unwrap();
    fs::write(repo.join("added.txt"), "new file\n").unwrap();
    fs::rename(repo.join("rename_pure.txt"), repo.join("renamed_pure.txt")).unwrap();
    fs::rename(repo.join("rename_mod.txt"), repo.join("renamed_mod.txt")).unwrap();
    fs::write(
        repo.join("renamed_mod.txt"),
        "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n",
    )
    .unwrap();
    git_cmd(repo, &["add", "-A"]);
    fs::write(repo.join("image.bin"), [0u8, 1, 2, 0, 255, 42]).unwrap();
    fs::write(repo.join(".env"), "SECRET=123\n").unwrap();
    fs::write(repo.join("cert.pem"), "PEMDATA\n").unwrap();
    git_cmd(repo, &["add", "-A"]);
    git_cmd(repo, &["update-index", "--chmod=+x", "script.sh"]);
    git_cmd(repo, &["commit", "-m", "target changes"]);
    let target_sha = git_cmd(repo, &["rev-parse", "HEAD"]).trim().to_string();

    let engine = GitEngine::new(repo.to_path_buf());
    let cmp = engine
        .compare_commits(
            &base_sha,
            &target_sha,
            ComparisonMode::TipToTip,
            None,
            &is_sensitive,
        )
        .unwrap();

    assert!(!cmp.same_commit);
    assert!(!cmp.same_tree);
    assert_eq!(cmp.merge_bases, vec![base_sha.clone()]);
    assert_eq!(cmp.selected_merge_base.as_deref(), Some(base_sha.as_str()));
    assert_eq!(cmp.unique_to_base_count, 0);
    assert_eq!(cmp.unique_to_target_count, 1);
    assert_eq!(cmp.summary.excluded_files_count, 2);

    // Sensitive files must never appear in files
    assert!(cmp
        .files
        .iter()
        .all(|f| f.path != ".env" && f.path != "cert.pem"));

    let find = |p: &str| cmp.files.iter().find(|f| f.path == p).unwrap();

    assert_eq!(find("added.txt").status, ComparisonFileStatus::Added);
    assert_eq!(find("to_remove.txt").status, ComparisonFileStatus::Removed);
    assert_eq!(
        find("keep_modified.txt").status,
        ComparisonFileStatus::Modified
    );

    let r_pure = find("renamed_pure.txt");
    assert_eq!(r_pure.status, ComparisonFileStatus::Renamed);
    assert_eq!(r_pure.old_path.as_deref(), Some("rename_pure.txt"));
    assert!(!r_pure.content_changed);

    let r_mod = find("renamed_mod.txt");
    assert_eq!(r_mod.status, ComparisonFileStatus::Renamed);
    assert_eq!(r_mod.old_path.as_deref(), Some("rename_mod.txt"));
    assert!(r_mod.content_changed);

    let mode_only = find("script.sh");
    assert_eq!(mode_only.status, ComparisonFileStatus::ModeChanged);
    assert!(mode_only.mode_changed);
    assert!(!mode_only.content_changed);

    let bin = find("image.bin");
    assert_eq!(bin.status, ComparisonFileStatus::Added);
    assert!(bin.is_binary);
    assert_eq!(bin.additions, None);
    assert_eq!(bin.deletions, None);

    // Direction reversal: target -> base
    let rev = engine
        .compare_commits(
            &target_sha,
            &base_sha,
            ComparisonMode::TipToTip,
            None,
            &is_sensitive,
        )
        .unwrap();
    assert_eq!(rev.unique_to_base_count, 1);
    assert_eq!(rev.unique_to_target_count, 0);
    assert_eq!(rev.summary.excluded_files_count, 2);

    let rev_find = |p: &str| rev.files.iter().find(|f| f.path == p).unwrap();
    assert_eq!(rev_find("added.txt").status, ComparisonFileStatus::Removed);
    assert_eq!(
        rev_find("to_remove.txt").status,
        ComparisonFileStatus::Added
    );
    assert_eq!(
        rev_find("rename_pure.txt").old_path.as_deref(),
        Some("renamed_pure.txt")
    );
}

#[test]
fn test_compare_commits_merge_base_topologies_and_same_tree() {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    init_repo(repo, "main");

    fs::write(repo.join("shared.txt"), "root\n").unwrap();
    let root_sha = commit_all(repo, "root");

    // Same-commit comparison
    let engine = GitEngine::new(repo.to_path_buf());
    let same = engine
        .compare_commits(
            &root_sha,
            &root_sha,
            ComparisonMode::TipToTip,
            None,
            &is_sensitive,
        )
        .unwrap();
    assert!(same.same_commit);
    assert!(same.same_tree);
    assert!(same.files.is_empty());

    // Same-tree-different-commit comparison (empty commit)
    git_cmd(repo, &["commit", "--allow-empty", "-m", "empty"]);
    let empty_sha = git_cmd(repo, &["rev-parse", "HEAD"]).trim().to_string();
    let same_tree = engine
        .compare_commits(
            &root_sha,
            &empty_sha,
            ComparisonMode::TipToTip,
            None,
            &is_sensitive,
        )
        .unwrap();
    assert!(!same_tree.same_commit);
    assert!(same_tree.same_tree);
    assert!(same_tree.files.is_empty());

    // Unrelated history via orphan branch
    git_cmd(repo, &["checkout", "--orphan", "orphan"]);
    git_cmd(repo, &["rm", "-rf", "."]);
    fs::write(repo.join("orphan.txt"), "orphan\n").unwrap();
    let orphan_sha = commit_all(repo, "orphan root");

    let unrelated = engine
        .compare_commits(
            &root_sha,
            &orphan_sha,
            ComparisonMode::TipToTip,
            None,
            &is_sensitive,
        )
        .unwrap();
    assert!(unrelated.merge_bases.is_empty());
    assert_eq!(unrelated.selected_merge_base, None);
    assert!(engine
        .compare_commits(
            &root_sha,
            &orphan_sha,
            ComparisonMode::CompareSinceDivergence,
            None,
            &is_sensitive,
        )
        .is_err());

    // Criss-cross merge:
    // main: root -> m1 (creates a.txt)
    // side: root -> s1 (creates b.txt)
    // m2 on main merges s1
    // s2 on side merges m1
    // Now m2 and s2 have two merge bases: m1 and s1!
    git_cmd(repo, &["checkout", "main"]);
    fs::write(repo.join("a.txt"), "a\n").unwrap();
    let m1 = commit_all(repo, "m1");

    git_cmd(repo, &["checkout", "-b", "side", &root_sha]);
    fs::write(repo.join("b.txt"), "b\n").unwrap();
    let s1 = commit_all(repo, "s1");

    git_cmd(repo, &["checkout", "main"]);
    git_cmd(repo, &["merge", "--no-ff", "-m", "m2 merges s1", &s1]);
    let m2 = git_cmd(repo, &["rev-parse", "HEAD"]).trim().to_string();

    git_cmd(repo, &["checkout", "side"]);
    git_cmd(repo, &["merge", "--no-ff", "-m", "s2 merges m1", &m1]);
    let s2 = git_cmd(repo, &["rev-parse", "HEAD"]).trim().to_string();

    let cc_tip = engine
        .compare_commits(&m2, &s2, ComparisonMode::TipToTip, None, &is_sensitive)
        .unwrap();
    let mb_set: HashSet<&str> = cc_tip.merge_bases.iter().map(String::as_str).collect();
    assert_eq!(mb_set.len(), 2);
    assert!(mb_set.contains(m1.as_str()));
    assert!(mb_set.contains(s1.as_str()));
    assert_eq!(cc_tip.selected_merge_base, None);

    // Ambiguous divergence without selected_merge_base fails
    assert!(engine
        .compare_commits(
            &m2,
            &s2,
            ComparisonMode::BaseSinceDivergence,
            None,
            &is_sensitive
        )
        .is_err());

    // Selecting one merge base succeeds
    let cc_selected = engine
        .compare_commits(
            &m2,
            &s2,
            ComparisonMode::CompareSinceDivergence,
            Some(&m1),
            &is_sensitive,
        )
        .unwrap();
    assert_eq!(
        cc_selected.selected_merge_base.as_deref(),
        Some(m1.as_str())
    );
    assert_eq!(cc_selected.effective_base_commit, m1);
    assert_eq!(cc_selected.effective_target_commit, s2);
}

#[test]
fn test_get_commit_comparison_root_normal_and_merge_parents() {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    init_repo(repo, "main");

    fs::write(repo.join("root.txt"), "r\n").unwrap();
    let root_sha = commit_all(repo, "root");

    fs::write(repo.join("main.txt"), "m\n").unwrap();
    let p0_sha = commit_all(repo, "p0");

    git_cmd(repo, &["checkout", "-b", "topic", &root_sha]);
    fs::write(repo.join("topic.txt"), "t\n").unwrap();
    let p1_sha = commit_all(repo, "p1");

    git_cmd(repo, &["checkout", "main"]);
    git_cmd(repo, &["merge", "--no-ff", "-m", "merge topic", &p1_sha]);
    let merge_sha = git_cmd(repo, &["rev-parse", "HEAD"]).trim().to_string();

    let engine = GitEngine::new(repo.to_path_buf());

    // Root commit
    let root_cmp = engine
        .get_commit_comparison(&root_sha, None, &is_sensitive)
        .unwrap();
    assert!(root_cmp.is_root_commit);
    assert!(root_cmp.parents.is_empty());
    assert_eq!(root_cmp.selected_parent_index, None);
    assert_eq!(root_cmp.files.len(), 1);
    assert_eq!(root_cmp.files[0].path, "root.txt");

    // Normal commit
    let p0_cmp = engine
        .get_commit_comparison(&p0_sha, None, &is_sensitive)
        .unwrap();
    assert!(!p0_cmp.is_root_commit);
    assert_eq!(p0_cmp.parents, vec![root_sha.clone()]);
    assert_eq!(p0_cmp.selected_parent_index, Some(0));
    assert_eq!(
        p0_cmp.selected_parent_hash.as_deref(),
        Some(root_sha.as_str())
    );
    assert_eq!(p0_cmp.files[0].path, "main.txt");

    // 2-parent merge commit: parent 0 vs parent 1
    let merge_p0 = engine
        .get_commit_comparison(&merge_sha, Some(0), &is_sensitive)
        .unwrap();
    assert_eq!(merge_p0.parents, vec![p0_sha.clone(), p1_sha.clone()]);
    assert_eq!(merge_p0.selected_parent_index, Some(0));
    assert_eq!(
        merge_p0.selected_parent_hash.as_deref(),
        Some(p0_sha.as_str())
    );
    assert!(merge_p0.files.iter().any(|f| f.path == "topic.txt"));
    assert!(!merge_p0.files.iter().any(|f| f.path == "main.txt"));

    let merge_p1 = engine
        .get_commit_comparison(&merge_sha, Some(1), &is_sensitive)
        .unwrap();
    assert_eq!(merge_p1.selected_parent_index, Some(1));
    assert_eq!(
        merge_p1.selected_parent_hash.as_deref(),
        Some(p1_sha.as_str())
    );
    assert!(merge_p1.files.iter().any(|f| f.path == "main.txt"));
    assert!(!merge_p1.files.iter().any(|f| f.path == "topic.txt"));

    assert!(engine
        .get_commit_comparison(&merge_sha, Some(2), &is_sensitive)
        .is_err());
}

#[test]
fn test_history_at_and_file_history_at_with_non_mutation_proof() {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    init_repo(repo, "main");

    fs::write(repo.join("shared.txt"), "v1\n").unwrap();
    let _c1 = commit_all(repo, "c1");

    // Alternate branch unreachable from main HEAD
    git_cmd(repo, &["checkout", "-b", "alt"]);
    fs::write(repo.join("shared.txt"), "alt v2\n").unwrap();
    let _a1 = commit_all(repo, "alt 1");
    fs::write(repo.join("shared.txt"), "alt v3\n").unwrap();
    let _a2 = commit_all(repo, "alt 2");
    fs::write(repo.join("shared.txt"), "alt v4\n").unwrap();
    fs::write(repo.join("alt_only.txt"), "only on alt\n").unwrap();
    let alt_head = commit_all(repo, "alt 3");

    // Switch back to main and advance main, then dirty the working tree
    git_cmd(repo, &["checkout", "main"]);
    fs::write(repo.join("main_only.txt"), "main\n").unwrap();
    let main_head = commit_all(repo, "main 2");

    // Create staged, unstaged, and untracked dirty state
    fs::write(repo.join("shared.txt"), "DIRTY_UNSTAGED\n").unwrap();
    fs::write(repo.join("staged.txt"), "STAGED_CONTENT\n").unwrap();
    git_cmd(repo, &["add", "staged.txt"]);
    fs::write(repo.join("untracked.txt"), "UNTRACKED_CONTENT\n").unwrap();

    // Snapshot repository state BEFORE read-only engine operations
    let head_before = git_cmd(repo, &["rev-parse", "HEAD"]);
    let sym_before = git_cmd(repo, &["symbolic-ref", "-q", "HEAD"]);
    let refs_before = git_cmd(repo, &["for-each-ref", "--format=%(refname)=%(objectname)"]);
    let status_before = git_cmd(repo, &["status", "--porcelain=v1"]);
    let dirty_bytes_before = fs::read(repo.join("shared.txt")).unwrap();
    let staged_bytes_before = fs::read(repo.join("staged.txt")).unwrap();
    let untracked_bytes_before = fs::read(repo.join("untracked.txt")).unwrap();

    let engine = GitEngine::new(repo.to_path_buf());

    // 1. get_history_at anchored to alt_head (unreachable from HEAD)
    let page1 = engine.get_history_at(Some(&alt_head), 2, None).unwrap();
    assert_eq!(page1.commits.len(), 2);
    assert!(page1.has_more);
    assert_eq!(page1.total_commits, Some(4));
    let alt_cursor = page1.next_cursor.as_deref().unwrap();

    // Continuing on alt_head succeeds
    let page2 = engine
        .get_history_at(Some(&alt_head), 2, Some(alt_cursor))
        .unwrap();
    assert_eq!(page2.commits.len(), 2);
    assert!(!page2.has_more);

    // Cross-context cursor: passing alt's cursor to main_head must fail with StaleCursor
    let cross_err = engine
        .get_history_at(Some(&main_head), 2, Some(alt_cursor))
        .unwrap_err();
    assert!(
        matches!(cross_err, GitError::StaleCursor(_)),
        "expected StaleCursor, got {cross_err:?}"
    );

    // 2. get_file_history_at anchored to alt_head
    let f_page1 = engine
        .get_file_history_at(Some(&alt_head), "shared.txt", 1, None)
        .unwrap();
    assert_eq!(f_page1.commits.len(), 1);
    assert_eq!(f_page1.total_commits, Some(4));
    assert!(f_page1.has_more);
    let f_cursor = f_page1.next_cursor.as_deref().unwrap();

    let f_page2 = engine
        .get_file_history_at(Some(&alt_head), "shared.txt", 5, Some(f_cursor))
        .unwrap();
    assert_eq!(f_page2.commits.len(), 3);
    assert!(!f_page2.has_more);

    // Stale/forged file history cursor must fail with StaleCursor
    let forged_cursor = format!("{main_head}:1:{alt_head}");
    let f_stale = engine
        .get_file_history_at(Some(&main_head), "shared.txt", 5, Some(&forged_cursor))
        .unwrap_err();
    assert!(
        matches!(f_stale, GitError::StaleCursor(_)),
        "expected StaleCursor, got {f_stale:?}"
    );

    // Run remaining read-only operations to include them in the non-mutation proof
    let _ = engine.resolve_revision("refs/heads/alt").unwrap();
    let _ = engine.list_tree_entries(&alt_head).unwrap();
    let _ = engine
        .compare_commits(
            &main_head,
            &alt_head,
            ComparisonMode::TipToTip,
            None,
            &is_sensitive,
        )
        .unwrap();
    let _ = engine
        .get_unique_commits(&main_head, &alt_head, true, 10, 0)
        .unwrap();
    let _ = engine
        .get_commit_comparison(&alt_head, None, &is_sensitive)
        .unwrap();
    let _ = engine
        .get_diff_patch(
            Some(&main_head),
            &alt_head,
            "shared.txt",
            None,
            8192,
            &is_sensitive,
        )
        .unwrap();

    // Non-mutation proof: everything must be 100% unchanged
    assert_eq!(git_cmd(repo, &["rev-parse", "HEAD"]), head_before);
    assert_eq!(git_cmd(repo, &["symbolic-ref", "-q", "HEAD"]), sym_before);
    assert_eq!(
        git_cmd(repo, &["for-each-ref", "--format=%(refname)=%(objectname)"]),
        refs_before
    );
    assert_eq!(git_cmd(repo, &["status", "--porcelain=v1"]), status_before);
    assert_eq!(
        fs::read(repo.join("shared.txt")).unwrap(),
        dirty_bytes_before
    );
    assert_eq!(
        fs::read(repo.join("staged.txt")).unwrap(),
        staged_bytes_before
    );
    assert_eq!(
        fs::read(repo.join("untracked.txt")).unwrap(),
        untracked_bytes_before
    );
}

#[test]
fn test_classify_comparison_membership_all_topologies() {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    git_cmd(repo, &["init", "-b", "main"]);
    git_cmd(repo, &["config", "user.name", "Tester"]);
    git_cmd(repo, &["config", "user.email", "tester@prebase.local"]);

    fs::write(repo.join("a.txt"), "1\n").unwrap();
    git_cmd(repo, &["add", "."]);
    git_cmd(repo, &["commit", "-m", "root"]);
    let c_root = git_cmd(repo, &["rev-parse", "HEAD"]).trim().to_string();

    fs::write(repo.join("a.txt"), "2\n").unwrap();
    git_cmd(repo, &["add", "."]);
    git_cmd(repo, &["commit", "-m", "m1"]);
    let c_m1 = git_cmd(repo, &["rev-parse", "HEAD"]).trim().to_string();

    git_cmd(repo, &["checkout", "-b", "topic", &c_root]);
    fs::write(repo.join("b.txt"), "t1\n").unwrap();
    git_cmd(repo, &["add", "."]);
    git_cmd(repo, &["commit", "-m", "t1"]);
    let c_t1 = git_cmd(repo, &["rev-parse", "HEAD"]).trim().to_string();

    git_cmd(repo, &["checkout", "--orphan", "orphan"]);
    git_cmd(repo, &["rm", "-rf", "."]);
    fs::write(repo.join("o.txt"), "orphan\n").unwrap();
    git_cmd(repo, &["add", "."]);
    git_cmd(repo, &["commit", "-m", "orphan root"]);
    let c_orphan = git_cmd(repo, &["rev-parse", "HEAD"]).trim().to_string();

    git_cmd(repo, &["checkout", "main"]);
    let engine = GitEngine::new(repo.to_path_buf());

    // Diverged pair (m1 vs t1)
    let div = engine
        .classify_comparison_membership(
            &c_m1,
            &c_t1,
            &[c_m1.clone(), c_t1.clone(), c_root.clone(), c_orphan.clone()],
        )
        .unwrap();
    assert_eq!(div.relation, AncestryRelation::Diverged);
    assert_eq!(div.merge_bases, vec![c_root.clone()]);
    assert!(!div.truncated);
    assert_eq!(div.entries[0].status, CommitMembershipStatus::BaseOnly);
    assert_eq!(div.entries[1].status, CommitMembershipStatus::TargetOnly);
    assert_eq!(div.entries[2].status, CommitMembershipStatus::Shared);
    assert_eq!(div.entries[3].status, CommitMembershipStatus::Outside);

    // Ancestor -> descendant (root -> m1)
    let anc = engine
        .classify_comparison_membership(&c_root, &c_m1, &[c_root.clone(), c_m1.clone()])
        .unwrap();
    assert_eq!(anc.relation, AncestryRelation::BaseAncestorOfTarget);
    assert_eq!(anc.entries[0].status, CommitMembershipStatus::Shared);
    assert_eq!(anc.entries[1].status, CommitMembershipStatus::TargetOnly);

    // Reversed (m1 -> root)
    let rev = engine
        .classify_comparison_membership(&c_m1, &c_root, &[c_root.clone(), c_m1.clone()])
        .unwrap();
    assert_eq!(rev.relation, AncestryRelation::TargetAncestorOfBase);
    assert_eq!(rev.entries[0].status, CommitMembershipStatus::Shared);
    assert_eq!(rev.entries[1].status, CommitMembershipStatus::BaseOnly);

    // Same commit
    let same = engine
        .classify_comparison_membership(&c_m1, &c_m1, &[c_m1.clone(), c_t1.clone()])
        .unwrap();
    assert_eq!(same.relation, AncestryRelation::SameCommit);
    assert_eq!(same.entries[0].status, CommitMembershipStatus::Shared);
    assert_eq!(same.entries[1].status, CommitMembershipStatus::Outside);

    // Unrelated roots (m1 vs orphan)
    let unrel = engine
        .classify_comparison_membership(&c_m1, &c_orphan, &[c_m1.clone(), c_orphan.clone()])
        .unwrap();
    assert_eq!(unrel.relation, AncestryRelation::Unrelated);
    assert!(unrel.merge_bases.is_empty());

    // Invalid merge_base rejected
    let bad_mb = engine.compare_commits(
        &c_m1,
        &c_t1,
        ComparisonMode::TipToTip,
        Some(&c_orphan),
        &is_sensitive,
    );
    assert!(bad_mb.is_err());

    // Over-batch limit rejected (> 200)
    let over_batch = vec![c_m1.clone(); 201];
    assert!(engine
        .classify_comparison_membership(&c_m1, &c_t1, &over_batch)
        .is_err());

    // Subject containing embedded 0x1e + fake record structure must not spoof neighboring commit metadata
    git_cmd(dir.path(), &["checkout", "main"]);
    fs::write(dir.path().join("trick.txt"), "x\n").unwrap();
    git_cmd(dir.path(), &["add", "."]);
    let trick_out = std::process::Command::new("git")
        .current_dir(dir.path())
        .args(["commit", "-m", &format!("chore\x1e{c_root}\t0\tspoof")])
        .output()
        .unwrap();
    assert!(trick_out.status.success());
    let c_trick = git_cmd(dir.path(), &["rev-parse", "HEAD"])
        .trim()
        .to_string();
    let recs = engine
        .extract_commit_grouping_records(
            &prebase_git::CommitGroupingScope::LoadedHistory {
                anchor_commit: c_trick.clone(),
            },
            &[c_trick.clone(), c_m1.clone(), c_root.clone()],
            None,
            60,
            12,
            &is_sensitive,
        )
        .unwrap();
    assert_eq!(recs.len(), 3);
    assert_eq!(recs[2].hash, c_root);
    assert!(
        !recs[2].subject.contains("spoof"),
        "commit subject 0x1e must not spoof another commit record"
    );
}
