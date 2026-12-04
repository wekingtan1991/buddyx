//! Shell 图标命令（票 #14）。
//!
//! 请求只带不透明条目 id；路径解析、Shell 调用、缓存都留在 `fs::icons`，
//! 命令层不接触路径，也不把图标字节塞进分页结果（ADR-0005）。

use tauri::State;

use crate::contract::{EntryIcon, EntryIconRequest, IpcError};
use crate::state::AppState;

/// 按条目 id 取一张 Shell 图标。
///
/// 取图在专用 COM 线程执行，命令本身是异步的，不占 IPC / UI 线程；失败返回
/// `is_fallback: true`，前端继续用类型映射字形，绝不空块。
#[tauri::command]
pub async fn get_entry_icon(
    state: State<'_, AppState>,
    request: EntryIconRequest,
) -> Result<EntryIcon, IpcError> {
    let icons = state.icons.clone();
    icons.icon(&request).await
}
