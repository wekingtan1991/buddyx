//! 单文件预览命令（票 #338）。
//!
//! 请求只带不透明条目 id；路径经可见登记表在 Rust 侧反解，判型与有界读取
//! 在 `fs::preview`。本模块不碰路径拼接，也不把系统错误文本送出 IPC。

use std::sync::Arc;

use tauri::State;

use crate::commands::run_blocking;
use crate::contract::{EntryPreview, EntryPreviewRequest, IpcError};
use crate::fs::icons::IconService;
use crate::fs::paths;
use crate::fs::preview::load_preview;
use crate::state::AppState;

/// 按条目 id 读单文件预览载荷。
///
/// 云占位文件在读取前二次核验（同取图口径），绝不触发按需召回；id 不在可见
/// 登记表（离屏 / 过期）返回 `NOT_FOUND`，前端重新枚举即可。
#[tauri::command]
pub async fn get_entry_preview(
    state: State<'_, AppState>,
    request: EntryPreviewRequest,
) -> Result<EntryPreview, IpcError> {
    request.validate()?;
    let icons: Arc<IconService> = Arc::clone(&state.icons);
    let entry_id = request.entry_id.clone();

    run_blocking(move || {
        let path = icons
            .resolve_path(&entry_id)
            .ok_or_else(|| IpcError::not_found("ipc.error.previewUnavailable"))?;
        if paths::is_placeholder(&path) {
            return Err(IpcError::not_found("ipc.error.previewUnavailable"));
        }
        let name = path
            .file_name()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_else(|| entry_id.clone());
        load_preview(&entry_id, name, &path).map_err(|error| {
            buddyx_diag!("[buddyx][preview] read failed: {error:?}");
            IpcError::io_error("ipc.error.previewUnavailable")
        })
    })
    .await
}
