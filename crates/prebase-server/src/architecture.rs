//! Lazy, authenticated structural comparison over immutable Git object analyses.
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::Arc;

use axum::{
    extract::{Query, State},
    http::StatusCode,
    Json,
};
use prebase_core::{
    architecture::{compare_architecture, ArchitectureDelta, DeltaCounts, DeltaStatus},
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
    compute_architecture_for_pair(&state, base, target, files, semantics, parent)
        .await
        .map(|arc| Json((*arc).clone()))
}

pub async fn compute_architecture_for_pair(
    state: &Arc<AppState>,
    base: Option<String>,
    target: String,
    files: Vec<prebase_git::model::ComparisonFileEntry>,
    semantics: String,
    selected_parent: Option<usize>,
) -> Result<Arc<ArchitectureComparison>, (StatusCode, String)> {
    let cache_key = format!(
        "architecture-v1:{}:{target}:{semantics}:{selected_parent:?}",
        base.as_deref().unwrap_or("empty")
    );
    if let Some(cached) = state.architecture_cache.lock().unwrap().get(&cache_key) {
        return Ok(cached);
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
            selected_parent,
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
    let arc = Arc::new(result);
    state
        .architecture_cache
        .lock()
        .unwrap()
        .insert(cache_key, arc.clone());
    Ok(arc)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MultiBranchCandidateInput {
    pub branch_id: String,
    pub label: String,
    pub commit: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MultiBranchCompareRequest {
    pub reference_commit: String,
    #[serde(default)]
    pub reference_label: Option<String>,
    pub candidates: Vec<MultiBranchCandidateInput>,
    #[serde(default)]
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MultiBranchOverlap {
    pub key: String,
    pub branch_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MultiBranchCandidateResult {
    pub branch_id: String,
    pub label: String,
    pub commit: String,
    pub effective_base_commit: String,
    pub effective_target_commit: String,
    pub changed_file_count: usize,
    pub added_files: usize,
    pub removed_files: usize,
    pub modified_files: usize,
    pub renamed_files: usize,
    pub total_additions: usize,
    pub total_deletions: usize,
    pub relationship_counts: DeltaCounts,
    pub changed_area_ids: Vec<String>,
    pub cycle_change_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MultiBranchComparisonResponse {
    pub repository_id: String,
    pub reference_commit: String,
    pub reference_label: Option<String>,
    pub semantics: String,
    pub candidates: Vec<MultiBranchCandidateResult>,
    pub shared_paths: Vec<MultiBranchOverlap>,
    pub shared_areas: Vec<MultiBranchOverlap>,
    pub shared_edges: Vec<MultiBranchOverlap>,
    pub computation_ms: u64,
}

pub async fn handle_multi_branch_compare(
    State(state): State<Arc<AppState>>,
    Json(req): Json<MultiBranchCompareRequest>,
) -> Result<Json<MultiBranchComparisonResponse>, (StatusCode, String)> {
    compute_multi_branch_comparison(&state, req).await.map(Json)
}

pub async fn compute_multi_branch_comparison(
    state: &Arc<AppState>,
    req: MultiBranchCompareRequest,
) -> Result<MultiBranchComparisonResponse, (StatusCode, String)> {
    let started = std::time::Instant::now();
    if !is_valid_commit_hash(&req.reference_commit) {
        return Err((
            StatusCode::BAD_REQUEST,
            "Reference commit must be a valid full commit SHA.".into(),
        ));
    }
    if req.candidates.is_empty() || req.candidates.len() > 4 {
        return Err((
            StatusCode::BAD_REQUEST,
            "Multi-branch comparison requires 1 to 4 candidate branches.".into(),
        ));
    }
    if req
        .reference_label
        .as_deref()
        .is_some_and(|l| l.len() > 256 || l.chars().any(char::is_control))
    {
        return Err((
            StatusCode::BAD_REQUEST,
            "Reference label is invalid or exceeds length limit.".into(),
        ));
    }
    let mut seen_ids = HashSet::new();
    let mut normalized_candidates = Vec::with_capacity(req.candidates.len());
    for c in &req.candidates {
        let trimmed_id = c.branch_id.trim();
        let trimmed_label = c.label.trim();
        if trimmed_id.is_empty()
            || trimmed_id.len() > 256
            || trimmed_id
                .chars()
                .any(|ch| ch.is_whitespace() || ch.is_control())
            || trimmed_label.is_empty()
            || trimmed_label.len() > 256
            || trimmed_label.chars().any(char::is_control)
            || !is_valid_commit_hash(&c.commit)
            || !seen_ids.insert(trimmed_id.to_string())
        {
            return Err((
                StatusCode::BAD_REQUEST,
                "Each candidate branch must have a unique branch_id (no whitespace, <= 256 chars), valid label, and full commit SHA.".into(),
            ));
        }
        normalized_candidates.push(MultiBranchCandidateInput {
            branch_id: trimmed_id.to_string(),
            label: trimmed_label.to_string(),
            commit: c.commit.clone(),
        });
    }
    let (mode, semantics) = match req.mode.as_deref() {
        None | Some("tip") => (ComparisonMode::TipToTip, "tip".to_string()),
        Some("base_divergence") => (
            ComparisonMode::BaseSinceDivergence,
            "base_divergence".to_string(),
        ),
        Some("target_divergence") => (
            ComparisonMode::CompareSinceDivergence,
            "target_divergence".to_string(),
        ),
        Some(_) => {
            return Err((
                StatusCode::BAD_REQUEST,
                "Invalid multi-branch comparison mode.".into(),
            ));
        }
    };

    let mut path_branches: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut area_branches: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut edge_branches: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut results = Vec::with_capacity(req.candidates.len());

    for cand in &normalized_candidates {
        let git = state.git_engine.clone();
        let base = req.reference_commit.clone();
        let target = cand.commit.clone();
        let cmp = tokio::task::spawn_blocking(move || {
            git.compare_commits(
                &base,
                &target,
                mode,
                None,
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
        .map_err(|_| {
            (
                StatusCode::BAD_REQUEST,
                format!("Unable to compare candidate branch `{}`.", cand.label),
            )
        })?;

        let arch = compute_architecture_for_pair(
            state,
            Some(cmp.effective_base_commit.clone()),
            cmp.effective_target_commit.clone(),
            cmp.files.clone(),
            semantics.clone(),
            None,
        )
        .await?;

        for f in &cmp.files {
            path_branches
                .entry(f.path.clone())
                .or_default()
                .insert(cand.branch_id.clone());
        }

        let mut changed_areas = Vec::new();
        for a in &arch.delta.areas {
            if a.changed {
                changed_areas.push(a.area_id.clone());
                area_branches
                    .entry(a.area_id.clone())
                    .or_default()
                    .insert(cand.branch_id.clone());
            }
        }

        let file_label = |fid: usize| -> String {
            arch.delta
                .files
                .get(fid)
                .and_then(|fc| fc.target_path.as_deref().or(fc.base_path.as_deref()))
                .unwrap_or("unknown")
                .to_string()
        };
        for rel in &arch.delta.relationships {
            if rel.status != DeltaStatus::Unchanged {
                let edge_key = format!("{} -> {}", file_label(rel.source), file_label(rel.target));
                edge_branches
                    .entry(edge_key)
                    .or_default()
                    .insert(cand.branch_id.clone());
            }
        }

        let s = &cmp.summary;
        let changed_file_count = s.added_files
            + s.removed_files
            + s.modified_files
            + s.renamed_files
            + s.mode_changed_files
            + s.type_changed_files;
        let cycle_change_count = arch
            .delta
            .cycles
            .iter()
            .filter(|c| c.status != "retained")
            .count();

        results.push(MultiBranchCandidateResult {
            branch_id: cand.branch_id.clone(),
            label: cand.label.clone(),
            commit: cand.commit.clone(),
            effective_base_commit: cmp.effective_base_commit,
            effective_target_commit: cmp.effective_target_commit,
            changed_file_count,
            added_files: s.added_files,
            removed_files: s.removed_files,
            modified_files: s.modified_files,
            renamed_files: s.renamed_files,
            total_additions: s.total_additions,
            total_deletions: s.total_deletions,
            relationship_counts: arch.delta.relationship_counts.clone(),
            changed_area_ids: changed_areas,
            cycle_change_count,
        });
    }

    let collect_overlaps = |map: BTreeMap<String, BTreeSet<String>>, limit: usize| {
        let mut items: Vec<MultiBranchOverlap> = map
            .into_iter()
            .filter(|(_, branches)| branches.len() >= 2)
            .map(|(key, branches)| MultiBranchOverlap {
                key,
                branch_ids: branches.into_iter().collect(),
            })
            .collect();
        items.sort_by(|a, b| {
            b.branch_ids
                .len()
                .cmp(&a.branch_ids.len())
                .then_with(|| a.key.cmp(&b.key))
        });
        items.truncate(limit);
        items
    };

    Ok(MultiBranchComparisonResponse {
        repository_id: state.repo_id.clone(),
        reference_commit: req.reference_commit,
        reference_label: req.reference_label,
        semantics,
        candidates: results,
        shared_paths: collect_overlaps(path_branches, 100),
        shared_areas: collect_overlaps(area_branches, 50),
        shared_edges: collect_overlaps(edge_branches, 100),
        computation_ms: started.elapsed().as_millis().min(u64::MAX as u128) as u64,
    })
}
