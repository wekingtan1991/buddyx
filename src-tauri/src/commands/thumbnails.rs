//! Shell 缩略图命令（票 #59）。
//!
//! 请求只带不透明条目 id；路径反解、Shell 调用、LRU 与空闲清空都留在
//! `fs::thumbnails`，命令层不接触路径，也不把位图塞进分页结果（ADR-0005）。

use tauri::State;

use crate::contract::{EntryThumbnail, EntryThumbnailRequest, IpcError};
use crate::state::AppState;

/// 按条目 id 取一张 Shell 缩略图。
///
/// 取图在专用 COM 线程执行，命令本身是异步的，不占 IPC / UI 线程；失败返回
/// `is_fallback: true`，前端继续用类型映射字形，绝不空块。
#[tauri::command]
pub async fn get_entry_thumbnail(
    state: State<'_, AppState>,
    request: EntryThumbnailRequest,
) -> Result<EntryThumbnail, IpcError> {
    let thumbnails = state.thumbnails.clone();
    thumbnails.thumbnail(&request).await
}
