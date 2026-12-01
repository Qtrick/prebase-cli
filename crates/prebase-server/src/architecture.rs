//! Lazy, authenticated structural comparison over immutable Git object analyses.
use std::sync::Arc;

use axum::{
    extract::{Query, State},
    http::StatusCode,
    Json,
};
use prebase_core::{
    architecture::{compare_architecture, ArchitectureDelta},
    scanner::RepositoryScanner,
};
use prebase_git::{is_valid_commit_hash, ComparisonFileStatus, ComparisonMode};
use serde::{Deserialize, Serialize};

use crate::state::AppState;

#[derive(Deserialize)]
pub struct ArchitectureQuery {
    pub base: Option<String>,
    pub target: Option<String>,
    pub mode: Option<String>,
    pub merge_base: Option<String>,
    pub commit: Option<String>,
    pub parent: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchitectureComparison {
    pub repository_id: String,
    pub effective_base_commit: Option<String>,
    pub effective_target_commit: String,
    pub semantics: String,
    pub selected_parent: Option<usize>,
    pub delta: ArchitectureDelta,
    pub computation_ms: u64,
}

pub async fn handle_architecture_compare(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ArchitectureQuery>,
) -> Result<Json<ArchitectureComparison>, (StatusCode, String)> {
    let bad = || {
        (
            StatusCode::BAD_REQUEST,
            "Use pinned full commit IDs and a valid comparison mode or commit parent.".into(),
        )
    };
    let (base, target, files, semantics, parent) = if let Some(commit) = query.commit {
        if !is_valid_commit_hash(&commit)
            || query.base.is_some()
            || query.target.is_some()
            || query.mode.is_some()
            || query.merge_base.is_some()
        {
            return Err(bad());
        }
        let git = state.git_engine.clone();
        let cmp = tokio::task::spawn_blocking(move || {
            git.get_commit_comparison(
                &commit,
                query.parent,
                &RepositoryScanner::is_excluded_relative_path,
            )
        })
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Comparison worker failed".into(),
            )
        })?
        .map_err(|_| bad())?;
        (
            cmp.selected_parent_hash,
            cmp.commit_hash,
            cmp.files,
            "parent_to_commit".to_string(),
            cmp.selected_parent_index,
        )
    } else {
        let (Some(base), Some(target)) = (query.base, query.target) else {
            return Err(bad());
        };
        if !is_valid_commit_hash(&base)
            || !is_valid_commit_hash(&target)
            || query
                .merge_base
                .as_ref()
                .is_some_and(|s| !is_valid_commit_hash(s))
            || query.parent.is_some()
        {
            return Err(bad());
        }
        let mode = match query.mode.as_deref() {
            None | Some("tip") => ComparisonMode::TipToTip,
            Some("base_divergence") => ComparisonMode::BaseSinceDivergence,
            Some("target_divergence") => ComparisonMode::CompareSinceDivergence,
            _ => return Err(bad()),
        };
        let semantics = query.mode.unwrap_or_else(|| "tip".into());
        let git = state.git_engine.clone();
        let cmp = tokio::task::spawn_blocking(move || {
            git.compare_commits(
                &base,
                &target,
                mode,
                query.merge_base.as_deref(),
                &RepositoryScanner::is_excluded_relative_path,
            )
        })
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Comparison worker failed".into(),
            )
        })?
        .map_err(|_| bad())?;
        (
            Some(cmp.effective_base_commit),
            cmp.effective_target_commit,
            cmp.files,
            semantics,
            None,
        )
    };
    let cache_key = format!(
        "architecture-v1:{}:{target}:{semantics}:{parent:?}",
        base.as_deref().unwrap_or("empty")
    );
    if let Some(cached) = state.architecture_cache.lock().unwrap().get(&cache_key) {
        return Ok(Json((*cached).clone()));
    }
    let target_analysis = state.get_or_analyze_revision(&target).await?;
    let base_analysis = match &base {
        Some(id) => Some(state.get_or_analyze_revision(id).await?),
        None => None,
    };
    // Bound retained detail memory as well as concurrent computation. This is an
    // explicit unavailable result, never a truncated delta with false totals.
    for analysis in base_analysis
        .iter()
        .chain(std::iter::once(&target_analysis))
    {
        if analysis.snapshot.nodes.len() > 50_000 || analysis.snapshot.edges.len() > 100_000 {
            return Err((StatusCode::UNPROCESSABLE_ENTITY,"Structural comparison exceeds the local detail limit. Inspect the individual revisions instead.".into()));
        }
    }
    let renames: Vec<_> = files
        .into_iter()
        .filter(|f| f.status == ComparisonFileStatus::Renamed)
        .filter_map(|f| Some((f.old_path?, f.path)))
        .collect();
    // Reuse the analysis concurrency bound; never hold a mutex while computing.
    let permit = state
        .revision_semaphore
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "Comparison unavailable".into(),
            )
        })?;
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let started = std::time::Instant::now();
        let delta = compare_architecture(
            base_analysis.as_ref().map(|s| s.snapshot.as_ref()),
            &target_analysis.snapshot,
            &renames,
        );
        ArchitectureComparison {
            repository_id: target_analysis.snapshot.repository_id.clone(),
            effective_base_commit: base,
            effective_target_commit: target,
            semantics,
            selected_parent: parent,
            delta,
            computation_ms: started.elapsed().as_millis().min(u64::MAX as u128) as u64,
        }
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Comparison worker failed".into(),
        )
    })?;
    state
        .architecture_cache
        .lock()
        .unwrap()
        .insert(cache_key, Arc::new(result.clone()));
    Ok(Json(result))
}
