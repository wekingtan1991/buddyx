//! 目录浏览相关命令。

use std::sync::Arc;

use tauri::State;

use crate::contract::{BrowserHome, DirListingPage, DirListingRequest, IpcError};
use crate::fs::roots;
use crate::state::AppState;

/// 返回可用浏览根与默认打开的目录。
#[tauri::command]
pub fn get_browser_home() -> BrowserHome {
    roots::browser_home()
}

/// 按页枚举目录条目。
///
/// # 参数
/// `request` 只描述意图：根标识 + 相对片段 + 分页 + 排序。真实路径由后端拼装，
/// 前端不传、也不该传路径字符串（coding-standards §7）。
///
/// # 错误
/// 契约校验失败返回 `CONTRACT_VIOLATION`；目标不存在 / 无权限 / IO 失败分别
/// 映射到对应错误码，错误里不带路径。
///
/// # 线程
/// 扫描 10 万项目录是阻塞 IO，放到阻塞线程池执行，避免卡住异步运行时。
#[tauri::command]
pub async fn list_directory_page(
    state: State<'_, AppState>,
    request: DirListingRequest,
) -> Result<DirListingPage, IpcError> {
    let listings = Arc::clone(&state.listings);
    tauri::async_runtime::spawn_blocking(move || listings.page(&request))
        .await
        .unwrap_or_else(|_| Err(IpcError::io_error("ipc.error.ioError")))
}
