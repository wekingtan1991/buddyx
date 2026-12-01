//! Tauri 托管状态。

use std::sync::Arc;

use crate::commands::operations::OperationRegistry;
use crate::fs::listing::ListingService;
use crate::fs::staging::StagingArea;
use crate::undo::UndoService;

/// 应用级状态：单窗口下共享一份枚举缓存、操作登记表与撤销服务。
pub struct AppState {
    pub listings: Arc<ListingService>,
    /// 文件操作按 id 登记的取消标志与进度快照。
    pub operations: Arc<OperationRegistry>,
    /// 撤销栈：按窗口标签隔离（ADR-0003 补充决策）。
    pub undo: Arc<UndoService>,
    /// 覆盖撤销暂存区：会话内有效，启动时清空（票 #12）。
    pub staging: Arc<StagingArea>,
}

impl AppState {
    pub fn new() -> Self {
        let staging =
            StagingArea::with_root(StagingArea::default_root()).expect("暂存区目录必须可创建");
        // 会话内语义：每次启动丢弃上一会话残留（撤销栈同样不跨重启）。
        if let Err(error) = staging.clear_session() {
            eprintln!("[buddyx][staging] session clear failed: {error:?}");
        }
        let staging = Arc::new(staging);
        // 撤销步被挤出 20 步栈时，同步丢弃它引用的覆盖备份，避免磁盘泄漏。
        let evict_staging = Arc::clone(&staging);
        let undo = UndoService::new().with_evict_hook(Arc::new(move |step| {
            use crate::undo::UndoAction;
            let keys: Vec<String> = match &step.action {
                UndoAction::RestoreOverwritten(items) => {
                    items.iter().map(|item| item.staging_key.clone()).collect()
                }
                UndoAction::OverwriteAndMoveBack { overwritten, .. } => overwritten
                    .iter()
                    .map(|item| item.staging_key.clone())
                    .collect(),
                _ => Vec::new(),
            };
            for key in keys {
                evict_staging.discard(&key);
            }
        }));

        Self {
            listings: Arc::new(ListingService::new()),
            operations: Arc::new(OperationRegistry::new()),
            undo: Arc::new(undo),
            staging,
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}
