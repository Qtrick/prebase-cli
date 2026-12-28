use std::path::Path;
use std::sync::Arc;

use prebase_core::scanner::RepositoryScanner;
use prebase_git::cochange::{
    query_cochange, sample_first_parent_history, CochangeEntityKind, CochangeQuery, CochangeStatus,
    DEFAULT_MAX_CHANGED_PATHS,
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

    println!(
        "Co-change Observations ({:?}): {}",
        response.query.entity_kind,
        response
            .query
            .canonical_entity_id
            .as_deref()
            .unwrap_or("Repository Areas Overview")
    );
    println!("  Anchor: {}", response.sample.anchor_commit);
    println!("  Sample: {}", response.sample.coverage_summary);
    if let Some(touches) = response.entity_touch_count {
        println!("  Entity touches in sample: {touches}");
    }
    if response.status == CochangeStatus::InsufficientHistory {
        println!("  Note: Insufficient local history to establish repeated co-change patterns.");
    }
    if response.associations.is_empty() {
        println!(
            "  No co-change associations met min_support={}.",
            response.query.min_support
        );
    } else {
        println!(
            "  Associations ({} shown of {} matching, min_support={}):",
            response.returned, response.total_matching, response.query.min_support
        );
        for assoc in &response.associations {
            let j_str = assoc
                .jaccard
                .map(|j| format!("{:.2}", j))
                .unwrap_or_else(|| "-".to_string());
            println!(
                "    • {} <-> {}: {} shared changes (A={}, B={}, Jaccard={})",
                assoc.entity_a,
                assoc.entity_b,
                assoc.shared_changes,
                assoc.changes_a,
                assoc.changes_b,
                j_str
            );
        }
    }
    println!("  Caveat: Historical co-change is correlation only, not a static dependency.");
    Ok(())
}
