use std::path::Path;
use std::sync::Arc;

use prebase_core::architecture::{compare_architecture_with_scope, DeltaStatus};
use prebase_core::model::RelationshipScope;
use prebase_core::scanner::RepositoryScanner;
use prebase_git::{ComparisonFileStatus, ComparisonMode, GitEngine};
use prebase_server::architecture::ArchitectureComparison;
use prebase_server::revision::analyze_committed_revision;

pub struct EvolutionCliArgs {
    pub base: Option<String>,
    pub target: Option<String>,
    pub commit: Option<String>,
    pub parent: Option<usize>,
    pub mode: String,
    pub scope: RelationshipScope,
    pub json: bool,
}

pub fn run_evolution(
    canonical_root: &Path,
    args: EvolutionCliArgs,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let git = Arc::new(GitEngine::new(canonical_root.to_path_buf()));
    if !git.is_git_repository() {
        return Err("Repository does not contain Git history.".into());
    }

    let repo_id = canonical_root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "repository".to_string());

    let (base_hash, target_hash, files, semantics, selected_parent) =
        if let Some(ref commit_rev) = args.commit {
            if args.base.is_some() || args.target.is_some() {
                return Err("Cannot combine --commit with --base/--target.".into());
            }
            let resolved = git
                .resolve_revision(commit_rev.trim())
                .map_err(|e| format!("Invalid commit '{commit_rev}': {e}"))?;
            let cmp = git
                .get_commit_comparison(
                    &resolved.commit_id,
                    args.parent,
                    &RepositoryScanner::is_excluded_relative_path,
                )
                .map_err(|e| format!("Commit comparison failed: {e}"))?;
            (
                cmp.selected_parent_hash,
                cmp.commit_hash,
                cmp.files,
                "parent_to_commit".to_string(),
                cmp.selected_parent_index,
            )
        } else {
            let (Some(ref base_rev), Some(ref target_rev)) = (args.base, args.target) else {
                return Err("Specify either --base <REV> --target <REV> or --commit <REV>.".into());
            };
            let base_res = git
                .resolve_revision(base_rev.trim())
                .map_err(|e| format!("Invalid base revision '{base_rev}': {e}"))?;
            let target_res = git
                .resolve_revision(target_rev.trim())
                .map_err(|e| format!("Invalid target revision '{target_rev}': {e}"))?;
            let mode = match args.mode.as_str() {
                "tip" => ComparisonMode::TipToTip,
                "base_divergence" => ComparisonMode::BaseSinceDivergence,
                "target_divergence" => ComparisonMode::CompareSinceDivergence,
                other => {
                    return Err(format!(
                "Invalid --mode '{other}' (expected tip, base_divergence, or target_divergence)."
            )
                    .into())
                }
            };
            let cmp = git
                .compare_commits(
                    &base_res.commit_id,
                    &target_res.commit_id,
                    mode,
                    None,
                    &RepositoryScanner::is_excluded_relative_path,
                )
                .map_err(|e| format!("Comparison failed: {e}"))?;
            (
                Some(cmp.effective_base_commit),
                cmp.effective_target_commit,
                cmp.files,
                args.mode.clone(),
                None,
            )
        };

    let target_res = git.resolve_revision(&target_hash)?;
    let target_analysis = analyze_committed_revision(
        &git,
        &repo_id,
        &target_res.commit_id,
        &target_res.tree_id,
        &|| false,
    )?;

    let base_analysis = if let Some(ref b) = base_hash {
        let base_res = git.resolve_revision(b)?;
        Some(analyze_committed_revision(
            &git,
            &repo_id,
            &base_res.commit_id,
            &base_res.tree_id,
            &|| false,
        )?)
    } else {
        None
    };

    let renames: Vec<(String, String)> = files
        .into_iter()
        .filter(|f| f.status == ComparisonFileStatus::Renamed)
        .filter_map(|f| Some((f.old_path?, f.path)))
        .collect();

    let started = std::time::Instant::now();
    let delta = compare_architecture_with_scope(
        base_analysis.as_ref().map(|a| a.snapshot.as_ref()),
        &target_analysis.snapshot,
        &renames,
        args.scope,
    );
    let result = ArchitectureComparison {
        repository_id: repo_id,
        effective_base_commit: base_hash,
        effective_target_commit: target_hash,
        semantics,
        selected_parent,
        delta,
        computation_ms: started.elapsed().as_millis().min(u64::MAX as u128) as u64,
    };

    if args.json {
        println!("{}", serde_json::to_string_pretty(&result)?);
        return Ok(());
    }

    println!(
        "Architectural Evolution (scope={:?}, semantics={})",
        result.delta.scope, result.semantics
    );
    println!(
        "  Base:   {}",
        result
            .effective_base_commit
            .as_deref()
            .unwrap_or("<empty root>")
    );
    println!("  Target: {}", result.effective_target_commit);
    let c = &result.delta.relationship_counts;
    println!(
        "  Relationships: +{} added, -{} removed, ~{} changed, ={} unchanged ({} uncertain)",
        c.added, c.removed, c.changed, c.unchanged, c.uncertain
    );
    if !result.delta.layer_counts.is_empty() {
        for (layer, lc) in &result.delta.layer_counts {
            println!(
                "    [{layer}] +{} / -{} / ~{} / ={} ({} uncertain)",
                lc.added, lc.removed, lc.changed, lc.unchanged, lc.uncertain
            );
        }
    }
    let changed_rels: Vec<_> = result
        .delta
        .relationships
        .iter()
        .filter(|r| r.status != DeltaStatus::Unchanged)
        .take(25)
        .collect();
    if !changed_rels.is_empty() {
        println!("  Changed relationship sample (up to 25):");
        for r in changed_rels {
            let src = result.delta.files[r.source]
                .target_path
                .as_deref()
                .or(result.delta.files[r.source].base_path.as_deref())
                .unwrap_or("?");
            let tgt = result.delta.files[r.target]
                .target_path
                .as_deref()
                .or(result.delta.files[r.target].base_path.as_deref())
                .unwrap_or("?");
            println!("    • [{:?}] {:?}: {} -> {}", r.layer, r.status, src, tgt);
        }
    }
    for lim in &result.delta.limitations {
        println!("  Note: {lim}");
    }
    Ok(())
}
