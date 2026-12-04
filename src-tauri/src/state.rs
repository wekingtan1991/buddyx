//! Tauri 托管状态。

use std::sync::Arc;

use crate::commands::operations::OperationRegistry;
use crate::contract::DirTarget;
use crate::fs::icons::IconService;
use crate::fs::listing::ListingService;
use crate::fs::staging::StagingArea;
use crate::undo::UndoService;

/// 应用级状态：单窗口下共享一份枚举缓存、操作登记表与撤销服务。
pub struct AppState {
    pub listings: Arc<ListingService>,
    /// Shell 图标服务：可见页登记表 + 解码位图 LRU + 专用 COM 线程（票 #14）。
    pub icons: Arc<IconService>,
    /// 文件操作按 id 登记的取消标志与进度快照。
    pub operations: Arc<OperationRegistry>,
    /// 撤销栈：按窗口标签隔离（ADR-0003 补充决策）。
    pub undo: Arc<UndoService>,
    /// 覆盖撤销暂存区：会话内有效，启动时清空（票 #12）。
    pub staging: Arc<StagingArea>,
    /// 启动参数 `--open` 指定的初始目录（票 #72）；`None` 时用默认首页。
    ///
    /// 由 `lib::startup_target` 通过地址栏同一条解析路径得到，已是可信目标。
    pub startup_target: Option<DirTarget>,
}

impl AppState {
    pub fn new(startup_target: Option<DirTarget>) -> Self {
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
            icons: Arc::new(IconService::new()),
            operations: Arc::new(OperationRegistry::new()),
            undo,
            staging,
            startup_target,
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new(None)
    }
}
