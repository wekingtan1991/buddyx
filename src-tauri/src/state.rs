//! Tauri 托管状态。

use std::sync::Arc;

use crate::fs::listing::ListingService;

/// 应用级状态：单窗口下共享一份枚举缓存。
pub struct AppState {
    pub listings: Arc<ListingService>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            listings: Arc::new(ListingService::new()),
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}
