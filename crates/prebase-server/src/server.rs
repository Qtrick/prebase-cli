use axum::{
    extract::DefaultBodyLimit,
    http::StatusCode,
    middleware,
    routing::{delete, get, post},
    Router,
};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tracing::info;

use crate::auth::{
    generate_bootstrap_token, generate_session_token, host_and_auth_middleware,
    security_headers_middleware,
};
use crate::routes::*;
use crate::state::AppState;
use crate::static_assets::{
    has_frontend_assets_with_provider, serve_static_asset_with_provider, StaticAssetProvider,
};
use crate::watcher::{start_repo_watcher, RepoWatcherHandle};

pub struct RunningServer {
    pub port: u16,
    pub session_token: String,
    pub bootstrap_token: String,
    pub state: Arc<AppState>,
    pub shutdown_tx: oneshot::Sender<()>,
    pub server_handle: tokio::task::JoinHandle<()>,
    pub watcher_handle: Option<RepoWatcherHandle>,
}

pub fn create_router(state: Arc<AppState>) -> Router {
    let api_router = Router::new()
        .route("/health", get(handle_health))
        .route("/auth/session", post(handle_auth_session))
        .route("/auth/bootstrap", post(handle_mint_bootstrap))
        .route("/server/identity", get(handle_server_identity))
        .route("/server/shutdown", post(handle_server_shutdown))
        .route("/workspace/navigate", post(handle_workspace_navigate))
        .route("/workspace/ack", post(handle_workspace_ack))
        .route("/workspace/disconnect", post(handle_workspace_disconnect))
        .route("/status", get(handle_status))
        .route("/repository", get(handle_repository))
        .route("/network", get(handle_network))
        .route("/insights", get(handle_insights))
        .route("/impact/*file_id", get(handle_file_impact))
        .route("/dependency-path", get(handle_dependency_path))
        .route("/files", get(handle_search_files))
        .route("/files/*file_id", get(handle_inspect_file))
        .route("/checks/*file_id", get(handle_related_checks))
        .route("/cochange", get(handle_cochange))
        .route("/edges/*edge_id", get(handle_inspect_edge))
        .route("/source/*file_path", get(handle_get_source))
        .route("/history", get(handle_history))
        .route("/history/search", get(handle_history_search))
        .route("/commits/*hash", get(handle_commit_details))
        .route("/file-history", get(handle_file_history))
        .route("/git/status", get(handle_git_status))
        .route("/git/branches", get(handle_git_branches))
        .route("/git/resolve", get(handle_git_resolve))
        .route("/git/compare", get(handle_git_compare))
        .route(
            "/git/compare/architecture",
            get(crate::architecture::handle_architecture_compare),
        )
        .route(
            "/git/compare/multi-branch",
            axum::routing::post(crate::architecture::handle_multi_branch_compare)
                .layer(axum::extract::DefaultBodyLimit::max(64 * 1024)),
        )
        .route(
            "/git/compare/similarity",
            axum::routing::post(crate::architecture::handle_branch_similarity)
                .layer(axum::extract::DefaultBodyLimit::max(64 * 1024)),
        )
        .route("/git/compare/commits", get(handle_git_compare_commits))
        .route("/git/compare/commit", get(handle_git_compare_commit))
        .route(
            "/git/compare/membership",
            post(handle_git_compare_membership).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route(
            "/git/compare/history-graph",
            post(handle_git_compare_history_graph).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route(
            "/git/compare/patch-matches",
            post(handle_git_compare_patch_matches).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route("/git/compare/diff", get(handle_git_compare_diff))
        .route("/events", get(handle_events))
        .nest(
            "/ai",
            Router::new()
                .route(
                    "/settings",
                    get(handle_ai_get_settings).post(handle_ai_update_settings),
                )
                .route(
                    "/credentials",
                    post(handle_ai_set_credentials).delete(handle_ai_delete_credentials),
                )
                .route("/models", post(handle_ai_list_models))
                .route("/prepare", post(handle_ai_prepare))
                .route("/execute", post(handle_ai_execute))
                .route("/execute/stream", post(handle_ai_execute_stream))
                .route("/cancel", post(handle_ai_cancel))
                .route("/cache", delete(handle_ai_clear_cache))
                .layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .fallback(|| async { (StatusCode::NOT_FOUND, "Endpoint not found") });

    let asset_provider = state.asset_provider.clone();
    Router::new()
        .nest("/api/v1", api_router)
        .fallback(move |req: axum::extract::Request| {
            let asset_provider = asset_provider.clone();
            async move {
                serve_static_asset_with_provider(req.uri().path(), asset_provider.as_ref()).await
            }
        })
        .layer(middleware::from_fn_with_state(
            state.clone(),
            host_and_auth_middleware,
        ))
        .layer(middleware::from_fn(security_headers_middleware))
        .with_state(state)
}

pub async fn start_server(
    root_path: PathBuf,
    repo_name: String,
    repo_id: String,
    port: Option<u16>,
    watch_filesystem: bool,
) -> Result<RunningServer, Box<dyn std::error::Error + Send + Sync>> {
    start_server_with_assets(root_path, repo_name, repo_id, port, watch_filesystem, None).await
}

pub async fn start_server_with_assets(
    root_path: PathBuf,
    repo_name: String,
    repo_id: String,
    port: Option<u16>,
    watch_filesystem: bool,
    asset_provider: Option<Arc<dyn StaticAssetProvider>>,
) -> Result<RunningServer, Box<dyn std::error::Error + Send + Sync>> {
    let provider = asset_provider.unwrap_or_else(crate::static_assets::default_asset_provider);
    if !has_frontend_assets_with_provider(provider.as_ref()) {
        return Err(
            "PreBase frontend assets are missing (crates/prebase-server/dist/index.html not found). Run ./scripts/build.sh --dev from the PreBase checkout."
                .into(),
        );
    }

    let bind_addr = SocketAddr::from(([127, 0, 0, 1], port.unwrap_or(0)));
    let listener = TcpListener::bind(bind_addr).await?;
    let local_addr = listener.local_addr()?;
    let allocated_port = local_addr.port();

    let session_token = generate_session_token();
    let bootstrap_token = generate_bootstrap_token();
    let state = Arc::new(
        AppState::new(
            root_path.clone(),
            repo_name,
            repo_id,
            session_token.clone(),
            Some(bootstrap_token.clone()),
            allocated_port,
            watch_filesystem,
        )
        .with_asset_provider(provider),
    );

    info!("PreBase server listening on http://127.0.0.1:{allocated_port}");

    let app = create_router(state.clone());
    let (shutdown_tx, shutdown_rx) = oneshot::channel();
    let state_shutdown = state.clone();
    let shutdown_notify = state.shutdown_notify.clone();

    let server_handle = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                tokio::select! {
                    _ = shutdown_rx => {}
                    _ = shutdown_notify.notified() => {}
                }
                info!("Server received shutdown signal");
                state_shutdown.set_shutting_down();
            })
            .await
            .unwrap_or_else(|e| tracing::error!("Server error: {e}"));
    });

    let watcher_handle = if watch_filesystem {
        match start_repo_watcher(state.clone()) {
            Ok(handle) => {
                info!("Filesystem watcher active for {}", root_path.display());
                Some(handle)
            }
            Err(e) => {
                tracing::warn!("Failed to initialize filesystem watcher: {e}");
                state.set_watcher_health(prebase_core::model::WatcherHealth::Degraded);
                None
            }
        }
    } else {
        None
    };

    Ok(RunningServer {
        port: allocated_port,
        session_token,
        bootstrap_token,
        state,
        shutdown_tx,
        server_handle,
        watcher_handle,
    })
}
