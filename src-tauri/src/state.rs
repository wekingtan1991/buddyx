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
        // 暂存区是增益设施：目录建不出来时降级为不可用，绝不让启动 panic
        //（票 #69 第 7 项）。覆盖仍照常执行，只是整步标记为不可撤销。
        let staging = match StagingArea::with_root(StagingArea::default_root()) {
            Ok(area) => area,
            Err(error) => {
                eprintln!("[buddyx][staging] unavailable, overwrite undo disabled: {error:?}");
                StagingArea::disabled()
            }
        };
        // 会话内语义：每次启动丢弃上一会话残留（撤销栈同样不跨重启）。
        if let Err(error) = staging.clear_session() {
            eprintln!("[buddyx][staging] session clear failed: {error:?}");
        }
        let staging = Arc::new(staging);
        // 撤销步被挤出 20 步栈时，同步丢弃它引用的覆盖备份，避免磁盘泄漏。
        let evict_staging = Arc::clone(&staging);
        let undo = Arc::new(UndoService::new().with_evict_hook(Arc::new(move |step| {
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
        })));
        // 反方向（票 #69）：备份被暂存区淘汰时，摘除/降级引用它的撤销步。
        // 用 Weak 打破 staging ↔ undo 的循环引用。
        let weak_undo = Arc::downgrade(&undo);
        staging.set_evict_hook(Arc::new(move |keys| {
            if let Some(undo) = weak_undo.upgrade() {
                undo.evict_staging_keys(keys);
            }
        }));

        Self {
            listings: Arc::new(ListingService::new()),
            operations: Arc::new(OperationRegistry::new()),
            undo,
            staging,
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}
