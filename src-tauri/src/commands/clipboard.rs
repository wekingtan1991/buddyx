//! OS 剪贴板承载（票 #205）：应用内复制同步写 `CF_HDROP`，补齐键盘等价入口。
//!
//! `Ctrl+C` 走既有应用内剪贴板逻辑的同时调用本命令；OS 剪贴板写入失败不致命
//! （回执 `osClipboard = false` 由前端提示），解析失败（条目过期 / 被外部改动）
//! 必须报错可见（票 #205 AC4）。真实路径只在 Rust 侧出现这一次（§7）。

use std::sync::Arc;

use tauri::State;

use crate::contract::{ClipboardCopyOutcome, IpcError, SourceSelectionRequest};
use crate::fs::ole_drag;
use crate::state::AppState;

use super::run_blocking;

/// 把源选择写进 OS 剪贴板（`CF_HDROP`）：无鼠标用户 `Ctrl+C` 后可在
/// Explorer / 微信等任意落点粘贴（票 #205 AC8 键盘等价拖出入口）。
///
/// 区间物化与 id 验伪都是同步 IO，放阻塞线程池；解析出的条目过期 / 被外部
/// 改动时按既有口径报错（`entryHandleExpired` / `entryMismatch`）。
#[tauri::command]
pub async fn copy_entries_to_clipboard(
    state: State<'_, AppState>,
    request: SourceSelectionRequest,
) -> Result<ClipboardCopyOutcome, IpcError> {
    request.validate()?;

    let listings = Arc::clone(&state.listings);
    let paths = run_blocking(move || {
        let entries = match request.range {
            Some(range) => listings.resolve_range(&request.source, &range)?,
            None => request.entries,
        };
        let resolved =
            crate::fs::operations::resolve_entries_for_source(&request.source, &entries)?;
        Ok::<_, IpcError>(
            resolved
                .into_iter()
                .map(|entry| entry.source)
                .collect::<Vec<_>>(),
        )
    })
    .await?;

    let total = paths.len() as u32;
    // 写失败不致命：应用内复制已生效，`osClipboard = false` 让前端提示即可。
    let os_clipboard = ole_drag::copy_paths_to_clipboard(&paths).is_ok();
    Ok(ClipboardCopyOutcome {
        total,
        os_clipboard,
    })
}
