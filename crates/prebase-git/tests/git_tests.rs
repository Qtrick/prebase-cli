use prebase_git::{GitEngine, GitError};
use std::fs;
use std::process::Command;
use tempfile::tempdir;

fn run_git(dir: &std::path::Path, args: &[&str]) {
    let mut cmd = Command::new("git");
    cmd.current_dir(dir)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .args(args);
    let output = cmd.output().expect("failed to execute git command");
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
}

/// Defect G1: Literal Pathspec Handling (Unix real-disk magic/wildcard names)
///
/// `get_file_history` must treat `:(top)private.txt` or `*.txt` as literal filenames
/// and must not expand them as git pathspec magic or wildcards.
/// Windows Win32 ordinary creation forbids `:` and `*`; cross-platform literal pathspec
/// coverage runs in `test_literal_pathspec_portable_bracket_glob_and_leading_dash`.
#[cfg(not(windows))]
#[test]
fn test_defect_g1_literal_pathspec_handling() {
    let dir = tempdir().expect("failed to create tempdir");
    let repo_path = dir.path();

    run_git(repo_path, &["init", "-b", "main"]);
    run_git(repo_path, &["config", "user.name", "PreBase Test"]);
    run_git(repo_path, &["config", "user.email", "test@prebase.dev"]);

    // 1. Setup commit history for :(top)private.txt vs private.txt
    // Commit 1: Add literal :(top)private.txt
    let top_literal_path = repo_path.join(":(top)private.txt");
    fs::write(&top_literal_path, "top secret literal content\n").unwrap();
    run_git(
        repo_path,
        &["--literal-pathspecs", "add", ":(top)private.txt"],
    );
    run_git(
        repo_path,
        &["commit", "-m", "commit 1: add literal :(top)private.txt"],
    );

    // Commit 2: Add ordinary private.txt
    let private_path = repo_path.join("private.txt");
    fs::write(&private_path, "regular private content\n").unwrap();
    run_git(repo_path, &["add", "private.txt"]);
    run_git(
        repo_path,
        &["commit", "-m", "commit 2: add regular private.txt"],
    );

    // Commit 3: Modify ordinary private.txt
    fs::write(&private_path, "updated regular private content\n").unwrap();
    run_git(repo_path, &["add", "private.txt"]);
    run_git(
        repo_path,
        &["commit", "-m", "commit 3: modify regular private.txt"],
    );

    let engine = GitEngine::new(repo_path.to_path_buf());

    // Query file history for literal `:(top)private.txt`:
    // It MUST NOT match commits 2 or 3 (which only modified private.txt).
    // It MUST only contain commit 1!
    let history_top = engine
        .get_file_history(":(top)private.txt", 10, None)
        .expect("get_file_history for :(top)private.txt failed");

    assert_eq!(
        history_top.commits.len(),
        1,
        "File history for ':(top)private.txt' must only match the literal file, not 'private.txt'. Found: {:?}",
        history_top
            .commits
            .iter()
            .map(|c| &c.summary)
            .collect::<Vec<_>>()
    );
    assert_eq!(
        history_top.commits[0].summary,
        "commit 1: add literal :(top)private.txt"
    );

    // 2. Setup commit history for *.txt wildcard vs literal *.txt
    // Commit 4: Add regular file text.txt
    let text_path = repo_path.join("regular.txt");
    fs::write(&text_path, "regular text file\n").unwrap();
    run_git(repo_path, &["add", "regular.txt"]);
    run_git(repo_path, &["commit", "-m", "commit 4: add regular.txt"]);

    // Commit 5: Add literal file named *.txt
    let star_path = repo_path.join("*.txt");
    fs::write(&star_path, "literal asterisk dot txt\n").unwrap();
    run_git(repo_path, &["--literal-pathspecs", "add", "*.txt"]);
    run_git(repo_path, &["commit", "-m", "commit 5: add literal *.txt"]);

    // Query file history for literal `*.txt`:
    // It MUST NOT match regular.txt, private.txt, etc.
    // It MUST only contain commit 5!
    let history_star = engine
        .get_file_history("*.txt", 10, None)
        .expect("get_file_history for *.txt failed");

    assert_eq!(
        history_star.commits.len(),
        1,
        "File history for '*.txt' must only match the literal file '*.txt', not wildcard matches. Found: {:?}",
        history_star
            .commits
            .iter()
            .map(|c| &c.summary)
            .collect::<Vec<_>>()
    );
    assert_eq!(
        history_star.commits[0].summary,
        "commit 5: add literal *.txt"
    );
}

/// Cross-platform literal pathspec verification using OS-legal filenames (`file[ab].txt`
/// bracket glob and `-dash_file.txt` leading dash) that Git would expand or reject
/// as options without `GIT_LITERAL_PATHSPECS=1` and `--`.
#[test]
fn test_literal_pathspec_portable_bracket_glob_and_leading_dash() {
    let dir = tempdir().expect("failed to create tempdir");
    let repo_path = dir.path();

    run_git(repo_path, &["init", "-b", "main"]);
    run_git(repo_path, &["config", "user.name", "PreBase Test"]);
    run_git(repo_path, &["config", "user.email", "test@prebase.dev"]);

    fs::write(repo_path.join("file[ab].txt"), "literal bracket glob\n").unwrap();
    run_git(
        repo_path,
        &["--literal-pathspecs", "add", "--", "file[ab].txt"],
    );
    run_git(
        repo_path,
        &["commit", "-m", "commit 1: add literal file[ab].txt"],
    );

    fs::write(repo_path.join("filea.txt"), "distractor a\n").unwrap();
    fs::write(repo_path.join("fileb.txt"), "distractor b\n").unwrap();
    run_git(repo_path, &["add", "filea.txt", "fileb.txt"]);
    run_git(
        repo_path,
        &["commit", "-m", "commit 2: add filea and fileb"],
    );

    fs::write(repo_path.join("-dash_file.txt"), "leading dash\n").unwrap();
    run_git(
        repo_path,
        &["--literal-pathspecs", "add", "--", "-dash_file.txt"],
    );
    run_git(repo_path, &["commit", "-m", "commit 3: add -dash_file.txt"]);

    let engine = GitEngine::new(repo_path.to_path_buf());

    let bracket_history = engine
        .get_file_history("file[ab].txt", 10, None)
        .expect("get_file_history for file[ab].txt failed");
    assert_eq!(bracket_history.total_commits, Some(1));
    assert_eq!(bracket_history.commits.len(), 1);
    assert_eq!(
        bracket_history.commits[0].summary,
        "commit 1: add literal file[ab].txt"
    );

    let dash_history = engine
        .get_file_history("-dash_file.txt", 10, None)
        .expect("get_file_history for -dash_file.txt failed");
    assert_eq!(dash_history.total_commits, Some(1));
    assert_eq!(dash_history.commits.len(), 1);
    assert_eq!(
        dash_history.commits[0].summary,
        "commit 3: add -dash_file.txt"
    );
}

/// Defect G2: Record Separator Collision
///
/// When a commit subject contains control character `0x1e` (record separator, e.g. `feat: before\x1eafter`),
/// the parsed commit subject must preserve `feat: before\x1eafter` without being truncated to `feat: before`.
#[test]
fn test_defect_g2_record_separator_collision() {
    let dir = tempdir().expect("failed to create tempdir");
    let repo_path = dir.path();

    run_git(repo_path, &["init", "-b", "main"]);
    run_git(repo_path, &["config", "user.name", "PreBase Test"]);
    run_git(repo_path, &["config", "user.email", "test@prebase.dev"]);

    // Create a commit whose subject contains the record separator byte 0x1e
    let file_path = repo_path.join("file.txt");
    fs::write(&file_path, "hello record separator\n").unwrap();
    run_git(repo_path, &["add", "file.txt"]);

    let subject_with_sep = "feat: before\x1eafter";
    run_git(repo_path, &["commit", "-m", subject_with_sep]);

    let engine = GitEngine::new(repo_path.to_path_buf());

    // 1. Test get_history
    let page = engine.get_history(10, None).expect("get_history failed");

    assert_eq!(
        page.commits.len(),
        1,
        "Expected exactly 1 commit in history"
    );
    assert_eq!(
        page.commits[0].summary, subject_with_sep,
        "Commit subject containing 0x1e must not be truncated; expected {:?}, got {:?}",
        subject_with_sep, page.commits[0].summary
    );

    // 2. Test get_file_history
    let file_history = engine
        .get_file_history("file.txt", 10, None)
        .expect("get_file_history failed");

    assert_eq!(
        file_history.commits.len(),
        1,
        "Expected exactly 1 commit in file history"
    );
    assert_eq!(
        file_history.commits[0].summary, subject_with_sep,
        "File history commit subject containing 0x1e must not be truncated; expected {:?}, got {:?}",
        subject_with_sep, file_history.commits[0].summary
    );
}

/// Verification: Multi-Commit History Framing, Merges, Root Commits, and Pagination Continuity
#[test]
fn test_multi_commit_history_framing() {
    let dir = tempdir().expect("failed to create tempdir");
    let repo_path = dir.path();

    run_git(repo_path, &["init", "-b", "main"]);
    run_git(repo_path, &["config", "user.name", "Framing Tester"]);
    run_git(repo_path, &["config", "user.email", "framing@prebase.dev"]);

    // 1. Root commit (0 parents)
    let f1 = repo_path.join("root.txt");
    fs::write(&f1, "root commit content\n").unwrap();
    run_git(repo_path, &["add", "root.txt"]);
    run_git(repo_path, &["commit", "-m", "root commit"]);

    // 2. Commit with special characters and emoji
    let f2 = repo_path.join("file2.txt");
    fs::write(&f2, "file 2\n").unwrap();
    run_git(repo_path, &["add", "file2.txt"]);
    run_git(
        repo_path,
        &["commit", "-m", "feat: \x1e control chars & 🚀 emoji"],
    );

    // 3. Commit with empty subject (using allow-empty-message)
    let f3 = repo_path.join("file3.txt");
    fs::write(&f3, "file 3\n").unwrap();
    run_git(repo_path, &["add", "file3.txt"]);
    run_git(repo_path, &["commit", "--allow-empty-message", "-m", ""]);

    // 4. Create feature branch and add commit
    run_git(repo_path, &["checkout", "-b", "feature"]);
    let f_feat = repo_path.join("feature.txt");
    fs::write(&f_feat, "feature work\n").unwrap();
    run_git(repo_path, &["add", "feature.txt"]);
    run_git(repo_path, &["commit", "-m", "feature commit"]);

    // 5. Back on main, add another commit
    run_git(repo_path, &["checkout", "main"]);
    let f_main = repo_path.join("main.txt");
    fs::write(&f_main, "main work\n").unwrap();
    run_git(repo_path, &["add", "main.txt"]);
    run_git(repo_path, &["commit", "-m", "main concurrent commit"]);

    // 6. Merge feature into main (creates merge commit with 2 parents)
    run_git(
        repo_path,
        &[
            "merge",
            "--no-ff",
            "feature",
            "-m",
            "merge branch feature into main",
        ],
    );

    let engine = GitEngine::new(repo_path.to_path_buf());

    // Test get_history pagination
    let page1 = engine.get_history(3, None).expect("page 1 failed");
    assert_eq!(page1.commits.len(), 3);
    assert!(page1.has_more);
    assert!(page1.next_cursor.is_some());

    // Verify merge commit has 2 parents
    let merge_commit = &page1.commits[0];
    assert_eq!(merge_commit.summary, "merge branch feature into main");
    assert_eq!(
        merge_commit.parent_hashes.len(),
        2,
        "Merge commit must have 2 parents"
    );

    // Fetch page 2 using cursor
    let page2 = engine
        .get_history(3, page1.next_cursor.as_deref())
        .expect("page 2 failed");
    assert_eq!(page2.commits.len(), 3);

    // Verify root commit (last in chronological history) has 0 parents
    let root_commit = page2.commits.last().unwrap();
    assert_eq!(root_commit.summary, "root commit");
    assert_eq!(
        root_commit.parent_hashes.len(),
        0,
        "Root commit must have 0 parents"
    );

    // Total count check
    assert_eq!(page1.total_commits, Some(6));
}

/// Verifies anchor continuation and pagination for file history
#[test]
fn test_file_history_anchor_continuation_and_pagination() {
    let dir = tempdir().expect("failed to create tempdir");
    let repo_path = dir.path();

    run_git(repo_path, &["init", "-b", "main"]);
    run_git(repo_path, &["config", "user.name", "PreBase Test"]);
    run_git(repo_path, &["config", "user.email", "test@prebase.dev"]);

    let tracked_file = repo_path.join("app.ts");
    for i in 1..=15 {
        fs::write(&tracked_file, format!("export const version = {i};\n")).unwrap();
        run_git(repo_path, &["add", "app.ts"]);
        run_git(
            repo_path,
            &["commit", "-m", &format!("commit {i} for app.ts")],
        );
    }

    let engine = GitEngine::new(repo_path.to_path_buf());

    // Fetch page 1 with limit 10
    let page1 = engine
        .get_file_history("app.ts", 10, None)
        .expect("page 1 file history failed");

    assert_eq!(page1.commits.len(), 10);
    assert!(page1.has_more, "Page 1 must have has_more = true");
    assert!(
        page1.next_cursor.is_some(),
        "Page 1 must return next_cursor"
    );

    // Fetch page 2 with cursor
    let page2 = engine
        .get_file_history("app.ts", 10, page1.next_cursor.as_deref())
        .expect("page 2 file history failed");

    assert_eq!(page2.commits.len(), 5);
    assert!(!page2.has_more, "Page 2 must have has_more = false");
    assert!(page2.next_cursor.is_none());

    // Verify disjoint sets (0 duplicate commit SHAs)
    let p1_shas: std::collections::HashSet<_> = page1.commits.iter().map(|c| &c.hash).collect();
    for c in &page2.commits {
        assert!(
            !p1_shas.contains(&c.hash),
            "Duplicate commit SHA in page 2: {}",
            c.hash
        );
    }
}

/// HIST-01: Pagination cursor is pinned to commit revision (`{pinned_head}:{offset}:{last_hash}`)
#[test]
fn test_hist_01_cursor_pinned_to_commit_revision() {
    let dir = tempdir().expect("failed to create tempdir");
    let repo_path = dir.path();

    run_git(repo_path, &["init", "-b", "main"]);
    run_git(repo_path, &["config", "user.name", "PreBase Test"]);
    run_git(repo_path, &["config", "user.email", "test@prebase.dev"]);

    let tracked_file = repo_path.join("file.txt");
    for i in 1..=15 {
        fs::write(&tracked_file, format!("content version {i}\n")).unwrap();
        run_git(repo_path, &["add", "file.txt"]);
        run_git(
            repo_path,
            &["commit", "-m", &format!("commit {i} for file.txt")],
        );
    }

    let head_sha_bytes = Command::new("git")
        .current_dir(repo_path)
        .args(["rev-parse", "HEAD"])
        .output()
        .unwrap()
        .stdout;
    let head_sha = String::from_utf8_lossy(&head_sha_bytes).trim().to_string();

    let engine = GitEngine::new(repo_path.to_path_buf());
    let page1 = engine
        .get_file_history("file.txt", 10, None)
        .expect("page 1 failed");

    assert_eq!(page1.commits.len(), 10);
    assert!(page1.has_more);
    let cursor = page1.next_cursor.expect("next_cursor must be present");

    // Format must be: "{pinned_head}:{offset}:{last_hash}"
    let parts: Vec<&str> = cursor.split(':').collect();
    assert_eq!(
        parts.len(),
        3,
        "Cursor must have exactly 3 colon-delimited parts '{{pinned_head}}:{{offset}}:{{last_hash}}', got: {:?}",
        cursor
    );
    assert_eq!(
        parts[0], head_sha,
        "Cursor pinned_head must match the repository HEAD SHA at page 1 query time"
    );
    assert_eq!(
        parts[1], "10",
        "Cursor offset must be 10 after fetching 10 commits"
    );
    assert_eq!(
        parts[2], page1.commits[9].hash,
        "Cursor last_hash must match the hash of the last commit in page 1"
    );
}

/// HIST-01: Interleaving commits pagination correctness:
/// Create repo with 15 commits to file.txt. Fetch page 1 (limit 10). Create 3 new commits on main.
/// Fetch page 2 using page 1's cursor.
/// Assert: zero duplicate commits, zero skipped commits.
#[test]
fn test_hist_01_interleaving_commits_pagination_correctness() {
    let dir = tempdir().expect("failed to create tempdir");
    let repo_path = dir.path();

    run_git(repo_path, &["init", "-b", "main"]);
    run_git(repo_path, &["config", "user.name", "PreBase Test"]);
    run_git(repo_path, &["config", "user.email", "test@prebase.dev"]);

    let tracked_file = repo_path.join("file.txt");
    let mut original_hashes = Vec::new();
    for i in 1..=15 {
        fs::write(&tracked_file, format!("line {i}\n")).unwrap();
        run_git(repo_path, &["add", "file.txt"]);
        run_git(repo_path, &["commit", "-m", &format!("commit {i}")]);
        let sha_bytes = Command::new("git")
            .current_dir(repo_path)
            .args(["rev-parse", "HEAD"])
            .output()
            .unwrap()
            .stdout;
        original_hashes.push(String::from_utf8_lossy(&sha_bytes).trim().to_string());
    }

    let engine = GitEngine::new(repo_path.to_path_buf());

    // Fetch page 1 (limit 10)
    let page1 = engine
        .get_file_history("file.txt", 10, None)
        .expect("page 1 failed");
    assert_eq!(page1.commits.len(), 10);
    assert!(page1.has_more);
    let cursor = page1.next_cursor.clone().expect("cursor should exist");

    // Create 3 new interleaving commits on main modifying file.txt
    for i in 16..=18 {
        fs::write(&tracked_file, format!("interleaving commit {i}\n")).unwrap();
        run_git(repo_path, &["add", "file.txt"]);
        run_git(repo_path, &["commit", "-m", &format!("commit {i}")]);
    }

    // Fetch page 2 using page 1's cursor
    let page2 = engine
        .get_file_history("file.txt", 10, Some(&cursor))
        .expect("page 2 failed");

    // Assert: page 2 must fetch the remaining 5 commits from the pinned history
    assert_eq!(
        page2.commits.len(),
        5,
        "Page 2 must return exactly 5 remaining commits from pinned revision"
    );

    // Assert: zero duplicate commits
    let p1_hashes: std::collections::HashSet<_> =
        page1.commits.iter().map(|c| c.hash.clone()).collect();
    for c in &page2.commits {
        assert!(
            !p1_hashes.contains(&c.hash),
            "Duplicate commit found in page 2 that was already in page 1: {} ({})",
            c.hash,
            c.summary
        );
    }

    // Assert: zero skipped commits (all 15 original commits must be present in reverse chronological order)
    let combined_hashes: Vec<String> = page1
        .commits
        .iter()
        .chain(page2.commits.iter())
        .map(|c| c.hash.clone())
        .collect();

    assert_eq!(
        combined_hashes.len(),
        15,
        "Combined page 1 and page 2 must contain exactly 15 commits"
    );

    // Original hashes were chronological 1..=15, git log order is 15..=1
    let mut expected_order = original_hashes.clone();
    expected_order.reverse();
    assert_eq!(
        combined_hashes, expected_order,
        "Combined commits must match the exact pinned original commits with zero skipped"
    );

    // Commits 16, 17, 18 created AFTER page 1 must NOT appear in page 2
    for c in &page2.commits {
        assert!(
            !c.summary.contains("commit 16")
                && !c.summary.contains("commit 17")
                && !c.summary.contains("commit 18"),
            "Interleaved commit appeared in paginated results: {}",
            c.summary
        );
    }
}

/// HIST-01: Invalid cursor format or non-existent commit hash in cursor returns GitError::InvalidRevision or GitError::StaleCursor
#[test]
fn test_hist_01_invalid_cursor_and_non_existent_commit_hash() {
    let dir = tempdir().expect("failed to create tempdir");
    let repo_path = dir.path();

    run_git(repo_path, &["init", "-b", "main"]);
    run_git(repo_path, &["config", "user.name", "PreBase Test"]);
    run_git(repo_path, &["config", "user.email", "test@prebase.dev"]);

    let tracked_file = repo_path.join("file.txt");
    fs::write(&tracked_file, "initial\n").unwrap();
    run_git(repo_path, &["add", "file.txt"]);
    run_git(repo_path, &["commit", "-m", "initial commit"]);

    let engine = GitEngine::new(repo_path.to_path_buf());

    // 1. Invalid cursor formats: non-SHA, invalid syntax
    let invalid_cursors = [
        "not_a_valid_cursor",
        "zzzzzz:10:yyyyyy",
        "123:abc",
        "::",
        ":10:",
    ];

    for cur in invalid_cursors {
        let res = engine.get_file_history("file.txt", 10, Some(cur));
        assert!(
            res.is_err(),
            "Expected error for invalid cursor '{cur}', but got Ok"
        );
        match res.unwrap_err() {
            GitError::InvalidRevision(_) | GitError::StaleCursor(_) => {}
            other => panic!(
                "Expected GitError::InvalidRevision or GitError::StaleCursor for '{cur}', got: {:?}",
                other
            ),
        }
    }

    // 2. Non-existent commit SHA in cursor
    let fake_sha_cursor =
        "0123456789abcdef0123456789abcdef01234567:10:0123456789abcdef0123456789abcdef01234567";
    let fake_res = engine.get_file_history("file.txt", 10, Some(fake_sha_cursor));
    assert!(
        fake_res.is_err(),
        "Expected error for non-existent commit SHA cursor, but got Ok"
    );
    match fake_res.unwrap_err() {
        GitError::StaleCursor(_) | GitError::InvalidRevision(_) => {}
        other => panic!(
            "Expected GitError::StaleCursor or GitError::InvalidRevision for non-existent SHA, got: {:?}",
            other
        ),
    }
}

/// HIST-01: File history on a file that has been renamed (old.txt -> new.txt)
#[test]
fn test_hist_01_file_rename_history_tracking() {
    let dir = tempdir().expect("failed to create tempdir");
    let repo_path = dir.path();

    run_git(repo_path, &["init", "-b", "main"]);
    run_git(repo_path, &["config", "user.name", "PreBase Test"]);
    run_git(repo_path, &["config", "user.email", "test@prebase.dev"]);

    // Commit 1: create old.txt
    let old_file = repo_path.join("old.txt");
    fs::write(&old_file, "content in old file\n").unwrap();
    run_git(repo_path, &["add", "old.txt"]);
    run_git(repo_path, &["commit", "-m", "commit 1: add old.txt"]);

    // Commit 2: update old.txt
    fs::write(&old_file, "content in old file updated\n").unwrap();
    run_git(repo_path, &["add", "old.txt"]);
    run_git(repo_path, &["commit", "-m", "commit 2: update old.txt"]);

    // Commit 3: rename old.txt -> new.txt
    run_git(repo_path, &["mv", "old.txt", "new.txt"]);
    run_git(
        repo_path,
        &["commit", "-m", "commit 3: rename old.txt to new.txt"],
    );

    // Commit 4: update new.txt
    let new_file = repo_path.join("new.txt");
    fs::write(&new_file, "content in new file updated again\n").unwrap();
    run_git(repo_path, &["add", "new.txt"]);
    run_git(repo_path, &["commit", "-m", "commit 4: update new.txt"]);

    let engine = GitEngine::new(repo_path.to_path_buf());

    // Query file history for new.txt
    let history = engine
        .get_file_history("new.txt", 10, None)
        .expect("get_file_history for new.txt failed");

    assert_eq!(
        history.commits.len(),
        4,
        "File history across rename must follow all 4 commits, found: {:?}",
        history
            .commits
            .iter()
            .map(|c| &c.summary)
            .collect::<Vec<_>>()
    );

    let summaries: Vec<&str> = history.commits.iter().map(|c| c.summary.as_str()).collect();
    assert_eq!(summaries[0], "commit 4: update new.txt");
    assert_eq!(summaries[1], "commit 3: rename old.txt to new.txt");
    assert_eq!(summaries[2], "commit 2: update old.txt");
    assert_eq!(summaries[3], "commit 1: add old.txt");
}

#[test]
fn test_campaign21_history_search_body_sha_dates_and_stale_cursor() {
    use prebase_git::{
        HistorySearchDateField, HistorySearchMatchKind, HistorySearchParams, HistorySearchSort,
    };

    let dir = tempdir().expect("failed to create tempdir");
    let repo_path = dir.path();
    run_git(repo_path, &["init", "-b", "main"]);
    run_git(repo_path, &["config", "user.name", "PreBase Test"]);
    run_git(repo_path, &["config", "user.email", "test@prebase.dev"]);

    let mut hashes = Vec::new();
    for i in 1..=65 {
        fs::write(repo_path.join("app.txt"), format!("v{i}\n")).unwrap();
        run_git(repo_path, &["add", "app.txt"]);
        let msg = if i == 5 {
            "fix(ci): [a+b] literal punctuation\n\nBody-only token: OMEGA_BODY_TOKEN_05".to_string()
        } else {
            format!("chore: tick {i}")
        };
        let author_ts = format!("2026-01-{:02}T10:00:00+00:00", (i % 28) + 1);
        let commit_ts = format!("2026-02-{:02}T10:00:00+00:00", (i % 28) + 1);
        let status = Command::new("git")
            .current_dir(repo_path)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env("GIT_AUTHOR_DATE", &author_ts)
            .env("GIT_COMMITTER_DATE", &commit_ts)
            .args(["commit", "-m", &msg])
            .status()
            .expect("git commit");
        assert!(status.success());
        let out = Command::new("git")
            .current_dir(repo_path)
            .args(["rev-parse", "HEAD"])
            .output()
            .unwrap();
        hashes.push(String::from_utf8_lossy(&out.stdout).trim().to_string());
    }

    let engine = GitEngine::new(repo_path.to_path_buf());

    // 1. Body-only search beyond loaded 50 commits (commit #5 is at topo_index 60)
    let res_body = engine
        .search_history_at(&HistorySearchParams {
            anchor: None,
            file_filter: None,
            query: "omega_body_token_05".to_string(),
            date_field: HistorySearchDateField::Committer,
            from_inclusive: None,
            to_exclusive: None,
            sort: HistorySearchSort::Newest,
            limit: 50,
            max_scan: 5000,
            cursor: None,
        })
        .expect("body search");
    assert_eq!(res_body.items.len(), 1);
    assert_eq!(res_body.items[0].hash, hashes[4]);
    assert_eq!(res_body.items[0].match_kind, HistorySearchMatchKind::Body);
    assert!(res_body.items[0].topo_index >= 50);

    // 2. Literal punctuation (no regex expansion)
    let res_lit = engine
        .search_history_at(&HistorySearchParams {
            anchor: None,
            file_filter: None,
            query: "fix(ci): [a+b]".to_string(),
            date_field: HistorySearchDateField::Committer,
            from_inclusive: None,
            to_exclusive: None,
            sort: HistorySearchSort::Newest,
            limit: 50,
            max_scan: 5000,
            cursor: None,
        })
        .expect("literal search");
    assert_eq!(res_lit.items.len(), 1);
    assert_eq!(res_lit.items[0].match_kind, HistorySearchMatchKind::Subject);

    // 3. Abbreviated SHA search
    let prefix = &hashes[10][..8];
    let res_sha = engine
        .search_history_at(&HistorySearchParams {
            anchor: None,
            file_filter: None,
            query: prefix.to_string(),
            date_field: HistorySearchDateField::Committer,
            from_inclusive: None,
            to_exclusive: None,
            sort: HistorySearchSort::Newest,
            limit: 50,
            max_scan: 5000,
            cursor: None,
        })
        .expect("sha search");
    assert!(res_sha.items.iter().any(|it| it.hash == hashes[10]));

    // 4. Date sort oldest first + cursor mismatch rejection
    let page1 = engine
        .search_history_at(&HistorySearchParams {
            anchor: None,
            file_filter: None,
            query: String::new(),
            date_field: HistorySearchDateField::Committer,
            from_inclusive: None,
            to_exclusive: None,
            sort: HistorySearchSort::Oldest,
            limit: 20,
            max_scan: 5000,
            cursor: None,
        })
        .expect("oldest page 1");
    assert_eq!(page1.items.len(), 20);
    assert!(page1.has_more);
    assert!(page1.items[0].committer_timestamp <= page1.items[19].committer_timestamp);

    let stale = engine.search_history_at(&HistorySearchParams {
        anchor: None,
        file_filter: None,
        query: String::new(),
        date_field: HistorySearchDateField::Committer,
        from_inclusive: None,
        to_exclusive: None,
        sort: HistorySearchSort::Newest,
        limit: 20,
        max_scan: 5000,
        cursor: page1.next_cursor.clone(),
    });
    assert!(matches!(stale, Err(prebase_git::GitError::StaleCursor(_))));
}

#[test]
fn test_search_history_scan_cache_hits_and_head_invalidation() {
    use prebase_git::{HistorySearchDateField, HistorySearchParams, HistorySearchSort};
    let dir = tempdir().expect("tempdir");
    let root = dir.path();

    let run = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(root)
            .args(args)
            .output()
            .expect("git");
        assert!(out.status.success(), "git {:?} failed", args);
    };
    run(&["init", "-b", "main"]);
    run(&["config", "user.name", "Tester"]);
    run(&["config", "user.email", "tester@example.com"]);

    for i in 1..=5 {
        fs::write(
            root.join("app.rs"),
            format!("pub fn v() -> i32 {{ {i} }}\n"),
        )
        .unwrap();
        run(&["add", "app.rs"]);
        run(&["commit", "-m", &format!("feat: step {i} alpha")]);
    }

    let engine = GitEngine::new(root.to_path_buf());
    let fresh_engine = GitEngine::new(root.to_path_buf());

    let p1 = HistorySearchParams {
        anchor: None,
        file_filter: None,
        query: "step 2".to_string(),
        date_field: HistorySearchDateField::Committer,
        from_inclusive: None,
        to_exclusive: None,
        sort: HistorySearchSort::Newest,
        limit: 50,
        max_scan: 5000,
        cursor: None,
    };
    let r1 = engine.search_history_at(&p1).expect("q1");
    assert_eq!(r1.items.len(), 1);
    assert_eq!(engine.history_scan_cache_stats(), (0, 1));

    // Different query + different sort on same pinned head -> hits cached scan!
    let p2 = HistorySearchParams {
        query: "alpha".to_string(),
        sort: HistorySearchSort::Oldest,
        ..p1.clone()
    };
    let r2 = engine.search_history_at(&p2).expect("q2");
    assert_eq!(r2.items.len(), 5);
    assert_eq!(r2, fresh_engine.search_history_at(&p2).expect("fresh q2"));
    assert_eq!(engine.history_scan_cache_stats(), (1, 1));

    // Different file_filter -> separate cache key -> miss
    let p3 = HistorySearchParams {
        file_filter: Some("app.rs".to_string()),
        ..p2.clone()
    };
    let r3 = engine.search_history_at(&p3).expect("q3");
    assert_eq!(r3.items.len(), 5);
    assert_eq!(engine.history_scan_cache_stats(), (1, 2));

    // New commit changes HEAD -> miss and picks up new commit
    fs::write(root.join("app.rs"), "pub fn v() -> i32 { 6 }\n").unwrap();
    run(&["add", "app.rs"]);
    run(&["commit", "-m", "feat: step 6 beta"]);
    let p4 = HistorySearchParams {
        query: "beta".to_string(),
        ..p1
    };
    let r4 = engine.search_history_at(&p4).expect("q4");
    assert_eq!(r4.items.len(), 1);
    assert_eq!(engine.history_scan_cache_stats(), (1, 3));
}

#[test]
fn test_compare_history_graph_relations_and_patch_correspondence() {
    use prebase_git::{AncestryRelation, CompareGraphSide, PatchUnavailableReason};

    let dir = tempdir().expect("tempdir");
    let root = dir.path();

    let run = |args: &[&str]| -> String {
        let out = Command::new("git")
            .current_dir(root)
            .args(args)
            .output()
            .expect("git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };

    run(&["init", "-b", "main"]);
    run(&["config", "user.name", "Tester"]);
    run(&["config", "user.email", "tester@prebase.dev"]);

    fs::write(root.join("app.rs"), "pub fn base() -> i32 { 1 }\n").unwrap();
    run(&["add", "app.rs"]);
    run(&["commit", "-m", "chore: root commit"]);
    let root_sha = run(&["rev-parse", "HEAD"]);

    fs::write(root.join("app.rs"), "pub fn base() -> i32 { 2 }\n").unwrap();
    run(&["add", "app.rs"]);
    run(&["commit", "-m", "feat: shared ancestor"]);
    let base_mb = run(&["rev-parse", "HEAD"]);

    // Branch B (feat) creates 3 commits: a regular patch, a duplicate empty/binary-or-env excluded, and a non-matching change
    run(&["checkout", "-b", "feat", &base_mb]);
    fs::write(root.join("feat.rs"), "pub fn feat_helper() -> i32 { 42 }\n").unwrap();
    run(&["add", "feat.rs"]);
    run(&["commit", "-m", "feat: cherry-pickable helper"]);
    let feat_pick = run(&["rev-parse", "HEAD"]);

    // Secret/excluded-only commit must be ExcludedFilesOnly and never produce a patch-id!
    fs::write(root.join(".env"), "SECRET_KEY=topsecret\n").unwrap();
    run(&["add", "-f", ".env"]);
    run(&["commit", "-m", "chore: env secret only"]);
    let feat_env = run(&["rev-parse", "HEAD"]);

    // Binary commit (non-UTF8 bytes with no @@ hunks) -> BinaryOrModeOnly (never 0000..0 false match!)
    fs::write(root.join("blob.bin"), [0u8, 159u8, 146u8, 150u8, 0u8]).unwrap();
    run(&["add", "blob.bin"]);
    run(&["commit", "-m", "chore: add binary blob"]);
    let feat_bin = run(&["rev-parse", "HEAD"]);
    let feat_tip = run(&["rev-parse", "HEAD"]);

    // Branch A (main) diverges first with other.rs, then cherry-picks feat_pick and adds a binary commit
    run(&["checkout", "main"]);
    fs::write(root.join("other.rs"), "pub fn other() -> i32 { 9 }\n").unwrap();
    run(&["add", "other.rs"]);
    run(&["commit", "-m", "feat: diverged main work"]);

    run(&["cherry-pick", &feat_pick]);
    let main_pick = run(&["rev-parse", "HEAD"]);

    fs::write(root.join("blob_main.bin"), [0u8, 1u8, 2u8, 3u8, 0u8]).unwrap();
    run(&["add", "blob_main.bin"]);
    run(&["commit", "-m", "chore: add main binary"]);
    let main_bin = run(&["rev-parse", "HEAD"]);
    let main_tip = run(&["rev-parse", "HEAD"]);

    let engine = GitEngine::new(root.to_path_buf());
    let exclude_fn = |p: &str| p == ".env";

    // 1. Compare graph diverged relation
    let graph = engine
        .get_compare_history_graph(Some(&main_tip), &feat_tip, 120, 24)
        .expect("compare graph");
    assert_eq!(graph.relation, AncestryRelation::Diverged);
    assert_eq!(graph.merge_bases, vec![base_mb.clone()]);
    assert_eq!(graph.total_base_only, 3);
    assert_eq!(graph.total_target_only, 3);
    assert!(!graph.base_only_truncated);
    assert!(!graph.target_only_truncated);
    assert!(graph
        .nodes
        .iter()
        .any(|n| n.hash == main_tip && n.is_base_endpoint && n.side == CompareGraphSide::BaseOnly));
    assert!(graph.nodes.iter().any(|n| n.hash == feat_tip
        && n.is_target_endpoint
        && n.side == CompareGraphSide::TargetOnly));
    assert!(graph
        .nodes
        .iter()
        .any(|n| n.hash == base_mb && n.is_merge_base && n.side == CompareGraphSide::Shared));

    // 2. Root commit compare graph (base = None)
    let root_graph = engine
        .get_compare_history_graph(None, &root_sha, 120, 24)
        .expect("root compare graph");
    assert!(root_graph.base_commit.is_none());
    assert_eq!(root_graph.nodes.len(), 1);
    assert_eq!(root_graph.nodes[0].hash, root_sha);

    // 3. Same commit compare graph
    let same_graph = engine
        .get_compare_history_graph(Some(&main_tip), &main_tip, 120, 24)
        .expect("same commit graph");
    assert_eq!(same_graph.relation, AncestryRelation::SameCommit);
    assert!(same_graph.same_tree);
    assert_eq!(same_graph.total_base_only, 0);
    assert_eq!(same_graph.total_target_only, 0);

    // 4. Patch correspondence: matches cherry-picked feat.rs commit, rejects binary false match & .env excluded commit!
    let matches = engine
        .compute_compare_patch_matches(&main_tip, &feat_tip, &[], &[], &exclude_fn)
        .expect("patch matches");
    assert_eq!(matches.groups.len(), 1);
    assert_eq!(matches.groups[0].base_commits, vec![main_pick]);
    assert_eq!(matches.groups[0].target_commits, vec![feat_pick]);
    assert!(!matches.groups[0].is_ambiguous);
    assert!(matches.unavailable.iter().any(
        |u| u.commit_hash == feat_env && u.reason == PatchUnavailableReason::ExcludedFilesOnly
    ));
    assert!(
        matches
            .unavailable
            .iter()
            .any(|u| u.commit_hash == feat_bin
                && u.reason == PatchUnavailableReason::BinaryOrModeOnly)
    );
    assert!(
        matches
            .unavailable
            .iter()
            .any(|u| u.commit_hash == main_bin
                && u.reason == PatchUnavailableReason::BinaryOrModeOnly)
    );
}
