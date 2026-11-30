use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use prebase_core::index::GraphIndex;
use prebase_core::is_safe_relative_path;
use prebase_core::model::{FileKind, GraphSnapshot, NodeAnalysisStatus};
use prebase_core::safe_reader::safe_read_file_to_string;
use prebase_core::scanner::RepositoryScanner;
use prebase_git::{is_valid_commit_hash, GitTreeEntry, GitTreeEntryKind};
use sha2::{Digest, Sha256};

use crate::ai::types::{
    AiContextSelector, AiError, AiErrorCode, AiTaskKind, DiagnosticMode, EvidenceItem,
    EvidenceItemKind, EvidenceManifest, EvidenceOmission,
};
use crate::state::AppState;

pub const MAX_AI_FILE_READ_BYTES: usize = 256 * 1024;
pub const MAX_AI_SOURCE_EXCERPT_BYTES: usize = 4 * 1024;
pub const MAX_AI_SOURCE_EXCERPT_LINES: usize = 60;
pub const MAX_AI_TOTAL_EVIDENCE_BYTES: usize = 32 * 1024;
pub const MAX_AI_EVIDENCE_ITEMS: usize = 12;
const PROMPT_OVERHEAD_TOKENS: u32 = 350;

pub struct BuiltEvidenceBundle {
    pub context: AiContextSelector,
    pub tree_id: Option<String>,
    pub manifest: EvidenceManifest,
    pub items: Vec<EvidenceItem>,
    pub payload_digest: String,
    pub allowed_evidence_ids: HashSet<String>,
    /// For WorkingTree freshness validation at execute time: (relative_path, sha256_hex).
    pub working_tree_file_digests: Vec<(String, String)>,
}

pub async fn prepare_diagnostic_bundle(
    state: &Arc<AppState>,
    context: &AiContextSelector,
    target_file: Option<&str>,
    mode: DiagnosticMode,
    input_token_budget: u32,
    output_token_budget: u32,
    active_key_canary: Option<&str>,
) -> Result<BuiltEvidenceBundle, AiError> {
    if matches!(context, AiContextSelector::Synthetic) || mode == DiagnosticMode::Synthetic {
        let items = Vec::new();
        let manifest = EvidenceManifest {
            context: AiContextSelector::Synthetic,
            context_label: "Synthetic (no repository data)".to_string(),
            mode: DiagnosticMode::Synthetic,
            target_file: None,
            tree_id: None,
            item_count: 0,
            source_file_count: 0,
            source_bytes: 0,
            estimated_input_tokens: PROMPT_OVERHEAD_TOKENS,
            max_output_tokens: output_token_budget,
            omitted_count: 0,
            omissions: Vec::new(),
            analysis_coverage_summary: "Synthetic diagnostic probe (no repository access)."
                .to_string(),
            context_stale_warning: None,
        };
        let payload_digest = compute_payload_digest(
            AiTaskKind::Diagnostic,
            DiagnosticMode::Synthetic,
            &AiContextSelector::Synthetic,
            None,
            output_token_budget,
            &items,
        );
        return Ok(BuiltEvidenceBundle {
            context: AiContextSelector::Synthetic,
            tree_id: None,
            manifest,
            items,
            payload_digest,
            allowed_evidence_ids: HashSet::new(),
            working_tree_file_digests: Vec::new(),
        });
    }

    type ResolvedContextTuple = (
        AiContextSelector,
        String,
        Option<String>,
        Arc<GraphSnapshot>,
        Arc<GraphIndex>,
        Option<Arc<HashMap<String, GitTreeEntry>>>,
    );
    let (resolved_context, context_label, tree_id, snapshot, index, tree_entries): ResolvedContextTuple =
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
            (
                AiContextSelector::Committed {
                    commit_id: cached.commit_id.clone(),
                },
                format!("Committed {short}"),
                Some(cached.tree_id.clone()),
                cached.snapshot.clone(),
                cached.index.clone(),
                Some(cached.tree_entries.clone()),
            )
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
            (
                AiContextSelector::WorkingTree {
                    published_revision: published.revision,
                },
                format!("Working tree (r{})", published.revision),
                None,
                published.snapshot.clone(),
                published.index.clone(),
                None,
            )
        }
        _ => {
            return Err(AiError::new(
                AiErrorCode::ContextUnavailable,
                "Diagnostic task requires Synthetic, WorkingTree, or Committed single-revision context.",
                false,
                "Switch to a single-revision or synthetic context.",
            ));
        }
    };

    let mut omissions: Vec<EvidenceOmission> = Vec::new();
    let mut items: Vec<EvidenceItem> = Vec::new();
    let mut total_bytes: usize = 0;
    let mut source_bytes: usize = 0;
    let mut source_file_count: usize = 0;
    let mut working_tree_file_digests: Vec<(String, String)> = Vec::new();

    let cov = &snapshot.coverage;
    let coverage_summary = format!(
        "{}/{} files analyzed ({} excluded, {} issues)",
        cov.total_analyzed, cov.total_discovered, cov.total_excluded, cov.total_issues
    );

    let cov_item = EvidenceItem {
        id: "e1".to_string(),
        kind: EvidenceItemKind::AnalysisCoverage,
        path: None,
        start_line: None,
        end_line: None,
        side: None,
        commit_id: None,
        content_digest: None,
        text: format!("Deterministic index coverage: {coverage_summary}."),
        reason: "Snapshot analysis coverage summary".to_string(),
    };
    total_bytes += cov_item.text.len();
    items.push(cov_item);

    // Select target node
    let target_node = if let Some(raw_target) = target_file.map(str::trim).filter(|s| !s.is_empty())
    {
        if !is_safe_relative_path(raw_target)
            || RepositoryScanner::is_excluded_relative_path(raw_target)
        {
            return Err(AiError::new(
                AiErrorCode::NoEligibleEvidence,
                "Selected target path is excluded or invalid for AI transfer.",
                false,
                "Choose an eligible repository source file or use synthetic mode.",
            ));
        }
        let node = index.get_file_by_path(raw_target).ok_or_else(|| {
            AiError::new(
                AiErrorCode::NoEligibleEvidence,
                "Selected target file does not exist in this revision context.",
                false,
                "Select a file present in the active revision.",
            )
        })?;
        Some(node.clone())
    } else {
        let mut eligible: Vec<_> = snapshot
            .nodes
            .iter()
            .filter(|n| {
                n.analysis_status != NodeAnalysisStatus::Unsupported
                    && n.analysis_status != NodeAnalysisStatus::Excluded
                    && n.file_kind != FileKind::Other
                    && is_safe_relative_path(&n.relative_path)
                    && !RepositoryScanner::is_excluded_relative_path(&n.relative_path)
            })
            .collect();
        eligible.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
        eligible.into_iter().next().cloned()
    };

    let mut next_id_num: usize = 2;
    let mut selected_target_path: Option<String> = None;

    if let Some(node) = target_node {
        selected_target_path = Some(node.relative_path.clone());
        let is_supported = node.analysis_status != NodeAnalysisStatus::Unsupported
            && node.analysis_status != NodeAnalysisStatus::Excluded;
        let meta_text = format!(
            "File `{}` (language: {}, kind: {:?}, size_bytes: {}, status: {:?}).",
            node.relative_path,
            node.language,
            node.file_kind,
            node.size_bytes,
            node.analysis_status
        );
        if !contains_suspected_secret(&meta_text, active_key_canary)
            && total_bytes + meta_text.len() <= MAX_AI_TOTAL_EVIDENCE_BYTES
        {
            total_bytes += meta_text.len();
            items.push(EvidenceItem {
                id: format!("e{next_id_num}"),
                kind: EvidenceItemKind::FileMetadata,
                path: Some(node.relative_path.clone()),
                start_line: None,
                end_line: None,
                side: None,
                commit_id: None,
                content_digest: None,
                text: meta_text,
                reason: "Selected target file metadata".to_string(),
            });
            next_id_num += 1;
        }

        if mode == DiagnosticMode::Evidence {
            if !is_supported {
                omissions.push(EvidenceOmission {
                    label: Some(node.relative_path.clone()),
                    reason: "Unsupported file format; omitted source excerpt".to_string(),
                });
            } else {
                let read_res = match (&resolved_context, &tree_entries) {
                    (AiContextSelector::Committed { .. }, Some(entries)) => {
                        read_committed_file_strict(state, entries, &node.relative_path).await
                    }
                    (AiContextSelector::WorkingTree { .. }, None) => {
                        read_working_tree_file_strict(&state.root_path, &node.relative_path)
                    }
                    _ => Err("Invalid context state".to_string()),
                };

                match read_res {
                    Ok((full_text, file_digest)) => {
                        let (excerpt, start_line, end_line) = take_bounded_line_excerpt(
                            &full_text,
                            MAX_AI_SOURCE_EXCERPT_LINES,
                            MAX_AI_SOURCE_EXCERPT_BYTES,
                        );
                        if contains_suspected_secret(&excerpt, active_key_canary) {
                            omissions.push(EvidenceOmission {
                                label: Some(node.relative_path.clone()),
                                reason: "Omitted by conservative secret screening".to_string(),
                            });
                        } else if total_bytes + excerpt.len() <= MAX_AI_TOTAL_EVIDENCE_BYTES
                            && items.len() < MAX_AI_EVIDENCE_ITEMS
                        {
                            total_bytes += excerpt.len();
                            source_bytes += excerpt.len();
                            source_file_count += 1;
                            if matches!(resolved_context, AiContextSelector::WorkingTree { .. }) {
                                working_tree_file_digests
                                    .push((node.relative_path.clone(), file_digest.clone()));
                            }
                            items.push(EvidenceItem {
                                id: format!("e{next_id_num}"),
                                kind: EvidenceItemKind::SourceExcerpt,
                                path: Some(node.relative_path.clone()),
                                start_line: Some(start_line),
                                end_line: Some(end_line),
                                side: None,
                                commit_id: None,
                                content_digest: Some(file_digest),
                                text: excerpt,
                                reason: "Bounded leading source excerpt of target file".to_string(),
                            });
                            next_id_num += 1;
                        } else {
                            omissions.push(EvidenceOmission {
                                label: Some(node.relative_path.clone()),
                                reason: "Source excerpt exceeded request byte budget".to_string(),
                            });
                        }
                    }
                    Err(reason) => {
                        omissions.push(EvidenceOmission {
                            label: Some(node.relative_path.clone()),
                            reason,
                        });
                    }
                }
            }
        }

        // Add bounded direct dependency records for target node
        let mut node_edges: Vec<_> = snapshot
            .edges
            .iter()
            .filter(|e| e.source_file_id == node.id || e.target_file_id == node.id)
            .collect();
        node_edges.sort_by(|a, b| a.id.cmp(&b.id));

        for edge in node_edges.into_iter().take(6) {
            if items.len() >= MAX_AI_EVIDENCE_ITEMS {
                omissions.push(EvidenceOmission {
                    label: None,
                    reason: "Additional dependency records omitted at item cap".to_string(),
                });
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
                "Dependency `{}` -> `{}` (kind: {:?}, status: {:?}, specifier: `{}`, line: {}).",
                edge.source_file_id,
                edge.target_file_id,
                edge.relationship_kind,
                edge.resolution_status,
                spec,
                line_hint
                    .map(|l| l.to_string())
                    .unwrap_or_else(|| "n/a".to_string())
            );
            if contains_suspected_secret(&rec_text, active_key_canary) {
                omissions.push(EvidenceOmission {
                    label: Some(edge.id.clone()),
                    reason: "Dependency record omitted by secret screening".to_string(),
                });
                continue;
            }
            if total_bytes + rec_text.len() > MAX_AI_TOTAL_EVIDENCE_BYTES {
                omissions.push(EvidenceOmission {
                    label: Some(edge.id.clone()),
                    reason: "Dependency record omitted due to byte budget".to_string(),
                });
                break;
            }
            total_bytes += rec_text.len();
            items.push(EvidenceItem {
                id: format!("e{next_id_num}"),
                kind: EvidenceItemKind::DependencyRecord,
                path: Some(edge.source_file_id.clone()),
                start_line: line_hint,
                end_line: line_hint,
                side: None,
                commit_id: None,
                content_digest: None,
                text: rec_text,
                reason: "Direct deterministic dependency record".to_string(),
            });
            next_id_num += 1;
        }
    } else {
        omissions.push(EvidenceOmission {
            label: None,
            reason: "No eligible supported source files found in this context".to_string(),
        });
    }

    let estimated_input_tokens = PROMPT_OVERHEAD_TOKENS + ((total_bytes as u32) / 3).max(1);
    if estimated_input_tokens > input_token_budget {
        return Err(AiError::new(
            AiErrorCode::RequestTooLarge,
            format!(
                "Estimated input ({estimated_input_tokens} tokens) exceeds configured budget ({input_token_budget} tokens)."
            ),
            false,
            "Increase the input token budget (up to 8000) or use Metadata-Only / Synthetic mode.",
        ));
    }

    let context_stale_warning = if matches!(resolved_context, AiContextSelector::WorkingTree { .. })
    {
        Some(
            "Live working tree is mutable; files are frozen at preparation time and verified before sending."
                .to_string(),
        )
    } else {
        None
    };

    let manifest = EvidenceManifest {
        context: resolved_context.clone(),
        context_label,
        mode,
        target_file: selected_target_path,
        tree_id: tree_id.clone(),
        item_count: items.len(),
        source_file_count,
        source_bytes,
        estimated_input_tokens,
        max_output_tokens: output_token_budget,
        omitted_count: omissions.len(),
        omissions,
        analysis_coverage_summary: coverage_summary,
        context_stale_warning,
    };

    let payload_digest = compute_payload_digest(
        AiTaskKind::Diagnostic,
        mode,
        &resolved_context,
        tree_id.as_deref(),
        output_token_budget,
        &items,
    );
    let allowed_evidence_ids = items.iter().map(|i| i.id.clone()).collect();

    Ok(BuiltEvidenceBundle {
        context: resolved_context,
        tree_id,
        manifest,
        items,
        payload_digest,
        allowed_evidence_ids,
        working_tree_file_digests,
    })
}

pub(crate) async fn read_committed_file_strict(
    state: &Arc<AppState>,
    entries: &HashMap<String, GitTreeEntry>,
    rel_path: &str,
) -> Result<(String, String), String> {
    let entry = entries
        .get(rel_path)
        .ok_or_else(|| "File absent in committed tree".to_string())?;
    if entry.kind != GitTreeEntryKind::Blob {
        return Err("Skipped non-blob entry (symlink or gitlink)".to_string());
    }
    if entry.size_bytes > MAX_AI_FILE_READ_BYTES as u64 {
        return Err("File exceeds 256 KiB AI source read limit".to_string());
    }
    let git = state.git_engine.clone();
    let oid = entry.object_id.clone();
    let bytes =
        tokio::task::spawn_blocking(move || git.read_blob_bytes(&oid, MAX_AI_FILE_READ_BYTES))
            .await
            .map_err(|_| "Git blob reader worker failed".to_string())?
            .map_err(|_| "Git blob unavailable locally".to_string())?;

    if bytes.contains(&0) {
        return Err("Binary file omitted".to_string());
    }
    let text = String::from_utf8(bytes).map_err(|_| "Non-UTF-8 file omitted".to_string())?;
    let digest = sha256_hex(text.as_bytes());
    Ok((text, digest))
}

pub(crate) fn read_working_tree_file_strict(
    root_path: &std::path::Path,
    rel_path: &str,
) -> Result<(String, String), String> {
    let content = safe_read_file_to_string(root_path, rel_path, MAX_AI_FILE_READ_BYTES as u64)
        .map_err(|_| "File unreadable, symlinked, binary, or exceeded size limit".to_string())?;
    let digest = sha256_hex(content.as_bytes());
    Ok((content, digest))
}

pub fn verify_working_tree_freshness(
    root_path: &std::path::Path,
    captured: &[(String, String)],
) -> bool {
    for (rel_path, expected_digest) in captured {
        let Ok(current) =
            safe_read_file_to_string(root_path, rel_path, MAX_AI_FILE_READ_BYTES as u64)
        else {
            return false;
        };
        if sha256_hex(current.as_bytes()) != *expected_digest {
            return false;
        }
    }
    true
}

pub(crate) fn take_bounded_line_excerpt(
    text: &str,
    max_lines: usize,
    max_bytes: usize,
) -> (String, u32, u32) {
    let mut out = String::new();
    let mut line_count: u32 = 0;
    for line in text.split_inclusive('\n') {
        if line_count as usize >= max_lines {
            break;
        }
        if out.len() + line.len() > max_bytes {
            if out.is_empty() {
                let mut end = max_bytes.min(line.len());
                while end > 0 && !line.is_char_boundary(end) {
                    end -= 1;
                }
                out.push_str(&line[..end]);
                line_count = 1;
            }
            break;
        }
        out.push_str(line);
        line_count += 1;
    }
    if out.is_empty() && !text.is_empty() {
        let mut end = max_bytes.min(text.len());
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        out.push_str(&text[..end]);
        line_count = 1;
    }
    (out, 1, line_count.max(1))
}

/// Conservative fail-closed secret screening on candidate text.
pub fn contains_suspected_secret(text: &str, active_key_canary: Option<&str>) -> bool {
    if let Some(canary) = active_key_canary {
        if !canary.is_empty() && text.contains(canary) {
            return true;
        }
    }
    if text.contains("-----BEGIN ") && text.contains("PRIVATE KEY-----") {
        return true;
    }
    for prefix in [
        "AIza", "sk-live-", "sk-proj-", "ghp_", "gho_", "xoxb-", "xoxp-", "AKIA",
    ] {
        if let Some(idx) = text.find(prefix) {
            let rest = &text[idx + prefix.len()..];
            let token_len = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .count();
            if token_len >= 12 {
                return true;
            }
        }
    }
    false
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub(crate) fn compute_payload_digest(
    task_kind: AiTaskKind,
    mode: DiagnosticMode,
    context: &AiContextSelector,
    tree_id: Option<&str>,
    max_output_tokens: u32,
    items: &[EvidenceItem],
) -> String {
    let mut hasher = Sha256::new();
    let update_field = |h: &mut Sha256, tag: &str, val: &str| {
        h.update(tag.as_bytes());
        h.update(b":");
        h.update((val.len() as u64).to_le_bytes());
        h.update(val.as_bytes());
    };
    update_field(&mut hasher, "task", &format!("{task_kind:?}"));
    update_field(&mut hasher, "schema", task_kind.schema_version());
    update_field(&mut hasher, "prompt", task_kind.prompt_version());
    update_field(&mut hasher, "mode", &format!("{mode:?}"));
    update_field(
        &mut hasher,
        "context",
        &serde_json::to_string(context).unwrap_or_default(),
    );
    update_field(&mut hasher, "tree", tree_id.unwrap_or(""));
    update_field(&mut hasher, "max_out", &max_output_tokens.to_string());
    for item in items {
        update_field(&mut hasher, "id", &item.id);
        update_field(&mut hasher, "kind", &format!("{:?}", item.kind));
        update_field(&mut hasher, "path", item.path.as_deref().unwrap_or(""));
        update_field(&mut hasher, "side", item.side.as_deref().unwrap_or(""));
        update_field(
            &mut hasher,
            "commit",
            item.commit_id.as_deref().unwrap_or(""),
        );
        update_field(
            &mut hasher,
            "range",
            &format!(
                "{}-{}",
                item.start_line.unwrap_or(0),
                item.end_line.unwrap_or(0)
            ),
        );
        update_field(
            &mut hasher,
            "digest",
            item.content_digest.as_deref().unwrap_or(""),
        );
        update_field(&mut hasher, "text", &item.text);
    }
    hex::encode(hasher.finalize())
}
