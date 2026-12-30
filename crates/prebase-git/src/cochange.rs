use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Component;

use serde::{Deserialize, Serialize};

use crate::engine::{is_valid_commit_hash, GitEngine};
use crate::error::GitError;

pub const COCHANGE_SCHEMA_VERSION: &str = "1.0.0";
pub const COCHANGE_POLICY_VERSION: &str = "first-parent-v1";
pub const DEFAULT_COMMIT_WINDOW: usize = 200;
pub const MAX_COMMIT_WINDOW: usize = 1000;
pub const DEFAULT_MAX_CHANGED_PATHS: usize = 50;
pub const MAX_CHANGED_PATHS_CAP: usize = 500;
pub const DEFAULT_MIN_SUPPORT: usize = 2;
pub const DEFAULT_COCHANGE_LIMIT: usize = 25;
pub const MAX_COCHANGE_LIMIT: usize = 100;
pub const MAX_EVIDENCE_PER_PAIR: usize = 20;
pub const MAX_OVERVIEW_AREA_PAIRS: usize = 50;
/// Maximum distinct `(entity_a, entity_b)` pairs retained in Pass 1 intermediate map.
pub const MAX_INTERMEDIATE_PAIR_CONTRIBUTIONS: usize = 250_000;
/// Maximum pair-enumeration loop operations executed during Pass 1 aggregation so high-fanout
/// samples cannot cause unbounded CPU spin even when unique pair keys stay below `pair_budget`.
pub const MAX_PAIR_ENUMERATION_OPS: usize = 2_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CochangeEntityKind {
    File,
    Area,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CochangeStatus {
    Available,
    InsufficientHistory,
    NotCommitted,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResultCompleteness {
    CompleteWindow,
    PartialShallow,
    PartialUnresolvedLineage,
    PartialTruncated,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CochangeQuery {
    pub entity_kind: CochangeEntityKind,
    pub canonical_entity_id: Option<String>,
    pub requested_commits: usize,
    pub min_support: usize,
    pub limit: usize,
    pub max_changed_paths: usize,
}

impl Default for CochangeQuery {
    fn default() -> Self {
        Self {
            entity_kind: CochangeEntityKind::File,
            canonical_entity_id: None,
            requested_commits: DEFAULT_COMMIT_WINDOW,
            min_support: DEFAULT_MIN_SUPPORT,
            limit: DEFAULT_COCHANGE_LIMIT,
            max_changed_paths: DEFAULT_MAX_CHANGED_PATHS,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CochangeQueryInfo {
    pub entity_kind: CochangeEntityKind,
    pub canonical_entity_id: Option<String>,
    pub requested_commits: usize,
    pub min_support: usize,
    pub limit: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CochangeSampleMetadata {
    pub anchor_commit: String,
    pub traversal_policy: String,
    pub policy_version: String,
    pub max_changed_paths: usize,
    pub requested_commits: usize,
    pub visited_commits: usize,
    pub included_commits: usize,
    pub skipped_roots: usize,
    pub skipped_merges: usize,
    pub skipped_bulk: usize,
    pub skipped_empty: usize,
    pub skipped_unavailable: usize,
    pub excluded_path_count: usize,
    pub unresolved_lineage_count: usize,
    pub shallow: bool,
    pub scan_truncated: bool,
    pub result_completeness: ResultCompleteness,
    pub earliest_included_commit: Option<String>,
    pub coverage_summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CochangeEvidenceItem {
    pub commit_sha: String,
    pub committed_at: String,
    pub summary: String,
    pub entity_a_path: String,
    pub entity_b_path: String,
    pub mapping_basis_a: String,
    pub mapping_basis_b: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CochangeAssociation {
    pub pair_id: String,
    pub entity_a: String,
    pub entity_b: String,
    pub changes_a: usize,
    pub changes_b: usize,
    pub shared_changes: usize,
    pub jaccard: Option<f64>,
    pub a_conditioned_fraction: Option<f64>,
    pub b_conditioned_fraction: Option<f64>,
    pub evidence_count: usize,
    pub evidence_truncated: bool,
    pub evidence: Vec<CochangeEvidenceItem>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoricalAssociationResponse {
    pub schema_version: String,
    pub repository_id: String,
    pub query: CochangeQueryInfo,
    pub sample: CochangeSampleMetadata,
    pub entity_touch_count: Option<usize>,
    pub status: CochangeStatus,
    pub associations: Vec<CochangeAssociation>,
    pub total_matching: usize,
    pub returned: usize,
    pub result_truncated: bool,
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TouchRecord {
    pub anchor_file_id: String,
    pub historical_path: String,
    pub mapping_basis: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitObservation {
    pub commit_sha: String,
    pub committed_at: String,
    pub summary: String,
    pub touches: Vec<TouchRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirstParentHistorySample {
    pub sample: CochangeSampleMetadata,
    pub observations: Vec<CommitObservation>,
}

impl FirstParentHistorySample {
    pub fn approx_bytes(&self) -> usize {
        let mut total = std::mem::size_of::<Self>() + self.sample.coverage_summary.len();
        for obs in &self.observations {
            total += std::mem::size_of::<CommitObservation>()
                + obs.commit_sha.len()
                + obs.committed_at.len()
                + obs.summary.len();
            for t in &obs.touches {
                total += std::mem::size_of::<TouchRecord>()
                    + t.anchor_file_id.len()
                    + t.historical_path.len();
            }
        }
        total
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum RawDiffOp {
    Add(String),
    Modify(String),
    Delete(String),
    TypeChange(String),
    Rename { old: String, new: String },
    Copy { new: String },
}

#[derive(Debug, Clone)]
struct RawCommitMeta {
    sha: String,
    parents: Vec<String>,
    committed_at: String,
    summary: String,
}

fn sanitize_commit_summary(raw: &str) -> String {
    let first_line = raw.lines().next().unwrap_or("");
    let cleaned: String = first_line
        .chars()
        .filter(|c| !c.is_control())
        .take(120)
        .collect();
    cleaned.trim().to_string()
}

fn is_safe_git_rel_path(path: &str) -> bool {
    if path.is_empty() || path.starts_with('/') || path.contains('\0') {
        return false;
    }
    if path.chars().any(|c| c.is_control()) {
        return false;
    }
    let p = std::path::Path::new(path);
    for comp in p.components() {
        match comp {
            Component::Normal(_) => {}
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return false,
        }
    }
    true
}

fn parse_first_parent_log(bytes: &[u8]) -> Vec<RawCommitMeta> {
    let mut commits = Vec::new();
    for record in bytes.split(|&b| b == 0) {
        if record.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(record);
        let trimmed = text.trim_start_matches('\n');
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(4, '\x1f');
        let sha = parts.next().unwrap_or("").trim().to_string();
        if !is_valid_commit_hash(&sha) {
            continue;
        }
        let parents_str = parts.next().unwrap_or("").trim();
        let parents: Vec<String> = parents_str
            .split_whitespace()
            .filter(|p| is_valid_commit_hash(p))
            .map(|p| p.to_string())
            .collect();
        let committed_at = parts.next().unwrap_or("").trim().to_string();
        let summary = sanitize_commit_summary(parts.next().unwrap_or(""));
        commits.push(RawCommitMeta {
            sha,
            parents,
            committed_at,
            summary,
        });
    }
    commits
}

fn parse_diff_tree_stdin_z(bytes: &[u8]) -> HashMap<String, Vec<RawDiffOp>> {
    let mut per_commit: HashMap<String, Vec<RawDiffOp>> = HashMap::new();
    let tokens: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    let mut idx = 0usize;
    let mut current_commit: Option<String> = None;

    while idx < tokens.len() {
        let tok = tokens[idx];
        if tok.is_empty() {
            idx += 1;
            continue;
        }
        let tok_str = match std::str::from_utf8(tok) {
            Ok(s) => s.trim(),
            Err(_) => {
                idx += 1;
                continue;
            }
        };
        if is_valid_commit_hash(tok_str) {
            let sha = tok_str.to_string();
            per_commit.entry(sha.clone()).or_default();
            current_commit = Some(sha);
            idx += 1;
            continue;
        }
        let Some(ref commit_sha) = current_commit else {
            idx += 1;
            continue;
        };
        let status_char = tok_str.chars().next().unwrap_or(' ');
        match status_char {
            'A' | 'M' | 'D' | 'T' => {
                if let Some(path_bytes) = tokens.get(idx + 1) {
                    if let Ok(path) = std::str::from_utf8(path_bytes) {
                        if let Some(ops) = per_commit.get_mut(commit_sha) {
                            let p = path.to_string();
                            match status_char {
                                'A' => ops.push(RawDiffOp::Add(p)),
                                'M' => ops.push(RawDiffOp::Modify(p)),
                                'D' => ops.push(RawDiffOp::Delete(p)),
                                'T' => ops.push(RawDiffOp::TypeChange(p)),
                                _ => {}
                            }
                        }
                    }
                    idx += 2;
                } else {
                    idx += 1;
                }
            }
            'R' | 'C' => {
                if let (Some(old_b), Some(new_b)) = (tokens.get(idx + 1), tokens.get(idx + 2)) {
                    if let (Ok(old_p), Ok(new_p)) =
                        (std::str::from_utf8(old_b), std::str::from_utf8(new_b))
                    {
                        if let Some(ops) = per_commit.get_mut(commit_sha) {
                            if status_char == 'R' {
                                ops.push(RawDiffOp::Rename {
                                    old: old_p.to_string(),
                                    new: new_p.to_string(),
                                });
                            } else {
                                ops.push(RawDiffOp::Copy {
                                    new: new_p.to_string(),
                                });
                            }
                        }
                    }
                    idx += 3;
                } else {
                    idx += 1;
                }
            }
            _ => {
                idx += 1;
            }
        }
    }

    per_commit
}

/// Sample first-parent Git history from a pinned commit anchor, tracking reverse
/// rename-aware file identities back through adjacent first-parent trees.
pub fn sample_first_parent_history(
    engine: &GitEngine,
    anchor_commit: &str,
    anchor_files: &[String],
    requested_commits: usize,
    max_changed_paths: usize,
    is_excluded: &dyn Fn(&str) -> bool,
) -> Result<FirstParentHistorySample, GitError> {
    if !is_valid_commit_hash(anchor_commit) {
        return Err(GitError::InvalidRevision(format!(
            "Anchor must be a valid commit hash: {anchor_commit}"
        )));
    }
    let req_commits = requested_commits.clamp(1, MAX_COMMIT_WINDOW);
    let max_paths = max_changed_paths.clamp(1, MAX_CHANGED_PATHS_CAP);
    let shallow = engine.shallow_state_marker().is_some();

    let max_count_arg = format!("--max-count={}", req_commits + 1);
    let log_bytes = engine.run_git_cmd(&[
        "log",
        "--first-parent",
        &max_count_arg,
        "-z",
        "--format=%H%x1f%P%x1f%cI%x1f%s",
        anchor_commit,
    ])?;

    let mut raw_commits = parse_first_parent_log(&log_bytes);
    let scan_truncated = raw_commits.len() > req_commits;
    if scan_truncated {
        raw_commits.truncate(req_commits);
    }
    let visited_commits = raw_commits.len();

    let mut stdin_pairs = String::new();
    for c in &raw_commits {
        if let Some(first_parent) = c.parents.first() {
            stdin_pairs.push_str(&c.sha);
            stdin_pairs.push(' ');
            stdin_pairs.push_str(first_parent);
            stdin_pairs.push('\n');
        }
    }

    let diff_map = if stdin_pairs.is_empty() {
        HashMap::new()
    } else {
        let diff_bytes = engine.run_git_cmd_with_stdin(
            &[
                "-c",
                "diff.renameLimit=200",
                "diff-tree",
                "--stdin",
                "-z",
                "-r",
                "--name-status",
                "-M50%",
            ],
            stdin_pairs.as_bytes(),
        )?;
        parse_diff_tree_stdin_z(&diff_bytes)
    };

    // Map current historical path -> anchor_file_id.
    let mut identity_map: HashMap<String, String> = anchor_files
        .iter()
        .map(|f| (f.clone(), f.clone()))
        .collect();

    let mut skipped_roots = 0usize;
    let mut skipped_merges = 0usize;
    let mut skipped_bulk = 0usize;
    let mut skipped_empty = 0usize;
    let mut skipped_unavailable = 0usize;
    let mut excluded_path_count = 0usize;
    let mut unresolved_lineage_count = 0usize;
    let mut included_commits = 0usize;
    let mut earliest_included_commit: Option<String> = None;
    let mut observations = Vec::new();

    for commit in &raw_commits {
        if commit.parents.is_empty() {
            if shallow {
                skipped_unavailable += 1;
            } else {
                skipped_roots += 1;
            }
            break;
        }

        let Some(ops) = diff_map.get(&commit.sha) else {
            skipped_unavailable += 1;
            continue;
        };

        let is_merge = commit.parents.len() > 1;
        let is_bulk = ops.len() > max_paths;

        if is_merge {
            skipped_merges += 1;
            apply_lineage_updates(ops, &mut identity_map, &mut unresolved_lineage_count);
            continue;
        }
        if is_bulk {
            skipped_bulk += 1;
            apply_lineage_updates(ops, &mut identity_map, &mut unresolved_lineage_count);
            continue;
        }

        // Eligible single-parent commit: record observations against pre-update identity_map.
        let mut touches_by_id: BTreeMap<String, TouchRecord> = BTreeMap::new();
        for op in ops {
            match op {
                RawDiffOp::Modify(p) | RawDiffOp::TypeChange(p) | RawDiffOp::Add(p) => {
                    if !is_safe_git_rel_path(p) || is_excluded(p) {
                        excluded_path_count += 1;
                        continue;
                    }
                    if let Some(anchor_id) = identity_map.get(p) {
                        touches_by_id
                            .entry(anchor_id.clone())
                            .or_insert_with(|| TouchRecord {
                                anchor_file_id: anchor_id.clone(),
                                historical_path: p.clone(),
                                mapping_basis: "exact_path",
                            });
                    }
                }
                RawDiffOp::Copy { new } => {
                    if !is_safe_git_rel_path(new) || is_excluded(new) {
                        excluded_path_count += 1;
                        continue;
                    }
                    if let Some(anchor_id) = identity_map.get(new) {
                        touches_by_id
                            .entry(anchor_id.clone())
                            .or_insert_with(|| TouchRecord {
                                anchor_file_id: anchor_id.clone(),
                                historical_path: new.clone(),
                                mapping_basis: "exact_path",
                            });
                    }
                }
                RawDiffOp::Rename { old: _, new } => {
                    if !is_safe_git_rel_path(new) || is_excluded(new) {
                        excluded_path_count += 1;
                        continue;
                    }
                    if let Some(anchor_id) = identity_map.get(new) {
                        touches_by_id.insert(
                            anchor_id.clone(),
                            TouchRecord {
                                anchor_file_id: anchor_id.clone(),
                                historical_path: new.clone(),
                                mapping_basis: "git_rename",
                            },
                        );
                    }
                }
                RawDiffOp::Delete(p) => {
                    if !is_safe_git_rel_path(p) || is_excluded(p) {
                        excluded_path_count += 1;
                    }
                }
            }
        }

        apply_lineage_updates(ops, &mut identity_map, &mut unresolved_lineage_count);

        if touches_by_id.is_empty() {
            skipped_empty += 1;
        } else {
            included_commits += 1;
            earliest_included_commit = Some(commit.sha.clone());
            observations.push(CommitObservation {
                commit_sha: commit.sha.clone(),
                committed_at: commit.committed_at.clone(),
                summary: commit.summary.clone(),
                touches: touches_by_id.into_values().collect(),
            });
        }
    }

    let result_completeness = if skipped_unavailable > 0 {
        if shallow {
            ResultCompleteness::PartialShallow
        } else {
            ResultCompleteness::PartialTruncated
        }
    } else if unresolved_lineage_count > 0 {
        ResultCompleteness::PartialUnresolvedLineage
    } else if shallow && visited_commits < req_commits {
        ResultCompleteness::PartialShallow
    } else {
        ResultCompleteness::CompleteWindow
    };

    let short_anchor = &anchor_commit[..anchor_commit.len().min(7)];
    let mut exclusions = Vec::new();
    if skipped_merges > 0 {
        exclusions.push("merges");
    }
    if skipped_roots > 0 {
        exclusions.push("initial root");
    }
    if skipped_bulk > 0 {
        exclusions.push("broad changes");
    }
    let excl_clause = if exclusions.is_empty() {
        String::new()
    } else {
        format!("; {} excluded", exclusions.join(", "))
    };
    let coverage_summary = format!(
        "First-parent history through {short_anchor}; {visited_commits} commits visited, {included_commits} usable changes{excl_clause}; uncommitted edits not included."
    );

    Ok(FirstParentHistorySample {
        sample: CochangeSampleMetadata {
            anchor_commit: anchor_commit.to_string(),
            traversal_policy: "first_parent".to_string(),
            policy_version: COCHANGE_POLICY_VERSION.to_string(),
            max_changed_paths: max_paths,
            requested_commits: req_commits,
            visited_commits,
            included_commits,
            skipped_roots,
            skipped_merges,
            skipped_bulk,
            skipped_empty,
            skipped_unavailable,
            excluded_path_count,
            unresolved_lineage_count,
            shallow,
            scan_truncated,
            result_completeness,
            earliest_included_commit,
            coverage_summary,
        },
        observations,
    })
}

/// Atomically updates `identity_map` from newer commit -> first parent.
/// Stops lineage on `Add` and `Copy` (preventing path-reuse bleed-through),
/// transfers identity on unambiguous 1-to-1 `Rename`, and drops colliding targets.
fn apply_lineage_updates(
    ops: &[RawDiffOp],
    identity_map: &mut HashMap<String, String>,
    unresolved_lineage_count: &mut usize,
) {
    let mut to_remove: Vec<String> = Vec::new();
    let mut rename_targets: HashMap<String, Vec<String>> = HashMap::new();
    let mut occupied_non_renamed: HashSet<String> = HashSet::new();

    for op in ops {
        match op {
            RawDiffOp::Add(p) => {
                to_remove.push(p.clone());
            }
            RawDiffOp::Copy { new } => {
                to_remove.push(new.clone());
            }
            RawDiffOp::Rename { old, new } => {
                to_remove.push(new.clone());
                if let Some(anchor_id) = identity_map.get(new) {
                    rename_targets
                        .entry(old.clone())
                        .or_default()
                        .push(anchor_id.clone());
                }
            }
            RawDiffOp::Modify(p) | RawDiffOp::TypeChange(p) | RawDiffOp::Delete(p) => {
                occupied_non_renamed.insert(p.clone());
            }
        }
    }

    for k in &to_remove {
        identity_map.remove(k);
    }

    for (old_path, anchor_ids) in rename_targets {
        if anchor_ids.len() > 1
            || occupied_non_renamed.contains(&old_path)
            || identity_map.contains_key(&old_path)
        {
            *unresolved_lineage_count += 1;
            identity_map.remove(&old_path);
        } else if let Some(anchor_id) = anchor_ids.into_iter().next() {
            identity_map.insert(old_path, anchor_id);
        }
    }
}

fn canonical_pair_id(a: &str, b: &str) -> String {
    let (first, second) = if a <= b { (a, b) } else { (b, a) };
    format!("{}:{first}|{}:{second}", first.len(), second.len())
}

fn round_ratio(num: usize, den: usize) -> Option<f64> {
    if den == 0 {
        None
    } else {
        Some(((num as f64 / den as f64) * 10_000.0).round() / 10_000.0)
    }
}

fn cmp_rational_desc(n1: usize, d1: usize, n2: usize, d2: usize) -> std::cmp::Ordering {
    match (d1, d2) {
        (0, 0) => std::cmp::Ordering::Equal,
        (0, _) => std::cmp::Ordering::Greater,
        (_, 0) => std::cmp::Ordering::Less,
        _ => ((n2 as u128) * (d1 as u128)).cmp(&((n1 as u128) * (d2 as u128))),
    }
}

/// Aggregate a pinned `FirstParentHistorySample` into deterministic co-change
/// associations for a file, an area, or repository-wide area pairs.
///
/// Uses a two-pass bounded aggregation:
/// 1. Pass 1 counts compact `(usize, usize)` entity pairs (capped at `MAX_INTERMEDIATE_PAIR_CONTRIBUTIONS`)
///    without allocating evidence structs.
/// 2. Ranks and limits to at most `limit` winning pairs.
/// 3. Pass 2 materializes bounded `CochangeEvidenceItem` lists only for the selected pairs.
pub fn query_cochange(
    sample: &FirstParentHistorySample,
    repository_id: &str,
    query: &CochangeQuery,
    file_to_area: &dyn Fn(&str) -> String,
) -> HistoricalAssociationResponse {
    query_cochange_with_budgets(
        sample,
        repository_id,
        query,
        file_to_area,
        MAX_INTERMEDIATE_PAIR_CONTRIBUTIONS,
        MAX_PAIR_ENUMERATION_OPS,
    )
}

/// Same as `query_cochange`, with an explicit intermediate unique-pair budget for deterministic
/// bounded-memory execution and testing.
pub fn query_cochange_with_pair_budget(
    sample: &FirstParentHistorySample,
    repository_id: &str,
    query: &CochangeQuery,
    file_to_area: &dyn Fn(&str) -> String,
    max_intermediate_pairs: usize,
) -> HistoricalAssociationResponse {
    query_cochange_with_budgets(
        sample,
        repository_id,
        query,
        file_to_area,
        max_intermediate_pairs,
        MAX_PAIR_ENUMERATION_OPS,
    )
}

/// Same as `query_cochange`, with explicit intermediate unique-pair and total pair-enumeration
/// operation budgets for bounded memory and CPU execution.
pub fn query_cochange_with_budgets(
    sample: &FirstParentHistorySample,
    repository_id: &str,
    query: &CochangeQuery,
    file_to_area: &dyn Fn(&str) -> String,
    max_intermediate_pairs: usize,
    max_pair_operations: usize,
) -> HistoricalAssociationResponse {
    let min_support = query.min_support.clamp(1, 100);
    let mut limit = query.limit.clamp(1, MAX_COCHANGE_LIMIT);
    if query.entity_kind == CochangeEntityKind::Area && query.canonical_entity_id.is_none() {
        limit = limit.min(MAX_OVERVIEW_AREA_PAIRS);
    }
    let pair_budget = max_intermediate_pairs.max(1);
    let work_budget = max_pair_operations.max(1);

    let mut entity_ids: Vec<String> = Vec::new();
    let mut entity_to_idx: HashMap<String, usize> = HashMap::new();
    let mut entity_touches: Vec<usize> = Vec::new();
    let mut pair_counts: HashMap<(usize, usize), usize> = HashMap::new();
    let mut intermediate_truncated = false;
    let mut work_truncated = false;
    let mut pair_ops_used: usize = 0;
    let mut processed_observations: usize = 0;

    let intern_entity = |entity_id: String,
                         ids: &mut Vec<String>,
                         map: &mut HashMap<String, usize>,
                         touches: &mut Vec<usize>|
     -> usize {
        if let Some(&idx) = map.get(&entity_id) {
            idx
        } else {
            let idx = ids.len();
            ids.push(entity_id.clone());
            map.insert(entity_id, idx);
            touches.push(0);
            idx
        }
    };

    // Pass 1: count compact integer pair frequencies without allocating CochangeEvidenceItem.
    for obs in &sample.observations {
        let mut seen_in_obs: HashSet<usize> = HashSet::with_capacity(obs.touches.len());
        let mut obs_indices: Vec<usize> = Vec::with_capacity(obs.touches.len());
        for t in &obs.touches {
            let entity_id = match query.entity_kind {
                CochangeEntityKind::File => t.anchor_file_id.clone(),
                CochangeEntityKind::Area => file_to_area(&t.anchor_file_id),
            };
            let idx = intern_entity(
                entity_id,
                &mut entity_ids,
                &mut entity_to_idx,
                &mut entity_touches,
            );
            if seen_in_obs.insert(idx) {
                obs_indices.push(idx);
            }
        }

        let obs_ops = if let Some(ref focus) = query.canonical_entity_id {
            if let Some(&focus_idx) = entity_to_idx.get(focus) {
                if seen_in_obs.contains(&focus_idx) {
                    obs_indices.len().saturating_sub(1)
                } else {
                    0
                }
            } else {
                0
            }
        } else {
            let n = obs_indices.len();
            n.saturating_mul(n.saturating_sub(1)) / 2
        };

        // Stop cleanly between observations if enumerating this observation would exceed the CPU budget
        // (while still allowing at least the first observation up to work_budget).
        if processed_observations > 0 && pair_ops_used.saturating_add(obs_ops) > work_budget {
            work_truncated = true;
            break;
        }

        for &idx in &obs_indices {
            entity_touches[idx] += 1;
        }
        processed_observations += 1;

        if let Some(ref focus) = query.canonical_entity_id {
            let Some(&focus_idx) = entity_to_idx.get(focus) else {
                continue;
            };
            if !seen_in_obs.contains(&focus_idx) {
                continue;
            }
            for &other_idx in &obs_indices {
                if other_idx == focus_idx {
                    continue;
                }
                if pair_ops_used >= work_budget {
                    work_truncated = true;
                    break;
                }
                pair_ops_used += 1;
                let key = if entity_ids[focus_idx] <= entity_ids[other_idx] {
                    (focus_idx, other_idx)
                } else {
                    (other_idx, focus_idx)
                };
                if let Some(cnt) = pair_counts.get_mut(&key) {
                    *cnt += 1;
                } else if pair_counts.len() < pair_budget {
                    pair_counts.insert(key, 1);
                } else {
                    intermediate_truncated = true;
                }
            }
        } else {
            obs_indices.sort_by(|a, b| entity_ids[*a].cmp(&entity_ids[*b]));
            'outer: for i in 0..obs_indices.len() {
                for j in (i + 1)..obs_indices.len() {
                    if pair_ops_used >= work_budget {
                        work_truncated = true;
                        break 'outer;
                    }
                    pair_ops_used += 1;
                    let key = (obs_indices[i], obs_indices[j]);
                    if let Some(cnt) = pair_counts.get_mut(&key) {
                        *cnt += 1;
                    } else if pair_counts.len() < pair_budget {
                        pair_counts.insert(key, 1);
                    } else {
                        intermediate_truncated = true;
                    }
                }
            }
        }

        if work_truncated {
            break;
        }
    }

    struct RankedCandidate {
        idx_a: usize,
        idx_b: usize,
        shared: usize,
        union: usize,
    }

    let mut candidates: Vec<RankedCandidate> = Vec::new();
    for ((idx_a, idx_b), shared) in pair_counts {
        if shared < min_support {
            continue;
        }
        let na = entity_touches[idx_a];
        let nb = entity_touches[idx_b];
        let union = na + nb - shared;
        candidates.push(RankedCandidate {
            idx_a,
            idx_b,
            shared,
            union,
        });
    }

    candidates.sort_by(|a, b| {
        b.shared
            .cmp(&a.shared)
            .then_with(|| cmp_rational_desc(a.shared, a.union, b.shared, b.union))
            .then_with(|| entity_ids[a.idx_a].cmp(&entity_ids[b.idx_a]))
            .then_with(|| entity_ids[a.idx_b].cmp(&entity_ids[b.idx_b]))
    });

    let total_matching = candidates.len();
    let result_truncated = total_matching > limit || intermediate_truncated || work_truncated;
    candidates.truncate(limit);

    // Pass 2: materialize bounded CochangeEvidenceItem lists only for selected <= limit pairs
    // over the exact observation prefix processed in Pass 1.
    let mut selected_evidence: Vec<Vec<CochangeEvidenceItem>> = vec![Vec::new(); candidates.len()];
    if !candidates.is_empty() {
        let mut selected_lookup: HashMap<(usize, usize), usize> =
            HashMap::with_capacity(candidates.len());
        let mut interested_entities: HashSet<usize> = HashSet::with_capacity(candidates.len() * 2);
        for (slot, cand) in candidates.iter().enumerate() {
            selected_lookup.insert((cand.idx_a, cand.idx_b), slot);
            interested_entities.insert(cand.idx_a);
            interested_entities.insert(cand.idx_b);
        }

        for obs in &sample.observations[..processed_observations] {
            let mut obs_meta: HashMap<usize, (&str, &'static str)> = HashMap::new();
            for t in &obs.touches {
                let entity_id = match query.entity_kind {
                    CochangeEntityKind::File => t.anchor_file_id.as_str(),
                    CochangeEntityKind::Area => {
                        let area = file_to_area(&t.anchor_file_id);
                        if let Some(&idx) = entity_to_idx.get(&area) {
                            if interested_entities.contains(&idx) {
                                obs_meta
                                    .entry(idx)
                                    .or_insert((t.historical_path.as_str(), t.mapping_basis));
                            }
                        }
                        continue;
                    }
                };
                if let Some(&idx) = entity_to_idx.get(entity_id) {
                    if interested_entities.contains(&idx) {
                        obs_meta
                            .entry(idx)
                            .or_insert((t.historical_path.as_str(), t.mapping_basis));
                    }
                }
            }

            if obs_meta.len() < 2 {
                continue;
            }
            for ((idx_a, idx_b), slot) in &selected_lookup {
                let ev_vec = &mut selected_evidence[*slot];
                if ev_vec.len() >= MAX_EVIDENCE_PER_PAIR {
                    continue;
                }
                if let (Some((pa, ba)), Some((pb, bb))) = (obs_meta.get(idx_a), obs_meta.get(idx_b))
                {
                    ev_vec.push(CochangeEvidenceItem {
                        commit_sha: obs.commit_sha.clone(),
                        committed_at: obs.committed_at.clone(),
                        summary: obs.summary.clone(),
                        entity_a_path: (*pa).to_string(),
                        entity_b_path: (*pb).to_string(),
                        mapping_basis_a: (*ba).to_string(),
                        mapping_basis_b: (*bb).to_string(),
                    });
                }
            }
        }
    }

    let associations: Vec<CochangeAssociation> = candidates
        .into_iter()
        .zip(selected_evidence)
        .map(|(cand, evidence)| {
            let ea = &entity_ids[cand.idx_a];
            let eb = &entity_ids[cand.idx_b];
            let na = entity_touches[cand.idx_a];
            let nb = entity_touches[cand.idx_b];
            CochangeAssociation {
                pair_id: canonical_pair_id(ea, eb),
                entity_a: ea.clone(),
                entity_b: eb.clone(),
                changes_a: na,
                changes_b: nb,
                shared_changes: cand.shared,
                jaccard: round_ratio(cand.shared, cand.union),
                a_conditioned_fraction: round_ratio(cand.shared, na),
                b_conditioned_fraction: round_ratio(cand.shared, nb),
                evidence_count: cand.shared,
                evidence_truncated: cand.shared > evidence.len(),
                evidence,
            }
        })
        .collect();
    let returned = associations.len();

    let entity_touch_count = query.canonical_entity_id.as_ref().map(|id| {
        entity_to_idx
            .get(id)
            .map(|&idx| entity_touches[idx])
            .unwrap_or(0)
    });

    let status = if sample.sample.included_commits < 2
        || (sample.sample.shallow && sample.sample.included_commits < min_support)
    {
        CochangeStatus::InsufficientHistory
    } else {
        CochangeStatus::Available
    };

    let mut sample_meta = sample.sample.clone();
    let mut limitations = vec![
        "Historical co-change is empirical correlation in Git history, not proof of static dependency, runtime execution, or causality.".to_string(),
        "First-parent traversal excludes side-branch-only commits, merge commits, initial root commits, broad commits, and uncommitted working-tree edits.".to_string(),
    ];
    if sample_meta.shallow {
        limitations.push(
            "Repository is a shallow clone; history stops at the shallow boundary.".to_string(),
        );
    }
    if sample_meta.unresolved_lineage_count > 0 {
        limitations.push(format!(
            "{} rename/collision lineage transition(s) could not be safely bridged and were stopped at the boundary.",
            sample_meta.unresolved_lineage_count
        ));
    }
    if intermediate_truncated {
        sample_meta.scan_truncated = true;
        sample_meta.result_completeness = ResultCompleteness::PartialTruncated;
        limitations.push(format!(
            "Distinct entity pair tracking reached the intermediate budget ({pair_budget} pairs); lower-frequency new pairs beyond the budget were omitted."
        ));
    }
    if work_truncated {
        sample_meta.scan_truncated = true;
        sample_meta.result_completeness = ResultCompleteness::PartialTruncated;
        limitations.push(format!(
            "Pair enumeration reached the computational work budget ({work_budget} operations across {processed_observations} of {} observations); ranking is partial.",
            sample.observations.len()
        ));
    }

    HistoricalAssociationResponse {
        schema_version: COCHANGE_SCHEMA_VERSION.to_string(),
        repository_id: repository_id.to_string(),
        query: CochangeQueryInfo {
            entity_kind: query.entity_kind,
            canonical_entity_id: query.canonical_entity_id.clone(),
            requested_commits: sample_meta.requested_commits,
            min_support,
            limit,
        },
        sample: sample_meta,
        entity_touch_count,
        status,
        associations,
        total_matching,
        returned,
        result_truncated,
        limitations,
    }
}
