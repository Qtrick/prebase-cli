use std::sync::Arc;

use prebase_core::is_safe_relative_path;
use prebase_core::model::PathDirection;
use prebase_core::scanner::RepositoryScanner;
use serde::{Deserialize, Serialize};

use crate::ai::context::{
    contains_suspected_secret, take_bounded_line_excerpt, MAX_AI_SOURCE_EXCERPT_BYTES,
    MAX_AI_SOURCE_EXCERPT_LINES,
};
use crate::ai::evidence::{read_context_file, ResolvedSingleContext};
use crate::ai::types::{AiError, AiErrorCode, EvidenceItem, EvidenceItemKind};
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
        }
    }
}

pub(crate) struct ToolExecutionContext<'a> {
    pub state: &'a Arc<AppState>,
    pub resolved: &'a ResolvedSingleContext,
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
    serde_json::json!([
        {
            "name": "search_repository",
            "description": "Search indexed repository files by path, basename, module, or architectural group in the captured revision.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "query": { "type": "STRING", "description": "Search query string (path fragment, filename, or symbol keyword)" },
                    "limit": { "type": "INTEGER", "description": "Maximum number of matching files to return (1-10)" }
                },
                "required": ["query"]
            }
        },
        {
            "name": "inspect_file",
            "description": "Inspect static graph metadata, architectural group, imports, and dependents for a repository file.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "path": { "type": "STRING", "description": "Repository-relative file path" }
                },
                "required": ["path"]
            }
        },
        {
            "name": "read_source_excerpt",
            "description": "Read a bounded, secret-screened source excerpt from the captured repository revision.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "path": { "type": "STRING", "description": "Repository-relative file path" },
                    "start_line": { "type": "INTEGER", "description": "Optional 1-based start line" },
                    "end_line": { "type": "INTEGER", "description": "Optional 1-based end line" }
                },
                "required": ["path"]
            }
        },
        {
            "name": "trace_dependency",
            "description": "Find shortest static dependency paths between two repository files.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "source_path": { "type": "STRING", "description": "Source repository-relative file path" },
                    "target_path": { "type": "STRING", "description": "Target repository-relative file path" },
                    "include_type_only": { "type": "BOOLEAN", "description": "Whether to include type-only imports" }
                },
                "required": ["source_path", "target_path"]
            }
        },
        {
            "name": "inspect_impact",
            "description": "Inspect direct and transitive static dependents (impact radius) for a repository file.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "path": { "type": "STRING", "description": "Repository-relative file path" }
                },
                "required": ["path"]
            }
        },
        {
            "name": "get_analysis_coverage",
            "description": "Get static dependency analysis coverage counts for the captured repository revision.",
            "parameters": {
                "type": "OBJECT",
                "properties": {}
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
            let matches: Vec<serde_json::Value> = ctx
                .resolved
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
                    "context": ctx.resolved.label,
                    "matches": matches,
                }),
                added_evidence: Vec::new(),
            }
        }
        AgentToolName::InspectFile => {
            let path = args
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            validate_safe_repo_path(path)?;
            let node = ctx.resolved.index.get_file_by_path(path);
            let payload = if let Some(node) = node {
                if let Some(insp) = ctx.resolved.index.inspect_file(&node.id) {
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
                        "path": insp.file.relative_path,
                        "language": insp.file.language,
                        "analysis_status": insp.file.analysis_status,
                        "direct_dependent_count": insp.file.direct_dependent_count,
                        "direct_dependency_count": insp.file.direct_dependency_count,
                        "dependencies": dependencies,
                        "dependents": dependents,
                    })
                } else {
                    serde_json::json!({ "found": false, "path": path })
                }
            } else {
                serde_json::json!({ "found": false, "path": path })
            };
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: path.to_string(),
                response_json: payload,
                added_evidence: Vec::new(),
            }
        }
        AgentToolName::ReadSourceExcerpt => {
            let path = args
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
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

            let (full_text, file_digest) = read_context_file(ctx.state, ctx.resolved, path)
                .await
                .map_err(|msg| {
                AiError::new(
                    AiErrorCode::ContextUnavailable,
                    format!("Unable to read '{path}': {msg}"),
                    false,
                    "Verify the file exists in the captured revision.",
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
                side: None,
                commit_id: match &ctx.resolved.context {
                    crate::ai::types::AiContextSelector::Committed { commit_id } => {
                        Some(commit_id.clone())
                    }
                    _ => None,
                },
                content_digest: Some(file_digest.clone()),
                reason: format!(
                    "Tool read_source_excerpt ({}, digest {})",
                    ctx.resolved.label,
                    &file_digest[..file_digest.len().min(8)]
                ),
                text: excerpt.clone(),
            };
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: format!("{path}:L{abs_start}-{abs_end}"),
                response_json: serde_json::json!({
                    "evidence_id": ev_id,
                    "path": path,
                    "line_start": abs_start,
                    "line_end": abs_end,
                    "excerpt": excerpt,
                }),
                added_evidence: vec![evidence],
            }
        }
        AgentToolName::TraceDependency => {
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
            let res = ctx.resolved.index.find_path(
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
                        .filter_map(|id| {
                            ctx.resolved
                                .index
                                .get_file(id)
                                .map(|n| n.relative_path.clone())
                        })
                        .collect();
                    serde_json::json!({
                        "found": true,
                        "hops": dp.hops,
                        "path": node_paths,
                    })
                }
                prebase_core::model::DependencyPathResult::SameFile { hops, .. } => {
                    serde_json::json!({
                        "found": true,
                        "hops": hops,
                        "path": [source_path],
                    })
                }
                prebase_core::model::DependencyPathResult::NotFound => {
                    serde_json::json!({ "found": false, "path": [] })
                }
                prebase_core::model::DependencyPathResult::MissingEndpoint(missing) => {
                    serde_json::json!({ "found": false, "missing_endpoint": missing })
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
            let path = args
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            validate_safe_repo_path(path)?;
            let payload = if let Some(node) = ctx.resolved.index.get_file_by_path(path) {
                if let Some(impact) = ctx.resolved.index.analyze_impact(&node.id, 3) {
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
                        "path": path,
                        "total_impact_count": impact.total_impact_count,
                        "direct_dependents_count": impact.direct_dependents_count,
                        "transitive_dependents_count": impact.transitive_dependents_count,
                        "is_part_of_cycle": impact.is_part_of_cycle,
                        "impacted_files": impacted,
                    })
                } else {
                    serde_json::json!({ "found": false, "path": path })
                }
            } else {
                serde_json::json!({ "found": false, "path": path })
            };
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: path.to_string(),
                response_json: payload,
                added_evidence: Vec::new(),
            }
        }
        AgentToolName::GetAnalysisCoverage => {
            let s = &ctx.resolved.snapshot;
            ToolCallExecutionOutcome {
                tool_name: tool.as_str(),
                target_summary: ctx.resolved.label.clone(),
                response_json: serde_json::json!({
                    "context": ctx.resolved.label,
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
    };

    Ok(ToolCallExecutionOutcome {
        response_json: clamp_tool_response_size(outcome.response_json),
        ..outcome
    })
}
