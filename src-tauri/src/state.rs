//! Tauri 托管状态。

use std::sync::Arc;

use crate::commands::operations::OperationRegistry;
use crate::fs::handles::{HandleRegistry, SharedHandles};
use crate::fs::listing::ListingService;

/// 应用级状态：单窗口下共享一份枚举缓存与操作登记表。
pub struct AppState {
    pub listings: Arc<ListingService>,
    /// 枚举与操作共享的句柄表，用于把 id 反解成逻辑位置。
    pub handles: SharedHandles,
    /// 文件操作按 id 登记的取消标志与进度快照。
    pub operations: Arc<OperationRegistry>,
}

impl AppState {
    pub fn new() -> Self {
        let handles: SharedHandles = Arc::new(HandleRegistry::new());
        Self {
            listings: Arc::new(ListingService::with_handles(Arc::clone(&handles))),
            handles,
            operations: Arc::new(OperationRegistry::new()),
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}
