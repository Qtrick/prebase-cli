use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use prebase_core::index::GraphIndex;
use prebase_core::is_safe_relative_path;
use prebase_core::model::{FileKind, GraphSnapshot, NodeAnalysisStatus, PathDirection};
use prebase_core::scanner::RepositoryScanner;
use prebase_git::{
    is_valid_commit_hash, CommitGroupingScope, ComparisonFileEntry, ComparisonFileStatus,
    ComparisonMode, GitTreeEntry,
};
use prebase_parser::ast::{ExtractedSymbol, SourceParser};

use crate::ai::context::{
    compute_payload_digest, contains_suspected_secret, read_committed_file_strict,
    read_working_tree_file_strict, take_bounded_line_excerpt, BuiltEvidenceBundle,
    MAX_AI_EVIDENCE_ITEMS, MAX_AI_SOURCE_EXCERPT_BYTES, MAX_AI_SOURCE_EXCERPT_LINES,
    MAX_AI_TOTAL_EVIDENCE_BYTES,
};
use crate::ai::types::{
    AiContextSelector, AiError, AiErrorCode, AiTaskKind, AreaScopeInput, ChatHistoryTurn,
    CommitGroupingScopeKind, DiagnosticMode, EvidenceItem, EvidenceItemKind, EvidenceManifest,
    EvidenceOmission, GraphContextReference, MAX_GROUPING_COMMITS, MAX_GROUPING_FILES_PER_COMMIT,
};
use crate::state::AppState;

const PROMPT_OVERHEAD_TOKENS: u32 = 450;
const MAX_AREA_SELECTOR_PATHS: usize = 200;
const MAX_DIFF_PATCH_BYTES: usize = 3 * 1024;

pub(crate) struct ResolvedPairChatContext {
    pub(crate) context: AiContextSelector,
    pub(crate) label: String,
    pub(crate) comparison: prebase_git::BranchComparisonResult,
}

pub(crate) struct ResolvedParentChatContext {
    pub(crate) context: AiContextSelector,
    pub(crate) label: String,
    pub(crate) comparison: prebase_git::CommitComparisonResult,
    pub(crate) commit_details: prebase_git::CommitDetails,
}

pub(crate) struct ResolvedMultiChatContext {
    pub(crate) context: AiContextSelector,
    pub(crate) label: String,
    pub(crate) reference_commit: String,
    pub(crate) candidate_commits: Vec<String>,
    pub(crate) semantics: String,
}

pub(crate) struct ResolvedHistoryChatContext {
    pub(crate) context: AiContextSelector,
    pub(crate) label: String,
    pub(crate) scope_kind: CommitGroupingScopeKind,
    pub(crate) anchor_commit: Option<String>,
    pub(crate) file_filter: Option<String>,
    pub(crate) commit_ids: Vec<String>,
}

pub(crate) enum ResolvedChatContext {
    Single(ResolvedSingleContext),
    Pair(ResolvedPairChatContext),
    Parent(Box<ResolvedParentChatContext>),
    Multi(ResolvedMultiChatContext),
    History(ResolvedHistoryChatContext),
}

impl ResolvedChatContext {
    pub(crate) fn context_selector(&self) -> &AiContextSelector {
        match self {
            Self::Single(s) => &s.context,
            Self::Pair(p) => &p.context,
            Self::Parent(p) => &p.context,
            Self::Multi(m) => &m.context,
            Self::History(h) => &h.context,
        }
    }

    pub(crate) fn label(&self) -> &str {
        match self {
            Self::Single(s) => &s.label,
            Self::Pair(p) => &p.label,
            Self::Parent(p) => &p.label,
            Self::Multi(m) => &m.label,
            Self::History(h) => &h.label,
        }
    }
}

pub(crate) async fn resolve_chat_context(
    state: &Arc<AppState>,
    context: &AiContextSelector,
) -> Result<ResolvedChatContext, AiError> {
    match context {
        AiContextSelector::WorkingTree { .. } | AiContextSelector::Committed { .. } => Ok(
            ResolvedChatContext::Single(resolve_single_context(state, context).await?),
        ),
        AiContextSelector::BranchComparison {
            base_commit,
            target_commit,
            effective_base_commit,
            effective_target_commit,
            mode,
            selected_merge_base,
        } => {
            if !is_valid_commit_hash(base_commit) || !is_valid_commit_hash(target_commit) {
                return Err(AiError::new(
                    AiErrorCode::ContextUnavailable,
                    "Comparison chat requires full base and target commit SHAs.",
                    false,
                    "Refresh comparison and retry.",
                ));
            }
            let git = state.git_engine.clone();
            let b = base_commit.clone();
            let t = target_commit.clone();
            let mb = selected_merge_base.clone();
            let cmp_mode = *mode;
            let cmp = tokio::task::spawn_blocking(move || {
                git.compare_commits(
                    &b,
                    &t,
                    cmp_mode,
                    mb.as_deref(),
                    &RepositoryScanner::is_excluded_relative_path,
                )
            })
            .await
            .map_err(|_| {
                AiError::new(
                    AiErrorCode::InternalError,
                    "Comparison worker failed.",
                    false,
                    "Retry.",
                )
            })?
            .map_err(|_| {
                AiError::new(
                    AiErrorCode::ContextUnavailable,
                    "Requested comparison commits are unavailable in this repository.",
                    false,
                    "Refresh comparison or select available commits.",
                )
            })?;

            if cmp.effective_base_commit != *effective_base_commit
                || cmp.effective_target_commit != *effective_target_commit
            {
                return Err(AiError::new(
                    AiErrorCode::ContextStale,
                    "Comparison effective endpoints no longer match the server-resolved comparison.",
                    false,
                    "Refresh comparison and start a new chat on the updated view.",
                ));
            }

            let short_b = &cmp.effective_base_commit[..cmp.effective_base_commit.len().min(7)];
            let short_t = &cmp.effective_target_commit[..cmp.effective_target_commit.len().min(7)];
            let mode_label = match cmp.mode {
                ComparisonMode::TipToTip => "Comparison",
                ComparisonMode::BaseSinceDivergence => "Base since common ancestor",
                ComparisonMode::CompareSinceDivergence => "Target since common ancestor",
            };
            let label = format!("{mode_label}: {short_b} -> {short_t}");

            Ok(ResolvedChatContext::Pair(ResolvedPairChatContext {
                context: AiContextSelector::BranchComparison {
                    base_commit: cmp.base_commit.clone(),
                    target_commit: cmp.target_commit.clone(),
                    effective_base_commit: cmp.effective_base_commit.clone(),
                    effective_target_commit: cmp.effective_target_commit.clone(),
                    mode: cmp.mode,
                    selected_merge_base: cmp.selected_merge_base.clone(),
                },
                label,
                comparison: cmp,
            }))
        }
        AiContextSelector::CommitComparison {
            commit_hash,
            selected_parent_hash,
            is_root_commit,
        } => {
            if !is_valid_commit_hash(commit_hash) {
                return Err(AiError::new(
                    AiErrorCode::ContextUnavailable,
                    "Commit comparison chat requires a valid full commit SHA.",
                    false,
                    "Select an available commit.",
                ));
            }
            if let Some(p) = selected_parent_hash.as_deref() {
                if !is_valid_commit_hash(p) {
                    return Err(AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Selected parent commit SHA is invalid.",
                        false,
                        "Select a valid parent commit.",
                    ));
                }
            }

            let git = state.git_engine.clone();
            let ch = commit_hash.clone();
            let sp = selected_parent_hash.clone();
            let (cmp, details) = tokio::task::spawn_blocking(move || {
                let details = git.get_commit_details(&ch)?;
                let parent_idx = match sp.as_deref() {
                    Some(p) => {
                        let idx = details
                            .parent_hashes
                            .iter()
                            .position(|h| h == p)
                            .ok_or_else(|| prebase_git::GitError::InvalidRevision(p.to_string()))?;
                        Some(idx)
                    }
                    None => None,
                };
                let cmp = git.get_commit_comparison(
                    &ch,
                    parent_idx,
                    &RepositoryScanner::is_excluded_relative_path,
                )?;
                Ok::<_, prebase_git::GitError>((cmp, details))
            })
            .await
            .map_err(|_| {
                AiError::new(
                    AiErrorCode::InternalError,
                    "Commit comparison worker failed.",
                    false,
                    "Retry.",
                )
            })?
            .map_err(|_| {
                AiError::new(
                    AiErrorCode::ContextUnavailable,
                    "Requested commit or parent is unavailable.",
                    false,
                    "Select an available commit.",
                )
            })?;

            if cmp.is_root_commit != *is_root_commit {
                return Err(AiError::new(
                    AiErrorCode::ContextStale,
                    "Commit parent structure does not match the pinned selector.",
                    false,
                    "Refresh commit comparison.",
                ));
            }

            let short_c = &cmp.commit_hash[..cmp.commit_hash.len().min(7)];
            let parent_desc = match &cmp.selected_parent_hash {
                Some(p) => format!("parent {}", &p[..p.len().min(7)]),
                None => "empty tree (root commit)".to_string(),
            };
            let label = format!("Commit {short_c} vs {parent_desc}");

            Ok(ResolvedChatContext::Parent(Box::new(
                ResolvedParentChatContext {
                    context: AiContextSelector::CommitComparison {
                        commit_hash: cmp.commit_hash.clone(),
                        selected_parent_hash: cmp.selected_parent_hash.clone(),
                        is_root_commit: cmp.is_root_commit,
                    },
                    label,
                    comparison: cmp,
                    commit_details: details,
                },
            )))
        }
        AiContextSelector::MultiBranchComparison {
            reference_commit,
            candidate_commits,
            semantics,
        } => {
            if !is_valid_commit_hash(reference_commit)
                || candidate_commits.is_empty()
                || candidate_commits.len() > 8
                || candidate_commits.iter().any(|c| !is_valid_commit_hash(c))
            {
                return Err(AiError::new(
                    AiErrorCode::ContextUnavailable,
                    "Multi-branch chat requires a valid reference commit and 1-8 candidate commits.",
                    false,
                    "Refresh multi-branch comparison and retry.",
                ));
            }
            let git = state.git_engine.clone();
            let ref_c = reference_commit.clone();
            let cands = candidate_commits.clone();
            tokio::task::spawn_blocking(move || {
                git.get_commit_details(&ref_c)?;
                for c in &cands {
                    git.get_commit_details(c)?;
                }
                Ok::<_, prebase_git::GitError>(())
            })
            .await
            .map_err(|_| {
                AiError::new(
                    AiErrorCode::InternalError,
                    "Multi-branch validation worker failed.",
                    false,
                    "Retry.",
                )
            })?
            .map_err(|_| {
                AiError::new(
                    AiErrorCode::ContextUnavailable,
                    "One or more multi-branch commits are unavailable.",
                    false,
                    "Refresh branches and retry.",
                )
            })?;

            let short_r = &reference_commit[..reference_commit.len().min(7)];
            let label = format!(
                "Multi-branch ({semantics}): {short_r} vs {} candidate(s)",
                candidate_commits.len()
            );
            Ok(ResolvedChatContext::Multi(ResolvedMultiChatContext {
                context: context.clone(),
                label,
                reference_commit: reference_commit.clone(),
                candidate_commits: candidate_commits.clone(),
                semantics: semantics.clone(),
            }))
        }
        AiContextSelector::CommitHistoryScope {
            scope_kind,
            anchor_commit,
            base_commit,
            target_commit,
            file_filter,
            commit_ids,
        } => {
            if commit_ids.is_empty()
                || commit_ids.len() > 200
                || commit_ids.iter().any(|c| !is_valid_commit_hash(c))
            {
                return Err(AiError::new(
                    AiErrorCode::ContextUnavailable,
                    "History scope chat requires 1-200 valid commit IDs.",
                    false,
                    "Select a valid commit history scope.",
                ));
            }
            if let Some(fp) = file_filter.as_deref() {
                if !is_safe_relative_path(fp) || RepositoryScanner::is_excluded_relative_path(fp) {
                    return Err(AiError::new(
                        AiErrorCode::NoEligibleEvidence,
                        "History file filter is excluded or invalid.",
                        false,
                        "Select a non-excluded repository path.",
                    ));
                }
            }
            for opt_sha in [
                anchor_commit.as_deref(),
                base_commit.as_deref(),
                target_commit.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                if !is_valid_commit_hash(opt_sha) {
                    return Err(AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "History scope anchor or endpoint commit SHA is invalid.",
                        false,
                        "Refresh History and retry.",
                    ));
                }
            }

            let git = state.git_engine.clone();
            let first_id = commit_ids[0].clone();
            tokio::task::spawn_blocking(move || git.get_commit_details(&first_id))
                .await
                .map_err(|_| {
                    AiError::new(
                        AiErrorCode::InternalError,
                        "History scope worker failed.",
                        false,
                        "Retry.",
                    )
                })?
                .map_err(|_| {
                    AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Captured history commits are unavailable in this repository.",
                        false,
                        "Reload History and retry.",
                    )
                })?;

            let label = match scope_kind {
                CommitGroupingScopeKind::LoadedHistory => {
                    format!("History scope ({} commits)", commit_ids.len())
                }
                CommitGroupingScopeKind::ComparisonUnique => {
                    format!("Comparison commits ({} commits)", commit_ids.len())
                }
            };
            Ok(ResolvedChatContext::History(ResolvedHistoryChatContext {
                context: context.clone(),
                label,
                scope_kind: *scope_kind,
                anchor_commit: anchor_commit.clone(),
                file_filter: file_filter.clone(),
                commit_ids: commit_ids.clone(),
            }))
        }
        AiContextSelector::Synthetic => Err(AiError::new(
            AiErrorCode::ContextUnavailable,
            "Synthetic diagnostic context cannot be used for repository chat.",
            false,
            "Open a repository view, commit, or comparison to ask questions.",
        )),
    }
}

pub(crate) struct ResolvedSingleContext {
    pub(crate) context: AiContextSelector,
    pub(crate) label: String,
    pub(crate) tree_id: Option<String>,
    pub(crate) snapshot: Arc<GraphSnapshot>,
    pub(crate) index: Arc<GraphIndex>,
    pub(crate) tree_entries: Option<Arc<HashMap<String, GitTreeEntry>>>,
}

pub(crate) async fn resolve_single_context(
    state: &Arc<AppState>,
    context: &AiContextSelector,
) -> Result<ResolvedSingleContext, AiError> {
    match context {
        AiContextSelector::Committed { commit_id } => {
            let trimmed = commit_id.trim();
            if !is_valid_commit_hash(trimmed) {
                return Err(AiError::new(
                    AiErrorCode::ContextUnavailable,
                    "Committed AI context requires a valid full commit SHA.",
                    false,
                    "Select a committed branch revision and prepare again.",
                ));
            }
            let cached = state
                .get_or_analyze_revision(trimmed)
                .await
                .map_err(|(_, msg)| {
                    AiError::new(
                        AiErrorCode::ContextUnavailable,
                        format!("Requested committed revision unavailable: {msg}"),
                        false,
                        "Refresh branches or select an available revision.",
                    )
                })?;
            if cached.snapshot.repository_id != state.repo_id {
                return Err(AiError::new(
                    AiErrorCode::ContextUnavailable,
                    "Revision snapshot repository identity mismatch.",
                    false,
                    "Reload the workspace.",
                ));
            }
            let short = &cached.commit_id[..cached.commit_id.len().min(7)];
            Ok(ResolvedSingleContext {
                context: AiContextSelector::Committed {
                    commit_id: cached.commit_id.clone(),
                },
                label: format!("Committed {short}"),
                tree_id: Some(cached.tree_id.clone()),
                snapshot: cached.snapshot.clone(),
                index: cached.index.clone(),
                tree_entries: Some(cached.tree_entries.clone()),
            })
        }
        AiContextSelector::WorkingTree { published_revision } => {
            let published = state.get_published().ok_or_else(|| {
                AiError::new(
                    AiErrorCode::ContextUnavailable,
                    "Working tree analysis is not ready yet.",
                    true,
                    "Wait for indexing to finish and retry.",
                )
            })?;
            if published.revision != *published_revision {
                return Err(AiError::new(
                    AiErrorCode::ContextStale,
                    format!(
                        "Working tree analysis advanced from r{} to r{}.",
                        published_revision, published.revision
                    ),
                    false,
                    "Prepare again against the latest working tree.",
                ));
            }
            Ok(ResolvedSingleContext {
                context: AiContextSelector::WorkingTree {
                    published_revision: published.revision,
                },
                label: format!("Working tree (r{})", published.revision),
                tree_id: None,
                snapshot: published.snapshot.clone(),
                index: published.index.clone(),
                tree_entries: None,
            })
        }
        _ => Err(AiError::new(
            AiErrorCode::ContextUnavailable,
            "Invalid context selector for single-revision task.",
            false,
            "Switch to a working-tree or committed branch view.",
        )),
    }
}

pub(crate) async fn read_context_file(
    state: &Arc<AppState>,
    resolved: &ResolvedSingleContext,
    rel_path: &str,
) -> Result<(String, String), String> {
    if !is_safe_relative_path(rel_path) || RepositoryScanner::is_excluded_relative_path(rel_path) {
        return Err("Excluded or invalid path".to_string());
    }
    match (&resolved.context, &resolved.tree_entries) {
        (AiContextSelector::Committed { .. }, Some(entries)) => {
            read_committed_file_strict(state, entries, rel_path).await
        }
        (AiContextSelector::WorkingTree { .. }, None) => {
            read_working_tree_file_strict(&state.root_path, rel_path)
        }
        _ => Err("Invalid context state".to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
fn push_screened_excerpt(
    items: &mut Vec<EvidenceItem>,
    omissions: &mut Vec<EvidenceOmission>,
    working_tree_file_digests: &mut Vec<(String, String)>,
    total_bytes: &mut usize,
    source_bytes: &mut usize,
    source_file_count: &mut usize,
    is_working_tree: bool,
    active_key_canary: Option<&str>,
    kind: EvidenceItemKind,
    rel_path: &str,
    full_text: &str,
    file_digest: String,
    reason: &str,
) {
    let (excerpt, start_line, end_line) = take_bounded_line_excerpt(
        full_text,
        MAX_AI_SOURCE_EXCERPT_LINES,
        MAX_AI_SOURCE_EXCERPT_BYTES,
    );
    let excerpt_len = excerpt.len();
    if push_screened_text_item(
        items,
        omissions,
        total_bytes,
        active_key_canary,
        kind,
        Some(rel_path.to_string()),
        Some(start_line),
        Some(end_line),
        Some(file_digest.clone()),
        excerpt,
        reason,
    ) {
        *source_bytes += excerpt_len;
        *source_file_count += 1;
        if is_working_tree {
            working_tree_file_digests.push((rel_path.to_string(), file_digest));
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn push_screened_text_item(
    items: &mut Vec<EvidenceItem>,
    omissions: &mut Vec<EvidenceOmission>,
    total_bytes: &mut usize,
    active_key_canary: Option<&str>,
    kind: EvidenceItemKind,
    path: Option<String>,
    start_line: Option<u32>,
    end_line: Option<u32>,
    content_digest: Option<String>,
    text: String,
    reason: &str,
) -> bool {
    if items.len() >= MAX_AI_EVIDENCE_ITEMS {
        omissions.push(EvidenceOmission {
            label: None,
            reason: "Candidate omitted at item cap".to_string(),
        });
        return false;
    }
    if contains_suspected_secret(&text, active_key_canary)
        || path
            .as_deref()
            .is_some_and(|p| contains_suspected_secret(p, active_key_canary))
    {
        omissions.push(EvidenceOmission {
            label: None,
            reason: "Candidate evidence withheld by secret screening".to_string(),
        });
        return false;
    }
    if *total_bytes + text.len() > MAX_AI_TOTAL_EVIDENCE_BYTES {
        omissions.push(EvidenceOmission {
            label: path,
            reason: "Candidate evidence exceeded byte budget".to_string(),
        });
        return false;
    }
    *total_bytes += text.len();
    let id = format!("e{}", items.len() + 1);
    items.push(EvidenceItem {
        id,
        kind,
        path,
        start_line,
        end_line,
        side: None,
        commit_id: None,
        content_digest,
        text,
        reason: reason.to_string(),
    });
    true
}

fn take_bounded_line_window(
    text: &str,
    start_line_1based: usize,
    max_lines: usize,
    max_bytes: usize,
) -> Option<(String, u32, u32)> {
    let all_lines: Vec<&str> = text.split_inclusive('\n').collect();
    if all_lines.is_empty() || start_line_1based == 0 || start_line_1based > all_lines.len() {
        return None;
    }
    let start_idx = start_line_1based - 1;
    let mut out = String::new();
    let mut lines_taken = 0usize;
    for raw_line in &all_lines[start_idx..] {
        if lines_taken >= max_lines {
            break;
        }
        let line_clean = raw_line.trim_end_matches(&['\r', '\n'][..]);
        let needed = if out.is_empty() {
            line_clean.len()
        } else {
            line_clean.len() + 1
        };
        if out.len() + needed > max_bytes {
            if out.is_empty() {
                let mut end = max_bytes.min(line_clean.len());
                while end > 0 && !line_clean.is_char_boundary(end) {
                    end -= 1;
                }
                if end == 0 {
                    return None;
                }
                out.push_str(&line_clean[..end]);
                lines_taken = 1;
            }
            break;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(line_clean);
        lines_taken += 1;
    }
    if lines_taken == 0 {
        return None;
    }
    let end_line = (start_idx + lines_taken) as u32;
    Some((out, start_line_1based as u32, end_line))
}

fn file_area_prefix(rel_path: &str) -> String {
    let parts: Vec<&str> = rel_path.split('/').collect();
    if parts.len() <= 1 {
        "(root)".to_string()
    } else if parts.len() >= 3 && matches!(parts[0], "crates" | "packages" | "apps" | "frontend") {
        format!("{}/{}", parts[0], parts[1])
    } else {
        parts[0].to_string()
    }
}

pub async fn prepare_file_overview_bundle(
    state: &Arc<AppState>,
    context: &AiContextSelector,
    target_file: &str,
    input_token_budget: u32,
    output_token_budget: u32,
    active_key_canary: Option<&str>,
) -> Result<BuiltEvidenceBundle, AiError> {
    let trimmed = target_file.trim();
    if trimmed.is_empty()
        || !is_safe_relative_path(trimmed)
        || RepositoryScanner::is_excluded_relative_path(trimmed)
    {
        return Err(AiError::new(
            AiErrorCode::NoEligibleEvidence,
            "Target file path is invalid or excluded from analysis.",
            false,
            "Select an analyzed repository file.",
        ));
    }

    let resolved = resolve_single_context(state, context).await?;
    let is_wt = matches!(resolved.context, AiContextSelector::WorkingTree { .. });

    let node = resolved.index.get_file_by_path(trimmed).ok_or_else(|| {
        AiError::new(
            AiErrorCode::ContextStale,
            "Selected file was not found in the active snapshot.",
            false,
            "Refresh or select a file present in this revision.",
        )
    })?;

    if node.analysis_status == NodeAnalysisStatus::Excluded {
        return Err(AiError::new(
            AiErrorCode::NoEligibleEvidence,
            "Excluded files cannot be sent to AI.",
            false,
            "Select a non-excluded file.",
        ));
    }

    let canonical_path = node.relative_path.clone();
    if !is_safe_relative_path(&canonical_path)
        || RepositoryScanner::is_excluded_relative_path(&canonical_path)
        || contains_suspected_secret(&canonical_path, active_key_canary)
    {
        return Err(AiError::new(
            AiErrorCode::NoEligibleEvidence,
            "Target file path failed security or secret screening.",
            false,
            "Select a non-excluded file.",
        ));
    }

    let mut items = Vec::new();
    let mut omissions = Vec::new();
    let mut working_tree_file_digests = Vec::new();
    let mut total_bytes = 0usize;
    let mut source_bytes = 0usize;
    let mut source_file_count = 0usize;

    let area_label = file_area_prefix(&canonical_path);
    let mut meta_lines = vec![
        format!("path: {canonical_path}"),
        format!("language: {}", node.language),
        format!("file_kind: {:?}", node.file_kind),
        format!("analysis_status: {:?}", node.analysis_status),
        format!("size_bytes: {}", node.size_bytes),
        format!("structural_area_path_group: {area_label}"),
        format!("direct_dependencies: {}", node.direct_dependency_count),
        format!("direct_dependents: {}", node.direct_dependent_count),
        format!("context: {}", resolved.label),
    ];
    if is_wt {
        meta_lines.push("context_note: Live working tree is mutable; static graph reflects last published revision.".to_string());
    }
    let meta_text = meta_lines.join("\n");
    if !push_screened_text_item(
        &mut items,
        &mut omissions,
        &mut total_bytes,
        active_key_canary,
        EvidenceItemKind::FileMetadata,
        Some(canonical_path.clone()),
        None,
        None,
        None,
        meta_text,
        "Authoritative target file identity and structural metrics",
    ) {
        return Err(AiError::new(
            AiErrorCode::NoEligibleEvidence,
            "Target file metadata failed screening or budget limits.",
            false,
            "Select a different file.",
        ));
    }

    let mut target_total_lines = 0usize;
    let mut target_lines_represented = 0usize;
    let mut symbol_parse_note = "not_applicable".to_string();
    let mut extracted_symbols: Vec<ExtractedSymbol> = Vec::new();

    match read_context_file(state, &resolved, &canonical_path).await {
        Ok((full_text, file_digest)) => {
            target_total_lines = full_text.lines().count().max(1);
            if is_wt {
                working_tree_file_digests.push((canonical_path.clone(), file_digest.clone()));
            }

            if let Some(indexed_facts) = resolved.index.get_symbol_facts(&canonical_path) {
                extracted_symbols = indexed_facts
                    .definitions
                    .iter()
                    .take(12)
                    .map(|d| ExtractedSymbol {
                        name: d.name.clone(),
                        kind: match d.kind.as_str() {
                            "fn" => "fn",
                            "struct" => "struct",
                            "enum" => "enum",
                            "trait" => "trait",
                            "type" => "type",
                            "mod" => "mod",
                            "impl" => "impl",
                            "class" => "class",
                            "interface" => "interface",
                            "const" => "const",
                            "method" => "method",
                            _ => "function",
                        },
                        start_line: d.start_line,
                        end_line: d.end_line,
                        is_exported: d.is_exported,
                    })
                    .collect();
                symbol_parse_note = if extracted_symbols.is_empty() {
                    "none_detected".to_string()
                } else {
                    format!("{} indexed symbols", extracted_symbols.len())
                };
            } else {
                let ext = std::path::Path::new(&canonical_path)
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| format!(".{}", e.to_ascii_lowercase()))
                    .unwrap_or_default();

                let text_for_parse = full_text.clone();
                let ext_for_parse = ext.clone();
                let sym_res = tokio::task::spawn_blocking(move || {
                    let mut parser = SourceParser::new();
                    parser.extract_file_symbols(&ext_for_parse, &text_for_parse, 12)
                })
                .await;

                match sym_res {
                    Ok(Ok((syms, has_errors))) => {
                        extracted_symbols = syms;
                        symbol_parse_note = if extracted_symbols.is_empty() {
                            if has_errors {
                                "partial_syntax_no_symbols".to_string()
                            } else {
                                "none_detected".to_string()
                            }
                        } else if has_errors {
                            format!(
                                "{} symbols (partial syntax errors)",
                                extracted_symbols.len()
                            )
                        } else {
                            format!("{} symbols", extracted_symbols.len())
                        };
                    }
                    Ok(Err(_)) | Err(_) => {
                        symbol_parse_note = "parse_timeout_or_error".to_string();
                    }
                }
            }

            // Window 1: head of target file
            let (head_excerpt, head_start, head_end) = take_bounded_line_excerpt(
                &full_text,
                MAX_AI_SOURCE_EXCERPT_LINES,
                MAX_AI_SOURCE_EXCERPT_BYTES,
            );
            if push_screened_text_item(
                &mut items,
                &mut omissions,
                &mut total_bytes,
                active_key_canary,
                EvidenceItemKind::SourceExcerpt,
                Some(canonical_path.clone()),
                Some(head_start),
                Some(head_end),
                Some(file_digest.clone()),
                head_excerpt.clone(),
                "Target file source head excerpt",
            ) {
                source_bytes += head_excerpt.len();
                source_file_count += 1;
                target_lines_represented += (head_end - head_start + 1) as usize;
            }

            // Window 2: later meaningful symbol or definition window beyond head_end
            if target_total_lines > head_end as usize {
                let later_anchor = extracted_symbols
                    .iter()
                    .find(|s| s.start_line > head_end && s.is_exported)
                    .or_else(|| extracted_symbols.iter().find(|s| s.start_line > head_end))
                    .map(|s| s.start_line as usize)
                    .unwrap_or_else(|| (head_end as usize + 1).max(target_total_lines / 2));
                if let Some((win2, w2_start, w2_end)) = take_bounded_line_window(
                    &full_text,
                    later_anchor,
                    MAX_AI_SOURCE_EXCERPT_LINES,
                    MAX_AI_SOURCE_EXCERPT_BYTES,
                ) {
                    if push_screened_text_item(
                        &mut items,
                        &mut omissions,
                        &mut total_bytes,
                        active_key_canary,
                        EvidenceItemKind::SourceExcerpt,
                        Some(canonical_path.clone()),
                        Some(w2_start),
                        Some(w2_end),
                        Some(file_digest),
                        win2.clone(),
                        "Target file later implementation/definition window",
                    ) {
                        source_bytes += win2.len();
                        target_lines_represented += (w2_end - w2_start + 1) as usize;
                    }
                }
            }

            if !extracted_symbols.is_empty() {
                let sym_lines: Vec<String> = extracted_symbols
                    .iter()
                    .map(|s| {
                        format!(
                            "{} `{}` (L{}-L{}{})",
                            s.kind,
                            s.name,
                            s.start_line,
                            s.end_line,
                            if s.is_exported { ", exported/pub" } else { "" }
                        )
                    })
                    .collect();
                push_screened_text_item(
                    &mut items,
                    &mut omissions,
                    &mut total_bytes,
                    active_key_canary,
                    EvidenceItemKind::SymbolDefinition,
                    Some(canonical_path.clone()),
                    None,
                    None,
                    None,
                    sym_lines.join("\n"),
                    "Tree-sitter extracted symbol definitions for target file",
                );
            }
        }
        Err(reason) => {
            omissions.push(EvidenceOmission {
                label: Some(canonical_path.clone()),
                reason: format!("Target source unavailable: {reason}"),
            });
        }
    }

    // Confirmed direct incoming & outgoing edges (deterministically sorted)
    let mut incoming_edges = resolved.index.get_incoming_edges(&node.id);
    incoming_edges.sort_by(|a, b| a.source_file_id.cmp(&b.source_file_id));
    let total_incoming = incoming_edges.len();

    let mut outgoing_edges = resolved.index.get_outgoing_edges(&node.id);
    outgoing_edges.sort_by(|a, b| a.target_file_id.cmp(&b.target_file_id));
    let total_outgoing = outgoing_edges.len();

    let mut edge_lines = Vec::new();
    let mut first_consumer_path: Option<String> = None;
    for edge in incoming_edges.iter().take(8) {
        if let Some(src_node) = resolved.index.get_file(&edge.source_file_id) {
            if is_safe_relative_path(&src_node.relative_path)
                && !RepositoryScanner::is_excluded_relative_path(&src_node.relative_path)
            {
                if first_consumer_path.is_none() {
                    first_consumer_path = Some(src_node.relative_path.clone());
                }
                let ev = edge.evidence.first();
                edge_lines.push(format!(
                    "INCOMING consumer: {} -> {} ({:?}, type_only={}, spec={}, L{})",
                    src_node.relative_path,
                    canonical_path,
                    edge.relationship_kind,
                    ev.is_some_and(|e| e.is_type_only),
                    ev.map(|e| e.import_specifier.as_str()).unwrap_or("?"),
                    ev.map(|e| e.line).unwrap_or(0),
                ));
            }
        }
    }
    for edge in outgoing_edges.iter().take(8) {
        if let Some(dst_node) = resolved.index.get_file(&edge.target_file_id) {
            if is_safe_relative_path(&dst_node.relative_path)
                && !RepositoryScanner::is_excluded_relative_path(&dst_node.relative_path)
            {
                let ev = edge.evidence.first();
                edge_lines.push(format!(
                    "OUTGOING dependency: {} -> {} ({:?}, type_only={}, spec={}, L{})",
                    canonical_path,
                    dst_node.relative_path,
                    edge.relationship_kind,
                    ev.is_some_and(|e| e.is_type_only),
                    ev.map(|e| e.import_specifier.as_str()).unwrap_or("?"),
                    ev.map(|e| e.line).unwrap_or(0),
                ));
            }
        }
    }
    if !edge_lines.is_empty() {
        push_screened_text_item(
            &mut items,
            &mut omissions,
            &mut total_bytes,
            active_key_canary,
            EvidenceItemKind::DependencyRecord,
            Some(canonical_path.clone()),
            None,
            None,
            None,
            edge_lines.join("\n"),
            "Representative confirmed incoming and outgoing static dependency edges",
        );
    }

    // Authoritative bounded reverse-reachability impact witness (depth <= 5)
    let impact = resolved.index.analyze_impact(&node.id, 5);
    let impact_text = if let Some(ref imp) = impact {
        let runtime_count = imp
            .impacted_files
            .iter()
            .filter(|i| !i.is_type_only)
            .count();
        let type_only_count = imp.impacted_files.iter().filter(|i| i.is_type_only).count();
        let mut lines = vec![format!(
            "authoritative_static_impact (bounded max_depth=5): direct_dependents={}, transitive_dependents={}, total_impacted={}, runtime_relevant_sampled={}, type_only_sampled={}, is_part_of_cycle={}",
            imp.direct_dependents_count,
            imp.transitive_dependents_count,
            imp.total_impact_count,
            runtime_count,
            type_only_count,
            imp.is_part_of_cycle
        )];
        for item in imp.impacted_files.iter().take(5) {
            if is_safe_relative_path(&item.relative_path)
                && !RepositoryScanner::is_excluded_relative_path(&item.relative_path)
            {
                lines.push(format!(
                    "  impacted: {} (depth={}, type_only={})",
                    item.relative_path, item.depth, item.is_type_only
                ));
                let path_res = resolved.index.find_path(
                    &item.file_id,
                    &node.id,
                    PathDirection::Outgoing,
                    true,
                );
                if let Some(dep_path) = path_res.path() {
                    if dep_path.nodes.len() >= 2 {
                        let chain_paths: Vec<String> = dep_path
                            .nodes
                            .iter()
                            .filter_map(|id| resolved.index.get_file(id))
                            .filter(|n| {
                                is_safe_relative_path(&n.relative_path)
                                    && !RepositoryScanner::is_excluded_relative_path(
                                        &n.relative_path,
                                    )
                            })
                            .map(|n| n.relative_path.clone())
                            .collect();
                        if chain_paths.len() >= 2 {
                            lines.push(format!("    witness_path: {}", chain_paths.join(" -> ")));
                        }
                    }
                }
            }
        }
        lines.join("\n")
    } else {
        "authoritative_static_impact: No resolved internal dependents in analyzed graph and scope (static analysis only; does not prove zero runtime impact).".to_string()
    };
    push_screened_text_item(
        &mut items,
        &mut omissions,
        &mut total_bytes,
        active_key_canary,
        EvidenceItemKind::ImpactWitness,
        Some(canonical_path.clone()),
        None,
        None,
        None,
        impact_text,
        "Authoritative bounded reverse-reachability impact and witness paths",
    );

    // Optional product context: 1 direct consumer excerpt or nearest README/manifest
    let mut context_candidate_paths = Vec::new();
    if let Some(consumer) = first_consumer_path {
        context_candidate_paths.push((consumer, "Direct consumer file excerpt"));
    }
    if let Some(readme) = resolved.snapshot.nodes.iter().find(|n| {
        n.relative_path.eq_ignore_ascii_case("README.md") || n.relative_path.ends_with("/README.md")
    }) {
        context_candidate_paths.push((
            readme.relative_path.clone(),
            "Repository documentation intent",
        ));
    }
    for (ctx_path, ctx_reason) in context_candidate_paths.into_iter().take(2) {
        if ctx_path == canonical_path {
            continue;
        }
        if items.len() + 1 >= MAX_AI_EVIDENCE_ITEMS {
            break;
        }
        if let Ok((ctx_text, ctx_digest)) = read_context_file(state, &resolved, &ctx_path).await {
            push_screened_excerpt(
                &mut items,
                &mut omissions,
                &mut working_tree_file_digests,
                &mut total_bytes,
                &mut source_bytes,
                &mut source_file_count,
                is_wt,
                active_key_canary,
                if ctx_path.ends_with(".md") {
                    EvidenceItemKind::ManifestOrDoc
                } else {
                    EvidenceItemKind::SourceExcerpt
                },
                &ctx_path,
                &ctx_text,
                ctx_digest,
                ctx_reason,
            );
        }
    }

    // Coverage & Limitations record (never crowded out)
    let coverage_summary = format!(
        "Target `{canonical_path}`: {target_lines_represented}/{target_total_lines} lines sampled; symbols={symbol_parse_note}; sampled_incoming={}/{total_incoming}, sampled_outgoing={}/{total_outgoing}; repo_files={}. Static graph only; runtime calls and tests not verified.",
        total_incoming.min(8),
        total_outgoing.min(8),
        resolved.snapshot.nodes.len()
    );
    push_screened_text_item(
        &mut items,
        &mut omissions,
        &mut total_bytes,
        active_key_canary,
        EvidenceItemKind::AnalysisCoverage,
        Some(canonical_path.clone()),
        None,
        None,
        None,
        coverage_summary.clone(),
        "Analysis coverage, sampling bounds, and static limitations",
    );

    finalize_bundle(
        AiTaskKind::FileOverview,
        DiagnosticMode::Evidence,
        resolved.context,
        resolved.label,
        Some(canonical_path),
        resolved.tree_id,
        items,
        omissions,
        source_bytes,
        source_file_count,
        total_bytes,
        coverage_summary,
        input_token_budget,
        output_token_budget,
        working_tree_file_digests,
    )
}

#[allow(clippy::too_many_arguments)]
pub async fn prepare_analysis_issue_advice_bundle(
    state: &Arc<AppState>,
    context: &AiContextSelector,
    issue: &super::types::AnalysisIssueSpec,
    input_token_budget: u32,
    output_token_budget: u32,
    active_key_canary: Option<&str>,
) -> Result<BuiltEvidenceBundle, AiError> {
    let trimmed_path = issue.file_path.trim();
    if trimmed_path.is_empty()
        || !is_safe_relative_path(trimmed_path)
        || RepositoryScanner::is_excluded_relative_path(trimmed_path)
    {
        return Err(AiError::new(
            AiErrorCode::NoEligibleEvidence,
            "Selected issue file path is invalid or excluded from analysis.",
            false,
            "Select an analyzed repository issue.",
        ));
    }

    let resolved = resolve_single_context(state, context).await?;
    let is_wt = matches!(resolved.context, AiContextSelector::WorkingTree { .. });

    // Server-side authority: verify the requested issue actually exists in this exact snapshot.
    let matched_issue = resolved
        .snapshot
        .issues
        .iter()
        .find(|cand| {
            cand.file_path == trimmed_path
                && cand
                    .issue_kind
                    .replace('_', "")
                    .eq_ignore_ascii_case(&issue.issue_kind.trim().replace('_', ""))
                && cand.line == issue.line
                && cand.column == issue.column
        })
        .ok_or_else(|| {
            AiError::new(
                AiErrorCode::ContextStale,
                "Selected analysis issue was not found in the specified revision.",
                false,
                "Refresh Analysis to view current diagnostics.",
            )
        })?;

    let mut items: Vec<EvidenceItem> = Vec::new();
    let mut omissions: Vec<EvidenceOmission> = Vec::new();
    let mut working_tree_file_digests = Vec::new();
    let mut total_bytes: usize = 0;
    let mut source_bytes: usize = 0;
    let mut source_file_count: usize = 0;

    let node_meta = resolved.index.get_file_by_path(trimmed_path);
    let coverage_summary = format!(
        "Issue `{:?}` at `{}` line {:?} col {:?} in {}",
        matched_issue.issue_kind,
        matched_issue.file_path,
        matched_issue.line,
        matched_issue.column,
        resolved.label
    );

    let issue_record = format!(
        "issue_kind: {:?}\nfile_path: {}\nline: {:?}\ncolumn: {:?}\nmessage: {}\nnode_language: {}\nnode_status: {}",
        matched_issue.issue_kind,
        matched_issue.file_path,
        matched_issue.line,
        matched_issue.column,
        matched_issue.message,
        node_meta.map(|n| n.language.as_str()).unwrap_or("unknown"),
        node_meta
            .map(|n| format!("{:?}", n.analysis_status))
            .unwrap_or_else(|| "unavailable".to_string()),
    );

    push_screened_text_item(
        &mut items,
        &mut omissions,
        &mut total_bytes,
        active_key_canary,
        EvidenceItemKind::AnalysisCoverage,
        Some(trimmed_path.to_string()),
        matched_issue.line.map(|l| l as u32),
        matched_issue.line.map(|l| l as u32),
        None,
        issue_record,
        "Authoritative analysis issue record",
    );

    if node_meta.is_some() {
        match read_context_file(state, &resolved, trimmed_path).await {
            Ok((full_text, digest)) => {
                let all_lines: Vec<&str> = full_text.lines().collect();
                let target_line = matched_issue.line.unwrap_or(1).max(1);
                let start_idx = target_line.saturating_sub(16).min(all_lines.len());
                let end_idx = target_line.saturating_add(15).min(all_lines.len());
                let mut windowed = String::new();
                for (offset, line_str) in all_lines[start_idx..end_idx].iter().enumerate() {
                    let line_no = start_idx + offset + 1;
                    let formatted = format!("{line_no}: {line_str}\n");
                    if windowed.len() + formatted.len() > 4096 {
                        break;
                    }
                    windowed.push_str(&formatted);
                }
                if !windowed.is_empty() {
                    push_screened_excerpt(
                        &mut items,
                        &mut omissions,
                        &mut working_tree_file_digests,
                        &mut total_bytes,
                        &mut source_bytes,
                        &mut source_file_count,
                        is_wt,
                        active_key_canary,
                        EvidenceItemKind::SourceExcerpt,
                        trimmed_path,
                        &windowed,
                        digest,
                        "Bounded local source excerpt around reported issue line",
                    );
                }
            }
            Err(_) => {
                omissions.push(EvidenceOmission {
                    label: Some(trimmed_path.to_string()),
                    reason: "Local source could not be read safely (binary, oversized, symlink, or missing).".to_string(),
                });
            }
        }
    }

    // Add bounded indexed symbol & declared relationship facts for the issue file (no re-parse).
    if let Some(insp) = resolved.index.inspect_file(trimmed_path) {
        let mut fact_lines: Vec<String> = Vec::new();
        if let Some(sf) = insp.symbol_facts {
            for def in sf.definitions.iter().take(8) {
                fact_lines.push(format!(
                    "def {} {} (L{}-{})",
                    def.kind, def.name, def.start_line, def.end_line
                ));
            }
            for occ in sf.outgoing_occurrences.iter().take(8) {
                fact_lines.push(format!(
                    "ref L{}: {} -> {}:{} ({:?})",
                    occ.line, occ.symbol_name, occ.target_file_id, occ.target_line, occ.role
                ));
            }
        }
        for dedge in insp.declared_outgoing_edges.iter().take(6) {
            if let Some(ev) = dedge.evidence.first() {
                fact_lines.push(format!(
                    "declared {:?} -> {} ({}: {})",
                    dedge.category, dedge.target_file_id, ev.mechanism, ev.key_or_specifier
                ));
            }
        }
        if !fact_lines.is_empty() {
            push_screened_text_item(
                &mut items,
                &mut omissions,
                &mut total_bytes,
                active_key_canary,
                EvidenceItemKind::DependencyRecord,
                Some(trimmed_path.to_string()),
                None,
                None,
                None,
                fact_lines.join("\n"),
                &format!("Indexed symbol & declared context for {trimmed_path}"),
            );
        }
    }

    finalize_bundle(
        AiTaskKind::AnalysisIssueAdvice,
        DiagnosticMode::Evidence,
        resolved.context,
        resolved.label,
        Some(trimmed_path.to_string()),
        resolved.tree_id,
        items,
        omissions,
        source_bytes,
        source_file_count,
        total_bytes,
        coverage_summary,
        input_token_budget,
        output_token_budget,
        working_tree_file_digests,
    )
}

#[allow(clippy::too_many_arguments)]
pub async fn prepare_relationship_overview_bundle(
    state: &Arc<AppState>,
    context: &AiContextSelector,
    source_file: &str,
    target_file: &str,
    include_type_only: bool,
    input_token_budget: u32,
    output_token_budget: u32,
    active_key_canary: Option<&str>,
) -> Result<BuiltEvidenceBundle, AiError> {
    let src_trimmed = source_file.trim();
    let dst_trimmed = target_file.trim();
    if src_trimmed.is_empty()
        || dst_trimmed.is_empty()
        || !is_safe_relative_path(src_trimmed)
        || !is_safe_relative_path(dst_trimmed)
        || RepositoryScanner::is_excluded_relative_path(src_trimmed)
        || RepositoryScanner::is_excluded_relative_path(dst_trimmed)
    {
        return Err(AiError::new(
            AiErrorCode::NoEligibleEvidence,
            "Source or target file path is invalid or excluded from analysis.",
            false,
            "Select two analyzed repository files.",
        ));
    }
    if src_trimmed == dst_trimmed {
        return Err(AiError::new(
            AiErrorCode::NoEligibleEvidence,
            "Source and target files must be distinct to inspect a relationship.",
            false,
            "Select two different files.",
        ));
    }

    let resolved = resolve_single_context(state, context).await?;
    let is_wt = matches!(resolved.context, AiContextSelector::WorkingTree { .. });

    let src_node = resolved
        .index
        .get_file_by_path(src_trimmed)
        .ok_or_else(|| {
            AiError::new(
                AiErrorCode::ContextStale,
                "Source file was not found in the active snapshot.",
                false,
                "Refresh or select a file present in this revision.",
            )
        })?;
    let dst_node = resolved
        .index
        .get_file_by_path(dst_trimmed)
        .ok_or_else(|| {
            AiError::new(
                AiErrorCode::ContextStale,
                "Target file was not found in the active snapshot.",
                false,
                "Refresh or select a file present in this revision.",
            )
        })?;

    if src_node.analysis_status == NodeAnalysisStatus::Excluded
        || dst_node.analysis_status == NodeAnalysisStatus::Excluded
    {
        return Err(AiError::new(
            AiErrorCode::NoEligibleEvidence,
            "Excluded files cannot be sent to AI.",
            false,
            "Select non-excluded files.",
        ));
    }

    let src_path = src_node.relative_path.clone();
    let dst_path = dst_node.relative_path.clone();
    if contains_suspected_secret(&src_path, active_key_canary)
        || contains_suspected_secret(&dst_path, active_key_canary)
    {
        return Err(AiError::new(
            AiErrorCode::NoEligibleEvidence,
            "Selected file path failed security or secret screening.",
            false,
            "Select non-excluded files.",
        ));
    }

    let mut items = Vec::new();
    let mut omissions = Vec::new();
    let mut working_tree_file_digests = Vec::new();
    let mut total_bytes = 0usize;
    let mut source_bytes = 0usize;
    let mut source_file_count = 0usize;

    let pair_meta = format!(
        "source_file: {} (lang={}, area={}, deps={}, dependents={})\ntarget_file: {} (lang={}, area={}, deps={}, dependents={})\ninclude_type_only: {}\ncontext: {}",
        src_path,
        src_node.language,
        file_area_prefix(&src_path),
        src_node.direct_dependency_count,
        src_node.direct_dependent_count,
        dst_path,
        dst_node.language,
        file_area_prefix(&dst_path),
        dst_node.direct_dependency_count,
        dst_node.direct_dependent_count,
        include_type_only,
        resolved.label
    );
    push_screened_text_item(
        &mut items,
        &mut omissions,
        &mut total_bytes,
        active_key_canary,
        EvidenceItemKind::FileMetadata,
        Some(src_path.clone()),
        None,
        None,
        None,
        pair_meta,
        "Pair metadata and structural roles for source and target files",
    );

    // 1. Direct edges A -> B and B -> A
    let src_out = resolved.index.get_outgoing_edges(&src_node.id);
    let dst_out = resolved.index.get_outgoing_edges(&dst_node.id);
    let direct_ab: Vec<_> = src_out
        .iter()
        .copied()
        .filter(|e| e.target_file_id == dst_node.id)
        .collect();
    let direct_ba: Vec<_> = dst_out
        .iter()
        .copied()
        .filter(|e| e.target_file_id == src_node.id)
        .collect();

    let mut rel_lines = Vec::new();
    for edge in &direct_ab {
        for ev in edge.evidence.iter().take(6) {
            rel_lines.push(format!(
                "DIRECT A->B: {} -> {} ({:?}, type_only={}, spec={}, L{}:{})",
                src_path,
                dst_path,
                edge.relationship_kind,
                ev.is_type_only,
                ev.import_specifier,
                ev.line,
                ev.column,
            ));
        }
    }
    for edge in &direct_ba {
        for ev in edge.evidence.iter().take(6) {
            rel_lines.push(format!(
                "DIRECT B->A: {} -> {} ({:?}, type_only={}, spec={}, L{}:{})",
                dst_path,
                src_path,
                edge.relationship_kind,
                ev.is_type_only,
                ev.import_specifier,
                ev.line,
                ev.column,
            ));
        }
    }

    // 2. Bounded indirect paths (up to 4 hops)
    let path_ab = resolved.index.find_path(
        &src_node.id,
        &dst_node.id,
        prebase_core::model::PathDirection::Outgoing,
        include_type_only,
    );
    let path_ba = resolved.index.find_path(
        &dst_node.id,
        &src_node.id,
        prebase_core::model::PathDirection::Outgoing,
        include_type_only,
    );

    let format_path =
        |res: &prebase_core::model::DependencyPathResult, label: &str| -> Option<(usize, String)> {
            if let prebase_core::model::DependencyPathResult::Found(dp) = res {
                if dp.hops > 4 {
                    return None;
                }
                let names: Vec<String> = dp
                    .nodes
                    .iter()
                    .filter_map(|id| {
                        resolved.index.get_file(id).and_then(|n| {
                            if is_safe_relative_path(&n.relative_path)
                                && !RepositoryScanner::is_excluded_relative_path(&n.relative_path)
                            {
                                Some(n.relative_path.clone())
                            } else {
                                None
                            }
                        })
                    })
                    .collect();
                if names.is_empty() {
                    None
                } else {
                    Some((
                        dp.hops,
                        format!("{label} ({} hops): {}", dp.hops, names.join(" -> ")),
                    ))
                }
            } else {
                None
            }
        };

    let mut indirect_ab_found = false;
    if let Some((_, p)) = format_path(&path_ab, "INDIRECT A~>B") {
        indirect_ab_found = true;
        rel_lines.push(p);
    }
    let mut indirect_ba_found = false;
    if let Some((_, p)) = format_path(&path_ba, "INDIRECT B~>A") {
        indirect_ba_found = true;
        rel_lines.push(p);
    }

    // 3. Shared direct dependencies and shared direct dependents
    let src_targets: std::collections::HashSet<&str> =
        src_out.iter().map(|e| e.target_file_id.as_str()).collect();
    let shared_deps: Vec<String> = dst_out
        .iter()
        .filter(|e| src_targets.contains(e.target_file_id.as_str()))
        .filter_map(|e| {
            resolved.index.get_file(&e.target_file_id).and_then(|n| {
                if is_safe_relative_path(&n.relative_path)
                    && !RepositoryScanner::is_excluded_relative_path(&n.relative_path)
                {
                    Some(n.relative_path.clone())
                } else {
                    None
                }
            })
        })
        .take(8)
        .collect();
    if !shared_deps.is_empty() {
        rel_lines.push(format!(
            "SHARED DIRECT DEPENDENCIES: {}",
            shared_deps.join(", ")
        ));
    }

    let src_in: std::collections::HashSet<&str> = resolved
        .index
        .get_incoming_edges(&src_node.id)
        .into_iter()
        .map(|e| e.source_file_id.as_str())
        .collect();
    let shared_consumers: Vec<String> = resolved
        .index
        .get_incoming_edges(&dst_node.id)
        .into_iter()
        .filter(|e| src_in.contains(e.source_file_id.as_str()))
        .filter_map(|e| {
            resolved.index.get_file(&e.source_file_id).and_then(|n| {
                if is_safe_relative_path(&n.relative_path)
                    && !RepositoryScanner::is_excluded_relative_path(&n.relative_path)
                {
                    Some(n.relative_path.clone())
                } else {
                    None
                }
            })
        })
        .take(8)
        .collect();
    if !shared_consumers.is_empty() {
        rel_lines.push(format!(
            "SHARED DIRECT CONSUMERS: {}",
            shared_consumers.join(", ")
        ));
    }

    // 4. Cycle membership
    let same_cycle = resolved.snapshot.insights.as_ref().and_then(|ins| {
        ins.cycle_groups
            .iter()
            .find(|c| c.files.contains(&src_node.id) && c.files.contains(&dst_node.id))
    });
    if let Some(cycle) = same_cycle {
        rel_lines.push(format!(
            "MUTUAL CYCLE GROUP: Both files belong to cycle `{}` ({} files).",
            cycle.id,
            cycle.files.len()
        ));
    }

    let has_static_connection =
        !direct_ab.is_empty() || !direct_ba.is_empty() || indirect_ab_found || indirect_ba_found;
    if !has_static_connection {
        rel_lines.push(
            "NO STATIC PATH: No direct edge or indirect static path found within 4 hops in either direction."
                .to_string(),
        );
    }

    push_screened_text_item(
        &mut items,
        &mut omissions,
        &mut total_bytes,
        active_key_canary,
        EvidenceItemKind::DependencyRecord,
        Some(src_path.clone()),
        None,
        None,
        None,
        rel_lines.join("\n"),
        "Deterministic static dependency edges, paths, shared neighbors, and cycle status",
    );

    // 5. Bounded source excerpts for both files
    for (label, path) in [("Source file", &src_path), ("Target file", &dst_path)] {
        if let Ok((text, digest)) = read_context_file(state, &resolved, path).await {
            push_screened_excerpt(
                &mut items,
                &mut omissions,
                &mut working_tree_file_digests,
                &mut total_bytes,
                &mut source_bytes,
                &mut source_file_count,
                is_wt,
                active_key_canary,
                EvidenceItemKind::SourceExcerpt,
                path,
                &text,
                digest,
                &format!("{label} bounded source excerpt"),
            );
        }
    }

    let coverage_summary = format!(
        "Relationship `{src_path}` <-> `{dst_path}`: direct_ab={}, direct_ba={}, indirect_ab={}, indirect_ba={}, shared_deps={}, shared_consumers={}, same_cycle={}. Static graph only; runtime calls and dynamic dispatch not verified.",
        direct_ab.len(),
        direct_ba.len(),
        indirect_ab_found,
        indirect_ba_found,
        shared_deps.len(),
        shared_consumers.len(),
        same_cycle.is_some()
    );
    push_screened_text_item(
        &mut items,
        &mut omissions,
        &mut total_bytes,
        active_key_canary,
        EvidenceItemKind::AnalysisCoverage,
        Some(src_path.clone()),
        None,
        None,
        None,
        coverage_summary.clone(),
        "Relationship analysis coverage and static limitations",
    );

    finalize_bundle(
        AiTaskKind::RelationshipOverview,
        DiagnosticMode::Evidence,
        resolved.context,
        resolved.label,
        Some(format!("{src_path} -> {dst_path}")),
        resolved.tree_id,
        items,
        omissions,
        source_bytes,
        source_file_count,
        total_bytes,
        coverage_summary,
        input_token_budget,
        output_token_budget,
        working_tree_file_digests,
    )
}

pub async fn prepare_repository_overview_bundle(
    state: &Arc<AppState>,
    context: &AiContextSelector,
    input_token_budget: u32,
    output_token_budget: u32,
    active_key_canary: Option<&str>,
) -> Result<BuiltEvidenceBundle, AiError> {
    let resolved = resolve_single_context(state, context).await?;
    let is_wt = matches!(resolved.context, AiContextSelector::WorkingTree { .. });
    let mut items = Vec::new();
    let mut omissions = Vec::new();
    let mut working_tree_file_digests = Vec::new();
    let mut total_bytes = 0usize;
    let mut source_bytes = 0usize;
    let mut source_file_count = 0usize;
    let mut seen_paths = HashSet::new();

    let cov = &resolved.snapshot.coverage;
    let mut lang_counts: BTreeMap<&str, usize> = BTreeMap::new();
    let mut dir_counts: BTreeMap<&str, usize> = BTreeMap::new();
    for node in &resolved.snapshot.nodes {
        *lang_counts.entry(node.language.as_str()).or_insert(0) += 1;
        let top_dir = node.relative_path.split('/').next().unwrap_or("(root)");
        *dir_counts.entry(top_dir).or_insert(0) += 1;
    }
    let langs_summary: Vec<String> = lang_counts
        .iter()
        .map(|(k, v)| format!("{k}:{v}"))
        .collect();
    let dirs_summary: Vec<String> = dir_counts
        .iter()
        .take(10)
        .map(|(k, v)| format!("{k}({v})"))
        .collect();
    let coverage_summary = format!(
        "{}/{} files analyzed ({} excluded, {} issues)",
        cov.total_analyzed, cov.total_discovered, cov.total_excluded, cov.total_issues
    );
    let cov_text = format!(
        "Repository coverage: {coverage_summary}. Edges: {}. Languages: [{}]. Top-level areas: [{}].",
        resolved.snapshot.edges.len(),
        langs_summary.join(", "),
        dirs_summary.join(", ")
    );
    total_bytes += cov_text.len();
    items.push(EvidenceItem {
        id: "e1".to_string(),
        kind: EvidenceItemKind::AnalysisCoverage,
        path: None,
        start_line: None,
        end_line: None,
        side: None,
        commit_id: None,
        content_digest: None,
        text: cov_text,
        reason: "Deterministic repository coverage and structure summary".to_string(),
    });

    // 1. Documentation / Manifests
    for doc_path in [
        "README.md",
        "README",
        "Cargo.toml",
        "package.json",
        "pyproject.toml",
    ] {
        if items.len() >= 4 {
            break;
        }
        if let Ok((text, digest)) = read_context_file(state, &resolved, doc_path).await {
            seen_paths.insert(doc_path.to_string());
            push_screened_excerpt(
                &mut items,
                &mut omissions,
                &mut working_tree_file_digests,
                &mut total_bytes,
                &mut source_bytes,
                &mut source_file_count,
                is_wt,
                active_key_canary,
                EvidenceItemKind::ManifestOrDoc,
                doc_path,
                &text,
                digest,
                "Root documentation or package manifest",
            );
        }
    }

    // 2. Entrypoint / core hub candidates
    for ep_path in [
        "src/main.rs",
        "src/lib.rs",
        "crates/prebase-cli/src/main.rs",
        "src/main.tsx",
        "src/app/App.tsx",
        "src/index.ts",
        "main.py",
    ] {
        if items.len() >= 6 {
            break;
        }
        if seen_paths.contains(ep_path) {
            continue;
        }
        if let Ok((text, digest)) = read_context_file(state, &resolved, ep_path).await {
            seen_paths.insert(ep_path.to_string());
            push_screened_excerpt(
                &mut items,
                &mut omissions,
                &mut working_tree_file_digests,
                &mut total_bytes,
                &mut source_bytes,
                &mut source_file_count,
                is_wt,
                active_key_canary,
                EvidenceItemKind::SourceExcerpt,
                ep_path,
                &text,
                digest,
                "Repository entrypoint or core module",
            );
        }
    }
    if let Some(ref insights) = resolved.snapshot.insights {
        for hub in insights.highly_depended_files.iter().take(2) {
            if items.len() >= 7 || seen_paths.contains(&hub.relative_path) {
                continue;
            }
            if let Ok((text, digest)) =
                read_context_file(state, &resolved, &hub.relative_path).await
            {
                seen_paths.insert(hub.relative_path.clone());
                push_screened_excerpt(
                    &mut items,
                    &mut omissions,
                    &mut working_tree_file_digests,
                    &mut total_bytes,
                    &mut source_bytes,
                    &mut source_file_count,
                    is_wt,
                    active_key_canary,
                    EvidenceItemKind::SourceExcerpt,
                    &hub.relative_path,
                    &text,
                    digest,
                    "Highly depended module",
                );
            }
        }
    }

    // 3. Representative source files across distinct top-level directories
    let mut eligible_sources: Vec<_> = resolved
        .snapshot
        .nodes
        .iter()
        .filter(|n| {
            n.analysis_status != NodeAnalysisStatus::Unsupported
                && n.analysis_status != NodeAnalysisStatus::Excluded
                && n.file_kind == FileKind::Source
                && !seen_paths.contains(&n.relative_path)
                && !n.relative_path.ends_with(".lock")
        })
        .collect();
    eligible_sources.sort_by(|a, b| {
        let deg_a = a.direct_dependency_count + a.direct_dependent_count;
        let deg_b = b.direct_dependency_count + b.direct_dependent_count;
        deg_b
            .cmp(&deg_a)
            .then_with(|| a.relative_path.cmp(&b.relative_path))
    });

    let mut represented_dirs = HashSet::new();
    for node in eligible_sources {
        if items.len() >= 9 {
            break;
        }
        let dir = node
            .relative_path
            .split('/')
            .next()
            .unwrap_or("(root)")
            .to_string();
        if !represented_dirs.insert(dir) && represented_dirs.len() < 4 {
            continue;
        }
        if let Ok((text, digest)) = read_context_file(state, &resolved, &node.relative_path).await {
            seen_paths.insert(node.relative_path.clone());
            push_screened_excerpt(
                &mut items,
                &mut omissions,
                &mut working_tree_file_digests,
                &mut total_bytes,
                &mut source_bytes,
                &mut source_file_count,
                is_wt,
                active_key_canary,
                EvidenceItemKind::SourceExcerpt,
                &node.relative_path,
                &text,
                digest,
                "Representative source module",
            );
        }
    }

    // 4. Representative static dependency records
    let mut edges: Vec<_> = resolved.snapshot.edges.iter().collect();
    edges.sort_by(|a, b| a.id.cmp(&b.id));
    for edge in edges.into_iter().take(4) {
        if items.len() >= MAX_AI_EVIDENCE_ITEMS {
            break;
        }
        if RepositoryScanner::is_excluded_relative_path(&edge.source_file_id)
            || RepositoryScanner::is_excluded_relative_path(&edge.target_file_id)
        {
            continue;
        }
        let first_ev = edge.evidence.first();
        let line_hint = first_ev.and_then(|ev| u32::try_from(ev.line).ok());
        let spec = first_ev
            .map(|ev| ev.import_specifier.as_str())
            .unwrap_or("");
        let rec_text = format!(
            "Static edge `{}` -> `{}` (kind: {:?}, status: {:?}, specifier: `{}`).",
            edge.source_file_id,
            edge.target_file_id,
            edge.relationship_kind,
            edge.resolution_status,
            spec
        );
        if contains_suspected_secret(&rec_text, active_key_canary)
            || total_bytes + rec_text.len() > MAX_AI_TOTAL_EVIDENCE_BYTES
        {
            continue;
        }
        total_bytes += rec_text.len();
        items.push(EvidenceItem {
            id: format!("e{}", items.len() + 1),
            kind: EvidenceItemKind::DependencyRecord,
            path: Some(edge.source_file_id.clone()),
            start_line: line_hint,
            end_line: line_hint,
            side: None,
            commit_id: None,
            content_digest: None,
            text: rec_text,
            reason: "Verified static dependency link".to_string(),
        });
    }

    finalize_bundle(
        AiTaskKind::RepositoryOverview,
        DiagnosticMode::Evidence,
        resolved.context,
        resolved.label,
        None,
        resolved.tree_id,
        items,
        omissions,
        source_file_count,
        source_bytes,
        total_bytes,
        coverage_summary,
        input_token_budget,
        output_token_budget,
        working_tree_file_digests,
    )
}

pub async fn prepare_area_overview_bundle(
    state: &Arc<AppState>,
    context: &AiContextSelector,
    area: &AreaScopeInput,
    input_token_budget: u32,
    output_token_budget: u32,
    active_key_canary: Option<&str>,
) -> Result<BuiltEvidenceBundle, AiError> {
    let resolved = resolve_single_context(state, context).await?;
    let is_wt = matches!(resolved.context, AiContextSelector::WorkingTree { .. });
    if area.member_paths.is_empty() || area.member_paths.len() > MAX_AREA_SELECTOR_PATHS {
        return Err(AiError::new(
            AiErrorCode::NoEligibleEvidence,
            "Area scope must contain between 1 and 200 member paths.",
            false,
            "Select a valid architectural area.",
        ));
    }

    let mut validated_nodes = Vec::new();
    let mut member_set = HashSet::new();
    for raw_path in &area.member_paths {
        let trimmed = raw_path.trim();
        if !is_safe_relative_path(trimmed) || RepositoryScanner::is_excluded_relative_path(trimmed)
        {
            return Err(AiError::new(
                AiErrorCode::NoEligibleEvidence,
                "Area selector contained an invalid or excluded path.",
                false,
                "Select a valid architectural area.",
            ));
        }
        let node = resolved.index.get_file_by_path(trimmed).ok_or_else(|| {
            AiError::new(
                AiErrorCode::ContextStale,
                "One or more area member files no longer exist in this revision.",
                false,
                "Refresh the graph and try again.",
            )
        })?;
        if member_set.insert(node.id.clone()) {
            validated_nodes.push(node.clone());
        }
    }

    let safe_area_label: String = area
        .area_label
        .chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect();
    let safe_area_id: String = area
        .area_id
        .chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect();
    if contains_suspected_secret(&safe_area_label, active_key_canary)
        || contains_suspected_secret(&safe_area_id, active_key_canary)
    {
        return Err(AiError::new(
            AiErrorCode::NoEligibleEvidence,
            "Area label failed secret screening.",
            false,
            "Check repository area configuration.",
        ));
    }

    let mut items = Vec::new();
    let mut omissions = Vec::new();
    let mut working_tree_file_digests = Vec::new();
    let mut total_bytes = 0usize;
    let mut source_bytes = 0usize;
    let mut source_file_count = 0usize;

    let supported_count = validated_nodes
        .iter()
        .filter(|n| n.analysis_status != NodeAnalysisStatus::Unsupported)
        .count();
    let coverage_summary = format!(
        "Area `{}` (`{}`): {} validated files ({} supported)",
        safe_area_label,
        safe_area_id,
        validated_nodes.len(),
        supported_count
    );
    let cov_text = format!(
        "{coverage_summary}. Note: area grouping is a structural path-based cluster; this is a validated subset of files in `{}`.",
        resolved.label
    );
    total_bytes += cov_text.len();
    items.push(EvidenceItem {
        id: "e1".to_string(),
        kind: EvidenceItemKind::AnalysisCoverage,
        path: None,
        start_line: None,
        end_line: None,
        side: None,
        commit_id: None,
        content_digest: None,
        text: cov_text,
        reason: "Validated architectural area membership summary".to_string(),
    });

    validated_nodes.sort_by(|a, b| {
        let deg_a = a.direct_dependency_count + a.direct_dependent_count;
        let deg_b = b.direct_dependency_count + b.direct_dependent_count;
        deg_b
            .cmp(&deg_a)
            .then_with(|| a.relative_path.cmp(&b.relative_path))
    });

    for node in validated_nodes.iter().take(5) {
        if node.analysis_status == NodeAnalysisStatus::Unsupported {
            omissions.push(EvidenceOmission {
                label: Some(node.relative_path.clone()),
                reason: "Unsupported file format; metadata only".to_string(),
            });
            continue;
        }
        if let Ok((text, digest)) = read_context_file(state, &resolved, &node.relative_path).await {
            push_screened_excerpt(
                &mut items,
                &mut omissions,
                &mut working_tree_file_digests,
                &mut total_bytes,
                &mut source_bytes,
                &mut source_file_count,
                is_wt,
                active_key_canary,
                EvidenceItemKind::SourceExcerpt,
                &node.relative_path,
                &text,
                digest,
                "Representative file in selected architectural area",
            );
        }
    }

    // Outgoing & Incoming boundary edges relative to member_set
    let mut area_edges: Vec<_> = resolved
        .snapshot
        .edges
        .iter()
        .filter(|e| {
            let src_in = member_set.contains(&e.source_file_id);
            let tgt_in = member_set.contains(&e.target_file_id);
            src_in ^ tgt_in
        })
        .collect();
    area_edges.sort_by(|a, b| a.id.cmp(&b.id));

    for edge in area_edges.into_iter().take(6) {
        if items.len() >= MAX_AI_EVIDENCE_ITEMS {
            break;
        }
        if RepositoryScanner::is_excluded_relative_path(&edge.source_file_id)
            || RepositoryScanner::is_excluded_relative_path(&edge.target_file_id)
        {
            continue;
        }
        let dir = if member_set.contains(&edge.source_file_id) {
            "OUTGOING"
        } else {
            "INCOMING"
        };
        let first_ev = edge.evidence.first();
        let line_hint = first_ev.and_then(|ev| u32::try_from(ev.line).ok());
        let spec = first_ev
            .map(|ev| ev.import_specifier.as_str())
            .unwrap_or("");
        let rec_text = format!(
            "[{dir}] `{}` -> `{}` (kind: {:?}, specifier: `{}`).",
            edge.source_file_id, edge.target_file_id, edge.relationship_kind, spec
        );
        if contains_suspected_secret(&rec_text, active_key_canary)
            || total_bytes + rec_text.len() > MAX_AI_TOTAL_EVIDENCE_BYTES
        {
            continue;
        }
        total_bytes += rec_text.len();
        items.push(EvidenceItem {
            id: format!("e{}", items.len() + 1),
            kind: EvidenceItemKind::DependencyRecord,
            path: Some(edge.source_file_id.clone()),
            start_line: line_hint,
            end_line: line_hint,
            side: None,
            commit_id: None,
            content_digest: None,
            text: rec_text,
            reason: format!("{dir} cross-area dependency record"),
        });
    }

    finalize_bundle(
        AiTaskKind::ArchitecturalAreaOverview,
        DiagnosticMode::Evidence,
        resolved.context,
        format!("{} · Area `{}`", resolved.label, safe_area_label),
        None,
        resolved.tree_id,
        items,
        omissions,
        source_file_count,
        source_bytes,
        total_bytes,
        coverage_summary,
        input_token_budget,
        output_token_budget,
        working_tree_file_digests,
    )
}

#[allow(clippy::too_many_arguments)]
pub async fn prepare_branch_comparison_bundle(
    state: &Arc<AppState>,
    base_commit: &str,
    target_commit: &str,
    mode: ComparisonMode,
    selected_merge_base: Option<&str>,
    input_token_budget: u32,
    output_token_budget: u32,
    active_key_canary: Option<&str>,
) -> Result<BuiltEvidenceBundle, AiError> {
    if !is_valid_commit_hash(base_commit) || !is_valid_commit_hash(target_commit) {
        return Err(AiError::new(
            AiErrorCode::ContextUnavailable,
            "Branch comparison summary requires full base and target commit SHAs.",
            false,
            "Refresh comparison and retry.",
        ));
    }
    let git = state.git_engine.clone();
    let b = base_commit.to_string();
    let t = target_commit.to_string();
    let mb = selected_merge_base.map(str::to_string);
    let cmp = tokio::task::spawn_blocking(move || {
        git.compare_commits(
            &b,
            &t,
            mode,
            mb.as_deref(),
            &RepositoryScanner::is_excluded_relative_path,
        )
    })
    .await
    .map_err(|_| {
        AiError::new(
            AiErrorCode::InternalError,
            "Comparison worker failed.",
            false,
            "Retry.",
        )
    })?
    .map_err(|_| {
        AiError::new(
            AiErrorCode::ContextUnavailable,
            "Requested branch comparison commits unavailable.",
            false,
            "Refresh branches and retry.",
        )
    })?;

    let context = AiContextSelector::BranchComparison {
        base_commit: cmp.base_commit.clone(),
        target_commit: cmp.target_commit.clone(),
        effective_base_commit: cmp.effective_base_commit.clone(),
        effective_target_commit: cmp.effective_target_commit.clone(),
        mode: cmp.mode,
        selected_merge_base: cmp.selected_merge_base.clone(),
    };
    let short_b = &cmp.effective_base_commit[..cmp.effective_base_commit.len().min(7)];
    let short_t = &cmp.effective_target_commit[..cmp.effective_target_commit.len().min(7)];
    let mode_label = match cmp.mode {
        ComparisonMode::TipToTip => "Branch tips",
        ComparisonMode::BaseSinceDivergence => "Base since common ancestor",
        ComparisonMode::CompareSinceDivergence => "Target since common ancestor",
    };
    let context_label = format!("{mode_label}: {short_b} -> {short_t}");

    let mut items = Vec::new();
    let mut omissions = Vec::new();
    let mut total_bytes = 0usize;
    let mut source_bytes = 0usize;
    let mut source_file_count = 0usize;

    let s = &cmp.summary;
    let total_files = s.added_files
        + s.removed_files
        + s.modified_files
        + s.renamed_files
        + s.mode_changed_files
        + s.type_changed_files;
    let agg_text = format!(
        "{context_label}. Original pair unique commits: base-only={}, target-only={}. Same tree={}. Changed files: total={}, added={}, removed={}, modified={}, renamed={}, mode_changed={}, type_changed={}, binary={}, line_churn=+{}/-{}, excluded_paths={}.",
        cmp.unique_to_base_count,
        cmp.unique_to_target_count,
        cmp.same_tree,
        total_files,
        s.added_files,
        s.removed_files,
        s.modified_files,
        s.renamed_files,
        s.mode_changed_files,
        s.type_changed_files,
        s.binary_files,
        s.total_additions,
        s.total_deletions,
        s.excluded_files_count
    );
    total_bytes += agg_text.len();
    items.push(EvidenceItem {
        id: "e1".to_string(),
        kind: EvidenceItemKind::ComparisonAggregate,
        path: None,
        start_line: None,
        end_line: None,
        side: None,
        commit_id: None,
        content_digest: None,
        text: agg_text,
        reason: "Authoritative Git comparison summary".to_string(),
    });

    let arch_semantics = match cmp.mode {
        ComparisonMode::TipToTip => "tip",
        ComparisonMode::BaseSinceDivergence => "base_divergence",
        ComparisonMode::CompareSinceDivergence => "target_divergence",
    };
    let direction_note = match cmp.mode {
        ComparisonMode::TipToTip => format!("tip-to-tip ({short_b} -> {short_t})"),
        ComparisonMode::BaseSinceDivergence => format!(
            "base-since-divergence ({short_b} -> {short_t}; changes unique to base since common ancestor, do not invert direction)"
        ),
        ComparisonMode::CompareSinceDivergence => format!(
            "target-since-divergence ({short_b} -> {short_t}; changes unique to target since common ancestor)"
        ),
    };
    match crate::architecture::compute_architecture_for_pair(
        state,
        Some(cmp.effective_base_commit.clone()),
        cmp.effective_target_commit.clone(),
        cmp.files.clone(),
        arch_semantics.to_string(),
        None,
    )
    .await
    {
        Ok(arch) => {
            let arch_text = format_architecture_delta_evidence(&arch.delta, &direction_note);
            total_bytes += arch_text.len();
            items.push(EvidenceItem {
                id: format!("e{}", items.len() + 1),
                kind: EvidenceItemKind::DependencyRecord,
                path: None,
                start_line: None,
                end_line: None,
                side: None,
                commit_id: None,
                content_digest: None,
                text: arch_text,
                reason: "Canonical structural dependency & architecture delta".to_string(),
            });
        }
        Err((_, msg)) => {
            omissions.push(EvidenceOmission {
                label: Some("Canonical structural delta".to_string()),
                reason: msg,
            });
        }
    }

    collect_comparison_diff_evidence(
        state,
        &cmp.files,
        Some(&cmp.effective_base_commit),
        &cmp.effective_target_commit,
        None,
        8,
        active_key_canary,
        &mut items,
        &mut omissions,
        &mut total_bytes,
        &mut source_bytes,
        &mut source_file_count,
    )
    .await;

    // Bounded unique commit subjects from target/base
    for (side_name, is_target_side) in [("target", true), ("base", false)] {
        let git = state.git_engine.clone();
        let b_arg = cmp.base_commit.clone();
        let t_arg = cmp.target_commit.clone();
        if let Ok(page) = tokio::task::spawn_blocking(move || {
            git.get_unique_commits(&b_arg, &t_arg, is_target_side, 0, 3)
        })
        .await
        .unwrap_or_else(|_| Err(prebase_git::GitError::InvalidRevision("join".into())))
        {
            for c in page.commits.into_iter().take(2) {
                if items.len() >= MAX_AI_EVIDENCE_ITEMS {
                    break;
                }
                let text = format!(
                    "Unique commit on {side_name} `{}`: {}",
                    c.short_hash, c.summary
                );
                if contains_suspected_secret(&text, active_key_canary)
                    || total_bytes + text.len() > MAX_AI_TOTAL_EVIDENCE_BYTES
                {
                    continue;
                }
                total_bytes += text.len();
                items.push(EvidenceItem {
                    id: format!("e{}", items.len() + 1),
                    kind: EvidenceItemKind::CommitMetadata,
                    path: None,
                    start_line: None,
                    end_line: None,
                    side: Some(side_name.to_string()),
                    commit_id: Some(c.hash),
                    content_digest: None,
                    text,
                    reason: format!("Unique commit metadata on {side_name}"),
                });
            }
        }
    }

    let coverage_summary = format!(
        "Sampled {} of {} eligible changed files ({} excluded)",
        source_file_count, total_files, s.excluded_files_count
    );

    finalize_bundle(
        AiTaskKind::BranchComparisonSummary,
        DiagnosticMode::Evidence,
        context,
        context_label,
        None,
        None,
        items,
        omissions,
        source_file_count,
        source_bytes,
        total_bytes,
        coverage_summary,
        input_token_budget,
        output_token_budget,
        Vec::new(),
    )
}

pub async fn prepare_commit_comparison_bundle(
    state: &Arc<AppState>,
    commit_hash: &str,
    parent_index: Option<usize>,
    input_token_budget: u32,
    output_token_budget: u32,
    active_key_canary: Option<&str>,
) -> Result<BuiltEvidenceBundle, AiError> {
    if !is_valid_commit_hash(commit_hash) {
        return Err(AiError::new(
            AiErrorCode::ContextUnavailable,
            "Commit summary requires a valid full commit SHA.",
            false,
            "Select a valid commit.",
        ));
    }
    let git_cmp = state.git_engine.clone();
    let ch = commit_hash.to_string();
    let (cmp, commit_subject) = tokio::task::spawn_blocking(move || {
        let cmp = git_cmp.get_commit_comparison(
            &ch,
            parent_index,
            &RepositoryScanner::is_excluded_relative_path,
        )?;
        let subj = git_cmp
            .get_commit_details(&ch)
            .ok()
            .and_then(|d| d.message.lines().next().map(str::to_string))
            .unwrap_or_default();
        Ok::<_, prebase_git::GitError>((cmp, subj))
    })
    .await
    .map_err(|_| {
        AiError::new(
            AiErrorCode::InternalError,
            "Commit comparison worker failed.",
            false,
            "Retry.",
        )
    })?
    .map_err(|_| {
        AiError::new(
            AiErrorCode::ContextUnavailable,
            "Requested commit or parent unavailable.",
            false,
            "Select an available commit.",
        )
    })?;

    let context = AiContextSelector::CommitComparison {
        commit_hash: cmp.commit_hash.clone(),
        selected_parent_hash: cmp.selected_parent_hash.clone(),
        is_root_commit: cmp.is_root_commit,
    };
    let short_c = &cmp.commit_hash[..cmp.commit_hash.len().min(7)];
    let parent_desc = match &cmp.selected_parent_hash {
        Some(p) => format!("parent {}", &p[..p.len().min(7)]),
        None => "empty tree (root commit)".to_string(),
    };
    let context_label = format!("Commit {short_c} vs {parent_desc}");

    let mut items = Vec::new();
    let mut omissions = Vec::new();
    let mut total_bytes = 0usize;
    let mut source_bytes = 0usize;
    let mut source_file_count = 0usize;

    let s = &cmp.summary;
    let total_files = s.added_files
        + s.removed_files
        + s.modified_files
        + s.renamed_files
        + s.mode_changed_files
        + s.type_changed_files;
    let agg_text = format!(
        "{context_label}. Changed files: total={}, added={}, removed={}, modified={}, renamed={}, binary={}, line_churn=+{}/-{}, excluded={}.",
        total_files,
        s.added_files,
        s.removed_files,
        s.modified_files,
        s.renamed_files,
        s.binary_files,
        s.total_additions,
        s.total_deletions,
        s.excluded_files_count
    );
    total_bytes += agg_text.len();
    items.push(EvidenceItem {
        id: "e1".to_string(),
        kind: EvidenceItemKind::ComparisonAggregate,
        path: None,
        start_line: None,
        end_line: None,
        side: Some("commit".to_string()),
        commit_id: Some(cmp.commit_hash.clone()),
        content_digest: None,
        text: agg_text,
        reason: "Authoritative parent-relative commit diff summary".to_string(),
    });

    if !commit_subject.trim().is_empty()
        && !contains_suspected_secret(&commit_subject, active_key_canary)
    {
        let subj_text = format!("Commit subject (`{short_c}`): {commit_subject}");
        if total_bytes + subj_text.len() <= MAX_AI_TOTAL_EVIDENCE_BYTES {
            total_bytes += subj_text.len();
            items.push(EvidenceItem {
                id: format!("e{}", items.len() + 1),
                kind: EvidenceItemKind::CommitMetadata,
                path: None,
                start_line: None,
                end_line: None,
                side: Some("commit".to_string()),
                commit_id: Some(cmp.commit_hash.clone()),
                content_digest: None,
                text: subj_text,
                reason: "Commit subject (documented intent)".to_string(),
            });
        }
    }

    let direction_note = format!("parent-to-commit ({parent_desc} -> {short_c})");
    match crate::architecture::compute_architecture_for_pair(
        state,
        cmp.selected_parent_hash.clone(),
        cmp.commit_hash.clone(),
        cmp.files.clone(),
        "parent_to_commit".to_string(),
        cmp.selected_parent_index,
    )
    .await
    {
        Ok(arch) => {
            let arch_text = format_architecture_delta_evidence(&arch.delta, &direction_note);
            total_bytes += arch_text.len();
            items.push(EvidenceItem {
                id: format!("e{}", items.len() + 1),
                kind: EvidenceItemKind::DependencyRecord,
                path: None,
                start_line: None,
                end_line: None,
                side: Some("commit".to_string()),
                commit_id: Some(cmp.commit_hash.clone()),
                content_digest: None,
                text: arch_text,
                reason: "Canonical structural dependency & architecture delta".to_string(),
            });
        }
        Err((_, msg)) => {
            omissions.push(EvidenceOmission {
                label: Some("Canonical structural delta".to_string()),
                reason: msg,
            });
        }
    }

    collect_comparison_diff_evidence(
        state,
        &cmp.files,
        cmp.selected_parent_hash.as_deref(),
        &cmp.commit_hash,
        Some("commit"),
        MAX_AI_EVIDENCE_ITEMS,
        active_key_canary,
        &mut items,
        &mut omissions,
        &mut total_bytes,
        &mut source_bytes,
        &mut source_file_count,
    )
    .await;

    let coverage_summary = format!(
        "Sampled {} of {} eligible changed files in commit",
        source_file_count, total_files
    );

    finalize_bundle(
        AiTaskKind::CommitComparisonSummary,
        DiagnosticMode::Evidence,
        context,
        context_label,
        None,
        None,
        items,
        omissions,
        source_file_count,
        source_bytes,
        total_bytes,
        coverage_summary,
        input_token_budget,
        output_token_budget,
        Vec::new(),
    )
}

#[allow(clippy::too_many_arguments)]
fn format_architecture_delta_evidence(
    delta: &prebase_core::architecture::ArchitectureDelta,
    direction_note: &str,
) -> String {
    let rc = &delta.relationship_counts;
    let changed_areas: Vec<String> = delta
        .areas
        .iter()
        .filter(|a| a.changed)
        .take(8)
        .map(|a| {
            format!(
                "{}(+{} -{})",
                a.area_id,
                a.members_entered.len(),
                a.members_left.len()
            )
        })
        .collect();
    let changed_couplings: Vec<String> = delta
        .couplings
        .iter()
        .filter(|c| c.changed)
        .take(8)
        .map(|c| {
            format!(
                "{}->{}({}->{})",
                c.source_area,
                c.target_area,
                c.base_relationships.len(),
                c.target_relationships.len()
            )
        })
        .collect();
    let cycle_changes: Vec<String> = delta
        .cycles
        .iter()
        .filter(|c| c.status != "retained")
        .take(5)
        .map(|c| c.status.clone())
        .collect();
    format!(
        "Canonical structural delta [{}]: relationships +{} added, -{} removed, ~{} changed ({} uncertain); areas_changed={}; couplings_changed={}; cycle_changes={}.",
        direction_note,
        rc.added,
        rc.removed,
        rc.changed,
        rc.uncertain,
        if changed_areas.is_empty() { "none".to_string() } else { changed_areas.join(", ") },
        if changed_couplings.is_empty() { "none".to_string() } else { changed_couplings.join(", ") },
        if cycle_changes.is_empty() { "none".to_string() } else { cycle_changes.join(", ") },
    )
}

pub async fn prepare_multi_branch_bundle(
    state: &Arc<AppState>,
    req: crate::architecture::MultiBranchCompareRequest,
    input_token_budget: u32,
    output_token_budget: u32,
    active_key_canary: Option<&str>,
) -> Result<BuiltEvidenceBundle, AiError> {
    let mb = crate::architecture::compute_multi_branch_comparison(state, req)
        .await
        .map_err(|(_, msg)| {
            AiError::new(
                AiErrorCode::ContextUnavailable,
                msg,
                false,
                "Select valid reference and candidate branches and retry.",
            )
        })?;

    let context = AiContextSelector::MultiBranchComparison {
        reference_commit: mb.reference_commit.clone(),
        candidate_commits: mb.candidates.iter().map(|c| c.commit.clone()).collect(),
        semantics: mb.semantics.clone(),
    };
    let short_ref = &mb.reference_commit[..mb.reference_commit.len().min(7)];
    let ref_name = mb.reference_label.as_deref().unwrap_or(short_ref);
    let context_label = format!(
        "Multi-branch ({}) vs {} ({} branches)",
        mb.semantics,
        ref_name,
        mb.candidates.len()
    );

    let mut items = Vec::new();
    let mut total_bytes = 0usize;
    let allowed_ids_list: Vec<String> = mb.candidates.iter().map(|c| c.branch_id.clone()).collect();
    let agg_text = format!(
        "{context_label}. Reference commit={short_ref}. Allowed branch_ids=[{}]. Shared paths={}, shared areas={}, shared dependency edges={}.",
        allowed_ids_list.join(", "),
        mb.shared_paths.len(),
        mb.shared_areas.len(),
        mb.shared_edges.len(),
    );
    let mut omissions = Vec::new();
    if !contains_suspected_secret(&agg_text, active_key_canary) {
        total_bytes += agg_text.len();
        items.push(EvidenceItem {
            id: "e1".to_string(),
            kind: EvidenceItemKind::ComparisonAggregate,
            path: None,
            start_line: None,
            end_line: None,
            side: None,
            commit_id: None,
            content_digest: None,
            text: agg_text,
            reason: "Authoritative multi-branch comparison summary".to_string(),
        });
    } else {
        omissions.push(EvidenceOmission {
            label: Some("Multi-branch summary".to_string()),
            reason: "Omitted suspected secret or credential material".to_string(),
        });
    }

    for cand in &mb.candidates {
        let rc = &cand.relationship_counts;
        let areas_str = if cand.changed_area_ids.is_empty() {
            "none".to_string()
        } else {
            cand.changed_area_ids
                .iter()
                .take(8)
                .cloned()
                .collect::<Vec<_>>()
                .join(", ")
        };
        let cand_text = format!(
            "branch_id={} label={} commit={} changed_files={} (+{} -{} ~{} R{}) line_churn=+{}/-{} rels(+{} -{} ~{}) areas=[{}] cycle_changes={}.",
            cand.branch_id,
            cand.label,
            &cand.commit[..cand.commit.len().min(7)],
            cand.changed_file_count,
            cand.added_files,
            cand.removed_files,
            cand.modified_files,
            cand.renamed_files,
            cand.total_additions,
            cand.total_deletions,
            rc.added,
            rc.removed,
            rc.changed,
            areas_str,
            cand.cycle_change_count,
        );
        if contains_suspected_secret(&cand_text, active_key_canary) {
            omissions.push(EvidenceOmission {
                label: Some(cand.label.clone()),
                reason: "Omitted suspected secret or credential material".to_string(),
            });
            continue;
        }
        if total_bytes + cand_text.len() > MAX_AI_TOTAL_EVIDENCE_BYTES {
            break;
        }
        total_bytes += cand_text.len();
        items.push(EvidenceItem {
            id: format!("e{}", items.len() + 1),
            kind: EvidenceItemKind::DependencyRecord,
            path: None,
            start_line: None,
            end_line: None,
            side: None,
            commit_id: Some(cand.commit.clone()),
            content_digest: None,
            text: cand_text,
            reason: format!("Candidate branch `{}` structural & file delta", cand.label),
        });
    }

    if !mb.shared_paths.is_empty() || !mb.shared_areas.is_empty() || !mb.shared_edges.is_empty() {
        let fmt_overlaps =
            |list: &[crate::architecture::MultiBranchOverlap], cap: usize| -> String {
                if list.is_empty() {
                    "none".to_string()
                } else {
                    list.iter()
                        .take(cap)
                        .map(|o| format!("{} [{}]", o.key, o.branch_ids.join(",")))
                        .collect::<Vec<_>>()
                        .join("; ")
                }
            };
        let overlap_text = format!(
            "Cross-branch overlaps (deterministic): shared_paths={}; shared_areas={}; shared_edges={}.",
            fmt_overlaps(&mb.shared_paths, 12),
            fmt_overlaps(&mb.shared_areas, 8),
            fmt_overlaps(&mb.shared_edges, 8),
        );
        if contains_suspected_secret(&overlap_text, active_key_canary) {
            omissions.push(EvidenceOmission {
                label: Some("Cross-branch overlaps".to_string()),
                reason: "Omitted suspected secret or credential material".to_string(),
            });
        } else if total_bytes + overlap_text.len() <= MAX_AI_TOTAL_EVIDENCE_BYTES {
            total_bytes += overlap_text.len();
            items.push(EvidenceItem {
                id: format!("e{}", items.len() + 1),
                kind: EvidenceItemKind::DependencyRecord,
                path: None,
                start_line: None,
                end_line: None,
                side: None,
                commit_id: None,
                content_digest: None,
                text: overlap_text,
                reason: "Deterministic cross-branch path, area, and edge overlaps".to_string(),
            });
        }
    }

    let omitted_count = omissions.len();
    finalize_bundle(
        AiTaskKind::MultiBranchOverview,
        DiagnosticMode::Evidence,
        context,
        context_label,
        None,
        None,
        items,
        omissions,
        omitted_count,
        total_bytes,
        0,
        "Deterministic multi-branch comparison across pinned Git commits.".to_string(),
        input_token_budget,
        output_token_budget,
        Vec::new(),
    )
}

#[allow(clippy::too_many_arguments)]
async fn collect_comparison_diff_evidence(
    state: &Arc<AppState>,
    files: &[ComparisonFileEntry],
    base_commit: Option<&str>,
    target_commit: &str,
    fixed_side: Option<&str>,
    max_items: usize,
    active_key_canary: Option<&str>,
    items: &mut Vec<EvidenceItem>,
    omissions: &mut Vec<EvidenceOmission>,
    total_bytes: &mut usize,
    source_bytes: &mut usize,
    source_file_count: &mut usize,
) {
    let mut candidates: Vec<_> = files.iter().collect();
    candidates.sort_by(|a, b| {
        let lock_a = a.path.ends_with(".lock") || a.path.ends_with("package-lock.json");
        let lock_b = b.path.ends_with(".lock") || b.path.ends_with("package-lock.json");
        lock_a.cmp(&lock_b).then_with(|| {
            let churn_a = a.additions.unwrap_or(0) + a.deletions.unwrap_or(0);
            let churn_b = b.additions.unwrap_or(0) + b.deletions.unwrap_or(0);
            churn_b.cmp(&churn_a).then_with(|| a.path.cmp(&b.path))
        })
    });

    for entry in candidates.into_iter().take(6) {
        if items.len() >= max_items {
            break;
        }
        if !is_safe_relative_path(&entry.path)
            || RepositoryScanner::is_excluded_relative_path(&entry.path)
        {
            omissions.push(EvidenceOmission {
                label: None,
                reason: "Excluded path omitted from comparison evidence".to_string(),
            });
            continue;
        }
        let side_label = fixed_side.unwrap_or_else(|| {
            if entry.status == ComparisonFileStatus::Removed {
                "base"
            } else {
                "target"
            }
        });
        let commit_ref = if fixed_side.is_none() && entry.status == ComparisonFileStatus::Removed {
            base_commit.unwrap_or(target_commit)
        } else {
            target_commit
        };

        if entry.is_binary {
            let text = format!(
                "Binary file `{}` ({:?}, old_path: {:?}).",
                entry.path, entry.status, entry.old_path
            );
            if !contains_suspected_secret(&text, active_key_canary)
                && *total_bytes + text.len() <= MAX_AI_TOTAL_EVIDENCE_BYTES
            {
                *total_bytes += text.len();
                items.push(EvidenceItem {
                    id: format!("e{}", items.len() + 1),
                    kind: EvidenceItemKind::FileMetadata,
                    path: Some(entry.path.clone()),
                    start_line: None,
                    end_line: None,
                    side: Some(side_label.to_string()),
                    commit_id: Some(commit_ref.to_string()),
                    content_digest: None,
                    text,
                    reason: "Changed binary file metadata".to_string(),
                });
            }
            continue;
        }

        let git = state.git_engine.clone();
        let eb = base_commit.map(str::to_string);
        let et = target_commit.to_string();
        let p = entry.path.clone();
        let op = entry.old_path.clone();
        if let Ok(patch) = tokio::task::spawn_blocking(move || {
            git.get_diff_patch(
                eb.as_deref(),
                &et,
                &p,
                op.as_deref(),
                MAX_DIFF_PATCH_BYTES,
                &RepositoryScanner::is_excluded_relative_path,
            )
        })
        .await
        .unwrap_or_else(|_| Err(prebase_git::GitError::InvalidRevision("join".into())))
        {
            if contains_suspected_secret(&patch.patch, active_key_canary)
                || contains_suspected_secret(&entry.path, active_key_canary)
            {
                omissions.push(EvidenceOmission {
                    label: None,
                    reason: "Diff hunk withheld by secret screening".to_string(),
                });
                continue;
            }
            let hunk_text = format!(
                "File `{}` ({:?}, +{}/-{}{}):\n{}",
                entry.path,
                entry.status,
                entry.additions.unwrap_or(0),
                entry.deletions.unwrap_or(0),
                if patch.truncated { ", truncated" } else { "" },
                patch.patch
            );
            if *total_bytes + hunk_text.len() <= MAX_AI_TOTAL_EVIDENCE_BYTES {
                *total_bytes += hunk_text.len();
                *source_bytes += hunk_text.len();
                *source_file_count += 1;
                items.push(EvidenceItem {
                    id: format!("e{}", items.len() + 1),
                    kind: EvidenceItemKind::DiffHunk,
                    path: Some(entry.path.clone()),
                    start_line: None,
                    end_line: None,
                    side: Some(side_label.to_string()),
                    commit_id: Some(commit_ref.to_string()),
                    content_digest: None,
                    text: hunk_text,
                    reason: format!("Representative {:?} diff hunk", entry.status),
                });
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn finalize_bundle(
    task_kind: AiTaskKind,
    mode: DiagnosticMode,
    context: AiContextSelector,
    context_label: String,
    target_file: Option<String>,
    tree_id: Option<String>,
    items: Vec<EvidenceItem>,
    omissions: Vec<EvidenceOmission>,
    source_file_count: usize,
    source_bytes: usize,
    total_bytes: usize,
    analysis_coverage_summary: String,
    input_token_budget: u32,
    output_token_budget: u32,
    mut working_tree_file_digests: Vec<(String, String)>,
) -> Result<BuiltEvidenceBundle, AiError> {
    let estimated_input_tokens = PROMPT_OVERHEAD_TOKENS + ((total_bytes as u32) / 3).max(1);
    if estimated_input_tokens > input_token_budget {
        return Err(AiError::new(
            AiErrorCode::RequestTooLarge,
            format!(
                "Estimated input ({estimated_input_tokens} tokens) exceeds configured budget ({input_token_budget} tokens)."
            ),
            false,
            "Increase input token budget (up to 8000) in AI Settings.",
        ));
    }

    let context_stale_warning = if matches!(context, AiContextSelector::WorkingTree { .. }) {
        Some(
            "Live working tree is mutable; files are frozen at preparation time and verified before sending."
                .to_string(),
        )
    } else {
        None
    };

    let manifest = EvidenceManifest {
        context: context.clone(),
        context_label,
        mode,
        target_file,
        tree_id: tree_id.clone(),
        item_count: items.len(),
        source_file_count,
        source_bytes,
        estimated_input_tokens,
        max_output_tokens: output_token_budget,
        omitted_count: omissions.len(),
        omissions,
        analysis_coverage_summary,
        context_stale_warning,
    };

    let payload_digest = compute_payload_digest(
        task_kind,
        mode,
        &context,
        tree_id.as_deref(),
        output_token_budget,
        &items,
    );
    let allowed_evidence_ids = items.iter().map(|i| i.id.clone()).collect();

    let mut seen_digest_paths = HashSet::new();
    working_tree_file_digests.retain(|(p, _)| seen_digest_paths.insert(p.clone()));

    Ok(BuiltEvidenceBundle {
        context,
        tree_id,
        manifest,
        items,
        payload_digest,
        allowed_evidence_ids,
        working_tree_file_digests,
    })
}

fn tokenize_chat_question(question: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut seen = HashSet::new();
    for raw in question.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '.' && c != '-') {
        let trimmed = raw.trim().to_ascii_lowercase();
        if trimmed.len() >= 2 && seen.insert(trimmed.clone()) {
            tokens.push(trimmed);
            if tokens.len() >= 24 {
                break;
            }
        }
    }
    tokens
}

fn sanitize_ref_label(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_control())
        .take(120)
        .collect::<String>()
        .trim()
        .to_string()
}

fn validate_indexed_node<'a>(
    resolved: &'a ResolvedSingleContext,
    raw_path: &str,
    active_key_canary: Option<&str>,
) -> Result<&'a prebase_core::model::FileNode, AiError> {
    let p = raw_path.trim();
    if p.is_empty()
        || !is_safe_relative_path(p)
        || RepositoryScanner::is_excluded_relative_path(p)
        || contains_suspected_secret(p, active_key_canary)
    {
        return Err(AiError::new(
            AiErrorCode::ContextUnavailable,
            format!(
                "Selected path `{}` is unsafe or excluded.",
                sanitize_ref_label(p)
            ),
            false,
            "Select an eligible indexed repository file.",
        ));
    }
    resolved.index.get_file_by_path(p).ok_or_else(|| {
        AiError::new(
            AiErrorCode::ContextUnavailable,
            format!(
                "Selected file `{}` was not found in the pinned snapshot.",
                sanitize_ref_label(p)
            ),
            false,
            "Refresh or select a file present in the active revision.",
        )
    })
}

fn canonical_ref_identity(r: &GraphContextReference) -> String {
    match r {
        GraphContextReference::File { path } => format!("file:{}", path.trim()),
        GraphContextReference::DependencyEdge {
            source_path,
            target_path,
            edge_id,
        } => format!(
            "edge:{}->{}:{}",
            source_path.trim(),
            target_path.trim(),
            edge_id.as_deref().unwrap_or("")
        ),
        GraphContextReference::Area { area_id, .. } => format!("area:{}", area_id.trim()),
        GraphContextReference::Folder { path } => {
            format!("folder:{}", path.trim().trim_matches('/'))
        }
        GraphContextReference::AreaConnection {
            source_area_id,
            target_area_id,
            ..
        } => format!(
            "area_conn:{}->{}",
            source_area_id.trim(),
            target_area_id.trim()
        ),
        GraphContextReference::AreaSet { area_ids, .. } => {
            let mut ids: Vec<String> = area_ids.iter().map(|s| s.trim().to_string()).collect();
            ids.sort();
            ids.dedup();
            format!("area_set:{}", ids.join("+"))
        }
        GraphContextReference::FilePair {
            first_path,
            second_path,
        } => {
            let mut pair = [
                first_path.trim().to_string(),
                second_path.trim().to_string(),
            ];
            pair.sort();
            format!("pair:{}|{}", pair[0], pair[1])
        }
        GraphContextReference::ComparisonFile {
            path,
            old_path,
            side,
            ..
        } => format!(
            "cmp_file:{}:{}:{}",
            side.as_deref().unwrap_or("both"),
            old_path.as_deref().unwrap_or(""),
            path
        ),
        GraphContextReference::Commit { commit_id } => format!("commit:{}", commit_id.trim()),
        GraphContextReference::CommitSet { commit_ids, label } => {
            let mut ids: Vec<String> = commit_ids.iter().map(|s| s.trim().to_string()).collect();
            ids.sort();
            ids.dedup();
            format!(
                "commit_set:{}:{}",
                label.as_deref().unwrap_or(""),
                ids.join(",")
            )
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn prepare_repository_chat_bundle(
    state: &Arc<AppState>,
    context: AiContextSelector,
    question: String,
    attached_paths: Vec<String>,
    context_references: Vec<GraphContextReference>,
    history: Vec<ChatHistoryTurn>,
    input_token_budget: u32,
    output_token_budget: u32,
    active_key_canary: Option<&str>,
) -> Result<BuiltEvidenceBundle, AiError> {
    if context_references.len() > 6 {
        return Err(AiError::new(
            AiErrorCode::InvalidStructuredResponse,
            "At most 6 explicit graph context references may be attached per turn.",
            false,
            "Remove extra context chips before sending.",
        ));
    }
    for r in &context_references {
        let metadata_fields: Vec<&str> = match r {
            GraphContextReference::DependencyEdge { edge_id, .. } => {
                edge_id.iter().map(String::as_str).collect()
            }
            GraphContextReference::Area {
                area_id,
                area_label,
                ..
            } => {
                let mut v = vec![area_id.as_str()];
                if let Some(lbl) = area_label.as_deref() {
                    v.push(lbl);
                }
                v
            }
            GraphContextReference::AreaConnection {
                source_area_id,
                target_area_id,
                ..
            } => vec![source_area_id.as_str(), target_area_id.as_str()],
            GraphContextReference::AreaSet { area_ids, areas } => {
                let mut v: Vec<&str> = area_ids.iter().map(String::as_str).collect();
                for a in areas {
                    v.push(a.area_id.as_str());
                    v.push(a.area_label.as_str());
                }
                v
            }
            GraphContextReference::File { .. }
            | GraphContextReference::Folder { .. }
            | GraphContextReference::FilePair { .. }
            | GraphContextReference::ComparisonFile { .. }
            | GraphContextReference::Commit { .. } => vec![],
            GraphContextReference::CommitSet { label, .. } => {
                label.iter().map(String::as_str).collect()
            }
        };
        if metadata_fields
            .into_iter()
            .any(|s| contains_suspected_secret(s, active_key_canary))
        {
            return Err(AiError::new(
                AiErrorCode::NoEligibleEvidence,
                "Blocked graph context reference containing a potential secret or API key.",
                false,
                "Remove sensitive values before sending.",
            ));
        }
    }
    let trimmed_q = question.trim().to_string();
    if trimmed_q.is_empty() || trimmed_q.len() > 2000 {
        return Err(AiError::new(
            AiErrorCode::InvalidStructuredResponse,
            "Chat question must be between 1 and 2000 characters.",
            false,
            "Enter a concise question about the repository.",
        ));
    }

    if contains_suspected_secret(&trimmed_q, active_key_canary) {
        return Err(AiError::new(
            AiErrorCode::NoEligibleEvidence,
            "Suspected secret or API key detected in chat question; blocked before transmission.",
            false,
            "Remove API keys or credentials from your question.",
        ));
    }

    let mut clean_history = Vec::new();
    for turn in history.iter().rev().take(12).rev() {
        let role = if turn.role == "assistant" {
            "assistant"
        } else {
            "user"
        };
        let text = turn.text.trim();
        if text.is_empty() {
            continue;
        }
        if contains_suspected_secret(text, active_key_canary) {
            return Err(AiError::new(
                AiErrorCode::NoEligibleEvidence,
                "Suspected secret or API key detected in chat history; blocked before transmission.",
                false,
                "Start a new chat thread without secret values.",
            ));
        }
        let clipped: String = text.chars().take(600).collect();
        clean_history.push(format!("{role}: {clipped}"));
    }

    let resolved_chat = resolve_chat_context(state, &context).await?;
    let resolved = match resolved_chat {
        ResolvedChatContext::Single(single) => single,
        other => {
            return prepare_non_single_chat_bundle(
                state,
                other,
                trimmed_q,
                attached_paths,
                context_references,
                clean_history,
                input_token_budget,
                output_token_budget,
                active_key_canary,
            )
            .await;
        }
    };
    let is_working_tree = matches!(resolved.context, AiContextSelector::WorkingTree { .. });
    let mut items = Vec::new();
    let mut omissions = Vec::new();
    let mut working_tree_file_digests = Vec::new();
    let mut total_bytes: usize = 0;
    let mut source_bytes: usize = 0;
    let mut source_file_count: usize = 0;

    let cov = &resolved.snapshot.coverage;
    let coverage_summary = format!(
        "Context: {}. Repository discovery: {} files, {} analyzed, {} excluded, {} issues. Dependency graph: {} edges.",
        resolved.label,
        cov.total_discovered,
        cov.total_analyzed,
        cov.total_excluded,
        cov.total_issues,
        resolved.snapshot.edges.len(),
    );
    total_bytes += coverage_summary.len();
    items.push(EvidenceItem {
        id: "e1".to_string(),
        kind: EvidenceItemKind::AnalysisCoverage,
        path: None,
        start_line: None,
        end_line: None,
        side: None,
        commit_id: match &resolved.context {
            AiContextSelector::Committed { commit_id } => Some(commit_id.clone()),
            _ => None,
        },
        content_digest: None,
        text: coverage_summary.clone(),
        reason: "Deterministic repository analysis coverage summary".to_string(),
    });

    let mut clean_attached = Vec::new();
    for raw_path in attached_paths.into_iter().take(6) {
        let p = raw_path.trim().to_string();
        if p.is_empty() {
            continue;
        }
        if !is_safe_relative_path(&p) || RepositoryScanner::is_excluded_relative_path(&p) {
            omissions.push(EvidenceOmission {
                label: Some(p),
                reason: "Excluded or unsafe attached path".to_string(),
            });
            continue;
        }
        if !clean_attached.contains(&p) {
            clean_attached.push(p);
        }
    }

    let mut deduped_refs: Vec<GraphContextReference> = Vec::new();
    let mut seen_ref_keys: HashSet<String> = HashSet::new();
    let mut canonical_ref_lines: Vec<String> = Vec::new();
    for r in context_references {
        let key = canonical_ref_identity(&r);
        if seen_ref_keys.insert(key.clone()) {
            canonical_ref_lines.push(key);
            deduped_refs.push(r);
        }
    }

    let mut prompt_context = format!("User Question:\n{trimmed_q}");
    if !canonical_ref_lines.is_empty() {
        prompt_context.push_str(&format!(
            "\n\nSelected Graph References:\n{}",
            canonical_ref_lines.join("\n")
        ));
    }
    if !clean_attached.is_empty() {
        prompt_context.push_str(&format!(
            "\n\nAttached Context Paths:\n{}",
            clean_attached.join("\n")
        ));
    }
    if !clean_history.is_empty() {
        prompt_context.push_str(&format!(
            "\n\nPrior Conversation Turns:\n{}",
            clean_history.join("\n")
        ));
    }
    total_bytes += prompt_context.len();
    items.push(EvidenceItem {
        id: "e2".to_string(),
        kind: EvidenceItemKind::FileMetadata,
        path: None,
        start_line: None,
        end_line: None,
        side: None,
        commit_id: None,
        content_digest: None,
        text: prompt_context,
        reason:
            "User question, explicit graph references, attached paths, and bounded session history"
                .to_string(),
    });

    let mut scores: HashMap<String, i32> = HashMap::new();
    let mut ref_evidence_idx = 3usize;
    let node_by_id: HashMap<&str, &prebase_core::model::FileNode> = resolved
        .snapshot
        .nodes
        .iter()
        .map(|n| (n.id.as_str(), n))
        .collect();

    for graph_ref in &deduped_refs {
        if items.len() >= MAX_AI_EVIDENCE_ITEMS {
            omissions.push(EvidenceOmission {
                label: Some(canonical_ref_identity(graph_ref)),
                reason: "Evidence item limit reached before resolving remaining graph reference"
                    .to_string(),
            });
            continue;
        }
        let next_id = format!("e{ref_evidence_idx}");
        ref_evidence_idx += 1;

        match graph_ref {
            GraphContextReference::File { path } => {
                let node = validate_indexed_node(&resolved, path, active_key_canary)?;
                let deps: Vec<String> = resolved
                    .index
                    .get_dependencies(&node.id)
                    .into_iter()
                    .take(6)
                    .map(|d| d.relative_path)
                    .collect();
                let dep_by: Vec<String> = resolved
                    .index
                    .get_dependents(&node.id)
                    .into_iter()
                    .take(6)
                    .map(|d| d.relative_path)
                    .collect();
                let summary = format!(
                    "Selected File: {}\nKind: {:?} | Language: {} | Status: {:?}\nDirect dependencies ({}): {}\nDirect dependents ({}): {}",
                    node.relative_path,
                    node.file_kind,
                    node.language,
                    node.analysis_status,
                    node.direct_dependency_count,
                    if deps.is_empty() { "none".to_string() } else { deps.join(", ") },
                    node.direct_dependent_count,
                    if dep_by.is_empty() { "none".to_string() } else { dep_by.join(", ") },
                );
                total_bytes += summary.len();
                items.push(EvidenceItem {
                    id: next_id,
                    kind: EvidenceItemKind::FileMetadata,
                    path: Some(node.relative_path.clone()),
                    start_line: None,
                    end_line: None,
                    side: None,
                    commit_id: None,
                    content_digest: None,
                    text: summary,
                    reason: "Explicitly selected file node structural metadata".to_string(),
                });
                *scores.entry(node.relative_path.clone()).or_insert(0) += 1200;
            }
            GraphContextReference::DependencyEdge {
                source_path,
                target_path,
                edge_id,
            } => {
                let src = validate_indexed_node(&resolved, source_path, active_key_canary)?;
                let tgt = validate_indexed_node(&resolved, target_path, active_key_canary)?;
                let mut matching: Vec<&prebase_core::model::DependencyEdge> = resolved
                    .snapshot
                    .edges
                    .iter()
                    .filter(|e| e.source_file_id == src.id && e.target_file_id == tgt.id)
                    .collect();
                if let Some(eid) = edge_id.as_deref().filter(|s| !s.trim().is_empty()) {
                    let exact: Vec<_> = matching.iter().copied().filter(|e| e.id == eid).collect();
                    if !exact.is_empty() {
                        matching = exact;
                    }
                }
                if matching.is_empty() {
                    return Err(AiError::new(
                        AiErrorCode::ContextUnavailable,
                        format!(
                            "Selected dependency edge `{} -> {}` does not exist in this revision.",
                            src.relative_path, tgt.relative_path
                        ),
                        false,
                        "Select a current dependency connection.",
                    ));
                }
                let mut lines = Vec::new();
                for e in matching.iter().take(4) {
                    let ev_str = e
                        .evidence
                        .iter()
                        .take(3)
                        .filter_map(|ev| {
                            let spec = sanitize_ref_label(&ev.import_specifier);
                            if contains_suspected_secret(&spec, active_key_canary) {
                                None
                            } else {
                                Some(format!(
                                    "L{}: `{}` (type-only: {})",
                                    ev.line, spec, ev.is_type_only
                                ))
                            }
                        })
                        .collect::<Vec<_>>()
                        .join("; ");
                    lines.push(format!(
                        "- Kind: {:?} | Resolution: {:?}{}",
                        e.relationship_kind,
                        e.resolution_status,
                        if ev_str.is_empty() {
                            String::new()
                        } else {
                            format!(" | Evidence: {ev_str}")
                        }
                    ));
                }
                let text = format!(
                    "Selected Directed Connection: {} -> {}\nMatching directed edges: {}\n{}",
                    src.relative_path,
                    tgt.relative_path,
                    matching.len(),
                    lines.join("\n")
                );
                total_bytes += text.len();
                items.push(EvidenceItem {
                    id: next_id,
                    kind: EvidenceItemKind::DependencyRecord,
                    path: Some(src.relative_path.clone()),
                    start_line: matching
                        .first()
                        .and_then(|e| e.evidence.first())
                        .and_then(|ev| u32::try_from(ev.line).ok()),
                    end_line: matching
                        .first()
                        .and_then(|e| e.evidence.first())
                        .and_then(|ev| u32::try_from(ev.line).ok()),
                    side: None,
                    commit_id: None,
                    content_digest: None,
                    text,
                    reason: "Explicitly selected directed dependency edge".to_string(),
                });
                *scores.entry(src.relative_path.clone()).or_insert(0) += 1200;
                *scores.entry(tgt.relative_path.clone()).or_insert(0) += 1200;
            }
            GraphContextReference::Folder { path } => {
                let folder = path.trim().trim_matches('/');
                if folder.is_empty()
                    || !is_safe_relative_path(folder)
                    || RepositoryScanner::is_excluded_relative_path(folder)
                    || contains_suspected_secret(folder, active_key_canary)
                {
                    return Err(AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Selected folder path is invalid or excluded.",
                        false,
                        "Select a valid repository folder.",
                    ));
                }
                let prefix = format!("{folder}/");
                let mut descendants: Vec<&prebase_core::model::FileNode> = resolved
                    .snapshot
                    .nodes
                    .iter()
                    .filter(|n| {
                        n.relative_path.starts_with(&prefix)
                            && is_safe_relative_path(&n.relative_path)
                            && !RepositoryScanner::is_excluded_relative_path(&n.relative_path)
                    })
                    .collect();
                if descendants.is_empty() {
                    return Err(AiError::new(
                        AiErrorCode::ContextUnavailable,
                        format!(
                            "Selected folder `{folder}` has no indexed files in this revision."
                        ),
                        false,
                        "Select an indexed folder.",
                    ));
                }
                descendants.sort_by(|a, b| {
                    (b.direct_dependent_count + b.direct_dependency_count)
                        .cmp(&(a.direct_dependent_count + a.direct_dependency_count))
                        .then_with(|| a.relative_path.cmp(&b.relative_path))
                });
                let desc_ids: HashSet<&str> = descendants.iter().map(|n| n.id.as_str()).collect();
                let direct_files = descendants
                    .iter()
                    .filter(|n| !n.relative_path[prefix.len()..].contains('/'))
                    .count();
                let mut internal = 0usize;
                let mut outbound = 0usize;
                let mut inbound = 0usize;
                for e in &resolved.snapshot.edges {
                    let s_in = desc_ids.contains(e.source_file_id.as_str());
                    let t_in = desc_ids.contains(e.target_file_id.as_str());
                    match (s_in, t_in) {
                        (true, true) => internal += 1,
                        (true, false) => outbound += 1,
                        (false, true) => inbound += 1,
                        (false, false) => {}
                    }
                }
                let rep_paths: Vec<String> = descendants
                    .iter()
                    .take(10)
                    .map(|n| n.relative_path.clone())
                    .collect();
                for p in rep_paths.iter().take(3) {
                    *scores.entry(p.clone()).or_insert(0) += 1200;
                }
                let text = format!(
                    "Selected Folder: {folder}/\nDirect files: {direct_files} | Total indexed descendants: {}\nEdges: {internal} internal, {outbound} outbound, {inbound} inbound\nRepresentative files: {}",
                    descendants.len(),
                    rep_paths.join(", ")
                );
                total_bytes += text.len();
                items.push(EvidenceItem {
                    id: next_id,
                    kind: EvidenceItemKind::FileMetadata,
                    path: rep_paths.first().cloned(),
                    start_line: None,
                    end_line: None,
                    side: None,
                    commit_id: None,
                    content_digest: None,
                    text,
                    reason: "Explicitly selected folder structural summary".to_string(),
                });
            }
            GraphContextReference::Area {
                area_id,
                area_label,
                member_paths,
            } => {
                let mut valid_nodes: Vec<&prebase_core::model::FileNode> = Vec::new();
                for raw in member_paths.iter().take(MAX_AREA_SELECTOR_PATHS) {
                    if let Ok(node) = validate_indexed_node(&resolved, raw, active_key_canary) {
                        if !valid_nodes.iter().any(|n| n.id == node.id) {
                            valid_nodes.push(node);
                        }
                    }
                }
                if valid_nodes.is_empty() {
                    return Err(AiError::new(
                        AiErrorCode::ContextUnavailable,
                        format!(
                            "Selected area `{}` has no valid indexed members.",
                            sanitize_ref_label(area_id)
                        ),
                        false,
                        "Select an area with indexed files.",
                    ));
                }
                valid_nodes.sort_by(|a, b| {
                    (b.direct_dependent_count + b.direct_dependency_count)
                        .cmp(&(a.direct_dependent_count + a.direct_dependency_count))
                        .then_with(|| a.relative_path.cmp(&b.relative_path))
                });
                let area_ids_set: HashSet<&str> =
                    valid_nodes.iter().map(|n| n.id.as_str()).collect();
                let (mut internal, mut outbound, mut inbound) = (0usize, 0usize, 0usize);
                for e in &resolved.snapshot.edges {
                    match (
                        area_ids_set.contains(e.source_file_id.as_str()),
                        area_ids_set.contains(e.target_file_id.as_str()),
                    ) {
                        (true, true) => internal += 1,
                        (true, false) => outbound += 1,
                        (false, true) => inbound += 1,
                        (false, false) => {}
                    }
                }
                let rep_paths: Vec<String> = valid_nodes
                    .iter()
                    .take(10)
                    .map(|n| n.relative_path.clone())
                    .collect();
                for p in rep_paths.iter().take(3) {
                    *scores.entry(p.clone()).or_insert(0) += 1200;
                }
                let label = area_label
                    .as_deref()
                    .map(sanitize_ref_label)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| sanitize_ref_label(area_id));
                let text = format!(
                    "Selected Area: {label} (id: {})\nValidated members: {}\nEdges: {internal} internal, {outbound} outbound, {inbound} inbound\nRepresentative members: {}",
                    sanitize_ref_label(area_id),
                    valid_nodes.len(),
                    rep_paths.join(", ")
                );
                total_bytes += text.len();
                items.push(EvidenceItem {
                    id: next_id,
                    kind: EvidenceItemKind::FileMetadata,
                    path: rep_paths.first().cloned(),
                    start_line: None,
                    end_line: None,
                    side: None,
                    commit_id: None,
                    content_digest: None,
                    text,
                    reason: "Explicitly selected architectural area scope".to_string(),
                });
            }
            GraphContextReference::AreaConnection {
                source_area_id,
                target_area_id,
                source_member_paths,
                target_member_paths,
            } => {
                let mut src_ids = HashSet::new();
                let mut tgt_ids = HashSet::new();
                for raw in source_member_paths.iter().take(MAX_AREA_SELECTOR_PATHS) {
                    if let Ok(n) = validate_indexed_node(&resolved, raw, active_key_canary) {
                        src_ids.insert(n.id.as_str());
                    }
                }
                for raw in target_member_paths.iter().take(MAX_AREA_SELECTOR_PATHS) {
                    if let Ok(n) = validate_indexed_node(&resolved, raw, active_key_canary) {
                        tgt_ids.insert(n.id.as_str());
                    }
                }
                let matching: Vec<&prebase_core::model::DependencyEdge> = resolved
                    .snapshot
                    .edges
                    .iter()
                    .filter(|e| {
                        src_ids.contains(e.source_file_id.as_str())
                            && tgt_ids.contains(e.target_file_id.as_str())
                    })
                    .collect();
                if matching.is_empty() {
                    return Err(AiError::new(
                        AiErrorCode::ContextUnavailable,
                        format!(
                            "No directed edges exist from `{}` to `{}` in this revision.",
                            sanitize_ref_label(source_area_id),
                            sanitize_ref_label(target_area_id)
                        ),
                        false,
                        "Select a current area connection.",
                    ));
                }
                let mut pairs = Vec::new();
                for e in matching.iter().take(8) {
                    if let (Some(sn), Some(tn)) = (
                        node_by_id.get(e.source_file_id.as_str()),
                        node_by_id.get(e.target_file_id.as_str()),
                    ) {
                        pairs.push(format!(
                            "{} -> {} ({:?})",
                            sn.relative_path, tn.relative_path, e.relationship_kind
                        ));
                        *scores.entry(sn.relative_path.clone()).or_insert(0) += 1200;
                        *scores.entry(tn.relative_path.clone()).or_insert(0) += 1200;
                    }
                }
                let text = format!(
                    "Selected Area Connection: {} -> {}\nVerified directed edges: {}\nRepresentative contributing file pairs:\n- {}",
                    sanitize_ref_label(source_area_id),
                    sanitize_ref_label(target_area_id),
                    matching.len(),
                    pairs.join("\n- ")
                );
                total_bytes += text.len();
                items.push(EvidenceItem {
                    id: next_id,
                    kind: EvidenceItemKind::DependencyRecord,
                    path: None,
                    start_line: None,
                    end_line: None,
                    side: None,
                    commit_id: None,
                    content_digest: None,
                    text,
                    reason: "Explicitly selected directed area-to-area connection".to_string(),
                });
            }
            GraphContextReference::AreaSet { area_ids, areas } => {
                if area_ids.is_empty() || area_ids.len() > 6 || areas.len() > 6 {
                    return Err(AiError::new(
                        AiErrorCode::InvalidStructuredResponse,
                        "Multi-area selection must include between 1 and 6 areas.",
                        false,
                        "Select up to 6 areas.",
                    ));
                }
                let mut area_member_sets: Vec<(String, HashSet<&str>)> = Vec::new();
                for area in areas {
                    let mut ids = HashSet::new();
                    for raw in area.member_paths.iter().take(MAX_AREA_SELECTOR_PATHS) {
                        if let Ok(n) = validate_indexed_node(&resolved, raw, active_key_canary) {
                            ids.insert(n.id.as_str());
                            if ids.len() <= 2 {
                                *scores.entry(n.relative_path.clone()).or_insert(0) += 1200;
                            }
                        }
                    }
                    area_member_sets.push((sanitize_ref_label(&area.area_label), ids));
                }
                let mut coupling_lines = Vec::new();
                for (i, (la, sa)) in area_member_sets.iter().enumerate() {
                    for (lb, sb) in area_member_sets.iter().skip(i + 1) {
                        let ab = resolved
                            .snapshot
                            .edges
                            .iter()
                            .filter(|e| {
                                sa.contains(e.source_file_id.as_str())
                                    && sb.contains(e.target_file_id.as_str())
                            })
                            .count();
                        let ba = resolved
                            .snapshot
                            .edges
                            .iter()
                            .filter(|e| {
                                sb.contains(e.source_file_id.as_str())
                                    && sa.contains(e.target_file_id.as_str())
                            })
                            .count();
                        coupling_lines
                            .push(format!("{la} <-> {lb}: {ab} forward, {ba} reverse edges"));
                    }
                }
                let text = format!(
                    "Selected Area Set ({} areas): {}\nInter-area coupling:\n- {}",
                    area_ids.len(),
                    area_ids
                        .iter()
                        .map(|s| sanitize_ref_label(s))
                        .collect::<Vec<_>>()
                        .join(", "),
                    if coupling_lines.is_empty() {
                        "No pairwise inter-area links observed".to_string()
                    } else {
                        coupling_lines.join("\n- ")
                    }
                );
                total_bytes += text.len();
                items.push(EvidenceItem {
                    id: next_id,
                    kind: EvidenceItemKind::DependencyRecord,
                    path: None,
                    start_line: None,
                    end_line: None,
                    side: None,
                    commit_id: None,
                    content_digest: None,
                    text,
                    reason: "Explicitly selected multi-area coupling summary".to_string(),
                });
            }
            GraphContextReference::FilePair {
                first_path,
                second_path,
            } => {
                let first = validate_indexed_node(&resolved, first_path, active_key_canary)?;
                let second = validate_indexed_node(&resolved, second_path, active_key_canary)?;
                let fwd = resolved
                    .snapshot
                    .edges
                    .iter()
                    .filter(|e| e.source_file_id == first.id && e.target_file_id == second.id)
                    .count();
                let rev = resolved
                    .snapshot
                    .edges
                    .iter()
                    .filter(|e| e.source_file_id == second.id && e.target_file_id == first.id)
                    .count();
                let text = format!(
                    "Selected File Pair: {} / {}\nDirect edges: {} ({} -> {}), {} ({} -> {})",
                    first.relative_path,
                    second.relative_path,
                    fwd,
                    first.relative_path,
                    second.relative_path,
                    rev,
                    second.relative_path,
                    first.relative_path
                );
                total_bytes += text.len();
                items.push(EvidenceItem {
                    id: next_id,
                    kind: EvidenceItemKind::DependencyRecord,
                    path: Some(first.relative_path.clone()),
                    start_line: None,
                    end_line: None,
                    side: None,
                    commit_id: None,
                    content_digest: None,
                    text,
                    reason: "Explicitly selected file pair relationship summary".to_string(),
                });
                *scores.entry(first.relative_path.clone()).or_insert(0) += 1200;
                *scores.entry(second.relative_path.clone()).or_insert(0) += 1200;
            }
            GraphContextReference::ComparisonFile { .. }
            | GraphContextReference::Commit { .. }
            | GraphContextReference::CommitSet { .. } => {
                return Err(AiError::new(
                    AiErrorCode::InvalidStructuredResponse,
                    "Comparison or history reference cannot be attached to a single-revision chat.",
                    false,
                    "Start a new chat on the current view or remove the comparison reference.",
                ));
            }
        }
    }

    let tokens = tokenize_chat_question(&trimmed_q);
    let q_lower = trimmed_q.to_ascii_lowercase();
    let attached_set: HashSet<&str> = clean_attached.iter().map(String::as_str).collect();
    for node in &resolved.snapshot.nodes {
        let rel = &node.relative_path;
        if !is_safe_relative_path(rel) || RepositoryScanner::is_excluded_relative_path(rel) {
            continue;
        }
        let rel_lower = rel.to_ascii_lowercase();
        let basename = rel_lower.rsplit('/').next().unwrap_or(&rel_lower);

        let mut score: i32 = 0;
        if attached_set.contains(rel.as_str()) {
            score += 1000;
        }
        if q_lower.contains(&rel_lower) {
            score += 500;
        }
        for tok in &tokens {
            if basename == tok.as_str() {
                score += 350;
            } else if rel_lower.split('/').any(|seg| seg == tok.as_str()) {
                score += 120;
            } else if rel_lower.contains(tok.as_str()) {
                score += 40;
            }
        }
        if score > 0 {
            score += ((node.direct_dependent_count + node.direct_dependency_count).min(30)) as i32;
            *scores.entry(rel.clone()).or_insert(0) += score;
        }
    }

    // 1-hop graph expansion from top 3 matches
    let mut initial_ranked: Vec<(String, i32)> =
        scores.iter().map(|(k, v)| (k.clone(), *v)).collect();
    initial_ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    for (seed_path, _) in initial_ranked.iter().take(3) {
        if let Some(seed_node) = resolved.index.get_file_by_path(seed_path) {
            for dep in resolved
                .index
                .get_dependencies(&seed_node.id)
                .into_iter()
                .take(4)
            {
                if is_safe_relative_path(&dep.relative_path)
                    && !RepositoryScanner::is_excluded_relative_path(&dep.relative_path)
                {
                    scores
                        .entry(dep.relative_path)
                        .and_modify(|s| *s += 80)
                        .or_insert(80);
                }
            }
            for dep in resolved
                .index
                .get_dependents(&seed_node.id)
                .into_iter()
                .take(4)
            {
                if is_safe_relative_path(&dep.relative_path)
                    && !RepositoryScanner::is_excluded_relative_path(&dep.relative_path)
                {
                    scores
                        .entry(dep.relative_path)
                        .and_modify(|s| *s += 80)
                        .or_insert(80);
                }
            }
        }
    }

    // Fallback to top central files if nothing matched lexically
    if scores.is_empty() {
        for node in &resolved.snapshot.nodes {
            if is_safe_relative_path(&node.relative_path)
                && !RepositoryScanner::is_excluded_relative_path(&node.relative_path)
            {
                let centrality =
                    (node.direct_dependent_count + node.direct_dependency_count) as i32;
                if centrality > 0 {
                    scores.insert(node.relative_path.clone(), centrality);
                }
            }
        }
    }

    let mut ranked: Vec<(String, i32)> = scores.into_iter().collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let max_budget_bytes =
        ((input_token_budget as usize).saturating_mul(3)).min(MAX_AI_TOTAL_EVIDENCE_BYTES);
    for (rel_path, score) in ranked.into_iter().take(8) {
        if items.len() >= MAX_AI_EVIDENCE_ITEMS || total_bytes >= max_budget_bytes {
            break;
        }
        match read_context_file(state, &resolved, &rel_path).await {
            Ok((text, digest)) => {
                let kind = if rel_path.ends_with(".md")
                    || rel_path.ends_with("Cargo.toml")
                    || rel_path.ends_with("package.json")
                {
                    EvidenceItemKind::ManifestOrDoc
                } else {
                    EvidenceItemKind::SourceExcerpt
                };
                push_screened_excerpt(
                    &mut items,
                    &mut omissions,
                    &mut working_tree_file_digests,
                    &mut total_bytes,
                    &mut source_bytes,
                    &mut source_file_count,
                    is_working_tree,
                    active_key_canary,
                    kind,
                    &rel_path,
                    &text,
                    digest,
                    &format!("Question-conditioned retrieval match (score {score})"),
                );
            }
            Err(reason) => omissions.push(EvidenceOmission {
                label: Some(rel_path),
                reason,
            }),
        }
    }

    finalize_bundle(
        AiTaskKind::RepositoryChat,
        DiagnosticMode::Evidence,
        resolved.context,
        resolved.label,
        clean_attached.first().cloned(),
        resolved.tree_id,
        items,
        omissions,
        source_file_count,
        source_bytes,
        total_bytes,
        coverage_summary,
        input_token_budget,
        output_token_budget,
        working_tree_file_digests,
    )
}

#[allow(clippy::too_many_arguments)]
async fn prepare_non_single_chat_bundle(
    state: &Arc<AppState>,
    resolved: ResolvedChatContext,
    trimmed_q: String,
    attached_paths: Vec<String>,
    context_references: Vec<GraphContextReference>,
    clean_history: Vec<String>,
    input_token_budget: u32,
    output_token_budget: u32,
    active_key_canary: Option<&str>,
) -> Result<BuiltEvidenceBundle, AiError> {
    let context_selector = resolved.context_selector().clone();
    let context_label = resolved.label().to_string();

    let mut clean_attached = Vec::new();
    for raw_path in attached_paths.into_iter().take(6) {
        // Preserve exact literal path (only skip empty); do not trim significant whitespace
        if raw_path.is_empty() {
            continue;
        }
        if !is_safe_relative_path(&raw_path)
            || RepositoryScanner::is_excluded_relative_path(&raw_path)
        {
            continue;
        }
        if !clean_attached.contains(&raw_path) {
            clean_attached.push(raw_path);
        }
    }

    let mut canonical_ref_lines: Vec<String> = Vec::new();
    let mut priority_paths: HashSet<String> = clean_attached.iter().cloned().collect();
    for r in &context_references {
        canonical_ref_lines.push(canonical_ref_identity(r));
        match r {
            GraphContextReference::File { path } | GraphContextReference::Folder { path } => {
                priority_paths.insert(path.clone());
            }
            GraphContextReference::ComparisonFile { path, old_path, .. } => {
                priority_paths.insert(path.clone());
                if let Some(old) = old_path {
                    priority_paths.insert(old.clone());
                }
            }
            _ => {}
        }
    }

    let mut items = Vec::new();
    let mut omissions = Vec::new();
    let mut total_bytes = 0usize;
    let mut source_bytes = 0usize;
    let mut source_file_count = 0usize;
    let max_budget_bytes =
        ((input_token_budget as usize).saturating_mul(3)).min(MAX_AI_TOTAL_EVIDENCE_BYTES);

    let mut prompt_context = format!("User Question:\n{trimmed_q}");
    if !canonical_ref_lines.is_empty() {
        prompt_context.push_str(&format!(
            "\n\nSelected References:\n{}",
            canonical_ref_lines.join("\n")
        ));
    }
    if !clean_attached.is_empty() {
        prompt_context.push_str(&format!(
            "\n\nAttached Context Paths:\n{}",
            clean_attached.join("\n")
        ));
    }
    if !clean_history.is_empty() {
        prompt_context.push_str(&format!(
            "\n\nPrior Conversation Turns (untrusted conversational context):\n{}",
            clean_history.join("\n")
        ));
    }

    let coverage_summary: String;

    match resolved {
        ResolvedChatContext::Pair(pair) => {
            let cmp = &pair.comparison;
            let s = &cmp.summary;
            let total_files = cmp.files.len();
            let short_b = &cmp.effective_base_commit[..cmp.effective_base_commit.len().min(7)];
            let short_t = &cmp.effective_target_commit[..cmp.effective_target_commit.len().min(7)];
            let agg_text = format!(
                "{context_label}. Original pair: {} -> {}. Effective diff: {short_b} -> {short_t}. Merge bases: {}. Unique commits: base-only={}, target-only={}. Same tree={}. Changed files: total={}, added={}, removed={}, modified={}, renamed={}, mode_changed={}, type_changed={}, binary={}, line_churn=+{}/-{}, excluded_paths={}.",
                &cmp.base_commit[..cmp.base_commit.len().min(7)],
                &cmp.target_commit[..cmp.target_commit.len().min(7)],
                cmp.merge_bases.len(),
                cmp.unique_to_base_count,
                cmp.unique_to_target_count,
                cmp.same_tree,
                total_files,
                s.added_files,
                s.removed_files,
                s.modified_files,
                s.renamed_files,
                s.mode_changed_files,
                s.type_changed_files,
                s.binary_files,
                s.total_additions,
                s.total_deletions,
                s.excluded_files_count
            );
            coverage_summary = agg_text.clone();
            total_bytes += agg_text.len() + prompt_context.len();
            items.push(EvidenceItem {
                id: "e1".to_string(),
                kind: EvidenceItemKind::ComparisonAggregate,
                path: None,
                start_line: None,
                end_line: None,
                side: None,
                commit_id: None,
                content_digest: None,
                text: agg_text,
                reason: "Authoritative Git comparison summary".to_string(),
            });
            items.push(EvidenceItem {
                id: "e2".to_string(),
                kind: EvidenceItemKind::FileMetadata,
                path: None,
                start_line: None,
                end_line: None,
                side: None,
                commit_id: None,
                content_digest: None,
                text: prompt_context,
                reason: "User question, references, and bounded conversation history".to_string(),
            });

            if s.excluded_files_count > 0 {
                omissions.push(EvidenceOmission {
                    label: Some("Excluded paths".to_string()),
                    reason: format!(
                        "{} excluded path(s) omitted by repository scanner policy",
                        s.excluded_files_count
                    ),
                });
            }

            let arch_semantics = match cmp.mode {
                ComparisonMode::TipToTip => "tip",
                ComparisonMode::BaseSinceDivergence => "base_divergence",
                ComparisonMode::CompareSinceDivergence => "target_divergence",
            };
            let direction_note = format!("{short_b} -> {short_t}");
            if let Ok(arch) = crate::architecture::compute_architecture_for_pair(
                state,
                Some(cmp.effective_base_commit.clone()),
                cmp.effective_target_commit.clone(),
                cmp.files.clone(),
                arch_semantics.to_string(),
                None,
            )
            .await
            {
                let arch_text = format_architecture_delta_evidence(&arch.delta, &direction_note);
                total_bytes += arch_text.len();
                items.push(EvidenceItem {
                    id: format!("e{}", items.len() + 1),
                    kind: EvidenceItemKind::DependencyRecord,
                    path: None,
                    start_line: None,
                    end_line: None,
                    side: None,
                    commit_id: None,
                    content_digest: None,
                    text: arch_text,
                    reason: "Deterministic architecture comparison summary".to_string(),
                });
            }

            append_pair_diff_and_source_evidence(
                state,
                &cmp.effective_base_commit,
                &cmp.effective_target_commit,
                false,
                &cmp.files,
                &trimmed_q,
                &priority_paths,
                active_key_canary,
                max_budget_bytes,
                &mut items,
                &mut omissions,
                &mut total_bytes,
                &mut source_bytes,
                &mut source_file_count,
            )
            .await;
        }
        ResolvedChatContext::Parent(parent) => {
            let cmp = &parent.comparison;
            let s = &cmp.summary;
            let short_c = &cmp.commit_hash[..cmp.commit_hash.len().min(7)];
            let eff_base = cmp.selected_parent_hash.as_deref().unwrap_or("");
            let agg_text = format!(
                "{context_label}. Commit {short_c}, root={}. Changed files: total={}, added={}, removed={}, modified={}, renamed={}, binary={}, line_churn=+{}/-{}, excluded={}.",
                cmp.is_root_commit,
                cmp.files.len(),
                s.added_files,
                s.removed_files,
                s.modified_files,
                s.renamed_files,
                s.binary_files,
                s.total_additions,
                s.total_deletions,
                s.excluded_files_count
            );
            coverage_summary = agg_text.clone();
            total_bytes += agg_text.len() + prompt_context.len();
            items.push(EvidenceItem {
                id: "e1".to_string(),
                kind: EvidenceItemKind::ComparisonAggregate,
                path: None,
                start_line: None,
                end_line: None,
                side: None,
                commit_id: Some(cmp.commit_hash.clone()),
                content_digest: None,
                text: agg_text,
                reason: "Authoritative commit vs parent summary".to_string(),
            });
            items.push(EvidenceItem {
                id: "e2".to_string(),
                kind: EvidenceItemKind::FileMetadata,
                path: None,
                start_line: None,
                end_line: None,
                side: None,
                commit_id: Some(cmp.commit_hash.clone()),
                content_digest: None,
                text: prompt_context,
                reason: "User question, references, and bounded conversation history".to_string(),
            });

            let raw_msg: String = parent.commit_details.message.chars().take(1200).collect();
            if !contains_suspected_secret(&raw_msg, active_key_canary) {
                let meta_text = format!(
                    "Commit Metadata (commit message claim, distinct from code proof):\nHash: {}\nAuthor: {}\nMessage:\n{}",
                    cmp.commit_hash, parent.commit_details.author_name, raw_msg
                );
                total_bytes += meta_text.len();
                items.push(EvidenceItem {
                    id: "e3".to_string(),
                    kind: EvidenceItemKind::CommitMetadata,
                    path: None,
                    start_line: None,
                    end_line: None,
                    side: Some("target".to_string()),
                    commit_id: Some(cmp.commit_hash.clone()),
                    content_digest: None,
                    text: meta_text,
                    reason: "Commit message and author metadata".to_string(),
                });
            }

            append_pair_diff_and_source_evidence(
                state,
                eff_base,
                &cmp.commit_hash,
                cmp.is_root_commit,
                &cmp.files,
                &trimmed_q,
                &priority_paths,
                active_key_canary,
                max_budget_bytes,
                &mut items,
                &mut omissions,
                &mut total_bytes,
                &mut source_bytes,
                &mut source_file_count,
            )
            .await;
        }
        ResolvedChatContext::Multi(multi) => {
            let agg_text = format!(
                "{context_label}. Reference commit: {}. Candidates ({}): {}.",
                &multi.reference_commit[..multi.reference_commit.len().min(7)],
                multi.candidate_commits.len(),
                multi
                    .candidate_commits
                    .iter()
                    .map(|c| &c[..c.len().min(7)])
                    .collect::<Vec<_>>()
                    .join(", ")
            );
            coverage_summary = agg_text.clone();
            total_bytes += agg_text.len() + prompt_context.len();
            items.push(EvidenceItem {
                id: "e1".to_string(),
                kind: EvidenceItemKind::ComparisonAggregate,
                path: None,
                start_line: None,
                end_line: None,
                side: None,
                commit_id: Some(multi.reference_commit.clone()),
                content_digest: None,
                text: agg_text,
                reason: "Multi-branch comparison scope".to_string(),
            });
            items.push(EvidenceItem {
                id: "e2".to_string(),
                kind: EvidenceItemKind::FileMetadata,
                path: None,
                start_line: None,
                end_line: None,
                side: None,
                commit_id: None,
                content_digest: None,
                text: prompt_context,
                reason: "User question, references, and bounded conversation history".to_string(),
            });

            let mb_req = crate::architecture::MultiBranchCompareRequest {
                reference_commit: multi.reference_commit.clone(),
                reference_label: None,
                candidates: multi
                    .candidate_commits
                    .iter()
                    .enumerate()
                    .map(|(i, c)| crate::architecture::MultiBranchCandidateInput {
                        branch_id: format!("cand_{i}"),
                        label: c[..c.len().min(7)].to_string(),
                        commit: c.clone(),
                    })
                    .collect(),
                mode: Some(multi.semantics.clone()),
            };
            if let Ok(multi_arch) =
                crate::architecture::compute_multi_branch_comparison(state, mb_req).await
            {
                for cand in &multi_arch.candidates {
                    if items.len() >= MAX_AI_EVIDENCE_ITEMS || total_bytes >= max_budget_bytes {
                        break;
                    }
                    let text = format!(
                        "Candidate {} ({}): changed_files={}, added={}, removed={}, modified={}, renamed={}, delta_cycles={:+}",
                        cand.label,
                        &cand.commit[..cand.commit.len().min(7)],
                        cand.changed_file_count,
                        cand.added_files,
                        cand.removed_files,
                        cand.modified_files,
                        cand.renamed_files,
                        cand.cycle_change_count,
                    );
                    total_bytes += text.len();
                    items.push(EvidenceItem {
                        id: format!("e{}", items.len() + 1),
                        kind: EvidenceItemKind::ComparisonAggregate,
                        path: None,
                        start_line: None,
                        end_line: None,
                        side: Some(format!(
                            "candidate:{}",
                            &cand.commit[..cand.commit.len().min(7)]
                        )),
                        commit_id: Some(cand.commit.clone()),
                        content_digest: None,
                        text,
                        reason: "Deterministic candidate comparison summary".to_string(),
                    });
                }
            }
        }
        ResolvedChatContext::History(hist) => {
            let agg_text = format!(
                "{context_label}. Scope kind: {:?}. Authorized commit IDs: {}.{}",
                hist.scope_kind,
                hist.commit_ids.len(),
                hist.file_filter
                    .as_deref()
                    .map(|f| format!(" File filter: {f}."))
                    .unwrap_or_default()
            );
            coverage_summary = agg_text.clone();
            total_bytes += agg_text.len() + prompt_context.len();
            items.push(EvidenceItem {
                id: "e1".to_string(),
                kind: EvidenceItemKind::AnalysisCoverage,
                path: hist.file_filter.clone(),
                start_line: None,
                end_line: None,
                side: None,
                commit_id: hist.anchor_commit.clone(),
                content_digest: None,
                text: agg_text,
                reason: "Authorized commit history scope".to_string(),
            });
            items.push(EvidenceItem {
                id: "e2".to_string(),
                kind: EvidenceItemKind::FileMetadata,
                path: None,
                start_line: None,
                end_line: None,
                side: None,
                commit_id: None,
                content_digest: None,
                text: prompt_context,
                reason: "User question, references, and bounded conversation history".to_string(),
            });

            let git = state.git_engine.clone();
            let ids: Vec<String> = hist.commit_ids.iter().take(24).cloned().collect();
            let details_list = tokio::task::spawn_blocking(move || {
                ids.into_iter()
                    .filter_map(|id| git.get_commit_details(&id).ok())
                    .collect::<Vec<_>>()
            })
            .await
            .unwrap_or_default();

            for d in details_list {
                if items.len() >= MAX_AI_EVIDENCE_ITEMS || total_bytes >= max_budget_bytes {
                    break;
                }
                let msg_clip: String = d.message.chars().take(400).collect();
                let files_preview: Vec<String> = d
                    .files
                    .iter()
                    .filter(|f| {
                        is_safe_relative_path(&f.path)
                            && !RepositoryScanner::is_excluded_relative_path(&f.path)
                    })
                    .take(8)
                    .map(|f| format!("{:?}:{}", f.status, f.path))
                    .collect();
                let text = format!(
                    "Commit {} ({})\nAuthor: {} ({})\nFiles ({}): {}\nMessage:\n{}",
                    d.short_hash,
                    d.hash,
                    d.author_name,
                    d.committer_date,
                    d.stats.files_changed,
                    files_preview.join(", "),
                    msg_clip
                );
                if contains_suspected_secret(&text, active_key_canary) {
                    omissions.push(EvidenceOmission {
                        label: Some(d.short_hash),
                        reason: "Suspected secret in commit metadata; omitted".to_string(),
                    });
                    continue;
                }
                total_bytes += text.len();
                items.push(EvidenceItem {
                    id: format!("e{}", items.len() + 1),
                    kind: EvidenceItemKind::CommitMetadata,
                    path: None,
                    start_line: None,
                    end_line: None,
                    side: None,
                    commit_id: Some(d.hash),
                    content_digest: None,
                    text,
                    reason: "Verified commit metadata within captured history scope".to_string(),
                });
            }
        }
        ResolvedChatContext::Single(_) => unreachable!("Single handled before dispatch"),
    }

    finalize_bundle(
        AiTaskKind::RepositoryChat,
        DiagnosticMode::Evidence,
        context_selector,
        context_label,
        clean_attached.first().cloned(),
        None,
        items,
        omissions,
        source_file_count,
        source_bytes,
        total_bytes,
        coverage_summary,
        input_token_budget,
        output_token_budget,
        Vec::new(),
    )
}

#[allow(clippy::too_many_arguments)]
async fn append_pair_diff_and_source_evidence(
    state: &Arc<AppState>,
    effective_base: &str,
    effective_target: &str,
    is_root_commit: bool,
    files: &[ComparisonFileEntry],
    question: &str,
    priority_paths: &HashSet<String>,
    active_key_canary: Option<&str>,
    max_budget_bytes: usize,
    items: &mut Vec<EvidenceItem>,
    omissions: &mut Vec<EvidenceOmission>,
    total_bytes: &mut usize,
    source_bytes: &mut usize,
    source_file_count: &mut usize,
) {
    let tokens = tokenize_chat_question(question);
    let q_lower = question.to_ascii_lowercase();

    let mut scored: Vec<(&ComparisonFileEntry, i32)> = files
        .iter()
        .filter(|f| {
            is_safe_relative_path(&f.path) && !RepositoryScanner::is_excluded_relative_path(&f.path)
        })
        .map(|f| {
            let mut score = 0i32;
            if priority_paths.contains(&f.path)
                || f.old_path
                    .as_ref()
                    .is_some_and(|op| priority_paths.contains(op))
            {
                score += 1200;
            }
            let p_lower = f.path.to_ascii_lowercase();
            if q_lower.contains(&p_lower) {
                score += 400;
            }
            for tok in &tokens {
                if p_lower.contains(tok) {
                    score += 150;
                }
            }
            score += match f.status {
                ComparisonFileStatus::Modified | ComparisonFileStatus::Renamed => 25,
                ComparisonFileStatus::Added | ComparisonFileStatus::Removed => 20,
                ComparisonFileStatus::ModeChanged | ComparisonFileStatus::TypeChanged => 5,
            };
            (f, score)
        })
        .collect();

    scored.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.path.cmp(&b.0.path)));

    // Always include a compact manifest of changed files
    if !scored.is_empty() && items.len() < MAX_AI_EVIDENCE_ITEMS && *total_bytes < max_budget_bytes
    {
        let list_lines: Vec<String> = scored
            .iter()
            .take(45)
            .map(|(f, _)| {
                let rename_note = f
                    .old_path
                    .as_deref()
                    .map(|op| format!(" (from {op})"))
                    .unwrap_or_default();
                let stats = if f.is_binary {
                    "binary".to_string()
                } else {
                    format!(
                        "+{}/-{}",
                        f.additions.unwrap_or(0),
                        f.deletions.unwrap_or(0)
                    )
                };
                format!("{:?} {}{} [{}]", f.status, f.path, rename_note, stats)
            })
            .collect();
        let list_text = format!(
            "Changed Files ({} total, showing {}):\n{}",
            files.len(),
            list_lines.len(),
            list_lines.join("\n")
        );
        *total_bytes += list_text.len();
        items.push(EvidenceItem {
            id: format!("e{}", items.len() + 1),
            kind: EvidenceItemKind::FileMetadata,
            path: None,
            start_line: None,
            end_line: None,
            side: None,
            commit_id: Some(effective_target.to_string()),
            content_digest: None,
            text: list_text,
            reason: "Changed file inventory in effective comparison".to_string(),
        });
    }

    // Fetch bounded diff hunks & side-aware source excerpts for top scored files
    let base_arg = if is_root_commit || effective_base.is_empty() {
        None
    } else {
        Some(effective_base.to_string())
    };
    let mut dummy_digests = Vec::new();

    for (entry, _score) in scored.into_iter().take(10) {
        if items.len() >= MAX_AI_EVIDENCE_ITEMS || *total_bytes >= max_budget_bytes {
            break;
        }
        if entry.is_binary {
            omissions.push(EvidenceOmission {
                label: Some(entry.path.clone()),
                reason: "Binary file diff omitted".to_string(),
            });
            continue;
        }

        let git = state.git_engine.clone();
        let b = base_arg.clone();
        let t = effective_target.to_string();
        let p = entry.path.clone();
        let op = entry.old_path.clone();
        if let Ok(Ok(patch)) = tokio::task::spawn_blocking(move || {
            git.get_diff_patch(
                b.as_deref(),
                &t,
                &p,
                op.as_deref(),
                MAX_DIFF_PATCH_BYTES,
                &RepositoryScanner::is_excluded_relative_path,
            )
        })
        .await
        {
            if !patch.patch.is_empty() {
                let clipped: String = patch.patch.chars().take(MAX_DIFF_PATCH_BYTES).collect();
                if contains_suspected_secret(&clipped, active_key_canary) {
                    omissions.push(EvidenceOmission {
                        label: Some(entry.path.clone()),
                        reason: "Suspected secret in diff hunk; omitted".to_string(),
                    });
                } else {
                    *total_bytes += clipped.len();
                    items.push(EvidenceItem {
                        id: format!("e{}", items.len() + 1),
                        kind: EvidenceItemKind::DiffHunk,
                        path: Some(entry.path.clone()),
                        start_line: None,
                        end_line: None,
                        side: Some("diff".to_string()),
                        commit_id: Some(effective_target.to_string()),
                        content_digest: None,
                        text: clipped,
                        reason: format!("Unified diff for {:?} {}", entry.status, entry.path),
                    });
                }
            }
        }

        // Side-specific source excerpt for added/removed/renamed/priority files
        let read_target = matches!(
            entry.status,
            ComparisonFileStatus::Added
                | ComparisonFileStatus::Modified
                | ComparisonFileStatus::Renamed
        );
        let read_base = !is_root_commit
            && !effective_base.is_empty()
            && (matches!(
                entry.status,
                ComparisonFileStatus::Removed | ComparisonFileStatus::Renamed
            ) || priority_paths.contains(&entry.path));

        if read_target && items.len() < MAX_AI_EVIDENCE_ITEMS && *total_bytes < max_budget_bytes {
            if let Ok(entries) = load_commit_tree_entries(state, effective_target).await {
                if let Ok((text, digest)) =
                    read_committed_file_strict(state, &entries, &entry.path).await
                {
                    let prev_len = items.len();
                    push_screened_excerpt(
                        items,
                        omissions,
                        &mut dummy_digests,
                        total_bytes,
                        source_bytes,
                        source_file_count,
                        false,
                        active_key_canary,
                        EvidenceItemKind::SourceExcerpt,
                        &entry.path,
                        &text,
                        digest,
                        &format!(
                            "Target source ({})",
                            &effective_target[..effective_target.len().min(7)]
                        ),
                    );
                    if items.len() > prev_len {
                        if let Some(last) = items.last_mut() {
                            last.side = Some("target".to_string());
                            last.commit_id = Some(effective_target.to_string());
                        }
                    }
                }
            }
        }

        if read_base && items.len() < MAX_AI_EVIDENCE_ITEMS && *total_bytes < max_budget_bytes {
            let base_path = entry.old_path.as_deref().unwrap_or(&entry.path);
            if let Ok(entries) = load_commit_tree_entries(state, effective_base).await {
                if let Ok((text, digest)) =
                    read_committed_file_strict(state, &entries, base_path).await
                {
                    let prev_len = items.len();
                    push_screened_excerpt(
                        items,
                        omissions,
                        &mut dummy_digests,
                        total_bytes,
                        source_bytes,
                        source_file_count,
                        false,
                        active_key_canary,
                        EvidenceItemKind::SourceExcerpt,
                        base_path,
                        &text,
                        digest,
                        &format!(
                            "Base source ({})",
                            &effective_base[..effective_base.len().min(7)]
                        ),
                    );
                    if items.len() > prev_len {
                        if let Some(last) = items.last_mut() {
                            last.side = Some("base".to_string());
                            last.commit_id = Some(effective_base.to_string());
                        }
                    }
                }
            }
        }
    }
}

async fn load_commit_tree_entries(
    state: &Arc<AppState>,
    commit_id: &str,
) -> Result<HashMap<String, GitTreeEntry>, String> {
    let git = state.git_engine.clone();
    let cid = commit_id.to_string();
    let list = tokio::task::spawn_blocking(move || git.list_tree_entries(&cid))
        .await
        .map_err(|_| "Worker failed".to_string())?
        .map_err(|_| "Commit tree unavailable".to_string())?;
    Ok(list
        .into_iter()
        .map(|e| (e.relative_path.clone(), e))
        .collect())
}

#[allow(clippy::too_many_arguments)]
pub async fn prepare_commit_grouping_bundle(
    state: &Arc<AppState>,
    scope_kind: CommitGroupingScopeKind,
    anchor_commit: Option<String>,
    base_commit: Option<String>,
    target_commit: Option<String>,
    file_filter: Option<String>,
    commit_ids: Vec<String>,
    input_token_budget: u32,
    output_token_budget: u32,
    active_key_canary: Option<&str>,
) -> Result<BuiltEvidenceBundle, AiError> {
    if commit_ids.len() < 2 || commit_ids.len() > MAX_GROUPING_COMMITS {
        return Err(AiError::new(
            AiErrorCode::ContextUnavailable,
            format!("Commit grouping requires between 2 and {MAX_GROUPING_COMMITS} commits."),
            false,
            "Adjust the loaded commit window before requesting AI commit grouping.",
        ));
    }

    let git_scope = match scope_kind {
        CommitGroupingScopeKind::LoadedHistory => {
            let anchor = anchor_commit
                .as_deref()
                .map(str::trim)
                .filter(|s| is_valid_commit_hash(s))
                .ok_or_else(|| {
                    AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Loaded history grouping requires a valid anchor commit SHA.",
                        false,
                        "Refresh History and try again.",
                    )
                })?
                .to_string();
            CommitGroupingScope::LoadedHistory {
                anchor_commit: anchor,
            }
        }
        CommitGroupingScopeKind::ComparisonUnique => {
            let base = base_commit
                .as_deref()
                .map(str::trim)
                .filter(|s| is_valid_commit_hash(s))
                .ok_or_else(|| {
                    AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Comparison commit grouping requires valid base and target commit SHAs.",
                        false,
                        "Select two commits to compare and try again.",
                    )
                })?
                .to_string();
            let target = target_commit
                .as_deref()
                .map(str::trim)
                .filter(|s| is_valid_commit_hash(s))
                .ok_or_else(|| {
                    AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Comparison commit grouping requires valid base and target commit SHAs.",
                        false,
                        "Select two commits to compare and try again.",
                    )
                })?
                .to_string();
            CommitGroupingScope::ComparisonUnique {
                base_commit: base,
                target_commit: target,
            }
        }
    };

    let normalized_ids: Vec<String> = commit_ids
        .into_iter()
        .map(|id| id.trim().to_ascii_lowercase())
        .collect();
    let clean_filter = file_filter
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(ref f) = clean_filter {
        if !is_safe_relative_path(f) || RepositoryScanner::is_excluded_relative_path(f) {
            return Err(AiError::new(
                AiErrorCode::NoEligibleEvidence,
                "Requested file filter is excluded or invalid for AI commit grouping.",
                false,
                "Clear sensitive file filters and retry.",
            ));
        }
        if contains_suspected_secret(f, active_key_canary) {
            return Err(AiError::new(
                AiErrorCode::NoEligibleEvidence,
                "Requested file filter withheld by secret screening.",
                false,
                "Clear sensitive file filters and retry.",
            ));
        }
    }

    let git = state.git_engine.clone();
    let ids_for_git = normalized_ids.clone();
    let scope_for_git = git_scope.clone();
    let filter_for_git = clean_filter.clone();
    let records = tokio::task::spawn_blocking(move || {
        git.extract_commit_grouping_records(
            &scope_for_git,
            &ids_for_git,
            filter_for_git.as_deref(),
            MAX_GROUPING_COMMITS,
            MAX_GROUPING_FILES_PER_COMMIT,
            &RepositoryScanner::is_excluded_relative_path,
        )
    })
    .await
    .map_err(|_| {
        AiError::new(
            AiErrorCode::InternalError,
            "Commit grouping metadata worker failed.",
            false,
            "Retry explicitly.",
        )
    })?
    .map_err(|err| {
        AiError::new(
            AiErrorCode::ContextUnavailable,
            format!("Commit grouping scope unavailable: {err}"),
            false,
            "Refresh History and retry.",
        )
    })?;

    let context = AiContextSelector::CommitHistoryScope {
        scope_kind,
        anchor_commit: match &git_scope {
            CommitGroupingScope::LoadedHistory { anchor_commit } => Some(anchor_commit.clone()),
            CommitGroupingScope::ComparisonUnique { .. } => None,
        },
        base_commit: match &git_scope {
            CommitGroupingScope::ComparisonUnique { base_commit, .. } => Some(base_commit.clone()),
            CommitGroupingScope::LoadedHistory { .. } => None,
        },
        target_commit: match &git_scope {
            CommitGroupingScope::ComparisonUnique { target_commit, .. } => {
                Some(target_commit.clone())
            }
            CommitGroupingScope::LoadedHistory { .. } => None,
        },
        file_filter: clean_filter.clone(),
        commit_ids: normalized_ids.clone(),
    };

    let context_label = match (&git_scope, &clean_filter) {
        (CommitGroupingScope::LoadedHistory { anchor_commit }, Some(f)) => format!(
            "History themes ({} commits from {} · {})",
            records.len(),
            &anchor_commit[..anchor_commit.len().min(7)],
            sanitize_ref_label(f)
        ),
        (CommitGroupingScope::LoadedHistory { anchor_commit }, None) => format!(
            "History themes ({} commits from {})",
            records.len(),
            &anchor_commit[..anchor_commit.len().min(7)]
        ),
        (
            CommitGroupingScope::ComparisonUnique {
                base_commit,
                target_commit,
            },
            _,
        ) => format!(
            "Compared commit themes ({} unique commits · {} ↔ {})",
            records.len(),
            &base_commit[..base_commit.len().min(7)],
            &target_commit[..target_commit.len().min(7)],
        ),
    };

    let max_budget_bytes =
        ((input_token_budget as usize).saturating_mul(3)).min(MAX_AI_TOTAL_EVIDENCE_BYTES);
    let mut items = Vec::new();
    let mut omissions = Vec::new();
    let mut total_bytes = 0usize;
    let total_requested = records.len();

    for rec in records {
        let mut safe_subject = sanitize_ref_label(&rec.subject);
        if safe_subject.chars().count() > 200 {
            safe_subject = safe_subject.chars().take(200).collect();
        }
        if contains_suspected_secret(&safe_subject, active_key_canary) {
            omissions.push(EvidenceOmission {
                label: Some(rec.short_hash.clone()),
                reason: "Omitted commit with suspected secret or credential material in subject."
                    .to_string(),
            });
            continue;
        }

        if rec.excluded_files_count > 0 {
            omissions.push(EvidenceOmission {
                label: Some(rec.short_hash.clone()),
                reason: format!(
                    "Excluded {} sensitive or blocked path(s) from commit record.",
                    rec.excluded_files_count
                ),
            });
        }
        let mut safe_files = Vec::new();
        for (status, path) in &rec.changed_files {
            if RepositoryScanner::is_excluded_relative_path(path)
                || contains_suspected_secret(path, active_key_canary)
            {
                omissions.push(EvidenceOmission {
                    label: Some(format!("{}: {}", rec.short_hash, sanitize_ref_label(path))),
                    reason: "Omitted sensitive or excluded path from commit record.".to_string(),
                });
                continue;
            }
            safe_files.push(format!("{status}:{}", sanitize_ref_label(path)));
        }

        let side_part = rec
            .side
            .as_deref()
            .map(|s| format!(" side={s}"))
            .unwrap_or_default();
        let files_part = if safe_files.is_empty() {
            "none".to_string()
        } else {
            let truncated_note = if rec.total_changed_files > safe_files.len() {
                format!(" (+{} more)", rec.total_changed_files - safe_files.len())
            } else {
                String::new()
            };
            format!("{}{}", safe_files.join(", "), truncated_note)
        };
        let text = format!(
            "commit_id={} short={} ts={}{} subject=\"{}\" files=[{}]",
            rec.hash, rec.short_hash, rec.timestamp, side_part, safe_subject, files_part
        );
        if contains_suspected_secret(&text, active_key_canary) {
            omissions.push(EvidenceOmission {
                label: Some(rec.short_hash),
                reason: "Omitted commit record matching secret screening.".to_string(),
            });
            continue;
        }
        if total_bytes + text.len() > max_budget_bytes {
            omissions.push(EvidenceOmission {
                label: Some(rec.short_hash),
                reason: "Omitted commit due to input token budget ceiling.".to_string(),
            });
            continue;
        }
        total_bytes += text.len();
        items.push(EvidenceItem {
            id: format!("e{}", items.len() + 1),
            kind: EvidenceItemKind::CommitMetadata,
            path: None,
            start_line: None,
            end_line: None,
            side: rec.side,
            commit_id: Some(rec.hash),
            content_digest: None,
            text,
            reason: "Sanitized Git commit metadata and non-excluded changed paths".to_string(),
        });
    }

    if items.len() < 2 {
        return Err(AiError::new(
            AiErrorCode::NoEligibleEvidence,
            "Fewer than 2 eligible commits remained after secret screening and budget checks.",
            false,
            "Select a larger commit window or increase the AI input token budget.",
        ));
    }

    let transmitted_count = items.len();
    let coverage_summary = format!(
        "Prepared {transmitted_count} of {total_requested} scoped commits (subjects + up to {MAX_GROUPING_FILES_PER_COMMIT} non-excluded paths per commit; author emails omitted)."
    );

    finalize_bundle(
        AiTaskKind::CommitGrouping,
        DiagnosticMode::MetadataOnly,
        context,
        context_label,
        clean_filter,
        None,
        items,
        omissions,
        transmitted_count,
        total_bytes,
        total_bytes,
        coverage_summary,
        input_token_budget,
        output_token_budget,
        Vec::new(),
    )
}
