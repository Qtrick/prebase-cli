//! Lazy, authenticated structural comparison over immutable Git object analyses.
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::Arc;

use axum::{
    extract::{Query, State},
    http::StatusCode,
    Json,
};
use prebase_core::{
    architecture::{compare_architecture_with_scope, ArchitectureDelta, DeltaCounts, DeltaStatus},
    model::RelationshipScope,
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
    pub scope: Option<String>,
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
    let scope = match query.scope.as_deref() {
        None | Some("source") => RelationshipScope::Source,
        Some("declared") => RelationshipScope::Declared,
        Some("api") => RelationshipScope::Api,
        Some("operational") => RelationshipScope::Operational,
        Some("all") => RelationshipScope::All,
        Some(_) => {
            return Err((
                StatusCode::BAD_REQUEST,
                "Invalid scope (expected source, declared, api, operational, or all).".into(),
            ))
        }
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
    compute_architecture_for_pair_with_scope(&state, base, target, files, semantics, parent, scope)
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
    compute_architecture_for_pair_with_scope(
        state,
        base,
        target,
        files,
        semantics,
        selected_parent,
        RelationshipScope::Source,
    )
    .await
}

pub async fn compute_architecture_for_pair_with_scope(
    state: &Arc<AppState>,
    base: Option<String>,
    target: String,
    files: Vec<prebase_git::model::ComparisonFileEntry>,
    semantics: String,
    selected_parent: Option<usize>,
    scope: RelationshipScope,
) -> Result<Arc<ArchitectureComparison>, (StatusCode, String)> {
    let cache_key = format!(
        "architecture-v2:{}:{target}:{semantics}:{selected_parent:?}:{scope:?}",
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
        let scoped_edges = match scope {
            RelationshipScope::Source => analysis.snapshot.edges.len(),
            RelationshipScope::Declared => analysis.snapshot.declared_edges.len(),
            RelationshipScope::Api => analysis.snapshot.interface_edges.len(),
            RelationshipScope::Operational => analysis.snapshot.operational_edges.len(),
            RelationshipScope::All => {
                analysis.snapshot.edges.len()
                    + analysis.snapshot.declared_edges.len()
                    + analysis.snapshot.interface_edges.len()
                    + analysis.snapshot.operational_edges.len()
            }
        };
        if analysis.snapshot.nodes.len() > 50_000 || scoped_edges > 100_000 {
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
        let delta = compare_architecture_with_scope(
            base_analysis.as_ref().map(|s| s.snapshot.as_ref()),
            &target_analysis.snapshot,
            &renames,
            scope,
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

pub const SIMILARITY_METRIC_VERSION: &str = "sim-v1";
const MAX_SIMILARITY_BRANCHES: usize = 16;
const MAX_ANCESTRY_COMMITS: usize = 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SimilarityLensKind {
    History,
    Tree,
    Architecture,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BranchSimilarityInput {
    pub branch_id: String,
    pub label: String,
    pub commit: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BranchSimilarityRequest {
    pub branches: Vec<BranchSimilarityInput>,
    #[serde(default)]
    pub metrics: Option<Vec<SimilarityLensKind>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BranchSimilarityNode {
    pub node_id: String,
    pub commit: String,
    pub labels: Vec<String>,
    pub branch_ids: Vec<String>,
    pub analyzed_files: usize,
    pub discovered_files: usize,
    pub edge_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BranchSimilarityPair {
    pub a_index: usize,
    pub b_index: usize,
    pub ancestry_jaccard: f64,
    pub tree_identity_jaccard: f64,
    pub architecture_edge_jaccard: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BranchSimilarityResponse {
    pub metric_version: String,
    pub repository_id: String,
    pub nodes: Vec<BranchSimilarityNode>,
    pub pairs: Vec<BranchSimilarityPair>,
    pub caveats: Vec<String>,
    pub computation_ms: u64,
    #[serde(default)]
    pub computed_metrics: Vec<SimilarityLensKind>,
}

fn jaccard_distance<T: Eq + std::hash::Hash>(a: &HashSet<T>, b: &HashSet<T>) -> f64 {
    if a.is_empty() && b.is_empty() {
        return 0.0;
    }
    let intersection = a.intersection(b).count();
    let union = a.len() + b.len() - intersection;
    if union == 0 {
        0.0
    } else {
        (1.0 - (intersection as f64 / union as f64)).clamp(0.0, 1.0)
    }
}

async fn read_commit_ancestry(
    repo_root: &std::path::Path,
    commit: &str,
) -> Result<(HashSet<String>, bool), (StatusCode, String)> {
    let root = repo_root.to_path_buf();
    let sha = commit.to_string();
    tokio::task::spawn_blocking(move || {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .args([
                "rev-list",
                "--max-count",
                &MAX_ANCESTRY_COMMITS.to_string(),
                &sha,
            ])
            .output()
            .map_err(|e| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("Failed to execute git rev-list: {e}"),
                )
            })?;
        if !out.status.success() {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("Invalid or unknown commit for ancestry: {sha}"),
            ));
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let set: HashSet<String> = text
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(str::to_string)
            .collect();
        let truncated = set.len() >= MAX_ANCESTRY_COMMITS;
        Ok((set, truncated))
    })
    .await
    .map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Ancestry task panicked: {e}"),
        )
    })?
}

async fn read_commit_tree_blobs(
    repo_root: &std::path::Path,
    commit: &str,
) -> Result<HashSet<(String, String)>, (StatusCode, String)> {
    let root = repo_root.to_path_buf();
    let sha = commit.to_string();
    tokio::task::spawn_blocking(move || {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .args(["ls-tree", "-r", "--full-tree", "-z", &sha])
            .output()
            .map_err(|e| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("Failed to execute git ls-tree: {e}"),
                )
            })?;
        if !out.status.success() {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("Invalid or unknown commit for tree: {sha}"),
            ));
        }
        let mut blobs = HashSet::new();
        for entry in out.stdout.split(|b| *b == 0) {
            if entry.is_empty() {
                continue;
            }
            let entry_str = String::from_utf8_lossy(entry);
            let Some((meta, path)) = entry_str.split_once('\t') else {
                continue;
            };
            let mut parts = meta.split_whitespace();
            let _mode = parts.next();
            let kind = parts.next();
            let oid = parts.next();
            if kind == Some("blob") {
                if let Some(blob_oid) = oid {
                    if !RepositoryScanner::is_excluded_relative_path(path) {
                        blobs.insert((path.to_string(), blob_oid.to_string()));
                    }
                }
            }
        }
        Ok(blobs)
    })
    .await
    .map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Tree task panicked: {e}"),
        )
    })?
}

pub async fn handle_branch_similarity(
    State(state): State<Arc<AppState>>,
    Json(req): Json<BranchSimilarityRequest>,
) -> Result<axum::response::Response, (StatusCode, String)> {
    use axum::http::header;
    use axum::response::IntoResponse;

    let res = compute_branch_similarity(&state, req).await?;
    let mut resp = Json(res).into_response();
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    Ok(resp)
}

pub async fn compute_branch_similarity(
    state: &Arc<AppState>,
    req: BranchSimilarityRequest,
) -> Result<BranchSimilarityResponse, (StatusCode, String)> {
    let started = std::time::Instant::now();
    if req.branches.is_empty() || req.branches.len() > MAX_SIMILARITY_BRANCHES * 2 {
        return Err((
            StatusCode::BAD_REQUEST,
            "Branch similarity requires 1 to 32 branch entries (max 16 unique commits).".into(),
        ));
    }

    // Group aliases pointing to the exact same commit SHA
    let mut commit_order: Vec<String> = Vec::new();
    let mut grouped: BTreeMap<String, (Vec<String>, Vec<String>)> = BTreeMap::new();
    for item in &req.branches {
        let bid = item.branch_id.trim();
        let lbl = item.label.trim();
        if bid.is_empty()
            || bid.len() > 256
            || lbl.is_empty()
            || lbl.len() > 256
            || lbl.chars().any(char::is_control)
            || !is_valid_commit_hash(&item.commit)
        {
            return Err((
                StatusCode::BAD_REQUEST,
                "Invalid branch identifier, label, or commit hash.".into(),
            ));
        }
        if !grouped.contains_key(&item.commit) {
            if commit_order.len() >= MAX_SIMILARITY_BRANCHES {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "Branch similarity supports at most 16 unique commits.".into(),
                ));
            }
            commit_order.push(item.commit.clone());
        }
        let entry = grouped.entry(item.commit.clone()).or_default();
        if !entry.0.contains(&lbl.to_string()) {
            entry.0.push(lbl.to_string());
        }
        if !entry.1.contains(&bid.to_string()) {
            entry.1.push(bid.to_string());
        }
    }

    let computed_metrics = match req.metrics {
        Some(ref list) if !list.is_empty() => {
            let mut dedup = Vec::new();
            for m in list {
                if !dedup.contains(m) {
                    dedup.push(*m);
                }
            }
            dedup
        }
        _ => vec![
            SimilarityLensKind::History,
            SimilarityLensKind::Tree,
            SimilarityLensKind::Architecture,
        ],
    };
    let need_history = computed_metrics.contains(&SimilarityLensKind::History);
    let need_tree = computed_metrics.contains(&SimilarityLensKind::Tree);
    let need_arch = computed_metrics.contains(&SimilarityLensKind::Architecture);

    struct NodeFeatureSets {
        ancestry: HashSet<String>,
        tree: HashSet<(String, String)>,
        edges: HashSet<(String, String, String)>,
    }

    let mut nodes = Vec::with_capacity(commit_order.len());
    let mut features = Vec::with_capacity(commit_order.len());
    let mut any_ancestry_truncated = false;
    let mut any_partial_analysis = false;

    for (idx, commit) in commit_order.iter().enumerate() {
        let (labels, branch_ids) = grouped.remove(commit).unwrap_or_default();
        let ancestry = if need_history {
            let (set, truncated) = read_commit_ancestry(&state.root_path, commit).await?;
            any_ancestry_truncated |= truncated;
            set
        } else {
            HashSet::new()
        };
        let tree = if need_tree {
            read_commit_tree_blobs(&state.root_path, commit).await?
        } else {
            HashSet::new()
        };

        let (analyzed_files, discovered_files, edge_set) = if need_arch {
            let rev_snap = state.get_or_analyze_revision(commit).await?;
            let snap = &rev_snap.snapshot;
            if snap.coverage.total_analyzed < snap.coverage.total_discovered {
                any_partial_analysis = true;
            }
            let path_by_id: BTreeMap<&str, &str> = snap
                .nodes
                .iter()
                .map(|n| (n.id.as_str(), n.relative_path.as_str()))
                .collect();
            let mut set = HashSet::new();
            for edge in &snap.edges {
                if let (Some(src), Some(tgt)) = (
                    path_by_id.get(edge.source_file_id.as_str()),
                    path_by_id.get(edge.target_file_id.as_str()),
                ) {
                    set.insert((
                        (*src).to_string(),
                        (*tgt).to_string(),
                        format!("{:?}", edge.relationship_kind),
                    ));
                }
            }
            (
                snap.coverage.total_analyzed,
                snap.coverage.total_discovered,
                set,
            )
        } else {
            (0, 0, HashSet::new())
        };

        nodes.push(BranchSimilarityNode {
            node_id: format!("n{idx}"),
            commit: commit.clone(),
            labels,
            branch_ids,
            analyzed_files,
            discovered_files,
            edge_count: edge_set.len(),
        });
        features.push(NodeFeatureSets {
            ancestry,
            tree,
            edges: edge_set,
        });
    }

    let mut pairs = Vec::new();
    for i in 0..features.len() {
        for j in (i + 1)..features.len() {
            pairs.push(BranchSimilarityPair {
                a_index: i,
                b_index: j,
                ancestry_jaccard: if need_history {
                    jaccard_distance(&features[i].ancestry, &features[j].ancestry)
                } else {
                    0.0
                },
                tree_identity_jaccard: if need_tree {
                    jaccard_distance(&features[i].tree, &features[j].tree)
                } else {
                    0.0
                },
                architecture_edge_jaccard: if need_arch {
                    jaccard_distance(&features[i].edges, &features[j].edges)
                } else {
                    0.0
                },
            });
        }
    }

    let mut caveats = Vec::new();
    if any_ancestry_truncated {
        caveats.push(format!(
            "Commit ancestry comparison capped at {MAX_ANCESTRY_COMMITS} commits per branch."
        ));
    }
    if any_partial_analysis {
        caveats.push(
            "One or more branches contain unsupported or excluded files not represented in static architecture edges."
                .to_string(),
        );
    }

    Ok(BranchSimilarityResponse {
        metric_version: SIMILARITY_METRIC_VERSION.to_string(),
        repository_id: state.repo_id.clone(),
        nodes,
        pairs,
        caveats,
        computation_ms: started.elapsed().as_millis() as u64,
        computed_metrics,
    })
}
