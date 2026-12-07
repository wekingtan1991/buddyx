//! 文件打开命令（票 #188）：目录导航留前端，文件交给系统默认动作。

use crate::contract::{IpcError, OpenEntryRequest, OpenOutcome};
use crate::fs::{operations, shell_open};

use super::run_blocking;

/// 打开一个文件条目（双击 / Enter / 右键「打开」三条入口共用）。
///
/// id 验伪走既有口径（`resolve_entries_for_source`）：条目过期 / 被外部改动
/// 时报 `entryHandleExpired`，任何失败都可感知（票 #188 AC4）；真实路径只在
/// Rust 出现（coding-standards §7）。`ShellExecuteW` 是同步系统调用，放阻塞
/// 线程池，不让 IPC 排队。
#[tauri::command]
pub async fn open_entry(request: OpenEntryRequest) -> Result<OpenOutcome, IpcError> {
    request.validate()?;

    run_blocking(move || {
        let mut resolved = operations::resolve_entries_for_source(
            &request.target,
            std::slice::from_ref(&request.entry),
        )?;
        // 验证层保证单条目解析出单条路径；这里只兜住不可能的空结果。
        let entry = resolved
            .pop()
            .ok_or_else(|| IpcError::not_found("ipc.error.entryHandleExpired"))?;
        shell_open::open_file(&entry.source, request.allow_external)
    })
    .await
}
