use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    Json,
};
use futures_util::stream::Stream;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;
use tracing::warn;

use prebase_core::index::GraphIndex;
use prebase_core::model::{
    ArchitecturalInsights, FileImpactAnalysis, FileNode, GraphSnapshot, IndexingStatus,
    PathDirection, RepositoryInfo, WatcherHealth,
};
use prebase_core::scanner::RepositoryScanner;
use prebase_git::{
    BranchCatalog, BranchComparisonResult, CommitComparisonResult, CommitDetails,
    CompareHistoryGraphResult, ComparePatchMatchesResult, ComparisonMembershipResult,
    ComparisonMode, FileDiffPatch, FileHistoryResult, GitStatus, GitTreeEntryKind, HistoryPage,
    ResolvedRevision,
};

use crate::ai::{
    AiContextSelector, AiError, AiErrorCode, AiPrepareTaskRequest, AiTaskKind, AreaScopeInput,
    BudgetSelection, CredentialPersistenceMode, DiagnosticMode, ModelSelection, TransmissionPolicy,
};
use crate::revision::CachedRevisionAnalysis;
use crate::state::AppState;

#[derive(Serialize)]
pub struct HealthResponse {
    pub status: &'static str,
    pub version: &'static str,
}

#[derive(Serialize)]
pub struct StatusResponse {
    pub indexing_status: IndexingStatus,
    pub revision: u64,
    pub watcher_health: WatcherHealth,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub analysis_duration_ms: Option<u64>,
}

#[derive(Deserialize, Default)]
pub struct RevQuery {
    pub rev: Option<String>,
}

#[derive(Deserialize)]
pub struct SearchQuery {
    pub q: Option<String>,
    pub limit: Option<usize>,
    pub rev: Option<String>,
}

#[derive(Deserialize)]
pub struct HistoryQuery {
    pub limit: Option<usize>,
    pub cursor: Option<String>,
    pub rev: Option<String>,
}

#[derive(Deserialize)]
pub struct FileHistoryQuery {
    pub path: String,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
    pub rev: Option<String>,
}

#[derive(Deserialize)]
pub struct ImpactQuery {
    pub depth: Option<usize>,
    pub rev: Option<String>,
}

#[derive(Deserialize)]
pub struct HistorySearchQuery {
    pub rev: Option<String>,
    pub file: Option<String>,
    pub q: Option<String>,
    pub date_field: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub sort: Option<String>,
    pub limit: Option<usize>,
    pub max_scan: Option<usize>,
    pub cursor: Option<String>,
}

#[derive(Deserialize)]
pub struct DependencyPathQuery {
    pub source: Option<String>,
    pub from: Option<String>,
    pub target: Option<String>,
    pub to: Option<String>,
    pub direction: Option<String>,
    pub depth: Option<usize>,
    pub include_types: Option<bool>,
    pub scope: Option<String>,
    pub rev: Option<String>,
}

#[derive(Deserialize)]
pub struct AuthSessionRequest {
    #[serde(default)]
    pub bootstrap_token: Option<String>,
    #[serde(default)]
    pub expose_token: bool,
}

#[derive(Serialize)]
pub struct AuthSessionResponse {
    pub authenticated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_token: Option<String>,
}

pub async fn handle_auth_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<AuthSessionRequest>,
) -> Result<impl IntoResponse, (StatusCode, &'static str)> {
    // 1. Multi-tab & reload idempotence:
    // If the client already possesses a valid port-specific session cookie for this instance,
    // grant immediate 200 OK even if the single-use bootstrap token was already consumed.
    if let Some(cookie_token) = crate::auth::extract_cookie_token(&headers, state.allocated_port) {
        if crate::auth::constant_time_eq(&cookie_token, &state.session_token) {
            // Re-authentication via existing ambient cookie must NEVER expose the token in JSON.
            // This prevents an ambient HttpOnly cookie from functioning as an unintended token-extraction oracle.
            return Ok((
                HeaderMap::new(),
                Json(AuthSessionResponse {
                    authenticated: true,
                    session_token: None,
                }),
            ));
        }
    }

    // 2. Validate and consume single-use bootstrap token if provided
    let raw_token = payload.bootstrap_token.as_deref().unwrap_or("").trim();
    if raw_token.is_empty() {
        return Err((
            StatusCode::UNAUTHORIZED,
            "Authentication required: missing or expired session",
        ));
    }

    match state.exchange_bootstrap_token(raw_token) {
        Some(token) => {
            let mut headers = HeaderMap::new();
            // Partitioned port-specific session cookie (RFC 6265 prevents cross-instance clobbering)
            let port_cookie = format!(
                "prebase_session_{}={}; HttpOnly; SameSite=Strict; Path=/",
                state.allocated_port, token
            );
            if let Ok(val) = port_cookie.parse() {
                headers.append(header::SET_COOKIE, val);
            }
            // Explicitly clear legacy un-suffixed cookie from browser jar
            let clear_legacy_cookie =
                "prebase_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0";
            if let Ok(val) = clear_legacy_cookie.parse() {
                headers.append(header::SET_COOKIE, val);
            }

            let session_token = if payload.expose_token {
                Some(token)
            } else {
                None
            };

            Ok((
                headers,
                Json(AuthSessionResponse {
                    authenticated: true,
                    session_token,
                }),
            ))
        }
        None => Err((
            StatusCode::UNAUTHORIZED,
            "Invalid or expired bootstrap token",
        )),
    }
}

pub async fn handle_health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        version: "0.1.0",
    })
}

pub async fn handle_status(State(state): State<Arc<AppState>>) -> Json<StatusResponse> {
    let status = state.get_status();
    let revision = state.get_current_revision();
    let watcher_health = state.get_watcher_health();
    let analysis_duration_ms = state.get_analysis_duration();
    Json(StatusResponse {
        indexing_status: status,
        revision,
        watcher_health,
        analysis_duration_ms,
    })
}

pub async fn handle_repository(
    State(state): State<Arc<AppState>>,
) -> Result<Json<RepositoryInfo>, (StatusCode, &'static str)> {
    Ok(Json(state.get_repository_info()))
}

async fn resolve_graph_context(
    state: &Arc<AppState>,
    rev: Option<&str>,
) -> Result<
    (
        Arc<GraphSnapshot>,
        Arc<GraphIndex>,
        Option<Arc<CachedRevisionAnalysis>>,
    ),
    (StatusCode, String),
> {
    if let Some(r) = rev.map(str::trim).filter(|s| !s.is_empty()) {
        let cached = state.get_or_analyze_revision(r).await?;
        Ok((cached.snapshot.clone(), cached.index.clone(), Some(cached)))
    } else {
        match state.get_published() {
            Some(p) => Ok((p.snapshot.clone(), p.index.clone(), None)),
            None => Err((
                StatusCode::SERVICE_UNAVAILABLE,
                "Repository index not ready yet".to_string(),
            )),
        }
    }
}

pub async fn handle_network(
    State(state): State<Arc<AppState>>,
    Query(query): Query<RevQuery>,
) -> Result<Json<GraphSnapshot>, (StatusCode, String)> {
    let (snapshot, _, _) = resolve_graph_context(&state, query.rev.as_deref()).await?;
    Ok(Json((*snapshot).clone()))
}

pub async fn handle_insights(
    State(state): State<Arc<AppState>>,
    Query(query): Query<RevQuery>,
) -> Result<Json<ArchitecturalInsights>, (StatusCode, String)> {
    let (_, index, _) = resolve_graph_context(&state, query.rev.as_deref()).await?;
    Ok(Json(index.get_insights().clone()))
}

pub async fn handle_file_impact(
    State(state): State<Arc<AppState>>,
    Path(file_id): Path<String>,
    Query(query): Query<ImpactQuery>,
) -> Result<Json<FileImpactAnalysis>, (StatusCode, String)> {
    let (_, index, _) = resolve_graph_context(&state, query.rev.as_deref()).await?;
    let depth = query.depth.unwrap_or(5);
    match index.analyze_impact(&file_id, depth) {
        Some(impact) => Ok(Json(impact)),
        None => Err((StatusCode::NOT_FOUND, "File node not found".to_string())),
    }
}

pub async fn handle_dependency_path(
    State(state): State<Arc<AppState>>,
    Query(query): Query<DependencyPathQuery>,
) -> Result<impl IntoResponse, (StatusCode, String)> {
    let source = query.source.or(query.from).filter(|s| !s.trim().is_empty());
    let target = query.target.or(query.to).filter(|s| !s.trim().is_empty());

    let (source, target) = match (source, target) {
        (Some(s), Some(t)) => (s, t),
        _ => {
            return Err((
                StatusCode::BAD_REQUEST,
                "Missing source or target parameter".to_string(),
            ))
        }
    };

    if source.len() > 1024 || target.len() > 1024 {
        return Err((
            StatusCode::BAD_REQUEST,
            "Endpoint parameter exceeds maximum length".to_string(),
        ));
    }

    let scope = match query.scope.as_deref() {
        None | Some("source") => prebase_core::model::RelationshipScope::Source,
        Some("declared") => prebase_core::model::RelationshipScope::Declared,
        Some("api") => prebase_core::model::RelationshipScope::Api,
        Some("operational") => prebase_core::model::RelationshipScope::Operational,
        Some("all") => prebase_core::model::RelationshipScope::All,
        Some(other) => {
            return Err((
                StatusCode::BAD_REQUEST,
                format!(
                    "Invalid relationship scope '{other}'; expected source, declared, api, operational, or all"
                ),
            ))
        }
    };

    let (_, index, _) = resolve_graph_context(&state, query.rev.as_deref()).await?;

    let direction = match query.direction.as_deref() {
        Some("incoming" | "used_by") => PathDirection::Incoming,
        _ => PathDirection::Outgoing,
    };

    let include_types = query.include_types.unwrap_or(true);
    if scope == prebase_core::model::RelationshipScope::Source {
        let result = index.find_path(&source, &target, direction, include_types);
        Ok(Json(serde_json::to_value(result).unwrap()))
    } else {
        let result = index.find_path_with_scope(&source, &target, direction, include_types, scope);
        Ok(Json(serde_json::to_value(result).unwrap()))
    }
}

pub async fn handle_search_files(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Vec<FileNode>>, (StatusCode, String)> {
    let (_, index, _) = resolve_graph_context(&state, query.rev.as_deref()).await?;
    let q = query.q.as_deref().unwrap_or("");
    let limit = query.limit.unwrap_or(50).min(200);
    Ok(Json(index.search_files(q, limit)))
}

pub async fn handle_inspect_file(
    State(state): State<Arc<AppState>>,
    Path(file_id): Path<String>,
    Query(query): Query<RevQuery>,
) -> Result<impl IntoResponse, (StatusCode, String)> {
    let (_, index, _) = resolve_graph_context(&state, query.rev.as_deref()).await?;
    match index.inspect_file(&file_id) {
        Some(inspection) => Ok(Json(inspection)),
        None => Err((StatusCode::NOT_FOUND, "File node not found".to_string())),
    }
}

pub async fn handle_inspect_edge(
    State(state): State<Arc<AppState>>,
    Path(edge_id): Path<String>,
    Query(query): Query<RevQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let (_, index, _) = resolve_graph_context(&state, query.rev.as_deref()).await?;
    if let Some(edge) = index.get_edge(&edge_id) {
        return Ok(Json(serde_json::to_value(edge).unwrap()));
    }
    if let Some(dedge) = index.get_declared_edge(&edge_id) {
        return Ok(Json(serde_json::to_value(dedge).unwrap()));
    }
    if let Some(iedge) = index.get_interface_edge(&edge_id) {
        return Ok(Json(serde_json::to_value(iedge).unwrap()));
    }
    if let Some(oedge) = index.get_operational_edge(&edge_id) {
        return Ok(Json(serde_json::to_value(oedge).unwrap()));
    }
    Err((StatusCode::NOT_FOUND, "Edge not found".to_string()))
}

#[derive(Deserialize)]
pub struct ChecksQuery {
    pub depth: Option<usize>,
    pub limit: Option<usize>,
    pub rev: Option<String>,
}

pub async fn handle_related_checks(
    State(state): State<Arc<AppState>>,
    Path(file_id): Path<String>,
    Query(query): Query<ChecksQuery>,
) -> Result<Json<prebase_core::checks::RelatedChecksResponse>, (StatusCode, String)> {
    let (_ctx, index, cached_rev) = resolve_graph_context(&state, query.rev.as_deref()).await?;
    let snapshot_kind = if cached_rev.is_some() {
        "committed"
    } else {
        "working_tree"
    };
    let depth = query.depth.unwrap_or(2).clamp(1, 6);
    let limit = query.limit.unwrap_or(25).clamp(1, 100);
    match prebase_core::checks::query_related_checks(&index, snapshot_kind, &file_id, depth, limit)
    {
        Some(res) => Ok(Json(res)),
        None => Err((StatusCode::NOT_FOUND, "File node not found".to_string())),
    }
}

pub use prebase_core::is_safe_relative_path;

#[derive(Serialize)]
pub struct SourceContentResponse {
    pub path: String,
    pub content: String,
}

pub async fn handle_get_source(
    State(state): State<Arc<AppState>>,
    Path(file_path): Path<String>,
    Query(query): Query<RevQuery>,
) -> Result<Json<SourceContentResponse>, (StatusCode, &'static str)> {
    let clean_path = file_path.as_str();
    if !is_safe_relative_path(clean_path) {
        return Err((StatusCode::BAD_REQUEST, "Invalid path"));
    }

    if RepositoryScanner::is_excluded_relative_path(clean_path) {
        warn!("Attempted to read excluded/secret file: {clean_path}");
        return Err((
            StatusCode::FORBIDDEN,
            "Access to file is excluded for security",
        ));
    }

    // Committed revision source read: strictly reads from the verified Git tree blob, never working tree!
    if let Some(rev) = query
        .rev
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let cached = state
            .get_or_analyze_revision(rev)
            .await
            .map_err(|(code, _)| (code, "Requested revision unavailable"))?;

        let entry = cached.tree_entries.get(clean_path).ok_or((
            StatusCode::NOT_FOUND,
            "File not found in requested revision",
        ))?;

        if entry.kind != GitTreeEntryKind::Blob {
            return Err((
                StatusCode::BAD_REQUEST,
                "Target is not a regular blob (symlink or submodule)",
            ));
        }
        if entry.size_bytes > 500 * 1024 {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                "Source file exceeds 500KB limit",
            ));
        }

        let git = state.git_engine.clone();
        let oid = entry.object_id.clone();
        let bytes = tokio::task::spawn_blocking(move || git.read_blob_bytes(&oid, 500 * 1024))
            .await
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Worker thread failed"))?
            .map_err(|_| (StatusCode::NOT_FOUND, "Blob object unavailable locally"))?;

        if bytes.contains(&0) {
            return Err((
                StatusCode::BAD_REQUEST,
                "File is binary or contains invalid UTF-8",
            ));
        }
        let content = String::from_utf8(bytes).map_err(|_| {
            (
                StatusCode::BAD_REQUEST,
                "File is binary or contains invalid UTF-8",
            )
        })?;

        return Ok(Json(SourceContentResponse {
            path: file_path,
            content,
        }));
    }

    // Working-tree source read: verify membership in published snapshot and read via safe_reader
    let published = match state.get_published() {
        Some(p) => p,
        None => {
            return Err((
                StatusCode::SERVICE_UNAVAILABLE,
                "Repository index not ready yet",
            ))
        }
    };

    let is_indexed = published
        .snapshot
        .nodes
        .iter()
        .any(|n| n.id == clean_path || n.relative_path == clean_path);
    if !is_indexed {
        warn!("Attempted to read non-indexed file: {clean_path}");
        return Err((
            StatusCode::FORBIDDEN,
            "Requested file is not part of indexed repository",
        ));
    }

    let root = state.root_path.clone();
    let path = clean_path.to_string();
    let read_result = tokio::task::spawn_blocking(move || {
        prebase_core::safe_read_file_to_string(&root, &path, 500 * 1024)
    })
    .await
    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Worker thread failed"))?;

    match read_result {
        Ok(content) => Ok(Json(SourceContentResponse {
            path: file_path,
            content,
        })),
        Err(prebase_core::SafeReadError::InvalidPath) => {
            Err((StatusCode::BAD_REQUEST, "Invalid path"))
        }
        Err(prebase_core::SafeReadError::Forbidden(_)) => Err((
            StatusCode::FORBIDDEN,
            "Access to file is excluded for security",
        )),
        Err(prebase_core::SafeReadError::EscapesRoot(_)) => {
            Err((StatusCode::FORBIDDEN, "Path escapes repository root"))
        }
        Err(prebase_core::SafeReadError::ContainmentFailed(_)) => {
            Err((StatusCode::FORBIDDEN, "Containment verification failed"))
        }
        Err(prebase_core::SafeReadError::NotARegularFile(_)) => {
            Err((StatusCode::BAD_REQUEST, "Target is not a regular file"))
        }
        Err(prebase_core::SafeReadError::ExceedsLimit { .. }) => Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "Source file exceeds 500KB limit",
        )),
        Err(prebase_core::SafeReadError::InvalidUtf8) => Err((
            StatusCode::BAD_REQUEST,
            "File is binary or contains invalid UTF-8",
        )),
        Err(prebase_core::SafeReadError::NotFound(_)) => {
            Err((StatusCode::NOT_FOUND, "File not found"))
        }
        Err(prebase_core::SafeReadError::Io(_)) => Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to read source file",
        )),
    }
}

// -------------------------------------------------------------
// Temporal & Git Routes
// -------------------------------------------------------------

pub async fn handle_history(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<HistoryPage>, (StatusCode, String)> {
    let limit = query.limit.unwrap_or(50).min(200);
    let git = state.git_engine.clone();
    let cursor = query.cursor;
    let anchor = if let Some(rev) = query
        .rev
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let g = git.clone();
        let r = rev.to_string();
        let resolved = tokio::task::spawn_blocking(move || g.resolve_revision(&r))
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
            .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?;
        Some(resolved.commit_id)
    } else {
        None
    };

    tokio::task::spawn_blocking(move || {
        git.get_history_at(anchor.as_deref(), limit, cursor.as_deref())
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map(Json)
    .map_err(|e| match e {
        prebase_git::GitError::StaleCursor(_) => (StatusCode::GONE, e.to_string()),
        prebase_git::GitError::InvalidRevision(_) => (StatusCode::BAD_REQUEST, e.to_string()),
        _ => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    })
}

pub async fn handle_history_search(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HistorySearchQuery>,
) -> Result<Json<prebase_git::HistorySearchResult>, (StatusCode, String)> {
    let git = state.git_engine.clone();
    let file_filter = match query
        .file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(fp) => {
            let clean_path = fp.trim_start_matches('/').trim_start_matches('\\');
            if !is_safe_relative_path(clean_path)
                || RepositoryScanner::is_excluded_relative_path(clean_path)
            {
                return Err((
                    StatusCode::FORBIDDEN,
                    "Access denied for excluded or invalid path".to_string(),
                ));
            }
            Some(clean_path.to_string())
        }
        None => None,
    };

    let date_field = match query.date_field.as_deref().unwrap_or("committer") {
        "committer" => prebase_git::HistorySearchDateField::Committer,
        "author" => prebase_git::HistorySearchDateField::Author,
        other => {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("Unsupported date_field: {other}"),
            ))
        }
    };

    let sort = match query.sort.as_deref().unwrap_or("newest") {
        "newest" => prebase_git::HistorySearchSort::Newest,
        "oldest" => prebase_git::HistorySearchSort::Oldest,
        other => {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("Unsupported sort: {other}"),
            ))
        }
    };

    let anchor = if let Some(rev) = query
        .rev
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let g = git.clone();
        let r = rev.to_string();
        let resolved = tokio::task::spawn_blocking(move || g.resolve_revision(&r))
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
            .map_err(|_| {
                (
                    StatusCode::BAD_REQUEST,
                    "Invalid revision anchor".to_string(),
                )
            })?;
        Some(resolved.commit_id)
    } else {
        None
    };

    let params = prebase_git::HistorySearchParams {
        anchor,
        file_filter,
        query: query.q.unwrap_or_default(),
        date_field,
        from_inclusive: query.from,
        to_exclusive: query.to,
        sort,
        limit: query.limit.unwrap_or(50).clamp(1, 200),
        max_scan: query.max_scan.unwrap_or(5000).clamp(100, 10000),
        cursor: query.cursor,
    };

    let permit = state
        .history_search_semaphore
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "History search unavailable".to_string(),
            )
        })?;

    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        git.search_history_at(&params)
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map(Json)
    .map_err(|e| match e {
        prebase_git::GitError::StaleCursor(_) => {
            (StatusCode::GONE, "Search cursor is stale".to_string())
        }
        prebase_git::GitError::InvalidRevision(msg) => (StatusCode::BAD_REQUEST, msg),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "History search failed".to_string(),
        ),
    })
}

pub async fn handle_commit_details(
    State(state): State<Arc<AppState>>,
    Path(hash): Path<String>,
) -> Result<Json<CommitDetails>, (StatusCode, String)> {
    let git = state.git_engine.clone();
    tokio::task::spawn_blocking(move || git.get_commit_details(&hash))
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map(Json)
        .map_err(|e| match e {
            prebase_git::GitError::CommitNotFound(_) => (StatusCode::NOT_FOUND, e.to_string()),
            _ => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
        })
}

pub async fn handle_file_history(
    State(state): State<Arc<AppState>>,
    Query(query): Query<FileHistoryQuery>,
) -> Result<Json<FileHistoryResult>, (StatusCode, String)> {
    let clean_path = query.path.trim_start_matches('/').trim_start_matches('\\');
    if !is_safe_relative_path(clean_path)
        || RepositoryScanner::is_excluded_relative_path(clean_path)
    {
        return Err((
            StatusCode::FORBIDDEN,
            "Access to file history is excluded for security".into(),
        ));
    }

    let limit = query.limit.unwrap_or(50).min(100);
    let git = state.git_engine.clone();
    let path = clean_path.to_string();
    let cursor = query.cursor;
    let anchor = if let Some(rev) = query
        .rev
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let g = git.clone();
        let r = rev.to_string();
        let resolved = tokio::task::spawn_blocking(move || g.resolve_revision(&r))
            .await
            .map_err(|_| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Worker thread failed".to_string(),
                )
            })?
            .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?;
        Some(resolved.commit_id)
    } else {
        None
    };

    tokio::task::spawn_blocking(move || {
        git.get_file_history_at(anchor.as_deref(), &path, limit, cursor.as_deref())
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Worker thread failed".to_string(),
        )
    })?
    .map(Json)
    .map_err(|e| match e {
        prebase_git::GitError::StaleCursor(msg) => (StatusCode::GONE, msg),
        prebase_git::GitError::InvalidRevision(msg) => (StatusCode::BAD_REQUEST, msg),
        prebase_git::GitError::FileNotFound(msg) => (StatusCode::NOT_FOUND, msg),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to retrieve file history".to_string(),
        ),
    })
}

pub async fn handle_git_status(
    State(state): State<Arc<AppState>>,
) -> Result<Json<GitStatus>, (StatusCode, String)> {
    let git = state.git_engine.clone();
    tokio::task::spawn_blocking(move || git.get_status())
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to query git status".to_string(),
            )
        })?
        .map(Json)
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to query git status".to_string(),
            )
        })
}

pub async fn handle_git_branches(
    State(state): State<Arc<AppState>>,
) -> Result<Json<BranchCatalog>, (StatusCode, String)> {
    let git = state.git_engine.clone();
    tokio::task::spawn_blocking(move || git.get_branches())
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to enumerate git branches".to_string(),
            )
        })?
        .map(Json)
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to enumerate git branches".to_string(),
            )
        })
}

pub async fn handle_git_resolve(
    State(state): State<Arc<AppState>>,
    Query(query): Query<RevQuery>,
) -> Result<Json<ResolvedRevision>, (StatusCode, String)> {
    let rev = query
        .rev
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or((StatusCode::BAD_REQUEST, "Missing rev parameter".to_string()))?
        .to_string();
    let git = state.git_engine.clone();
    tokio::task::spawn_blocking(move || git.resolve_revision(&rev))
        .await
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Worker thread failed".to_string(),
            )
        })?
        .map(Json)
        .map_err(|_| {
            (
                StatusCode::NOT_FOUND,
                "Requested Git revision not found".to_string(),
            )
        })
}

#[derive(Deserialize)]
pub struct CompareQuery {
    pub base: String,
    pub target: String,
    pub mode: Option<String>,
    pub merge_base: Option<String>,
}

pub async fn handle_git_compare(
    State(state): State<Arc<AppState>>,
    Query(query): Query<CompareQuery>,
) -> Result<Json<BranchComparisonResult>, (StatusCode, String)> {
    let mode = match query.mode.as_deref() {
        None | Some("tip") => ComparisonMode::TipToTip,
        Some("base_divergence") => ComparisonMode::BaseSinceDivergence,
        Some("target_divergence") => ComparisonMode::CompareSinceDivergence,
        Some(_) => {
            return Err((
                StatusCode::BAD_REQUEST,
                "Invalid comparison mode; expected tip, base_divergence, or target_divergence"
                    .to_string(),
            ));
        }
    };

    let git = state.git_engine.clone();
    let base_raw = query.base;
    let target_raw = query.target;
    let merge_base = query.merge_base;

    let (base_id, target_id) = tokio::task::spawn_blocking(move || {
        let b = git.resolve_revision(&base_raw)?;
        let t = git.resolve_revision(&target_raw)?;
        Ok::<_, prebase_git::GitError>((b.commit_id, t.commit_id))
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Worker thread failed".to_string(),
        )
    })?
    .map_err(|_| {
        (
            StatusCode::NOT_FOUND,
            "One or both comparison revisions not found".to_string(),
        )
    })?;

    let cache_key = format!(
        "{base_id}:{target_id}:{mode:?}:{}",
        merge_base.as_deref().unwrap_or("")
    );
    if let Some(cached) = state.comparison_cache.lock().unwrap().get(&cache_key) {
        return Ok(Json((*cached).clone()));
    }

    let git2 = state.git_engine.clone();
    let res = tokio::task::spawn_blocking(move || {
        git2.compare_commits(
            &base_id,
            &target_id,
            mode,
            merge_base.as_deref(),
            &RepositoryScanner::is_excluded_relative_path,
        )
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Worker thread failed".to_string(),
        )
    })?
    .map_err(|e| match e {
        prebase_git::GitError::InvalidRevision(m) => (StatusCode::BAD_REQUEST, m),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to compare branches".to_string(),
        ),
    })?;

    let arc_res = Arc::new(res);
    state
        .comparison_cache
        .lock()
        .unwrap()
        .insert(cache_key, arc_res.clone());
    Ok(Json((*arc_res).clone()))
}

#[derive(Deserialize)]
pub struct CompareCommitsQuery {
    pub base: String,
    pub target: String,
    pub side: Option<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

pub async fn handle_git_compare_commits(
    State(state): State<Arc<AppState>>,
    Query(query): Query<CompareCommitsQuery>,
) -> Result<Json<HistoryPage>, (StatusCode, String)> {
    let side_is_target = query.side.as_deref() != Some("base");
    let limit = query.limit.unwrap_or(50).min(200);
    let offset = query.offset.unwrap_or(0);

    let git = state.git_engine.clone();
    let base_raw = query.base;
    let target_raw = query.target;

    tokio::task::spawn_blocking(move || {
        let b = git.resolve_revision(&base_raw)?;
        let t = git.resolve_revision(&target_raw)?;
        git.get_unique_commits(&b.commit_id, &t.commit_id, side_is_target, limit, offset)
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Worker thread failed".to_string(),
        )
    })?
    .map(Json)
    .map_err(|_| {
        (
            StatusCode::BAD_REQUEST,
            "Failed to load unique commits".to_string(),
        )
    })
}

#[derive(Deserialize)]
pub struct CompareCommitQuery {
    pub commit: String,
    pub parent: Option<usize>,
}

pub async fn handle_git_compare_commit(
    State(state): State<Arc<AppState>>,
    Query(query): Query<CompareCommitQuery>,
) -> Result<Json<CommitComparisonResult>, (StatusCode, String)> {
    let git = state.git_engine.clone();
    let commit_raw = query.commit;
    let parent_idx = query.parent;

    tokio::task::spawn_blocking(move || {
        let resolved = git.resolve_revision(&commit_raw)?;
        git.get_commit_comparison(
            &resolved.commit_id,
            parent_idx,
            &RepositoryScanner::is_excluded_relative_path,
        )
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Worker thread failed".to_string(),
        )
    })?
    .map(Json)
    .map_err(|e| match e {
        prebase_git::GitError::InvalidRevision(m) => (StatusCode::BAD_REQUEST, m),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to inspect commit changes".to_string(),
        ),
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CompareMembershipRequest {
    pub base: String,
    pub target: String,
    pub commits: Vec<String>,
}

pub async fn handle_git_compare_membership(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CompareMembershipRequest>,
) -> Result<Json<ComparisonMembershipResult>, (StatusCode, String)> {
    if req.commits.len() > 200 {
        return Err((
            StatusCode::BAD_REQUEST,
            "Membership request exceeds 200 commit limit".to_string(),
        ));
    }
    let git = state.git_engine.clone();
    tokio::task::spawn_blocking(move || {
        let base_id = git.resolve_revision(&req.base)?.commit_id;
        let target_id = git.resolve_revision(&req.target)?.commit_id;
        git.classify_comparison_membership(&base_id, &target_id, &req.commits)
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Worker thread failed".to_string(),
        )
    })?
    .map(Json)
    .map_err(|e| match e {
        prebase_git::GitError::InvalidRevision(m) => (StatusCode::BAD_REQUEST, m),
        prebase_git::GitError::NotAGitRepository(p) => (
            StatusCode::BAD_REQUEST,
            format!("Not a git repository: {}", p.display()),
        ),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to classify commit comparison membership".to_string(),
        ),
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CompareHistoryGraphRequest {
    pub base: Option<String>,
    pub target: String,
    #[serde(default)]
    pub limit_per_side: Option<usize>,
    #[serde(default)]
    pub shared_limit: Option<usize>,
}

pub async fn handle_git_compare_history_graph(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CompareHistoryGraphRequest>,
) -> Result<Response, (StatusCode, String)> {
    let git = state.git_engine.clone();
    let limit_per_side = req.limit_per_side.unwrap_or(120);
    let shared_limit = req.shared_limit.unwrap_or(24);
    let res = tokio::task::spawn_blocking(move || {
        let target_id = git.resolve_revision(&req.target)?.commit_id;
        let base_id = match req.base.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(b) => Some(git.resolve_revision(b)?.commit_id),
            None => None,
        };
        git.get_compare_history_graph(base_id.as_deref(), &target_id, limit_per_side, shared_limit)
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Worker thread failed".to_string(),
        )
    })?
    .map_err(|e| match e {
        prebase_git::GitError::InvalidRevision(m) => (StatusCode::BAD_REQUEST, m),
        prebase_git::GitError::NotAGitRepository(p) => (
            StatusCode::BAD_REQUEST,
            format!("Not a git repository: {}", p.display()),
        ),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to load comparison commit graph".to_string(),
        ),
    })?;

    let mut resp = Json::<CompareHistoryGraphResult>(res).into_response();
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    Ok(resp)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ComparePatchMatchesRequest {
    pub base: String,
    pub target: String,
    #[serde(default)]
    pub base_commits: Vec<String>,
    #[serde(default)]
    pub target_commits: Vec<String>,
}

pub async fn handle_git_compare_patch_matches(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ComparePatchMatchesRequest>,
) -> Result<Response, (StatusCode, String)> {
    if req.base_commits.len() > 60 || req.target_commits.len() > 60 {
        return Err((
            StatusCode::BAD_REQUEST,
            "Patch match request exceeds 60 commits per side".to_string(),
        ));
    }
    let git = state.git_engine.clone();
    let res = tokio::task::spawn_blocking(move || {
        let base_id = git.resolve_revision(&req.base)?.commit_id;
        let target_id = git.resolve_revision(&req.target)?.commit_id;
        git.compute_compare_patch_matches(
            &base_id,
            &target_id,
            &req.base_commits,
            &req.target_commits,
            &RepositoryScanner::is_excluded_relative_path,
        )
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Worker thread failed".to_string(),
        )
    })?
    .map_err(|e| match e {
        prebase_git::GitError::InvalidRevision(m) => (StatusCode::BAD_REQUEST, m),
        prebase_git::GitError::NotAGitRepository(p) => (
            StatusCode::BAD_REQUEST,
            format!("Not a git repository: {}", p.display()),
        ),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to compute patch correspondence".to_string(),
        ),
    })?;

    let mut resp = Json::<ComparePatchMatchesResult>(res).into_response();
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    Ok(resp)
}

#[derive(Deserialize)]
pub struct CompareDiffQuery {
    pub base: Option<String>,
    pub target: String,
    pub path: String,
    pub old_path: Option<String>,
}

pub async fn handle_git_compare_diff(
    State(state): State<Arc<AppState>>,
    Query(query): Query<CompareDiffQuery>,
) -> Result<Json<FileDiffPatch>, (StatusCode, String)> {
    let git = state.git_engine.clone();
    let base_raw = query.base.filter(|s| !s.trim().is_empty());
    let target_raw = query.target;
    let path = query.path;
    let old_path = query.old_path.filter(|s| !s.trim().is_empty());

    tokio::task::spawn_blocking(move || {
        let target_id = git.resolve_revision(&target_raw)?.commit_id;
        let base_id = match base_raw {
            Some(b) => Some(git.resolve_revision(&b)?.commit_id),
            None => None,
        };
        git.get_diff_patch(
            base_id.as_deref(),
            &target_id,
            &path,
            old_path.as_deref(),
            512 * 1024,
            &RepositoryScanner::is_excluded_relative_path,
        )
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Worker thread failed".to_string(),
        )
    })?
    .map(Json)
    .map_err(|e| match e {
        prebase_git::GitError::InvalidRevision(m) => (StatusCode::BAD_REQUEST, m),
        _ => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to generate diff patch".to_string(),
        ),
    })
}

// -------------------------------------------------------------
// Session Bootstrap & Workspace Control Routes
// -------------------------------------------------------------

#[derive(Serialize)]
pub struct MintBootstrapResponse {
    pub bootstrap_token: String,
}

fn require_cli_session_header(
    headers: &HeaderMap,
    state: &AppState,
) -> Result<(), (StatusCode, &'static str)> {
    let header_token = headers
        .get("x-prebase-session")
        .and_then(|h| h.to_str().ok())
        .unwrap_or("");
    if !crate::auth::constant_time_eq(header_token, &state.session_token) {
        return Err((
            StatusCode::FORBIDDEN,
            "Forbidden: Explicit X-Prebase-Session header required",
        ));
    }
    Ok(())
}

#[derive(Deserialize, Default)]
pub struct MintBootstrapRequest {
    #[serde(default)]
    pub mark_launch_pending: bool,
}

pub async fn handle_mint_bootstrap(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    payload: Option<Json<MintBootstrapRequest>>,
) -> Result<Json<MintBootstrapResponse>, (StatusCode, &'static str)> {
    require_cli_session_header(&headers, &state)?;

    if payload.as_ref().is_some_and(|p| p.mark_launch_pending) {
        state.mark_launch_pending(Duration::from_secs(3));
    }

    let bootstrap_token = state.mint_bootstrap_token();
    Ok(Json(MintBootstrapResponse { bootstrap_token }))
}

#[derive(Serialize)]
pub struct ServerIdentityResponse {
    pub pid: u32,
    pub port: u16,
    pub repository_id: String,
    pub canonical_root: String,
    pub version: String,
    pub protocol_version: u32,
    pub active_workspace_clients: usize,
    pub launch_pending: bool,
}

pub async fn handle_server_identity(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<ServerIdentityResponse>, (StatusCode, &'static str)> {
    require_cli_session_header(&headers, &state)?;

    Ok(Json(ServerIdentityResponse {
        pid: std::process::id(),
        port: state.allocated_port,
        repository_id: state.repo_id.clone(),
        canonical_root: state.canonical_root.display().to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        protocol_version: crate::DAEMON_PROTOCOL_VERSION,
        active_workspace_clients: state.active_sse_client_count(),
        launch_pending: state.is_launch_pending(),
    }))
}

#[derive(Serialize)]
pub struct ServerShutdownResponse {
    pub shutting_down: bool,
    pub pid: u32,
}

pub async fn handle_server_shutdown(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<ServerShutdownResponse>, (StatusCode, &'static str)> {
    require_cli_session_header(&headers, &state)?;

    state.set_shutting_down();
    state.shutdown_notify.notify_waiters();

    Ok(Json(ServerShutdownResponse {
        shutting_down: true,
        pid: std::process::id(),
    }))
}

#[derive(Deserialize)]
pub struct WorkspaceNavigateRequest {
    pub view: String,
    #[serde(default)]
    pub focus: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Serialize)]
pub struct WorkspaceNavigateResponse {
    pub delivered: bool,
    pub acknowledged: bool,
    pub active_clients: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

pub async fn handle_workspace_navigate(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<WorkspaceNavigateRequest>,
) -> Result<Json<WorkspaceNavigateResponse>, (StatusCode, &'static str)> {
    require_cli_session_header(&headers, &state)?;
    let view = payload.view.trim();
    if !matches!(view, "3d" | "2d" | "temporal") {
        return Err((
            StatusCode::BAD_REQUEST,
            "Invalid view: expected '3d', '2d', or 'temporal'",
        ));
    }

    let focus = match payload.focus {
        Some(f) => {
            let trimmed = f.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.len() > 4096 {
                return Err((StatusCode::BAD_REQUEST, "Focus path exceeds maximum length"));
            } else {
                Some(trimmed.to_string())
            }
        }
        None => None,
    };

    // If the first browser tab was just launched, briefly wait for its SSE workspace registration
    // so concurrent `prebase` calls reuse it instead of opening duplicate tabs.
    if state.active_sse_client_count() == 0 && state.is_launch_pending() {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(2000);
        while state.active_sse_client_count() == 0
            && state.is_launch_pending()
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    let active_clients = state.active_sse_client_count();
    let mut target_client_id = match state.most_recent_sse_client() {
        Some(id) if active_clients > 0 => id,
        _ => {
            return Ok(Json(WorkspaceNavigateResponse {
                delivered: false,
                acknowledged: false,
                active_clients: 0,
                client_id: None,
                request_id: None,
            }));
        }
    };

    let wait_ms = payload.timeout_ms.unwrap_or(1500).clamp(100, 5000);
    for attempt in 0..2 {
        let request_id = format!("nav_{}", &crate::auth::generate_bootstrap_token()[..24]);
        let rx = state.register_nav_ack(request_id.clone(), target_client_id.clone());

        let _ = state
            .event_sender
            .send(crate::state::ServerEvent::WorkspaceNavigate {
                request_id: request_id.clone(),
                target_client_id: Some(target_client_id.clone()),
                view: view.to_string(),
                focus: focus.clone(),
            });

        match tokio::time::timeout(Duration::from_millis(wait_ms), rx).await {
            Ok(Ok(client_id)) => {
                tracing::info!(
                    "Workspace navigate ACKed: req={} client={} view={}",
                    request_id,
                    client_id,
                    view
                );
                return Ok(Json(WorkspaceNavigateResponse {
                    delivered: true,
                    acknowledged: true,
                    active_clients: state.active_sse_client_count(),
                    client_id: Some(client_id),
                    request_id: Some(request_id),
                }));
            }
            _ => {
                state.remove_nav_ack(&request_id);
                // Evict unresponsive/closed target and fall back once to any remaining live tab
                state.remove_sse_client(&target_client_id);
                if attempt == 0 {
                    if let Some(next_id) = state.most_recent_sse_client() {
                        target_client_id = next_id;
                        continue;
                    }
                }
                return Ok(Json(WorkspaceNavigateResponse {
                    delivered: true,
                    acknowledged: false,
                    active_clients: state.active_sse_client_count(),
                    client_id: None,
                    request_id: Some(request_id),
                }));
            }
        }
    }

    Ok(Json(WorkspaceNavigateResponse {
        delivered: false,
        acknowledged: false,
        active_clients: state.active_sse_client_count(),
        client_id: None,
        request_id: None,
    }))
}

#[derive(Deserialize)]
pub struct WorkspaceAckRequest {
    pub request_id: String,
    pub client_id: String,
}

#[derive(Serialize)]
pub struct WorkspaceAckResponse {
    pub accepted: bool,
}

pub async fn handle_workspace_ack(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<WorkspaceAckRequest>,
) -> Result<Json<WorkspaceAckResponse>, (StatusCode, &'static str)> {
    let request_id = crate::state::validate_bounded_id(&payload.request_id)
        .ok_or((StatusCode::BAD_REQUEST, "Invalid request_id"))?;
    let client_id = crate::state::validate_bounded_id(&payload.client_id)
        .ok_or((StatusCode::BAD_REQUEST, "Invalid client_id"))?;

    let accepted = state.ack_nav(&request_id, &client_id);
    Ok(Json(WorkspaceAckResponse { accepted }))
}

#[derive(Deserialize)]
pub struct WorkspaceDisconnectRequest {
    pub client_id: String,
}

pub async fn handle_workspace_disconnect(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<WorkspaceDisconnectRequest>,
) -> Result<StatusCode, (StatusCode, &'static str)> {
    let client_id = crate::state::validate_bounded_id(&payload.client_id)
        .ok_or((StatusCode::BAD_REQUEST, "Invalid client_id"))?;
    state.remove_sse_client(&client_id);
    Ok(StatusCode::NO_CONTENT)
}

// -------------------------------------------------------------
// Live Events Route (SSE)
// -------------------------------------------------------------

#[derive(Deserialize, Default)]
pub struct EventsQuery {
    pub client_id: Option<String>,
}

struct GuardedStream<S> {
    inner: std::pin::Pin<Box<S>>,
    _guard: crate::state::SseClientGuard,
}

impl<S: Stream> Stream for GuardedStream<S> {
    type Item = S::Item;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        self.inner.as_mut().poll_next(cx)
    }
}

pub async fn handle_events(
    State(state): State<Arc<AppState>>,
    Query(query): Query<EventsQuery>,
) -> Result<
    Sse<impl Stream<Item = Result<Event, std::convert::Infallible>>>,
    (StatusCode, &'static str),
> {
    let client_id = match query.client_id {
        Some(raw) if !raw.trim().is_empty() => {
            let validated = crate::state::validate_bounded_id(&raw)
                .ok_or((StatusCode::BAD_REQUEST, "Invalid client_id"))?;
            if validated.starts_with("anon_") {
                None
            } else {
                Some(validated)
            }
        }
        _ => None,
    };

    let guard = state.register_sse_client(client_id);
    let rx = state.event_sender.subscribe();
    let state_clone = state.clone();
    let stream = BroadcastStream::new(rx).filter_map(move |res| match res {
        Ok(evt) => {
            let data = serde_json::to_string(&evt).unwrap_or_default();
            Some(Ok(Event::default().data(data)))
        }
        Err(tokio_stream::wrappers::errors::BroadcastStreamRecvError::Lagged(_)) => {
            let current_revision = state_clone.get_current_revision();
            let evt = crate::state::ServerEvent::ReconcileRequired { current_revision };
            let data = serde_json::to_string(&evt).unwrap_or_default();
            Some(Ok(Event::default().data(data)))
        }
    });

    let guarded = GuardedStream {
        inner: Box::pin(stream),
        _guard: guard,
    };

    Ok(Sse::new(guarded).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("heartbeat"),
    ))
}

fn ai_no_store_json<T: Serialize>(status: StatusCode, body: &T) -> Response {
    let mut resp = (status, Json(body)).into_response();
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    resp
}

fn ai_result_response<T: Serialize>(res: Result<T, AiError>) -> Response {
    match res {
        Ok(val) => ai_no_store_json(StatusCode::OK, &val),
        Err(err) => ai_no_store_json(err.http_status(), &err),
    }
}

fn extract_ai_client_id(
    headers: &HeaderMap,
    body_client_id: Option<&str>,
) -> Result<String, AiError> {
    if let Some(cid) = body_client_id.and_then(crate::state::validate_bounded_id) {
        return Ok(cid);
    }
    if let Some(cid) = headers
        .get("x-prebase-client-id")
        .and_then(|v| v.to_str().ok())
        .and_then(crate::state::validate_bounded_id)
    {
        return Ok(cid);
    }
    Err(AiError::new(
        AiErrorCode::InvalidPreparation,
        "Missing or invalid client identifier.",
        false,
        "Reload the tab and retry.",
    ))
}

fn ai_settings_result_response(
    state: &AppState,
    res: Result<crate::ai::AiSettingsResponse, AiError>,
) -> Response {
    match res {
        Ok(mut settings) => {
            settings.repo_id = state.repo_id.clone();
            ai_no_store_json(StatusCode::OK, &settings)
        }
        Err(err) => ai_no_store_json(err.http_status(), &err),
    }
}

pub async fn handle_ai_get_settings(State(state): State<Arc<AppState>>) -> Response {
    let mut settings = state.ai.get_settings();
    settings.repo_id = state.repo_id.clone();
    ai_no_store_json(StatusCode::OK, &settings)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateAiSettingsRequest {
    pub enabled: Option<bool>,
    pub selected_model: Option<Option<String>>,
    pub input_token_budget: Option<u32>,
    pub output_token_budget: Option<u32>,
    pub max_requests_per_session: Option<u32>,
    pub cache_enabled: Option<bool>,
    pub model_selection: Option<ModelSelection>,
    pub budget_selection: Option<BudgetSelection>,
    pub transmission_policy: Option<TransmissionPolicy>,
    pub disabled_models: Option<Vec<String>>,
    pub toggle_model_availability: Option<crate::ai::ToggleModelAvailability>,
    pub commit_grouping_enabled: Option<bool>,
    pub auto_summaries_enabled: Option<bool>,
    pub auto_summary_repo_approval: Option<crate::ai::RepoAutoSummaryApproval>,
}

pub async fn handle_ai_update_settings(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UpdateAiSettingsRequest>,
) -> Response {
    if let Some(TransmissionPolicy::SendOnRequestedAction { ref repo_id }) = req.transmission_policy
    {
        if repo_id != &state.repo_id {
            return ai_no_store_json(
                StatusCode::BAD_REQUEST,
                &AiError::new(
                    AiErrorCode::InvalidPreparation,
                    "Automatic transmission policy must match the active repository ID.",
                    false,
                    "Enable automatic transmission only for the active repository.",
                ),
            );
        }
    }
    if let Some(ref approval) = req.auto_summary_repo_approval {
        if approval.repo_id.trim() != state.repo_id {
            return ai_no_store_json(
                StatusCode::BAD_REQUEST,
                &AiError::new(
                    AiErrorCode::InvalidPreparation,
                    "Automatic summary approval must match the active repository ID.",
                    false,
                    "Approve automatic summaries only for the active repository.",
                ),
            );
        }
    }
    let res = state.ai.update_settings_with_auto_summary(
        req.enabled,
        req.selected_model,
        req.model_selection,
        req.input_token_budget,
        req.output_token_budget,
        req.budget_selection,
        req.transmission_policy.clone(),
        req.max_requests_per_session,
        req.cache_enabled,
        req.disabled_models,
        req.toggle_model_availability,
        req.commit_grouping_enabled,
        req.auto_summaries_enabled,
        req.auto_summary_repo_approval,
    );
    if res.is_ok() {
        if let Some(TransmissionPolicy::ReviewEachRequest) = req.transmission_policy {
            let _ = state.ai.set_repo_auto_send(&state.repo_id, false);
        }
    }
    ai_settings_result_response(&state, res.map(|_| state.ai.get_settings()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SetAiCredentialsRequest {
    pub api_key: String,
    #[serde(default)]
    pub persistence: CredentialPersistenceMode,
}

pub async fn handle_ai_set_credentials(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SetAiCredentialsRequest>,
) -> Response {
    let res = state.ai.set_credential(req.api_key, req.persistence).await;
    ai_settings_result_response(&state, res)
}

pub async fn handle_ai_delete_credentials(State(state): State<Arc<AppState>>) -> Response {
    let res = state.ai.delete_credential().await;
    ai_settings_result_response(&state, res)
}

pub async fn handle_ai_list_models(State(state): State<Arc<AppState>>) -> Response {
    let res = state.ai.test_connection_and_refresh_models().await;
    ai_settings_result_response(&state, res)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrepareAiRequest {
    pub client_id: Option<String>,
    #[serde(default)]
    pub task_kind: AiTaskKind,
    pub context: Option<AiContextSelector>,
    pub target_file: Option<String>,
    pub source_file: Option<String>,
    pub include_type_only: Option<bool>,
    #[serde(default)]
    pub mode: DiagnosticMode,
    pub area: Option<AreaScopeInput>,
    pub base_commit: Option<String>,
    pub target_commit: Option<String>,
    pub comparison_mode: Option<ComparisonMode>,
    pub selected_merge_base: Option<String>,
    pub commit_hash: Option<String>,
    pub parent_index: Option<usize>,
    pub reference_commit: Option<String>,
    pub reference_label: Option<String>,
    pub candidates: Option<Vec<crate::architecture::MultiBranchCandidateInput>>,
    pub semantics: Option<String>,
    pub question: Option<String>,
    pub attached_paths: Option<Vec<String>>,
    #[serde(default)]
    pub context_references: Vec<crate::ai::GraphContextReference>,
    pub history: Option<Vec<crate::ai::ChatHistoryTurn>>,
    pub grouping_scope_kind: Option<crate::ai::CommitGroupingScopeKind>,
    pub anchor_commit: Option<String>,
    pub file_filter: Option<String>,
    pub commit_ids: Option<Vec<String>>,
    pub execution_options: Option<crate::ai::ExecutionOptions>,
    pub issue: Option<crate::ai::types::AnalysisIssueSpec>,
    #[serde(default)]
    pub trigger_mode: crate::ai::AiTriggerMode,
}

pub async fn handle_ai_prepare(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<PrepareAiRequest>,
) -> Response {
    let client_id = match extract_ai_client_id(&headers, req.client_id.as_deref()) {
        Ok(id) => id,
        Err(err) => return ai_no_store_json(err.http_status(), &err),
    };
    let task_req = match req.task_kind {
        AiTaskKind::Diagnostic => {
            let Some(ctx) = req.context else {
                return ai_no_store_json(
                    StatusCode::BAD_REQUEST,
                    &AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Diagnostic preparation requires context.",
                        false,
                        "Select a context.",
                    ),
                );
            };
            AiPrepareTaskRequest::Diagnostic {
                context: ctx,
                target_file: req.target_file,
                mode: req.mode,
            }
        }
        AiTaskKind::RepositoryOverview => {
            let Some(ctx) = req.context else {
                return ai_no_store_json(
                    StatusCode::BAD_REQUEST,
                    &AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Repository overview requires context.",
                        false,
                        "Select working-tree or committed context.",
                    ),
                );
            };
            AiPrepareTaskRequest::RepositoryOverview { context: ctx }
        }
        AiTaskKind::ArchitecturalAreaOverview => {
            let (Some(ctx), Some(area)) = (req.context, req.area) else {
                return ai_no_store_json(
                    StatusCode::BAD_REQUEST,
                    &AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Area overview requires context and area scope.",
                        false,
                        "Select an architectural area.",
                    ),
                );
            };
            AiPrepareTaskRequest::ArchitecturalAreaOverview { context: ctx, area }
        }
        AiTaskKind::BranchComparisonSummary => {
            let (Some(base_commit), Some(target_commit)) = (req.base_commit, req.target_commit)
            else {
                return ai_no_store_json(
                    StatusCode::BAD_REQUEST,
                    &AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Branch comparison summary requires base_commit and target_commit.",
                        false,
                        "Select two branches to compare.",
                    ),
                );
            };
            AiPrepareTaskRequest::BranchComparisonSummary {
                base_commit,
                target_commit,
                mode: req.comparison_mode.unwrap_or(ComparisonMode::TipToTip),
                selected_merge_base: req.selected_merge_base,
            }
        }
        AiTaskKind::CommitComparisonSummary => {
            let Some(commit_hash) = req.commit_hash else {
                return ai_no_store_json(
                    StatusCode::BAD_REQUEST,
                    &AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Commit comparison summary requires commit_hash.",
                        false,
                        "Select a commit to summarize.",
                    ),
                );
            };
            AiPrepareTaskRequest::CommitComparisonSummary {
                commit_hash,
                parent_index: req.parent_index,
            }
        }
        AiTaskKind::FileOverview => {
            let (Some(ctx), Some(target_file)) = (req.context, req.target_file) else {
                return ai_no_store_json(
                    StatusCode::BAD_REQUEST,
                    &AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "File overview requires single-revision context and target_file.",
                        false,
                        "Select a file in working-tree or committed context.",
                    ),
                );
            };
            if target_file.trim().is_empty() {
                return ai_no_store_json(
                    StatusCode::BAD_REQUEST,
                    &AiError::new(
                        AiErrorCode::NoEligibleEvidence,
                        "target_file cannot be empty.",
                        false,
                        "Select a file.",
                    ),
                );
            }
            AiPrepareTaskRequest::FileOverview {
                context: ctx,
                target_file,
            }
        }
        AiTaskKind::RelationshipOverview => {
            let (Some(ctx), Some(source_file), Some(target_file)) =
                (req.context, req.source_file, req.target_file)
            else {
                return ai_no_store_json(
                    StatusCode::BAD_REQUEST,
                    &AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Relationship overview requires single-revision context, source_file, and target_file.",
                        false,
                        "Select two files in working-tree or committed context.",
                    ),
                );
            };
            AiPrepareTaskRequest::RelationshipOverview {
                context: ctx,
                source_file,
                target_file,
                include_type_only: req.include_type_only.unwrap_or(true),
            }
        }
        AiTaskKind::MultiBranchOverview => {
            let (Some(reference_commit), Some(candidates)) = (req.reference_commit, req.candidates)
            else {
                return ai_no_store_json(
                    StatusCode::BAD_REQUEST,
                    &AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Multi-branch overview requires reference_commit and candidates.",
                        false,
                        "Select a reference branch and up to 4 candidate branches.",
                    ),
                );
            };
            AiPrepareTaskRequest::MultiBranchOverview {
                reference_commit,
                reference_label: req.reference_label,
                candidates,
                semantics: req.semantics,
            }
        }
        AiTaskKind::RepositoryChat => {
            let (Some(ctx), Some(question)) = (req.context, req.question) else {
                return ai_no_store_json(
                    StatusCode::BAD_REQUEST,
                    &AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Repository chat requires context and question.",
                        false,
                        "Select a repository context and enter a question.",
                    ),
                );
            };
            AiPrepareTaskRequest::RepositoryChat {
                context: ctx,
                question,
                attached_paths: req.attached_paths.unwrap_or_default(),
                context_references: req.context_references,
                history: req.history.unwrap_or_default(),
            }
        }
        AiTaskKind::CommitGrouping => {
            let (Some(scope_kind), Some(commit_ids)) = (req.grouping_scope_kind, req.commit_ids)
            else {
                return ai_no_store_json(
                    StatusCode::BAD_REQUEST,
                    &AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Commit grouping requires grouping_scope_kind and commit_ids.",
                        false,
                        "Open History with at least 2 commits and retry.",
                    ),
                );
            };
            AiPrepareTaskRequest::CommitGrouping {
                scope_kind,
                anchor_commit: req.anchor_commit,
                base_commit: req.base_commit,
                target_commit: req.target_commit,
                file_filter: req.file_filter,
                commit_ids,
            }
        }
        AiTaskKind::AnalysisIssueAdvice => {
            let (Some(ctx), Some(issue)) = (req.context, req.issue) else {
                return ai_no_store_json(
                    StatusCode::BAD_REQUEST,
                    &AiError::new(
                        AiErrorCode::ContextUnavailable,
                        "Issue investigation requires context and selected issue.",
                        false,
                        "Select an analysis issue and retry.",
                    ),
                );
            };
            AiPrepareTaskRequest::AnalysisIssueAdvice {
                context: ctx,
                issue,
            }
        }
    };
    let res = state
        .ai
        .prepare_task_with_options_and_trigger(
            &state,
            &client_id,
            task_req,
            req.execution_options,
            req.trigger_mode,
        )
        .await;
    ai_result_response(res)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecuteAiRequest {
    pub client_id: Option<String>,
    pub preparation_id: String,
    pub payload_digest: String,
    #[serde(default)]
    pub consent_confirmed: bool,
    #[serde(default)]
    pub force_regenerate: bool,
    #[serde(default)]
    pub remember_for_repo: bool,
}

pub async fn handle_ai_execute(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<ExecuteAiRequest>,
) -> Response {
    let client_id = match extract_ai_client_id(&headers, req.client_id.as_deref()) {
        Ok(id) => id,
        Err(err) => return ai_no_store_json(err.http_status(), &err),
    };
    let res = state
        .ai
        .execute_preparation_with_remember(
            &state,
            &client_id,
            &req.preparation_id,
            &req.payload_digest,
            req.consent_confirmed,
            req.force_regenerate,
            req.remember_for_repo,
        )
        .await;
    ai_result_response(res)
}

pub async fn handle_ai_execute_stream(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<ExecuteAiRequest>,
) -> Response {
    let client_id = match extract_ai_client_id(&headers, req.client_id.as_deref()) {
        Ok(id) => id,
        Err(err) => return ai_no_store_json(err.http_status(), &err),
    };
    let (tx, rx) = tokio::sync::mpsc::channel(64);
    let state_bg = state.clone();
    tokio::spawn(async move {
        state_bg
            .ai
            .execute_preparation_streaming(
                &state_bg,
                &client_id,
                &req.preparation_id,
                &req.payload_digest,
                req.consent_confirmed,
                req.force_regenerate,
                req.remember_for_repo,
                tx,
            )
            .await;
    });
    let stream = tokio_stream::wrappers::ReceiverStream::new(rx).map(|ev| {
        let data = serde_json::to_string(&ev).unwrap_or_else(|_| "{}".to_string());
        Ok::<Event, std::convert::Infallible>(Event::default().data(data))
    });
    let mut resp = Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response();
    resp.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    resp
}

#[derive(Deserialize)]
pub struct CancelAiRequest {
    pub client_id: Option<String>,
    pub request_id: String,
}

#[derive(Serialize)]
pub struct CancelAiResponse {
    pub canceled: bool,
}

pub async fn handle_ai_cancel(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CancelAiRequest>,
) -> Response {
    let client_id = match extract_ai_client_id(&headers, req.client_id.as_deref()) {
        Ok(id) => id,
        Err(err) => return ai_no_store_json(err.http_status(), &err),
    };
    let res = state
        .ai
        .cancel_request(&req.request_id, &client_id)
        .map(|canceled| CancelAiResponse { canceled });
    ai_result_response(res)
}

pub async fn handle_ai_clear_cache(State(state): State<Arc<AppState>>) -> Response {
    let settings = state.ai.clear_cache();
    ai_no_store_json(StatusCode::OK, &settings)
}

#[derive(Deserialize)]
pub struct CochangeHttpQuery {
    pub kind: Option<String>,
    pub entity: Option<String>,
    pub rev: Option<String>,
    pub commits: Option<usize>,
    pub min_support: Option<usize>,
    pub limit: Option<usize>,
}

pub async fn handle_cochange(
    State(state): State<Arc<AppState>>,
    Query(query): Query<CochangeHttpQuery>,
) -> Result<Json<prebase_git::cochange::HistoricalAssociationResponse>, (StatusCode, String)> {
    use prebase_git::cochange::{
        query_cochange, sample_first_parent_history, CochangeEntityKind, CochangeQuery,
        COCHANGE_POLICY_VERSION, DEFAULT_COCHANGE_LIMIT, DEFAULT_COMMIT_WINDOW,
        DEFAULT_MAX_CHANGED_PATHS, DEFAULT_MIN_SUPPORT, MAX_COCHANGE_LIMIT, MAX_COMMIT_WINDOW,
    };

    let entity_kind = match query.kind.as_deref() {
        None | Some("file") => CochangeEntityKind::File,
        Some("area") => CochangeEntityKind::Area,
        Some(_) => {
            return Err((
                StatusCode::BAD_REQUEST,
                "Invalid kind (expected 'file' or 'area')".to_string(),
            ))
        }
    };
    let canonical_entity_id = query
        .entity
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    if entity_kind == CochangeEntityKind::File && canonical_entity_id.is_none() {
        return Err((
            StatusCode::BAD_REQUEST,
            "Query parameter 'entity' is required when kind=file".to_string(),
        ));
    }

    let git = state.git_engine.clone();
    let rev_input = query
        .rev
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let git_for_rev = git.clone();
    let (anchor_commit, shallow_key) = tokio::task::spawn_blocking(move || {
        if !git_for_rev.is_git_repository() {
            return Err(prebase_git::GitError::NotAGitRepository(
                git_for_rev.root_path().to_path_buf(),
            ));
        }
        let commit = if let Some(ref r) = rev_input {
            git_for_rev.resolve_revision(r).map(|res| res.commit_id)?
        } else {
            git_for_rev.get_head_commit().ok_or_else(|| {
                prebase_git::GitError::InvalidRevision("No committed HEAD found".into())
            })?
        };
        let shallow = git_for_rev
            .shallow_state_marker()
            .unwrap_or_else(|| "full".to_string());
        Ok::<(String, String), prebase_git::GitError>((commit, shallow))
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Git worker failed".to_string(),
        )
    })?
    .map_err(|e| match e {
        prebase_git::GitError::NotAGitRepository(_) => (
            StatusCode::NOT_FOUND,
            "Repository has no Git history".to_string(),
        ),
        other => (
            StatusCode::BAD_REQUEST,
            format!("Invalid revision: {other}"),
        ),
    })?;

    // Analyze/fetch immutable snapshot at the pinned anchor commit (never working tree!)
    let analysis = state.get_or_analyze_revision(&anchor_commit).await?;
    let snapshot = &analysis.snapshot;
    let anchor_files: Vec<String> = snapshot
        .nodes
        .iter()
        .map(|n| n.relative_path.clone())
        .collect();
    let repository_id = snapshot.repository_id.clone();

    if entity_kind == CochangeEntityKind::File {
        if let Some(ref eid) = canonical_entity_id {
            if !anchor_files.iter().any(|f| f == eid) {
                return Err((
                    StatusCode::NOT_FOUND,
                    format!("File '{eid}' does not exist in pinned commit {anchor_commit}"),
                ));
            }
        }
    }

    let requested_commits = query
        .commits
        .unwrap_or(DEFAULT_COMMIT_WINDOW)
        .clamp(1, MAX_COMMIT_WINDOW);
    let min_support = query
        .min_support
        .unwrap_or(DEFAULT_MIN_SUPPORT)
        .clamp(1, 100);
    let limit = query
        .limit
        .unwrap_or(DEFAULT_COCHANGE_LIMIT)
        .clamp(1, MAX_COCHANGE_LIMIT);

    let cache_key = format!(
        "cochange:{}:{}:{}:{}:{}:{}",
        state.canonical_root.display(),
        anchor_commit,
        COCHANGE_POLICY_VERSION,
        requested_commits,
        DEFAULT_MAX_CHANGED_PATHS,
        shallow_key
    );

    let permit = state
        .revision_semaphore
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "Co-change worker busy".to_string(),
            )
        })?;

    let cq = CochangeQuery {
        entity_kind,
        canonical_entity_id,
        requested_commits,
        min_support,
        limit,
        max_changed_paths: DEFAULT_MAX_CHANGED_PATHS,
    };

    let state_clone = state.clone();
    let anchor_clone = anchor_commit.clone();
    let files_clone = anchor_files;
    let response = tokio::task::spawn_blocking(move || -> Result<prebase_git::cochange::HistoricalAssociationResponse, (StatusCode, String)> {
        let _permit = permit;
        let cached_sample = state_clone.cochange_sample_cache.lock().unwrap().get(&cache_key);
        let sample = if let Some(s) = cached_sample {
            s
        } else {
            let built = sample_first_parent_history(
                &state_clone.git_engine,
                &anchor_clone,
                &files_clone,
                requested_commits,
                DEFAULT_MAX_CHANGED_PATHS,
                &prebase_core::scanner::RepositoryScanner::is_excluded_relative_path,
            )
            .map_err(|e| {
                (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    format!("Co-change sample unavailable: {e}"),
                )
            })?;
            let arc = Arc::new(built);
            let approx_bytes = arc.approx_bytes();
            state_clone
                .cochange_sample_cache
                .lock()
                .unwrap()
                .insert_with_bytes(cache_key, arc.clone(), approx_bytes);
            arc
        };

        Ok(query_cochange(
            &sample,
            &repository_id,
            &cq,
            &prebase_core::get_area_id_for_path,
        ))
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Co-change worker failed".to_string(),
        )
    })??;

    Ok(Json(response))
}
