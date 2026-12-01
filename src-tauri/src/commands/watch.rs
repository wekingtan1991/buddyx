//! 目录监听命令（票 #14）。
//!
//! 前端只声明「当前关心哪些目录」，路径解析、订阅、去抖与降级都在
//! `fs::watch`。命令本身是异步的：网络盘订阅可能阻塞数秒，放在阻塞线程池
//! 里等，绝不占住异步运行时或 UI。

use std::sync::Arc;

use tauri::State;

use crate::contract::{DirTarget, IpcError};
use crate::fs::watch::WatchService;

/// 替换当前监听目标清单（声明式，空数组表示全部停止）。
///
/// # 错误
/// 目标超过上限或不合契约返回 `CONTRACT_VIOLATION`；监听线程不可用返回
/// `IO_ERROR`。单个目录订阅失败不报错，经 `DirectoryChange.degraded` 通知。
#[tauri::command]
pub async fn set_watched_directories(
    watch: State<'_, Arc<WatchService>>,
    targets: Vec<DirTarget>,
) -> Result<(), IpcError> {
    let service = Arc::clone(&watch);
    tauri::async_runtime::spawn_blocking(move || service.set_targets(targets))
        .await
        .unwrap_or_else(|_| Err(IpcError::io_error("ipc.error.watchUnavailable")))
}
