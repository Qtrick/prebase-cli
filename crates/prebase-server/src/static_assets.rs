use std::borrow::Cow;
use std::sync::Arc;

use axum::{
    body::Body,
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};

/// Provider for serving compiled frontend assets (embedded in release, disk-backed in dev/tests).
pub trait StaticAssetProvider: Send + Sync + 'static {
    fn get(&self, path: &str) -> Option<Cow<'static, [u8]>>;
    fn is_safe_path(&self, asset_path: &str) -> bool {
        let _ = asset_path;
        true
    }
}

/// Disk-backed asset provider reading from `CARGO_MANIFEST_DIR/dist` with symlink and traversal guards.
pub struct DiskAssetProvider;

impl StaticAssetProvider for DiskAssetProvider {
    fn get(&self, path: &str) -> Option<Cow<'static, [u8]>> {
        if !is_safe_disk_asset_path(path) {
            return None;
        }
        let dist_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("dist");
        let candidate = dist_root.join(path);
        std::fs::read(candidate).ok().map(Cow::Owned)
    }

    fn is_safe_path(&self, asset_path: &str) -> bool {
        is_safe_disk_asset_path(asset_path)
    }
}

/// Default disk-backed provider used when `prebase-server` is started directly (e.g., integration tests).
pub fn default_asset_provider() -> Arc<dyn StaticAssetProvider> {
    Arc::new(DiskAssetProvider)
}

/// Returns true if the frontend entrypoint (`index.html`) is available on disk.
pub fn has_frontend_assets() -> bool {
    has_frontend_assets_with_provider(&DiskAssetProvider)
}

/// Returns true if the frontend entrypoint (`index.html`) is available from the given provider.
pub fn has_frontend_assets_with_provider(provider: &dyn StaticAssetProvider) -> bool {
    provider.is_safe_path("index.html") && provider.get("index.html").is_some()
}

/// Verify that the resolved file under `CARGO_MANIFEST_DIR/dist` is a regular file
/// and not a symlink escaping the trusted `dist/` directory.
pub fn is_safe_disk_asset_path(asset_path: &str) -> bool {
    if asset_path.is_empty()
        || asset_path.contains('\0')
        || asset_path.starts_with('/')
        || asset_path.starts_with('\\')
    {
        return false;
    }
    let rel = std::path::Path::new(asset_path);
    if rel.components().any(|c| {
        matches!(
            c,
            std::path::Component::ParentDir
                | std::path::Component::RootDir
                | std::path::Component::Prefix(_)
        )
    }) {
        return false;
    }

    let dist_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("dist");
    let Ok(canonical_root) = std::fs::canonicalize(&dist_root) else {
        return false;
    };
    let candidate = dist_root.join(rel);
    let Ok(meta) = std::fs::symlink_metadata(&candidate) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return false;
    }
    let Ok(canonical_candidate) = std::fs::canonicalize(&candidate) else {
        return false;
    };
    canonical_candidate.starts_with(&canonical_root)
}

/// Returns true if the path contains a file extension typical of static frontend assets.
fn is_static_asset_path(path: &str) -> bool {
    let p = std::path::Path::new(path);
    if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
        let ext_lower = ext.to_ascii_lowercase();
        matches!(
            ext_lower.as_str(),
            "js" | "mjs"
                | "cjs"
                | "css"
                | "map"
                | "json"
                | "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "svg"
                | "ico"
                | "webp"
                | "avif"
                | "woff"
                | "woff2"
                | "ttf"
                | "eot"
                | "wasm"
                | "txt"
                | "xml"
                | "webmanifest"
        ) || mime_guess::from_path(path).first().is_some()
    } else {
        false
    }
}

pub async fn serve_static_asset(path: &str) -> Response {
    serve_static_asset_with_provider(path, &DiskAssetProvider).await
}

pub async fn serve_static_asset_with_provider(
    path: &str,
    provider: &dyn StaticAssetProvider,
) -> Response {
    let clean_path = path.trim_start_matches('/');

    // 1. Path traversal and malformed path rejection
    if clean_path.contains("..") || clean_path.contains('\0') {
        return StatusCode::BAD_REQUEST.into_response();
    }

    // 2. API routes should never fall back to static assets or index.html
    if clean_path.starts_with("api/") || clean_path == "api" {
        return StatusCode::NOT_FOUND.into_response();
    }

    // 3. Direct match in assets
    let asset_path = if clean_path.is_empty() {
        "index.html"
    } else {
        clean_path
    };

    if provider.is_safe_path(asset_path) {
        if let Some(data) = provider.get(asset_path) {
            let mime = if asset_path == "index.html" {
                mime_guess::mime::TEXT_HTML_UTF_8
            } else {
                mime_guess::from_path(asset_path).first_or_octet_stream()
            };
            return Response::builder()
                .status(StatusCode::OK)
                .header(
                    header::CONTENT_TYPE,
                    HeaderValue::from_str(mime.as_ref())
                        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
                )
                .header(header::CACHE_CONTROL, "no-cache")
                .body(Body::from(data))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
        }
    }

    // 4. If a static asset with a file extension was requested but not found, return 404 NOT FOUND
    // rather than returning index.html with the wrong MIME type!
    if is_static_asset_path(clean_path) {
        return StatusCode::NOT_FOUND.into_response();
    }

    // 5. SPA fallback: Document navigation routes (paths without file extensions)
    // fall back to index.html with explicit text/html MIME type.
    if provider.is_safe_path("index.html") {
        if let Some(index_data) = provider.get("index.html") {
            return Response::builder()
                .status(StatusCode::OK)
                .header(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("text/html; charset=utf-8"),
                )
                .header(header::CACHE_CONTROL, "no-cache")
                .body(Body::from(index_data))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
        }
    }
    StatusCode::NOT_FOUND.into_response()
}
