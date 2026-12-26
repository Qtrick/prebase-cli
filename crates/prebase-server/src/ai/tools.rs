use std::sync::Arc;

use prebase_core::is_safe_relative_path;
use prebase_core::model::PathDirection;
use prebase_core::scanner::RepositoryScanner;
use serde::{Deserialize, Serialize};

use crate::ai::context::{
    contains_suspected_secret, take_bounded_line_excerpt, MAX_AI_SOURCE_EXCERPT_BYTES,
    MAX_AI_SOURCE_EXCERPT_LINES,
};
use crate::ai::evidence::{
    read_context_file, resolve_single_context, ResolvedChatContext, ResolvedSingleContext,
};
use crate::ai::types::{AiContextSelector, AiError, AiErrorCode, EvidenceItem, EvidenceItemKind};
use crate::state::AppState;

pub const MAX_TOOL_ROUNDS: usize = 3;
pub const MAX_TOOL_CALLS: usize = 6;
pub const MAX_TOOL_RESULT_BYTES: usize = 16 * 1024;
const MAX_SEARCH_RESULTS: usize = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentToolName {
    SearchRepository,
    InspectFile,
    ReadSourceExcerpt,
    TraceDependency,
    InspectImpact,
    GetAnalysisCoverage,
    GetComparisonSummary,
    ListChangedFiles,
    InspectFileChange,
    InspectCommit,
    SearchHistory,
    InspectArchitectureChanges,
}

impl AgentToolName {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "search_repository" => Some(Self::SearchRepository),
            "inspect_file" => Some(Self::InspectFile),
            "read_source_excerpt" => Some(Self::ReadSourceExcerpt),
            "trace_dependency" => Some(Self::TraceDependency),
            "inspect_impact" => Some(Self::InspectImpact),
            "get_analysis_coverage" => Some(Self::GetAnalysisCoverage),
            "get_comparison_summary" => Some(Self::GetComparisonSummary),
            "list_changed_files" => Some(Self::ListChangedFiles),
            "inspect_file_change" => Some(Self::InspectFileChange),
            "inspect_commit" => Some(Self::InspectCommit),
            "search_history" => Some(Self::SearchHistory),
            "inspect_architecture_changes" => Some(Self::InspectArchitectureChanges),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::SearchRepository => "search_repository",
            Self::InspectFile => "inspect_file",
            Self::ReadSourceExcerpt => "read_source_excerpt",
            Self::TraceDependency => "trace_dependency",
            Self::InspectImpact => "inspect_impact",
            Self::GetAnalysisCoverage => "get_analysis_coverage",
            Self::GetComparisonSummary => "get_comparison_summary",
            Self::ListChangedFiles => "list_changed_files",
            Self::InspectFileChange => "inspect_file_change",
            Self::InspectCommit => "inspect_commit",
            Self::SearchHistory => "search_history",
            Self::InspectArchitectureChanges => "inspect_architecture_changes",
        }
    }
}

pub(crate) struct ToolExecutionContext<'a> {
    pub state: &'a Arc<AppState>,
    pub resolved: &'a ResolvedChatContext,
    pub active_key_canary: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub struct ToolCallExecutionOutcome {
    pub tool_name: &'static str,
    pub target_summary: String,
    pub response_json: serde_json::Value,
    pub added_evidence: Vec<EvidenceItem>,
}

pub fn gemini_function_declarations() -> serde_json::Value {
    single_snapshot_tool_declarations(false)
}

pub(crate) fn gemini_function_declarations_for_context(
    resolved: &ResolvedChatContext,
) -> serde_json::Value {
    match resolved {
        ResolvedChatContext::Single(_) => single_snapshot_tool_declarations(false),
        ResolvedChatContext::Pair(_) | ResolvedChatContext::Parent(_) => {
            let mut arr = single_snapshot_tool_declarations(true)
                .as_array()
                .cloned()
                .unwrap_or_default();
            arr.extend(comparison_tool_declarations());
            arr.push(inspect_commit_declaration());
            serde_json::Value::Array(arr)
        }
        ResolvedChatContext::Multi(_) => {
            let mut arr: Vec<serde_json::Value> =
                comparison_tool_declarations().into_iter().take(1).collect();
            arr.push(inspect_commit_declaration());
            arr.push(read_source_excerpt_declaration(true));
            arr.push(inspect_file_declaration(true));
            arr.push(search_history_declaration());
            serde_json::Value::Array(arr)
        }
        ResolvedChatContext::History(_) => {
            serde_json::json!([inspect_commit_declaration(), search_history_declaration(),])
        }
    }
}

fn read_source_excerpt_declaration(with_side: bool) -> serde_json::Value {
    let mut props = serde_json::json!({
        "path": { "type": "STRING", "description": "Repository-relative file path" },
        "start_line": { "type": "INTEGER", "description": "Optional 1-based start line" },
        "end_line": { "type": "INTEGER", "description": "Optional 1-based end line" }
    });
    if with_side {
        props["side"] = serde_json::json!({
            "type": "STRING",
            "description": "Comparison side: 'target' (default), 'base', or a candidate commit SHA"
        });
    }
    serde_json::json!({
        "name": "read_source_excerpt",
        "description": "Read a bounded, secret-screened source excerpt from the captured repository revision or comparison side.",
        "parameters": {
            "type": "OBJECT",
            "properties": props,
            "required": ["path"]
        }
    })
}

fn inspect_file_declaration(with_side: bool) -> serde_json::Value {
    let mut props = serde_json::json!({
        "path": { "type": "STRING", "description": "Repository-relative file path" }
    });
    if with_side {
        props["side"] = serde_json::json!({
            "type": "STRING",
            "description": "Comparison side: 'target' (default), 'base', or a candidate commit SHA"
        });
    }
    serde_json::json!({
        "name": "inspect_file",
        "description": "Inspect static graph metadata, architectural group, imports, and dependents for a repository file.",
        "parameters": {
            "type": "OBJECT",
            "properties": props,
            "required": ["path"]
        }
    })
}

fn inspect_commit_declaration() -> serde_json::Value {
    serde_json::json!({
        "name": "inspect_commit",
        "description": "Inspect commit metadata and changed file list for an authorized commit within the current scope.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "commit_id": { "type": "STRING", "description": "Full or abbreviated commit SHA within the current scope" }
            },
            "required": ["commit_id"]
        }
    })
}

fn search_history_declaration() -> serde_json::Value {
    serde_json::json!({
        "name": "search_history",
        "description": "Search commits within the captured history scope by subject, message, or commit hash.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "query": { "type": "STRING", "description": "Case-insensitive literal substring or commit hash prefix" },
                "limit": { "type": "INTEGER", "description": "Maximum matching commits to return (1-20)" }
            },
            "required": ["query"]
        }
    })
}

fn comparison_tool_declarations() -> Vec<serde_json::Value> {
    vec![
        serde_json::json!({
            "name": "get_comparison_summary",
            "description": "Get authoritative comparison totals, endpoints, ancestry, and exclusions.",
            "parameters": {
                "type": "OBJECT",
                "properties": {}
            }
        }),
        serde_json::json!({
            "name": "list_changed_files",
            "description": "List changed files in the active comparison with status and line stats.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "query": { "type": "STRING", "description": "Optional path substring filter" },
                    "status": { "type": "STRING", "description": "Optional status filter: Added, Removed, Modified, Renamed" },
                    "limit": { "type": "INTEGER", "description": "Maximum files to return (1-40)" }
                }
            }
        }),
        serde_json::json!({
            "name": "inspect_file_change",
            "description": "Read bounded unified diff hunks for a changed file in the active comparison.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "path": { "type": "STRING", "description": "Repository-relative path of the changed file" }
                },
                "required": ["path"]
            }
        }),
        serde_json::json!({
            "name": "inspect_architecture_changes",
            "description": "Inspect deterministic area and dependency-edge deltas for the active comparison.",
            "parameters": {
                "type": "OBJECT",
                "properties": {}
            }
        }),
    ]
}

fn single_snapshot_tool_declarations(with_side: bool) -> serde_json::Value {
    let side_prop = serde_json::json!({
        "type": "STRING",
        "description": "Comparison side: 'target' (default) or 'base'"
    });
    let mut search_props = serde_json::json!({
        "query": { "type": "STRING", "description": "Search query string (path fragment, filename, or symbol keyword)" },
        "limit": { "type": "INTEGER", "description": "Maximum number of matching files to return (1-10)" }
    });
    let mut trace_props = serde_json::json!({
        "source_path": { "type": "STRING", "description": "Source repository-relative file path" },
        "target_path": { "type": "STRING", "description": "Target repository-relative file path" },
        "include_type_only": { "type": "BOOLEAN", "description": "Whether to include type-only imports" }
    });
    let mut impact_props = serde_json::json!({
        "path": { "type": "STRING", "description": "Repository-relative file path" }
    });
    let mut cov_props = serde_json::json!({});
    if with_side {
        search_props["side"] = side_prop.clone();
        trace_props["side"] = side_prop.clone();
        impact_props["side"] = side_prop.clone();
        cov_props["side"] = side_prop;
    }

    serde_json::json!([
        {
            "name": "search_repository",
            "description": "Search indexed repository files by path, basename, module, or architectural group in the captured revision.",
            "parameters": {
                "type": "OBJECT",
                "properties": search_props,
                "required": ["query"]
            }
        },
        inspect_file_declaration(with_side),
        read_source_excerpt_declaration(with_side),
        {
            "name": "trace_dependency",
            "description": "Find shortest static dependency paths between two repository files.",
            "parameters": {
                "type": "OBJECT",
                "properties": trace_props,
                "required": ["source_path", "target_path"]
            }
        },
        {
            "name": "inspect_impact",
            "description": "Inspect direct and transitive static dependents (impact radius) for a repository file.",
            "parameters": {
                "type": "OBJECT",
                "properties": impact_props,
                "required": ["path"]
            }
        },
        {
            "name": "get_analysis_coverage",
            "description": "Get static dependency analysis coverage counts for the captured repository revision.",
            "parameters": {
                "type": "OBJECT",
                "properties": cov_props
            }
        }
    ])
}

fn validate_safe_repo_path(path: &str) -> Result<(), AiError> {
    if !is_safe_relative_path(path) || RepositoryScanner::is_excluded_relative_path(path) {
        return Err(AiError::new(
            AiErrorCode::InvalidStructuredResponse,
            format!("Tool rejected excluded or unsafe path: {path}"),
            false,
            "Ask about non-secret tracked repository files.",
        ));
    }
    Ok(())
}

fn clamp_tool_response_size(value: serde_json::Value) -> serde_json::Value {
    let encoded = serde_json::to_vec(&value).unwrap_or_default();
    if encoded.len() <= MAX_TOOL_RESULT_BYTES {
        return value;
    }
    serde_json::json!({
        "truncated": true,
        "summary": "Tool response exceeded 16 KiB safety cap; request a narrower path or line range."
    })
}

async fn resolve_side_snapshot(
    ctx: &ToolExecutionContext<'_>,
    args: &serde_json::Value,
) -> Result<(ResolvedSingleContext, Option<String>), AiError> {
    let requested_side = args
        .get("side")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase());

    match ctx.resolved {
        ResolvedChatContext::Single(single) => {
            if let Some(side) = requested_side.as_deref() {
                if !side.is_empty() && side != "target" {
                    return Err(AiError::new(
                        AiErrorCode::ContextUnavailable,
                        format!("Side '{side}' is not available in a single-revision context."),
                        false,
                        "Omit side or use a comparison context.",
                    ));
                }
            }
            Ok((
                ResolvedSingleContext {
                    context: single.context.clone(),
                    label: single.label.clone(),
                    tree_id: single.tree_id.clone(),
                    snapshot: single.snapshot.clone(),
                    index: single.index.clone(),
                    tree_entries: single.tree_entries.clone(),
                },
                None,
            ))
        }
        ResolvedChatContext::Pair(pair) => {
            let side = requested_side.as_deref().unwrap_or("target");
            let commit_id = match side {
                "target" | "" => pair.comparison.effective_target_commit.clone(),
                "base" => pair.comparison.effective_base_commit.clone(),
                other => {
                    return Err(AiError::new(
                        AiErrorCode::ContextUnavailable,
                        format!("Invalid comparison side '{other}'. Use 'base' or 'target'."),
                        false,
                        "Specify 'base' or 'target'.",
                    ));
                }
            };
            let single = resolve_single_context(
                ctx.state,
                &AiContextSelector::Committed { commit_id },
            )
            .await?;
            Ok((single, Some(if side.is_empty() { "target" } else { side }.to_string())))
        }
        ResolvedChatContext::Parent(parent) => {
            let side = requested_side.as_deref().unwrap_or("target");
            let commit_id = match side {
                "target" | "" => parent.comparison.commit_hash.clone(),
                "base" => parent
                    .comparison
                    .selected_parent_hash
                    .clone()
                    .ok_or_else(|| {
                        AiError::new(
                            AiErrorCode::ContextUnavailable,
                            "Root commit has no base parent tree.",
                            false,
                            "Inspect the target commit side instead.",
                        )
                    })?,
                other => {
                    return Err(AiError::new(
                        AiErrorCode::ContextUnavailable,
                        format!("Invalid parent comparison side '{other}'."),
                        false,
                        "Specify 'base' or 'target'.",
                    ));
                }
            };
            let single = resolve_single_context(
                ctx.state,
                &AiContextSelector::Committed { commit_id },
            )
            .await?;
            Ok((single, Some(if side.is_empty() { "target" } else { side }.to_string())))
        }
        ResolvedChatContext::Multi(multi) => {
            let side = requested_side.as_deref().unwrap_or("reference");
            let commit_id = if side == "reference" || side == "base" || side == "target" || side.is_empty() {
                multi.reference_commit.clone()
            } else {
                multi
                    .candidate_commits
                    .iter()
                    .find(|c| {
                        c.eq_ignore_ascii_case(side)
                            || (side.len() >= 4 && c.to_ascii_lowercase().starts_with(&side.to_ascii_lowercase()))
                    })
                    .cloned()
                    .ok_or_else(|| {
                        AiError::new(
                            AiErrorCode::ContextUnavailable,
                            format!("Commit '{side}' is not an authorized candidate in this multi-branch comparison."),
                            false,
                            "Select the reference commit or one of the candidate commits.",
                        )
                    })?
            };
            let single = resolve_single_context(
                ctx.state,
                &AiContextSelector::Committed { commit_id },
            )
            .await?;
            Ok((single, Some(side.to_string())))
        }
        ResolvedChatContext::History(_) => Err(AiError::new(
            AiErrorCode::ContextUnavailable,
            "Snapshot file/graph tools are not enabled on commit-history scope; use inspect_commit or search_history.",
            false,
            "Ask about commits in the captured history scope.",
        )),
    }
}

pub(crate) async fn execute_read_only_tool(
    ctx: &ToolExecutionContext<'_>,
    raw_name: &str,
    args: &serde_json::Value,
    next_evidence_seq: &mut usize,
) -> Result<ToolCallExecutionOutcome, AiError> {
    let tool = AgentToolName::parse(raw_name).ok_or_else(|| {
        AiError::new(
            AiErrorCode::InvalidStructuredResponse,
            format!("Gemini requested unknown or disallowed tool: {raw_name}"),
            false,
            "Retry the question.",
        )
    })?;

    let outcome = match tool {
        AgentToolName::SearchRepository => {
            let (single, side_label) = resolve_side_snapshot(ctx, args).await?;
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .map(|n| (n as usize).clamp(1, MAX_SEARCH_RESULTS))
                .unwrap_or(MAX_SEARCH_RESULTS);
            if query.is_empty() {
                return Err(AiError::new(
                    AiErrorCode::InvalidStructuredResponse,
                    "search_repository requires a non-empty query.",
                    false,
                    "Retry the question.",
                ));
            }
            let matches: Vec<serde_json::Value> = single
                .index
                .search_files(query, limit * 2)
                .into_iter()
                .filter(|n| {
                    is_safe_relative_path(&n.relative_path)
                        && !RepositoryScanner::is_excluded_relative_path(&n.relative_path)
                })
                .take(limit)
                .map(|n| {
                    serde_json::json!({
                        "path": n.relative_path,
                        "language": n.language,
                        "direct_dependent_count": n.direct_dependent_count,
                        "direct_dependency_count": n.direct_dependency_count,
                    })
                })
                .collect();
            let query_preview: String = query.chars().take(48).collect();
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: format!("query '{query_preview}'"),
                response_json: serde_json::json!({
                    "context": single.label,
                    "side": side_label,
                    "matches": matches,
                }),
                added_evidence: Vec::new(),
            }
        }
        AgentToolName::InspectFile => {
            let (single, side_label) = resolve_side_snapshot(ctx, args).await?;
            let path = args
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            validate_safe_repo_path(path)?;
            let node = single.index.get_file_by_path(path);
            let payload = if let Some(node) = node {
                if let Some(insp) = single.index.inspect_file(&node.id) {
                    let dependencies: Vec<String> = insp
                        .dependencies
                        .iter()
                        .take(15)
                        .map(|d| d.relative_path.clone())
                        .collect();
                    let dependents: Vec<String> = insp
                        .dependents
                        .iter()
                        .take(15)
                        .map(|d| d.relative_path.clone())
                        .collect();
                    serde_json::json!({
                        "found": true,
                        "side": side_label,
                        "path": insp.file.relative_path,
                        "language": insp.file.language,
                        "analysis_status": insp.file.analysis_status,
                        "direct_dependent_count": insp.file.direct_dependent_count,
                        "direct_dependency_count": insp.file.direct_dependency_count,
                        "dependencies": dependencies,
                        "dependents": dependents,
                    })
                } else {
                    serde_json::json!({ "found": false, "side": side_label, "path": path })
                }
            } else {
                serde_json::json!({ "found": false, "side": side_label, "path": path })
            };
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: path.to_string(),
                response_json: payload,
                added_evidence: Vec::new(),
            }
        }
        AgentToolName::ReadSourceExcerpt => {
            let (single, side_label) = resolve_side_snapshot(ctx, args).await?;
            let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
            validate_safe_repo_path(path)?;
            let start_line = args
                .get("start_line")
                .and_then(|v| v.as_u64())
                .map(|n| n.max(1) as usize)
                .unwrap_or(1);
            let requested_end = args
                .get("end_line")
                .and_then(|v| v.as_u64())
                .map(|n| n.max(start_line as u64) as usize);

            let (full_text, file_digest) = read_context_file(ctx.state, &single, path)
                .await
                .map_err(|msg| {
                    AiError::new(
                        AiErrorCode::ContextUnavailable,
                        format!("Unable to read '{path}': {msg}"),
                        false,
                        "Verify the file exists in the requested revision or side.",
                    )
                })?;

            let lines: Vec<&str> = full_text.lines().collect();
            let slice_start = start_line.saturating_sub(1).min(lines.len());
            let max_end = (slice_start + MAX_AI_SOURCE_EXCERPT_LINES).min(lines.len());
            let slice_end = requested_end
                .map(|e| e.min(max_end))
                .unwrap_or(max_end)
                .max(slice_start);
            let sliced_text = lines[slice_start..slice_end].join("\n");
            let (excerpt, rel_start, rel_end) = take_bounded_line_excerpt(
                &sliced_text,
                MAX_AI_SOURCE_EXCERPT_LINES,
                MAX_AI_SOURCE_EXCERPT_BYTES,
            );
            let abs_start = if excerpt.is_empty() {
                0
            } else {
                slice_start + (rel_start as usize).max(1)
            };
            let abs_end = if excerpt.is_empty() {
                0
            } else {
                slice_start + (rel_end as usize)
            };

            if contains_suspected_secret(&excerpt, ctx.active_key_canary) {
                return Err(AiError::new(
                    AiErrorCode::NoEligibleEvidence,
                    format!(
                        "Suspected secret or API key detected while reading '{path}'; tool read blocked."
                    ),
                    false,
                    "Remove secrets from the file or ask about non-secret modules.",
                ));
            }

            let ev_id = format!("e{}", *next_evidence_seq);
            *next_evidence_seq += 1;
            let evidence = EvidenceItem {
                id: ev_id.clone(),
                kind: EvidenceItemKind::SourceExcerpt,
                path: Some(path.to_string()),
                start_line: Some(abs_start as u32),
                end_line: Some(abs_end as u32),
                side: side_label.clone(),
                commit_id: match &single.context {
                    AiContextSelector::Committed { commit_id } => Some(commit_id.clone()),
                    _ => None,
                },
                content_digest: Some(file_digest.clone()),
                reason: format!(
                    "Tool read_source_excerpt ({}, digest {})",
                    single.label,
                    &file_digest[..file_digest.len().min(8)]
                ),
                text: excerpt.clone(),
            };
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: format!("{path}:L{abs_start}-{abs_end}"),
                response_json: serde_json::json!({
                    "evidence_id": ev_id,
                    "side": side_label,
                    "path": path,
                    "line_start": abs_start,
                    "line_end": abs_end,
                    "excerpt": excerpt,
                }),
                added_evidence: vec![evidence],
            }
        }
        AgentToolName::TraceDependency => {
            let (single, side_label) = resolve_side_snapshot(ctx, args).await?;
            let source_path = args
                .get("source_path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let target_path = args
                .get("target_path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            validate_safe_repo_path(source_path)?;
            validate_safe_repo_path(target_path)?;
            let include_types = args
                .get("include_type_only")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let res = single.index.find_path(
                source_path,
                target_path,
                PathDirection::Outgoing,
                include_types,
            );
            let payload = match res {
                prebase_core::model::DependencyPathResult::Found(dp) => {
                    let node_paths: Vec<String> = dp
                        .nodes
                        .iter()
                        .filter_map(|id| single.index.get_file(id).map(|n| n.relative_path.clone()))
                        .collect();
                    serde_json::json!({
                        "found": true,
                        "side": side_label,
                        "hops": dp.hops,
                        "path": node_paths,
                    })
                }
                prebase_core::model::DependencyPathResult::SameFile { hops, .. } => {
                    serde_json::json!({
                        "found": true,
                        "side": side_label,
                        "hops": hops,
                        "path": [source_path],
                    })
                }
                prebase_core::model::DependencyPathResult::NotFound => {
                    serde_json::json!({ "found": false, "side": side_label, "path": [] })
                }
                prebase_core::model::DependencyPathResult::MissingEndpoint(missing) => {
                    serde_json::json!({ "found": false, "side": side_label, "missing_endpoint": missing })
                }
            };
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: format!("{source_path} -> {target_path}"),
                response_json: payload,
                added_evidence: Vec::new(),
            }
        }
        AgentToolName::InspectImpact => {
            let (single, side_label) = resolve_side_snapshot(ctx, args).await?;
            let path = args
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            validate_safe_repo_path(path)?;
            let payload = if let Some(node) = single.index.get_file_by_path(path) {
                if let Some(impact) = single.index.analyze_impact(&node.id, 3) {
                    let impacted: Vec<serde_json::Value> = impact
                        .impacted_files
                        .iter()
                        .take(20)
                        .map(|item| {
                            serde_json::json!({
                                "path": item.relative_path,
                                "depth": item.depth,
                                "is_type_only": item.is_type_only,
                            })
                        })
                        .collect();
                    serde_json::json!({
                        "found": true,
                        "side": side_label,
                        "path": path,
                        "total_impact_count": impact.total_impact_count,
                        "direct_dependents_count": impact.direct_dependents_count,
                        "transitive_dependents_count": impact.transitive_dependents_count,
                        "is_part_of_cycle": impact.is_part_of_cycle,
                        "impacted_files": impacted,
                    })
                } else {
                    serde_json::json!({ "found": false, "side": side_label, "path": path })
                }
            } else {
                serde_json::json!({ "found": false, "side": side_label, "path": path })
            };
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: path.to_string(),
                response_json: payload,
                added_evidence: Vec::new(),
            }
        }
        AgentToolName::GetAnalysisCoverage => {
            let (single, side_label) = resolve_side_snapshot(ctx, args).await?;
            let s = &single.snapshot;
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: single.label.clone(),
                response_json: serde_json::json!({
                    "context": single.label,
                    "side": side_label,
                    "total_discovered": s.coverage.total_discovered,
                    "total_analyzed": s.coverage.total_analyzed,
                    "total_excluded": s.coverage.total_excluded,
                    "total_issues": s.coverage.total_issues,
                    "total_edges": s.edges.len(),
                    "is_complete": s.coverage.is_complete,
                }),
                added_evidence: Vec::new(),
            }
        }
        AgentToolName::GetComparisonSummary => match ctx.resolved {
            ResolvedChatContext::Pair(pair) => {
                let c = &pair.comparison;
                ToolCallExecutionOutcome {
                    tool_name: tool.as_str(),
                    target_summary: pair.label.clone(),
                    response_json: serde_json::json!({
                        "context": pair.label,
                        "base_commit": c.base_commit,
                        "target_commit": c.target_commit,
                        "effective_base_commit": c.effective_base_commit,
                        "effective_target_commit": c.effective_target_commit,
                        "merge_bases": c.merge_bases,
                        "same_tree": c.same_tree,
                        "unique_to_base_count": c.unique_to_base_count,
                        "unique_to_target_count": c.unique_to_target_count,
                        "summary": c.summary,
                    }),
                    added_evidence: Vec::new(),
                }
            }
            ResolvedChatContext::Parent(parent) => {
                let c = &parent.comparison;
                ToolCallExecutionOutcome {
                    tool_name: tool.as_str(),
                    target_summary: parent.label.clone(),
                    response_json: serde_json::json!({
                        "context": parent.label,
                        "commit_hash": c.commit_hash,
                        "selected_parent_hash": c.selected_parent_hash,
                        "is_root_commit": c.is_root_commit,
                        "summary": c.summary,
                    }),
                    added_evidence: Vec::new(),
                }
            }
            ResolvedChatContext::Multi(multi) => ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: multi.label.clone(),
                response_json: serde_json::json!({
                    "context": multi.label,
                    "reference_commit": multi.reference_commit,
                    "candidate_commits": multi.candidate_commits,
                    "semantics": multi.semantics,
                }),
                added_evidence: Vec::new(),
            },
            _ => {
                return Err(AiError::new(
                    AiErrorCode::ContextUnavailable,
                    "get_comparison_summary is only available in a comparison context.",
                    false,
                    "Switch to a comparison context.",
                ));
            }
        },
        AgentToolName::ListChangedFiles => {
            let files = match ctx.resolved {
                ResolvedChatContext::Pair(pair) => &pair.comparison.files,
                ResolvedChatContext::Parent(parent) => &parent.comparison.files,
                _ => {
                    return Err(AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "list_changed_files is only available in pair or parent comparisons.",
                        false,
                        "Switch to a commit comparison context.",
                    ));
                }
            };
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let status_filter = args
                .get("status")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_ascii_lowercase());
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .map(|n| (n as usize).clamp(1, 40))
                .unwrap_or(25);

            let filtered: Vec<serde_json::Value> = files
                .iter()
                .filter(|f| {
                    is_safe_relative_path(&f.path)
                        && !RepositoryScanner::is_excluded_relative_path(&f.path)
                })
                .filter(|f| {
                    if !query.is_empty()
                        && !f.path.to_ascii_lowercase().contains(&query)
                        && !f
                            .old_path
                            .as_deref()
                            .is_some_and(|op| op.to_ascii_lowercase().contains(&query))
                    {
                        return false;
                    }
                    if let Some(ref st) = status_filter {
                        if !st.is_empty() && format!("{:?}", f.status).to_ascii_lowercase() != *st {
                            return false;
                        }
                    }
                    true
                })
                .take(limit)
                .map(|f| {
                    serde_json::json!({
                        "path": f.path,
                        "old_path": f.old_path,
                        "status": f.status,
                        "additions": f.additions,
                        "deletions": f.deletions,
                        "is_binary": f.is_binary,
                    })
                })
                .collect();
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: format!("{} changed files", filtered.len()),
                response_json: serde_json::json!({
                    "total_changed_files": files.len(),
                    "files": filtered,
                }),
                added_evidence: Vec::new(),
            }
        }
        AgentToolName::InspectFileChange => {
            let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
            validate_safe_repo_path(path)?;
            let (eff_base, eff_target, is_root, files) = match ctx.resolved {
                ResolvedChatContext::Pair(pair) => (
                    Some(pair.comparison.effective_base_commit.as_str()),
                    pair.comparison.effective_target_commit.as_str(),
                    false,
                    &pair.comparison.files,
                ),
                ResolvedChatContext::Parent(parent) => (
                    parent.comparison.selected_parent_hash.as_deref(),
                    parent.comparison.commit_hash.as_str(),
                    parent.comparison.is_root_commit,
                    &parent.comparison.files,
                ),
                _ => {
                    return Err(AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "inspect_file_change is only available in pair or parent comparisons.",
                        false,
                        "Switch to a comparison context.",
                    ));
                }
            };
            let entry = files
                .iter()
                .find(|f| f.path == path || f.old_path.as_deref() == Some(path))
                .ok_or_else(|| {
                    AiError::new(
                        AiErrorCode::ContextUnavailable,
                        format!("'{path}' is not among the changed files in this comparison."),
                        false,
                        "Call list_changed_files to see changed paths.",
                    )
                })?;
            if entry.is_binary {
                return Ok(ToolCallExecutionOutcome {
                    tool_name: tool.as_str(),
                    target_summary: path.to_string(),
                    response_json: serde_json::json!({
                        "path": entry.path,
                        "status": entry.status,
                        "is_binary": true,
                        "note": "Binary file diff is not available as text.",
                    }),
                    added_evidence: Vec::new(),
                });
            }

            let git = ctx.state.git_engine.clone();
            let b = if is_root {
                None
            } else {
                eff_base.map(str::to_string)
            };
            let t = eff_target.to_string();
            let p = entry.path.clone();
            let op = entry.old_path.clone();
            let patch = tokio::task::spawn_blocking(move || {
                git.get_diff_patch(
                    b.as_deref(),
                    &t,
                    &p,
                    op.as_deref(),
                    4096,
                    &RepositoryScanner::is_excluded_relative_path,
                )
            })
            .await
            .map_err(|_| {
                AiError::new(
                    AiErrorCode::InternalError,
                    "Diff worker failed.",
                    false,
                    "Retry.",
                )
            })?
            .map_err(|_| {
                AiError::new(
                    AiErrorCode::ContextUnavailable,
                    "Diff unavailable.",
                    false,
                    "Retry.",
                )
            })?;

            let clipped: String = patch.patch.chars().take(4096).collect();
            if contains_suspected_secret(&clipped, ctx.active_key_canary) {
                return Err(AiError::new(
                    AiErrorCode::NoEligibleEvidence,
                    format!("Suspected secret in diff for '{path}'; tool read blocked."),
                    false,
                    "Ask about non-secret modules.",
                ));
            }

            let ev_id = format!("e{}", *next_evidence_seq);
            *next_evidence_seq += 1;
            let evidence = EvidenceItem {
                id: ev_id.clone(),
                kind: EvidenceItemKind::DiffHunk,
                path: Some(entry.path.clone()),
                start_line: None,
                end_line: None,
                side: Some("diff".to_string()),
                commit_id: Some(eff_target.to_string()),
                content_digest: None,
                text: clipped.clone(),
                reason: format!(
                    "Tool inspect_file_change ({:?} {})",
                    entry.status, entry.path
                ),
            };
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: entry.path.clone(),
                response_json: serde_json::json!({
                    "evidence_id": ev_id,
                    "path": entry.path,
                    "old_path": entry.old_path,
                    "status": entry.status,
                    "patch": clipped,
                }),
                added_evidence: vec![evidence],
            }
        }
        AgentToolName::InspectCommit => {
            let requested = args
                .get("commit_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if requested.len() < 4 || !requested.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err(AiError::new(
                    AiErrorCode::InvalidStructuredResponse,
                    "inspect_commit requires a valid commit SHA prefix (>= 4 hex chars).",
                    false,
                    "Provide a commit SHA within the current scope.",
                ));
            }
            let allowed_ids: Vec<String> = match ctx.resolved {
                ResolvedChatContext::Pair(pair) => {
                    let mut v = vec![
                        pair.comparison.base_commit.clone(),
                        pair.comparison.target_commit.clone(),
                        pair.comparison.effective_base_commit.clone(),
                        pair.comparison.effective_target_commit.clone(),
                    ];
                    if let Some(ref mb) = pair.comparison.selected_merge_base {
                        v.push(mb.clone());
                    }
                    v
                }
                ResolvedChatContext::Parent(parent) => {
                    let mut v = vec![parent.comparison.commit_hash.clone()];
                    if let Some(ref p) = parent.comparison.selected_parent_hash {
                        v.push(p.clone());
                    }
                    v
                }
                ResolvedChatContext::Multi(multi) => {
                    let mut v = vec![multi.reference_commit.clone()];
                    v.extend(multi.candidate_commits.clone());
                    v
                }
                ResolvedChatContext::History(hist) => hist.commit_ids.clone(),
                ResolvedChatContext::Single(single) => match &single.context {
                    AiContextSelector::Committed { commit_id } => vec![commit_id.clone()],
                    _ => Vec::new(),
                },
            };
            let req_lower = requested.to_ascii_lowercase();
            let resolved_sha = allowed_ids
                .into_iter()
                .find(|id| id.to_ascii_lowercase().starts_with(&req_lower))
                .ok_or_else(|| {
                    AiError::new(
                        AiErrorCode::ContextUnavailable,
                        format!("Commit '{requested}' is outside the authorized scope."),
                        false,
                        "Only inspect commits within the current scope.",
                    )
                })?;

            let git = ctx.state.git_engine.clone();
            let sha = resolved_sha.clone();
            let details = tokio::task::spawn_blocking(move || git.get_commit_details(&sha))
                .await
                .map_err(|_| {
                    AiError::new(
                        AiErrorCode::InternalError,
                        "Commit worker failed.",
                        false,
                        "Retry.",
                    )
                })?
                .map_err(|_| {
                    AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Commit unavailable.",
                        false,
                        "Retry.",
                    )
                })?;

            let msg_clip: String = details.message.chars().take(1200).collect();
            if contains_suspected_secret(&msg_clip, ctx.active_key_canary) {
                return Err(AiError::new(
                    AiErrorCode::NoEligibleEvidence,
                    "Suspected secret in commit metadata; tool read blocked.",
                    false,
                    "Ask about other commits.",
                ));
            }
            let files: Vec<serde_json::Value> = details
                .files
                .iter()
                .filter(|f| {
                    is_safe_relative_path(&f.path)
                        && !RepositoryScanner::is_excluded_relative_path(&f.path)
                })
                .take(30)
                .map(|f| serde_json::json!({ "status": f.status, "path": f.path, "old_path": f.old_path }))
                .collect();

            let ev_id = format!("e{}", *next_evidence_seq);
            *next_evidence_seq += 1;
            let text = format!(
                "Commit {} ({})\nAuthor: {} ({})\nMessage:\n{}",
                details.short_hash,
                details.hash,
                details.author_name,
                details.committer_date,
                msg_clip
            );
            let evidence = EvidenceItem {
                id: ev_id.clone(),
                kind: EvidenceItemKind::CommitMetadata,
                path: None,
                start_line: None,
                end_line: None,
                side: None,
                commit_id: Some(details.hash.clone()),
                content_digest: None,
                text,
                reason: format!("Tool inspect_commit ({})", details.short_hash),
            };
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: details.short_hash.clone(),
                response_json: serde_json::json!({
                    "evidence_id": ev_id,
                    "hash": details.hash,
                    "short_hash": details.short_hash,
                    "author": details.author_name,
                    "date": details.committer_date,
                    "message": msg_clip,
                    "stats": details.stats,
                    "files": files,
                }),
                added_evidence: vec![evidence],
            }
        }
        AgentToolName::SearchHistory => {
            let hist = match ctx.resolved {
                ResolvedChatContext::History(h) => h,
                _ => {
                    return Err(AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "search_history is only available in a captured history scope.",
                        false,
                        "Open a history scope to search commits.",
                    ));
                }
            };
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .map(|n| (n as usize).clamp(1, 20))
                .unwrap_or(10);

            let git = ctx.state.git_engine.clone();
            let ids = hist.commit_ids.clone();
            let matches = tokio::task::spawn_blocking(move || {
                let mut out = Vec::new();
                for id in ids {
                    if out.len() >= limit {
                        break;
                    }
                    if let Ok(d) = git.get_commit_details(&id) {
                        if query.is_empty()
                            || d.hash.to_ascii_lowercase().starts_with(&query)
                            || d.message.to_ascii_lowercase().contains(&query)
                        {
                            out.push(d);
                        }
                    }
                }
                out
            })
            .await
            .map_err(|_| {
                AiError::new(
                    AiErrorCode::InternalError,
                    "History search worker failed.",
                    false,
                    "Retry.",
                )
            })?;

            let rows: Vec<serde_json::Value> = matches
                .into_iter()
                .filter(|d| !contains_suspected_secret(&d.message, ctx.active_key_canary))
                .map(|d| {
                    serde_json::json!({
                        "hash": d.hash,
                        "short_hash": d.short_hash,
                        "subject": d.message.lines().next().unwrap_or(""),
                        "date": d.committer_date,
                        "files_changed": d.stats.files_changed,
                    })
                })
                .collect();
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: format!("{} history matches", rows.len()),
                response_json: serde_json::json!({ "matches": rows }),
                added_evidence: Vec::new(),
            }
        }
        AgentToolName::InspectArchitectureChanges => match ctx.resolved {
            ResolvedChatContext::Pair(pair) => {
                let semantics = match pair.comparison.mode {
                    prebase_git::ComparisonMode::TipToTip => "tip",
                    prebase_git::ComparisonMode::BaseSinceDivergence => "base_divergence",
                    prebase_git::ComparisonMode::CompareSinceDivergence => "target_divergence",
                };
                let arch = crate::architecture::compute_architecture_for_pair(
                    ctx.state,
                    Some(pair.comparison.effective_base_commit.clone()),
                    pair.comparison.effective_target_commit.clone(),
                    pair.comparison.files.clone(),
                    semantics.to_string(),
                    None,
                )
                .await
                .map_err(|_| {
                    AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Architecture comparison unavailable.",
                        false,
                        "Inspect changed files instead.",
                    )
                })?;
                ToolCallExecutionOutcome {
                    tool_name: tool.as_str(),
                    target_summary: pair.label.clone(),
                    response_json: serde_json::to_value(&*arch).unwrap_or_default(),
                    added_evidence: Vec::new(),
                }
            }
            ResolvedChatContext::Parent(parent) => {
                let arch = crate::architecture::compute_architecture_for_pair(
                    ctx.state,
                    parent.comparison.selected_parent_hash.clone(),
                    parent.comparison.commit_hash.clone(),
                    parent.comparison.files.clone(),
                    "commit_parent".to_string(),
                    parent.comparison.selected_parent_index,
                )
                .await
                .map_err(|_| {
                    AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Commit architecture comparison unavailable.",
                        false,
                        "Inspect changed files instead.",
                    )
                })?;
                ToolCallExecutionOutcome {
                    tool_name: tool.as_str(),
                    target_summary: parent.label.clone(),
                    response_json: serde_json::to_value(&*arch).unwrap_or_default(),
                    added_evidence: Vec::new(),
                }
            }
            ResolvedChatContext::Multi(multi) => {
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
                let arch = crate::architecture::compute_multi_branch_comparison(ctx.state, mb_req)
                    .await
                    .map_err(|_| {
                        AiError::new(
                            AiErrorCode::ContextUnavailable,
                            "Multi-branch architecture comparison unavailable.",
                            false,
                            "Retry.",
                        )
                    })?;
                ToolCallExecutionOutcome {
                    tool_name: tool.as_str(),
                    target_summary: multi.label.clone(),
                    response_json: serde_json::to_value(&arch).unwrap_or_default(),
                    added_evidence: Vec::new(),
                }
            }
            _ => {
                return Err(AiError::new(
                    AiErrorCode::ContextUnavailable,
                    "inspect_architecture_changes is only available in comparison contexts.",
                    false,
                    "Switch to a comparison context.",
                ));
            }
        },
    };

    Ok(ToolCallExecutionOutcome {
        response_json: clamp_tool_response_size(outcome.response_json),
        ..outcome
    })
}
