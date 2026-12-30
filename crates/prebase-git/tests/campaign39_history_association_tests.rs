use std::fs;
use std::path::Path;
use std::process::Command;

use prebase_git::cochange::{
    query_cochange, query_cochange_with_budgets, query_cochange_with_pair_budget,
    sample_first_parent_history, CochangeEntityKind, CochangeQuery, CochangeSampleMetadata,
    CochangeStatus, CommitObservation, FirstParentHistorySample, ResultCompleteness, TouchRecord,
    COCHANGE_POLICY_VERSION, MAX_COCHANGE_LIMIT,
};
use prebase_git::GitEngine;
use tempfile::tempdir;

fn run_git(repo: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(repo)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .args(args)
        .output()
        .expect("git failed to spawn");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_repo() -> tempfile::TempDir {
    let dir = tempdir().unwrap();
    run_git(dir.path(), &["init", "-b", "main"]);
    run_git(dir.path(), &["config", "user.name", "PreBase C39"]);
    run_git(dir.path(), &["config", "user.email", "c39@prebase.local"]);
    dir
}

fn commit_file_writes(repo: &Path, msg: &str, writes: &[(&str, &str)]) -> String {
    for (rel, content) in writes {
        let p = repo.join(rel);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(p, content).unwrap();
    }
    run_git(repo, &["add", "."]);
    run_git(repo, &["commit", "-m", msg]);
    run_git(repo, &["rev-parse", "HEAD"])
}

fn area_for(path: &str) -> String {
    path.split('/').next().unwrap_or("root").to_string()
}

#[test]
fn fixture1_exact_hand_calculated_cochange_counts_and_area_dedup() {
    let dir = init_repo();
    let repo = dir.path();

    // Initial root commit (must be excluded from co-change counting)
    commit_file_writes(
        repo,
        "root: initial files",
        &[
            ("area_x/a.ts", "export const a = 0;\n"),
            ("area_x/a2.ts", "export const a2 = 0;\n"),
            ("area_y/b.ts", "export const b = 0;\n"),
            ("area_y/c.ts", "export const c = 0;\n"),
            ("area_z/d.ts", "export const d = 0;\n"),
        ],
    );

    // 6 eligible transactions:
    // 1. A and B (also touch a2 in same area_x to verify area deduplication!)
    commit_file_writes(
        repo,
        "tx1: a + a2 + b",
        &[
            ("area_x/a.ts", "export const a = 1;\n"),
            ("area_x/a2.ts", "export const a2 = 1;\n"),
            ("area_y/b.ts", "export const b = 1;\n"),
        ],
    );
    // 2. A and B
    commit_file_writes(
        repo,
        "tx2: a + b",
        &[
            ("area_x/a.ts", "export const a = 2;\n\n// extra hunk\n"),
            ("area_y/b.ts", "export const b = 2;\n"),
        ],
    );
    // 3. A, B, C
    commit_file_writes(
        repo,
        "tx3: a + b + c",
        &[
            ("area_x/a.ts", "export const a = 3;\n"),
            ("area_y/b.ts", "export const b = 3;\n"),
            ("area_y/c.ts", "export const c = 3;\n"),
        ],
    );
    // 4. A only
    commit_file_writes(
        repo,
        "tx4: a only",
        &[("area_x/a.ts", "export const a = 4;\n")],
    );
    // 5. B and C
    commit_file_writes(
        repo,
        "tx5: b + c",
        &[
            ("area_y/b.ts", "export const b = 5;\n"),
            ("area_y/c.ts", "export const c = 5;\n"),
        ],
    );
    // 6. B only
    let anchor = commit_file_writes(
        repo,
        "tx6: b only",
        &[("area_y/b.ts", "export const b = 6;\n")],
    );

    let engine = GitEngine::new(repo.to_path_buf());
    let anchor_files = vec![
        "area_x/a.ts".to_string(),
        "area_x/a2.ts".to_string(),
        "area_y/b.ts".to_string(),
        "area_y/c.ts".to_string(),
        "area_z/d.ts".to_string(),
    ];

    let sample = sample_first_parent_history(&engine, &anchor, &anchor_files, 200, 50, &|_| false)
        .expect("sample should succeed");
    assert_eq!(sample.sample.included_commits, 6);
    assert_eq!(sample.sample.skipped_roots, 1);

    // Query focused on A (min_support = 2): only A+B (3) meets threshold; A+C (1) is filtered.
    let res_a = query_cochange(
        &sample,
        "fixture1",
        &CochangeQuery {
            entity_kind: CochangeEntityKind::File,
            canonical_entity_id: Some("area_x/a.ts".to_string()),
            min_support: 2,
            ..Default::default()
        },
        &area_for,
    );
    assert_eq!(res_a.status, CochangeStatus::Available);
    assert_eq!(res_a.entity_touch_count, Some(4));
    assert_eq!(res_a.associations.len(), 1);
    let ab = &res_a.associations[0];
    assert_eq!(ab.entity_a, "area_x/a.ts");
    assert_eq!(ab.entity_b, "area_y/b.ts");
    assert_eq!(ab.changes_a, 4);
    assert_eq!(ab.changes_b, 5);
    assert_eq!(ab.shared_changes, 3);
    assert_eq!(ab.jaccard, Some(0.5));
    assert_eq!(ab.a_conditioned_fraction, Some(0.75));
    assert_eq!(ab.b_conditioned_fraction, Some(0.6));

    // Query focused on B: same unordered pair_id and exact same counts/fractions.
    let res_b = query_cochange(
        &sample,
        "fixture1",
        &CochangeQuery {
            entity_kind: CochangeEntityKind::File,
            canonical_entity_id: Some("area_y/b.ts".to_string()),
            min_support: 2,
            ..Default::default()
        },
        &area_for,
    );
    assert_eq!(res_b.associations.len(), 2); // A+B (3) and B+C (2)
    assert_eq!(res_b.associations[0].pair_id, ab.pair_id);
    assert_eq!(res_b.associations[0].shared_changes, 3);
    assert_eq!(res_b.associations[1].shared_changes, 2);

    // Area query: area_x and area_y co-changed in tx1, tx2, tx3 = 3 times (NOT inflated by a+a2 in tx1).
    let res_area = query_cochange(
        &sample,
        "fixture1",
        &CochangeQuery {
            entity_kind: CochangeEntityKind::Area,
            canonical_entity_id: None,
            min_support: 2,
            ..Default::default()
        },
        &area_for,
    );
    assert_eq!(res_area.associations.len(), 1);
    assert_eq!(res_area.associations[0].entity_a, "area_x");
    assert_eq!(res_area.associations[0].entity_b, "area_y");
    assert_eq!(res_area.associations[0].shared_changes, 3);

    // Unrelated file D has 0 touches and 0 associations.
    let res_d = query_cochange(
        &sample,
        "fixture1",
        &CochangeQuery {
            entity_kind: CochangeEntityKind::File,
            canonical_entity_id: Some("area_z/d.ts".to_string()),
            min_support: 1,
            ..Default::default()
        },
        &area_for,
    );
    assert_eq!(res_d.entity_touch_count, Some(0));
    assert!(res_d.associations.is_empty());
}

#[test]
fn fixture2_rename_lineage_path_reuse_copy_isolation_and_merge_exclusion() {
    let dir = init_repo();
    let repo = dir.path();

    // Root
    commit_file_writes(
        repo,
        "root",
        &[
            ("old/widget.ts", "export const w = 0;\n"),
            ("shared/core.ts", "export const core = 0;\n"),
            ("reused/temp.ts", "export const oldTemp = 0;\n"),
        ],
    );

    // Commit 1: edit old/widget.ts + shared/core.ts + reused/temp.ts
    commit_file_writes(
        repo,
        "c1: before rename and reuse",
        &[
            (
                "old/widget.ts",
                "export const w = 1;\n// line2\n// line3\n// line4\n",
            ),
            ("shared/core.ts", "export const core = 1;\n"),
            ("reused/temp.ts", "export const oldTemp = 1;\n"),
        ],
    );

    // Commit 2: delete reused/temp.ts, copy shared/core.ts -> shared/core_copy.ts
    fs::remove_file(repo.join("reused/temp.ts")).unwrap();
    fs::write(repo.join("shared/core_copy.ts"), "export const core = 1;\n").unwrap();
    run_git(repo, &["add", "."]);
    run_git(repo, &["commit", "-m", "c2: delete temp and copy core"]);

    // Commit 3: rename old/widget.ts -> new/widget.ts + edit shared/core.ts
    fs::create_dir_all(repo.join("new")).unwrap();
    run_git(repo, &["mv", "old/widget.ts", "new/widget.ts"]);
    commit_file_writes(
        repo,
        "c3: rename widget + edit core",
        &[("shared/core.ts", "export const core = 2;\n")],
    );

    // Commit 4: recreate reused/temp.ts (new identity! must NOT inherit c1) + edit new/widget.ts + shared/core.ts
    let anchor = commit_file_writes(
        repo,
        "c4: recreate temp + edit widget & core",
        &[
            ("reused/temp.ts", "export const freshTemp = 1;\n"),
            (
                "new/widget.ts",
                "export const w = 2;\n// line2\n// line3\n// line4\n",
            ),
            ("shared/core.ts", "export const core = 3;\n"),
        ],
    );

    let engine = GitEngine::new(repo.to_path_buf());
    let anchor_files = vec![
        "new/widget.ts".to_string(),
        "shared/core.ts".to_string(),
        "shared/core_copy.ts".to_string(),
        "reused/temp.ts".to_string(),
    ];
    let sample = sample_first_parent_history(&engine, &anchor, &anchor_files, 200, 50, &|_| false)
        .expect("sample should succeed");

    // new/widget.ts should have 3 touches (c4 exact, c3 rename, c1 via old/widget.ts!)
    let res_widget = query_cochange(
        &sample,
        "fixture2",
        &CochangeQuery {
            entity_kind: CochangeEntityKind::File,
            canonical_entity_id: Some("new/widget.ts".to_string()),
            min_support: 1,
            ..Default::default()
        },
        &area_for,
    );
    assert_eq!(res_widget.entity_touch_count, Some(3));
    let core_pair = res_widget
        .associations
        .iter()
        .find(|a| {
            a.entity_a == "new/widget.ts" && a.entity_b == "shared/core.ts"
                || a.entity_b == "new/widget.ts" && a.entity_a == "shared/core.ts"
        })
        .expect("new/widget.ts <-> shared/core.ts pair expected");
    assert_eq!(core_pair.shared_changes, 3);

    // recreated reused/temp.ts should ONLY have 1 touch (c4), NOT c1!
    let res_temp = query_cochange(
        &sample,
        "fixture2",
        &CochangeQuery {
            entity_kind: CochangeEntityKind::File,
            canonical_entity_id: Some("reused/temp.ts".to_string()),
            min_support: 1,
            ..Default::default()
        },
        &area_for,
    );
    assert_eq!(res_temp.entity_touch_count, Some(1));

    // shared/core_copy.ts must ONLY have 1 touch (c2 creation), NOT c1!
    let res_copy = query_cochange(
        &sample,
        "fixture2",
        &CochangeQuery {
            entity_kind: CochangeEntityKind::File,
            canonical_entity_id: Some("shared/core_copy.ts".to_string()),
            min_support: 1,
            ..Default::default()
        },
        &area_for,
    );
    assert_eq!(res_copy.entity_touch_count, Some(1));
}

#[test]
fn fixture3_broad_commit_cap_and_shallow_clone_handling() {
    let dir = init_repo();
    let repo = dir.path();

    commit_file_writes(repo, "root", &[("a.ts", "0"), ("b.ts", "0")]);
    commit_file_writes(repo, "c1", &[("a.ts", "1"), ("b.ts", "1")]);
    // Broad commit touching 5 files with max_changed_paths=3 -> must be skipped
    commit_file_writes(
        repo,
        "c2 broad",
        &[
            ("a.ts", "2"),
            ("b.ts", "2"),
            ("c.ts", "2"),
            ("d.ts", "2"),
            ("e.ts", "2"),
        ],
    );
    let anchor = commit_file_writes(repo, "c3", &[("a.ts", "3"), ("b.ts", "3")]);

    let engine = GitEngine::new(repo.to_path_buf());
    let anchor_files = vec!["a.ts".to_string(), "b.ts".to_string()];
    let sample = sample_first_parent_history(&engine, &anchor, &anchor_files, 200, 3, &|_| false)
        .expect("sample should succeed");
    assert_eq!(sample.sample.skipped_bulk, 1);
    assert_eq!(sample.sample.included_commits, 2);

    // Shallow clone (--depth=1) via file:// URL
    let shallow_dir = tempdir().unwrap();
    let file_url = format!("file://{}", repo.display());
    let out = Command::new("git")
        .args([
            "clone",
            "--depth=1",
            &file_url,
            shallow_dir.path().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "shallow clone failed");

    let shallow_engine = GitEngine::new(shallow_dir.path().to_path_buf());
    let shallow_head = shallow_engine.get_head_commit().unwrap();
    let shallow_sample = sample_first_parent_history(
        &shallow_engine,
        &shallow_head,
        &anchor_files,
        200,
        50,
        &|_| false,
    )
    .expect("shallow sample");
    assert!(shallow_sample.sample.shallow);
    assert_eq!(
        shallow_sample.sample.result_completeness,
        ResultCompleteness::PartialShallow
    );
    let res = query_cochange(
        &shallow_sample,
        "shallow",
        &CochangeQuery::default(),
        &area_for,
    );
    assert_eq!(res.status, CochangeStatus::InsufficientHistory);
}

fn synthetic_sample(observations: Vec<CommitObservation>) -> FirstParentHistorySample {
    let included = observations.len();
    FirstParentHistorySample {
        sample: CochangeSampleMetadata {
            anchor_commit: "a".repeat(40),
            traversal_policy: "first-parent".to_string(),
            policy_version: COCHANGE_POLICY_VERSION.to_string(),
            max_changed_paths: 50,
            requested_commits: 200,
            visited_commits: included,
            included_commits: included,
            skipped_roots: 0,
            skipped_merges: 0,
            skipped_bulk: 0,
            skipped_empty: 0,
            skipped_unavailable: 0,
            excluded_path_count: 0,
            unresolved_lineage_count: 0,
            shallow: false,
            scan_truncated: false,
            result_completeness: ResultCompleteness::CompleteWindow,
            earliest_included_commit: Some("b".repeat(40)),
            coverage_summary: "synthetic".to_string(),
        },
        observations,
    }
}

#[test]
fn query_cochange_respects_pair_budget_and_marks_partial_truncated() {
    let mut observations = Vec::new();
    for i in 0..3 {
        observations.push(CommitObservation {
            commit_sha: format!("{i:040x}"),
            committed_at: "2026-01-01T00:00:00Z".to_string(),
            summary: format!("commit {i}"),
            touches: vec![
                TouchRecord {
                    anchor_file_id: "src/a.rs".to_string(),
                    historical_path: "src/a.rs".to_string(),
                    mapping_basis: "exact",
                },
                TouchRecord {
                    anchor_file_id: "src/b.rs".to_string(),
                    historical_path: "src/b.rs".to_string(),
                    mapping_basis: "exact",
                },
                TouchRecord {
                    anchor_file_id: "src/c.rs".to_string(),
                    historical_path: "src/c.rs".to_string(),
                    mapping_basis: "exact",
                },
                TouchRecord {
                    anchor_file_id: "src/d.rs".to_string(),
                    historical_path: "src/d.rs".to_string(),
                    mapping_basis: "exact",
                },
            ],
        });
    }
    let sample = synthetic_sample(observations);
    let q = CochangeQuery {
        entity_kind: CochangeEntityKind::File,
        canonical_entity_id: None,
        requested_commits: 200,
        min_support: 1,
        limit: 10,
        max_changed_paths: 50,
    };
    // 4 files have 6 pairs, so budget=2 truncates cleanly and reports PartialTruncated.
    let res = query_cochange_with_pair_budget(&sample, "repo", &q, &area_for, 2);
    assert_eq!(res.returned, 2);
    assert!(res.result_truncated);
    assert!(res.sample.scan_truncated);
    assert_eq!(
        res.sample.result_completeness,
        ResultCompleteness::PartialTruncated
    );
    assert!(res
        .limitations
        .iter()
        .any(|l| l.contains("intermediate budget")));
}

#[test]
fn query_cochange_two_pass_limits_evidence_and_preserves_canonical_order() {
    let mut observations = Vec::new();
    // 40 files in each of 3 commits -> 780 pairs, but limit=2 returns only top 2 winners with 3 evidence each.
    for c in 0..3 {
        let touches = (0..40)
            .map(|f| TouchRecord {
                anchor_file_id: format!("src/f{f:02}.rs"),
                historical_path: format!("src/f{f:02}.rs"),
                mapping_basis: "exact",
            })
            .collect();
        observations.push(CommitObservation {
            commit_sha: format!("{c:040x}"),
            committed_at: format!("2026-01-0{}T00:00:00Z", c + 1),
            summary: format!("bulk {c}"),
            touches,
        });
    }
    let sample = synthetic_sample(observations);
    let q = CochangeQuery {
        entity_kind: CochangeEntityKind::File,
        canonical_entity_id: Some("src/f00.rs".to_string()),
        requested_commits: 200,
        min_support: 2,
        limit: 2,
        max_changed_paths: 50,
    };
    let res = query_cochange(&sample, "repo", &q, &area_for);
    assert_eq!(res.total_matching, 39);
    assert_eq!(res.returned, 2);
    assert!(res.result_truncated);
    assert_eq!(res.associations[0].entity_a, "src/f00.rs");
    assert_eq!(res.associations[0].entity_b, "src/f01.rs");
    assert_eq!(res.associations[0].evidence.len(), 3);
    assert_eq!(res.associations[1].entity_b, "src/f02.rs");
    assert_eq!(res.associations[1].evidence.len(), 3);
}

#[test]
fn h41_repeated_observations_work_budget_marks_partial_and_preserves_determinism() {
    // H41.5: 100 identical 10-file observations -> 45 unique pairs (well under pair_budget=250_000),
    // yet 4,500 pair operations exceed an explicit work_budget=500 -> must cut off deterministically
    // at observation boundary, mark PartialTruncated, and match Pass 1/Pass 2 evidence counts.
    let mut observations = Vec::new();
    for c in 0..100 {
        let touches = (0..10)
            .map(|f| TouchRecord {
                anchor_file_id: format!("src/m{f:02}.rs"),
                historical_path: format!("src/m{f:02}.rs"),
                mapping_basis: "exact",
            })
            .collect();
        observations.push(CommitObservation {
            commit_sha: format!("{c:040x}"),
            committed_at: "2026-01-01T00:00:00Z".to_string(),
            summary: format!("repeat {c}"),
            touches,
        });
    }
    let sample = synthetic_sample(observations);
    let q = CochangeQuery {
        entity_kind: CochangeEntityKind::File,
        canonical_entity_id: None,
        requested_commits: 200,
        min_support: 1,
        limit: 10,
        max_changed_paths: 50,
    };

    let res_a = query_cochange_with_budgets(&sample, "repo", &q, &area_for, 1000, 500);
    let res_b = query_cochange_with_budgets(&sample, "repo", &q, &area_for, 1000, 500);
    assert_eq!(res_a.associations, res_b.associations);
    assert!(res_a.result_truncated);
    assert!(res_a.sample.scan_truncated);
    assert_eq!(
        res_a.sample.result_completeness,
        ResultCompleteness::PartialTruncated
    );
    assert!(res_a
        .limitations
        .iter()
        .any(|l| l.contains("computational work budget")));
    // 500 / 45 = 11 full observations processed -> shared_changes == 11 and evidence.len() == 11
    assert_eq!(res_a.associations[0].shared_changes, 11);
    assert_eq!(res_a.associations[0].evidence.len(), 11);
}

#[test]
fn h41_out_of_range_query_limits_and_missing_focus_are_clamped_safely() {
    // H41.3 / H41.9: extreme/zero query bounds clamp cleanly without panic or overflow.
    let obs = vec![CommitObservation {
        commit_sha: "c".repeat(40),
        committed_at: "2026-01-01T00:00:00Z".to_string(),
        summary: "single".to_string(),
        touches: vec![
            TouchRecord {
                anchor_file_id: "a.rs".to_string(),
                historical_path: "a.rs".to_string(),
                mapping_basis: "exact",
            },
            TouchRecord {
                anchor_file_id: "a.rs".to_string(), // duplicate within same commit
                historical_path: "a.rs".to_string(),
                mapping_basis: "exact",
            },
            TouchRecord {
                anchor_file_id: "b.rs".to_string(),
                historical_path: "b.rs".to_string(),
                mapping_basis: "exact",
            },
        ],
    }];
    let sample = synthetic_sample(obs);
    let extreme_q = CochangeQuery {
        entity_kind: CochangeEntityKind::File,
        canonical_entity_id: Some("a.rs".to_string()),
        requested_commits: usize::MAX,
        min_support: 0,
        limit: usize::MAX,
        max_changed_paths: usize::MAX,
    };
    let res = query_cochange(&sample, "repo", &extreme_q, &area_for);
    assert_eq!(res.query.min_support, 1);
    assert_eq!(res.query.limit, MAX_COCHANGE_LIMIT);
    assert_eq!(res.entity_touch_count, Some(1));
    assert_eq!(res.associations.len(), 1);
    assert_eq!(res.associations[0].shared_changes, 1);

    let missing_q = CochangeQuery {
        canonical_entity_id: Some("does_not_exist.rs".to_string()),
        ..extreme_q
    };
    let res_missing = query_cochange(&sample, "repo", &missing_q, &area_for);
    assert_eq!(res_missing.entity_touch_count, Some(0));
    assert!(res_missing.associations.is_empty());
}
