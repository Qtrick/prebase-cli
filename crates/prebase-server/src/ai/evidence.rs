use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use prebase_core::index::GraphIndex;
use prebase_core::is_safe_relative_path;
use prebase_core::model::{FileKind, GraphSnapshot, NodeAnalysisStatus};
use prebase_core::scanner::RepositoryScanner;
use prebase_git::{
    is_valid_commit_hash, ComparisonFileEntry, ComparisonFileStatus, ComparisonMode, GitTreeEntry,
};

use crate::ai::context::{
    compute_payload_digest, contains_suspected_secret, read_committed_file_strict,
    read_working_tree_file_strict, take_bounded_line_excerpt, BuiltEvidenceBundle,
    MAX_AI_EVIDENCE_ITEMS, MAX_AI_SOURCE_EXCERPT_BYTES, MAX_AI_SOURCE_EXCERPT_LINES,
    MAX_AI_TOTAL_EVIDENCE_BYTES,
};
use crate::ai::types::{
    AiContextSelector, AiError, AiErrorCode, AiTaskKind, AreaScopeInput, DiagnosticMode,
    EvidenceItem, EvidenceItemKind, EvidenceManifest, EvidenceOmission,
};
use crate::state::AppState;

const PROMPT_OVERHEAD_TOKENS: u32 = 450;
const MAX_AREA_SELECTOR_PATHS: usize = 200;
const MAX_DIFF_PATCH_BYTES: usize = 3 * 1024;

struct ResolvedSingleContext {
    context: AiContextSelector,
    label: String,
    tree_id: Option<String>,
    snapshot: Arc<GraphSnapshot>,
    index: Arc<GraphIndex>,
    tree_entries: Option<Arc<HashMap<String, GitTreeEntry>>>,
}

async fn resolve_single_context(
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

async fn read_context_file(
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
    if items.len() >= MAX_AI_EVIDENCE_ITEMS {
        omissions.push(EvidenceOmission {
            label: None,
            reason: "Candidate omitted at item cap".to_string(),
        });
        return;
    }
    let (excerpt, start_line, end_line) = take_bounded_line_excerpt(
        full_text,
        MAX_AI_SOURCE_EXCERPT_LINES,
        MAX_AI_SOURCE_EXCERPT_BYTES,
    );
    if contains_suspected_secret(&excerpt, active_key_canary)
        || contains_suspected_secret(rel_path, active_key_canary)
    {
        omissions.push(EvidenceOmission {
            label: None,
            reason: "Candidate excerpt withheld by secret screening".to_string(),
        });
        return;
    }
    if *total_bytes + excerpt.len() > MAX_AI_TOTAL_EVIDENCE_BYTES {
        omissions.push(EvidenceOmission {
            label: Some(rel_path.to_string()),
            reason: "Candidate excerpt exceeded byte budget".to_string(),
        });
        return;
    }
    *total_bytes += excerpt.len();
    *source_bytes += excerpt.len();
    *source_file_count += 1;
    if is_working_tree {
        working_tree_file_digests.push((rel_path.to_string(), file_digest.clone()));
    }
    let id = format!("e{}", items.len() + 1);
    items.push(EvidenceItem {
        id,
        kind,
        path: Some(rel_path.to_string()),
        start_line: Some(start_line),
        end_line: Some(end_line),
        side: None,
        commit_id: None,
        content_digest: Some(file_digest),
        text: excerpt,
        reason: reason.to_string(),
    });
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
    working_tree_file_digests: Vec<(String, String)>,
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
