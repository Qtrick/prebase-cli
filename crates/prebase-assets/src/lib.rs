use std::borrow::Cow;
use std::sync::Arc;

use prebase_server::StaticAssetProvider;
use rust_embed::RustEmbed;

#[derive(RustEmbed)]
#[folder = "../prebase-server/dist/"]
pub struct FrontendAssets;

/// Embedded frontend asset provider backed by `rust-embed`.
pub struct EmbeddedAssetProvider;

impl StaticAssetProvider for EmbeddedAssetProvider {
    fn get(&self, path: &str) -> Option<Cow<'static, [u8]>> {
        #[cfg(debug_assertions)]
        if !self.is_safe_path(path) {
            return None;
        }
        FrontendAssets::get(path).map(|f| f.data)
    }

    fn is_safe_path(&self, asset_path: &str) -> bool {
        #[cfg(debug_assertions)]
        {
            prebase_server::static_assets::is_safe_disk_asset_path(asset_path)
        }
        #[cfg(not(debug_assertions))]
        {
            let _ = asset_path;
            true
        }
    }
}

/// Returns the shared embedded frontend asset provider.
pub fn embedded_asset_provider() -> Arc<dyn StaticAssetProvider> {
    Arc::new(EmbeddedAssetProvider)
}

/// Returns true if the frontend entrypoint (`index.html`) is available.
pub fn has_frontend_assets() -> bool {
    let provider = EmbeddedAssetProvider;
    provider.is_safe_path("index.html") && provider.get("index.html").is_some()
}
