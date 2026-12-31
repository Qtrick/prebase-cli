use std::path::Path;
use std::sync::Arc;

use prebase_core::scanner::RepositoryScanner;
use prebase_git::cochange::{
    query_cochange, sample_first_parent_history, CochangeEntityKind, CochangeQuery, CochangeStatus,
    HistoricalAssociationResponse, ResultCompleteness, DEFAULT_MAX_CHANGED_PATHS,
};
use prebase_git::GitEngine;
use prebase_server::revision::analyze_committed_revision;

pub struct CochangeCliArgs {
    pub file: Option<String>,
    pub area: Option<String>,
    pub overview: bool,
    pub rev: Option<String>,
    pub commits: usize,
    pub min_support: usize,
    pub limit: usize,
    pub json: bool,
}

pub fn run_cochange(
    canonical_root: &Path,
    args: CochangeCliArgs,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let git = Arc::new(GitEngine::new(canonical_root.to_path_buf()));
    if !git.is_git_repository() {
        return Err("Repository does not contain Git history.".into());
    }

    let (entity_kind, canonical_entity_id) = if let Some(ref area) = args.area {
        let trimmed = area.trim().replace('\\', "/");
        (CochangeEntityKind::Area, Some(trimmed))
    } else if args.overview {
        (CochangeEntityKind::Area, None)
    } else if let Some(ref file) = args.file {
        let clean = file.trim().replace('\\', "/");
        let trimmed = clean.trim_start_matches("./").to_string();
        (CochangeEntityKind::File, Some(trimmed))
    } else {
        return Err("Specify a <FILE>, --area <AREA>, or --overview.".into());
    };

    let resolved = if let Some(ref rev) = args.rev {
        let trimmed = rev.trim();
        if trimmed.is_empty() {
            return Err("Revision cannot be empty.".into());
        }
        git.resolve_revision(trimmed)
            .map_err(|e| format!("Invalid revision '{trimmed}': {e}"))?
    } else {
        let head = git
            .get_head_commit()
            .ok_or("No committed HEAD found in repository.")?;
        git.resolve_revision(&head)
            .map_err(|e| format!("Failed to resolve HEAD commit: {e}"))?
    };

    let repo_id = canonical_root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "repository".to_string());

    let analysis = analyze_committed_revision(
        &git,
        &repo_id,
        &resolved.commit_id,
        &resolved.tree_id,
        &|| false,
    )?;

    let anchor_files: Vec<String> = analysis
        .snapshot
        .nodes
        .iter()
        .map(|n| n.relative_path.clone())
        .collect();

    if entity_kind == CochangeEntityKind::File {
        if let Some(ref eid) = canonical_entity_id {
            if !anchor_files.iter().any(|f| f == eid) {
                return Err(format!(
                    "File '{eid}' does not exist in pinned commit {}.",
                    resolved.commit_id
                )
                .into());
            }
        }
    }

    let sample = sample_first_parent_history(
        &git,
        &resolved.commit_id,
        &anchor_files,
        args.commits,
        DEFAULT_MAX_CHANGED_PATHS,
        &RepositoryScanner::is_excluded_relative_path,
    )?;

    let cq = CochangeQuery {
        entity_kind,
        canonical_entity_id,
        requested_commits: args.commits,
        min_support: args.min_support,
        limit: args.limit,
        max_changed_paths: DEFAULT_MAX_CHANGED_PATHS,
    };

    let response = query_cochange(&sample, &repo_id, &cq, &prebase_core::get_area_id_for_path);

    if args.json {
        println!("{}", serde_json::to_string_pretty(&response)?);
        return Ok(());
    }

    print!("{}", format_cochange_human(&response));
    Ok(())
}

pub fn format_cochange_human(response: &HistoricalAssociationResponse) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "Co-change Observations ({:?}): {}\n",
        response.query.entity_kind,
        response
            .query
            .canonical_entity_id
            .as_deref()
            .unwrap_or("Repository Areas Overview")
    ));
    out.push_str(&format!("  Anchor: {}\n", response.sample.anchor_commit));
    out.push_str(&format!("  Sample: {}\n", response.sample.coverage_summary));
    if let Some(touches) = response.entity_touch_count {
        out.push_str(&format!("  Entity touches in sample: {touches}\n"));
    }

    let partial_label = match response.sample.result_completeness {
        ResultCompleteness::CompleteWindow => None,
        ResultCompleteness::PartialTruncated => {
            Some("partial_truncated (hit commit/pair/work budget)")
        }
        ResultCompleteness::PartialShallow => Some("partial_shallow (shallow clone history)"),
        ResultCompleteness::PartialUnresolvedLineage => {
            Some("partial_unresolved_lineage (unresolved file renames/lineage)")
        }
        ResultCompleteness::Unavailable => Some("unavailable (Git history unavailable)"),
    };
    if let Some(label) = partial_label {
        out.push_str(&format!("  Completeness: Partial [{label}]\n"));
    }
    for limit_msg in &response.limitations {
        out.push_str(&format!("  Limitation: {limit_msg}\n"));
    }

    if response.status == CochangeStatus::InsufficientHistory {
        out.push_str(
            "  Note: Insufficient local history to establish repeated co-change patterns.\n",
        );
    }

    if response.associations.is_empty() {
        if partial_label.is_some() {
            out.push_str(&format!(
                "  No co-change associations met min_support={} in the analyzed portion (incomplete sample; additional history or narrower scope may be needed).\n",
                response.query.min_support
            ));
        } else {
            out.push_str(&format!(
                "  No co-change associations met min_support={} in this sampled window.\n",
                response.query.min_support
            ));
        }
    } else {
        let qualifier = if partial_label.is_some() {
            " [partial result]"
        } else if response.result_truncated {
            " [display capped by --limit]"
        } else {
            ""
        };
        out.push_str(&format!(
            "  Associations ({} shown of {} matching, min_support={}{}):\n",
            response.returned, response.total_matching, response.query.min_support, qualifier
        ));
        for assoc in &response.associations {
            let j_str = assoc
                .jaccard
                .map(|j| format!("{:.2}", j))
                .unwrap_or_else(|| "-".to_string());
            out.push_str(&format!(
                "    • {} <-> {}: {} shared changes (A={}, B={}, Jaccard={})\n",
                assoc.entity_a,
                assoc.entity_b,
                assoc.shared_changes,
                assoc.changes_a,
                assoc.changes_b,
                j_str
            ));
        }
    }
    out.push_str("  Caveat: Historical co-change is correlation only, not a static dependency.\n");
    out
}

#[cfg(test)]
mod tests {
    use super::format_cochange_human;
    use prebase_git::cochange::{
        CochangeAssociation, CochangeEntityKind, CochangeQueryInfo, CochangeSampleMetadata,
        CochangeStatus, HistoricalAssociationResponse, ResultCompleteness,
    };

    fn base_response(
        completeness: ResultCompleteness,
        assocs: Vec<CochangeAssociation>,
    ) -> HistoricalAssociationResponse {
        let returned = assocs.len();
        HistoricalAssociationResponse {
            schema_version: "1.0.0".to_string(),
            repository_id: "repo".to_string(),
            query: CochangeQueryInfo {
                entity_kind: CochangeEntityKind::File,
                canonical_entity_id: Some("src/a.ts".to_string()),
                requested_commits: 200,
                min_support: 2,
                limit: 25,
            },
            sample: CochangeSampleMetadata {
                anchor_commit: "abc1234".to_string(),
                traversal_policy: "first_parent".to_string(),
                policy_version: "v1".to_string(),
                max_changed_paths: 50,
                requested_commits: 200,
                visited_commits: 50,
                included_commits: 40,
                skipped_roots: 1,
                skipped_merges: 2,
                skipped_bulk: 0,
                skipped_empty: 0,
                skipped_unavailable: 0,
                excluded_path_count: 0,
                unresolved_lineage_count: 0,
                shallow: completeness == ResultCompleteness::PartialShallow,
                scan_truncated: completeness == ResultCompleteness::PartialTruncated,
                result_completeness: completeness,
                earliest_included_commit: Some("def5678".to_string()),
                coverage_summary: "40 usable of 50 visited commits".to_string(),
            },
            entity_touch_count: Some(4),
            status: CochangeStatus::Available,
            associations: assocs,
            total_matching: returned,
            returned,
            result_truncated: false,
            limitations: vec![],
        }
    }

    #[test]
    fn partial_empty_is_not_reported_as_complete_negative() {
        let mut resp = base_response(ResultCompleteness::PartialTruncated, vec![]);
        resp.limitations
            .push("Work budget truncated aggregation after 12 of 40 usable commits.".to_string());
        let text = format_cochange_human(&resp);
        assert!(text.contains("Completeness: Partial [partial_truncated"));
        assert!(text.contains("Work budget truncated aggregation"));
        assert!(text.contains("in the analyzed portion (incomplete sample"));
    }

    #[test]
    fn complete_empty_distinguishes_full_sampled_window() {
        let resp = base_response(ResultCompleteness::CompleteWindow, vec![]);
        let text = format_cochange_human(&resp);
        assert!(!text.contains("Completeness: Partial"));
        assert!(text.contains("in this sampled window."));
    }

    #[test]
    fn complete_display_limit_truncation_does_not_claim_partial_work_cap() {
        let mut resp = base_response(
            ResultCompleteness::CompleteWindow,
            vec![CochangeAssociation {
                pair_id: "p1".to_string(),
                entity_a: "src/a.ts".to_string(),
                entity_b: "src/b.ts".to_string(),
                changes_a: 3,
                changes_b: 3,
                shared_changes: 3,
                jaccard: Some(1.0),
                a_conditioned_fraction: Some(1.0),
                b_conditioned_fraction: Some(1.0),
                evidence_count: 1,
                evidence_truncated: false,
                evidence: vec![],
            }],
        );
        resp.total_matching = 10;
        resp.result_truncated = true;
        let text = format_cochange_human(&resp);
        assert!(!text.contains("Completeness: Partial"));
        assert!(text.contains("[display capped by --limit]"));
    }
}
