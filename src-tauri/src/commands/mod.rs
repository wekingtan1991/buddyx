//! IPC 命令集合：每个子模块对应一类前端意图。

use crate::contract::IpcError;

pub mod clipboard;
pub mod directory;
pub mod drag;
pub mod external_tools;
pub mod icons;
pub mod mutations;
pub mod open;
pub mod operations;
pub mod properties;
pub mod scheduler;
pub mod settings;
pub mod thumbnails;
pub mod updater;
pub mod watch;

/// 把一个阻塞任务搬到后台线程池执行，并统一转换 join 失败。
///
/// 目录扫描、回收站批量删除与区间物化都是同步 IO，占着异步调度线程会让整个
/// IPC 排队（ADR-0005）；join 失败只可能是任务内部 panic，对外统一成
/// `ioError`，原始信息留给本地诊断。
async fn run_blocking<T, F>(task: F) -> Result<T, IpcError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, IpcError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| {
            buddyx_diag!("[buddyx][command] blocking task failed: {error}");
            IpcError::io_error("ipc.error.ioError")
        })?
}
