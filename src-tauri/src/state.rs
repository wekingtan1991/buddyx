//! Tauri 托管状态。

use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use tauri_plugin_updater::Update;
use tokio::sync::oneshot;

use crate::commands::operations::OperationRegistry;
use crate::commands::scheduler::OperationScheduler;
use crate::contract::DirTarget;
use crate::fs::drag::DragPathRegistry;
use crate::fs::icons::IconService;
use crate::fs::listing::ListingService;
use crate::fs::staging::StagingArea;
use crate::fs::thumbnails::ThumbnailService;
use crate::undo::UndoService;

/// 应用级状态：单窗口下共享一份枚举缓存、操作登记表与撤销服务。
pub struct AppState {
    pub listings: Arc<ListingService>,
    /// Shell 图标服务：可见页登记表 + 解码位图 LRU + 专用 COM 线程（票 #14）。
    pub icons: Arc<IconService>,
    /// Shell 缩略图服务：与图标同构的可见窗口取图 + 独立像素预算 + 空闲清空（票 #59）。
    pub thumbnails: Arc<ThumbnailService>,
    /// 文件操作按 id 登记的取消标志与进度快照。
    pub operations: Arc<OperationRegistry>,
    /// 按目标卷分组的操作调度器：同卷 FIFO 串行、跨卷并行（票 #118）。
    pub scheduler: Arc<OperationScheduler>,
    /// 撤销栈：按窗口标签隔离（ADR-0003 补充决策）。
    pub undo: Arc<UndoService>,
    /// 覆盖撤销暂存区：按进程隔离的会话根，启动时只清其它残留会话（票 #12 / #133）。
    pub staging: Arc<StagingArea>,
    /// 拖拽路径句柄注册表：外部拖入 / 拖出的路径中转，按窗口隔离 + LRU（票 #206）。
    pub drag: Arc<DragPathRegistry>,
    /// 更新会话（票 #198）：pending update、下载字节与取消通道全在 Rust 侧。
    pub update: Arc<UpdateSession>,
    /// 启动参数 `--open` 指定的初始目录（票 #72）；`None` 时用默认首页。
    ///
    /// 由 `lib::startup_target` 通过地址栏同一条解析路径得到，已是可信目标。
    pub startup_target: Option<DirTarget>,
    /// `--no-entry-icons`：核心分页度量口径下前端不请求 Shell 图标（票 #129）。
    pub no_entry_icons: bool,
}

impl AppState {
    pub fn new(startup_target: Option<DirTarget>) -> Self {
        // 暂存区是增益设施：目录建不出来时降级为不可用，绝不让启动 panic
        //（票 #69 第 7 项）。覆盖仍照常执行，只是整步标记为不可撤销。
        let staging = match StagingArea::with_root(StagingArea::default_root()) {
            Ok(area) => area,
            Err(error) => {
                buddyx_diag!("[buddyx][staging] unavailable, overwrite undo disabled: {error:?}");
                StagingArea::disabled()
            }
        };
        // 会话内语义：启动时只丢弃其它进程已退出的旧会话残留，不动本会话备份
        //（票 #133；撤销栈同样不跨重启）。
        if let Err(error) = staging.clear_session() {
            buddyx_diag!("[buddyx][staging] session clear failed: {error:?}");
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
            thumbnails: Arc::new(ThumbnailService::new()),
            operations: Arc::new(OperationRegistry::new()),
            scheduler: Arc::new(OperationScheduler::new()),
            undo,
            staging,
            drag: Arc::new(DragPathRegistry::new()),
            update: Arc::new(UpdateSession::default()),
            startup_target,
            no_entry_icons: false,
        }
    }

    /// 设置前端图标开关；只影响渲染层是否请求图标，不改 IPC 命令与 DTO（票 #129）。
    pub fn with_no_entry_icons(mut self, disabled: bool) -> Self {
        self.no_entry_icons = disabled;
        self
    }

    /// 返回注入 WebView 的启动脚本，供前端在首次渲染前读取图标开关。
    ///
    /// 走 Tauri 初始化脚本而非新 IPC 命令：脚本内容是固定字面量，不含路径或
    /// 其他启动参数，避免把用户输入拼进 JavaScript。
    pub fn entry_icon_bootstrap_script(&self) -> &'static str {
        if self.no_entry_icons {
            "window.__BUDDYX_NO_ENTRY_ICONS__ = true;"
        } else {
            "window.__BUDDYX_NO_ENTRY_ICONS__ = false;"
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new(None)
    }
}

/// 三段更新命令的会话态：只在进程内有效，重启即清（撤销栈同样会话内）。
///
/// `check` 铸造 pending update，`download` 拿它取字节，`install` 消费字节；
/// 三者分开调用，绝不合并成 `downloadAndInstall()`（票 #198）。
pub struct UpdateSession {
    pub pending: Mutex<Option<Update>>,
    pub downloaded: Mutex<Option<Vec<u8>>>,
    /// 下载取消信号；发送即让 `tokio::select!` 丢弃下载 future。
    pub cancel: Mutex<Option<oneshot::Sender<()>>>,
    /// Windows 安装器启动后应用会被强制退出；置位后不再写失败留痕。
    pub exiting: Arc<AtomicBool>,
}

impl Default for UpdateSession {
    fn default() -> Self {
        Self {
            pending: Mutex::new(None),
            downloaded: Mutex::new(None),
            cancel: Mutex::new(None),
            exiting: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl UpdateSession {
    /// 开一轮新检查：丢弃上一次的 update / 字节与残留取消信号。
    pub fn reset(&self) {
        *self.pending.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self.downloaded.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self.cancel.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }
}
