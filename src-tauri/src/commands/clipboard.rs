//! OS 剪贴板承载（票 #205 / #200 / #336）：应用内复制同步写 `CF_HDROP`，
//! 「复制路径」同步写 `CF_UNICODETEXT` 文本；粘贴自读 OS 剪贴板落共用管线。
//!
//! `Ctrl+C` 走既有应用内剪贴板逻辑的同时调用本命令；OS 剪贴板写入失败不致命
//! （回执 `osClipboard = false` 由前端提示），解析失败（条目过期 / 被外部改动）
//! 必须报错可见（票 #205 AC4）。真实路径只在 Rust 侧出现这一次（§7）。

use std::sync::Arc;

use tauri::{AppHandle, State, Window};

use crate::contract::{
    ClipboardCopyOutcome, ClipboardPasteOutcome, ClipboardPasteRequest, DragEffect,
    EntryPathsOutcome, IpcError, OperationKind, SourceSelectionRequest,
};
use crate::fs::{clipboard as fs_clipboard, ole_drag};
use crate::state::AppState;

use super::operations::launch_operation;
use super::run_blocking;

/// 源选择 → 真实路径清单（复制与剪切共用，票 #205 / #336）。
///
/// 区间物化与 id 验伪都是同步 IO，放阻塞线程池；解析出的条目过期 / 被外部
/// 改动时按既有口径报错（`entryHandleExpired` / `entryMismatch`）。
async fn resolve_source_paths(
    state: &State<'_, AppState>,
    request: SourceSelectionRequest,
) -> Result<Vec<std::path::PathBuf>, IpcError> {
    request.validate()?;
    let listings = Arc::clone(&state.listings);
    run_blocking(move || {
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
    .await
}

/// 把源选择写进 OS 剪贴板（`CF_HDROP` + 复制声明）：无鼠标用户 `Ctrl+C` 后可在
/// Explorer / 微信等任意落点粘贴（票 #205 AC8 键盘等价拖出入口）。
#[tauri::command]
pub async fn copy_entries_to_clipboard(
    state: State<'_, AppState>,
    request: SourceSelectionRequest,
) -> Result<ClipboardCopyOutcome, IpcError> {
    let paths = resolve_source_paths(&state, request).await?;

    let total = paths.len() as u32;
    // 写失败不致命：应用内复制已生效，`osClipboard = false` 让前端提示即可。
    let os_clipboard = ole_drag::write_file_payload_to_clipboard(
        &paths,
        DragEffect::Copy,
        "ipc.error.clipboardCopyFailed",
    )
    .is_ok();
    Ok(ClipboardCopyOutcome {
        total,
        os_clipboard,
    })
}

/// 把源选择写进 OS 剪贴板并声明剪切（票 #336）：`Preferred DropEffect = MOVE`。
///
/// `Ctrl+X` 与外部程序双向互通：Explorer 粘贴我们的剪切载荷会执行剪切，
/// 反过来我们粘贴 Explorer 的剪切载荷也按移动交付（`fs::clipboard::resolve_effect`）。
/// 应用内剪切载荷由前端照旧记账，OS 写失败不致命（`osClipboard = false` 由
/// 前端提示）；选区解析失败按既有口径报错可见。
#[tauri::command]
pub async fn cut_entries_to_clipboard(
    state: State<'_, AppState>,
    request: SourceSelectionRequest,
) -> Result<ClipboardCopyOutcome, IpcError> {
    let paths = resolve_source_paths(&state, request).await?;

    let total = paths.len() as u32;
    let os_clipboard = ole_drag::write_file_payload_to_clipboard(
        &paths,
        DragEffect::Move,
        "ipc.error.clipboardCutFailed",
    )
    .is_ok();
    Ok(ClipboardCopyOutcome {
        total,
        os_clipboard,
    })
}

/// 复制路径（票 #200）：把源选择的真实路径按行写进 OS 剪贴板文本。
///
/// 请求复用源选择描述（显式清单 / 视图区间二选一）；行序与列表当前排序
/// 一致（区间物化保持行号顺序）。真实路径只在 Rust 侧出现这一次（§7），
/// 回执只有条目名清单——前端提示用，不带路径。选区解析失败按既有口径
/// 报错可见；剪贴板写失败不致命（`osClipboard = false` 由前端提示）。
#[tauri::command]
pub async fn copy_entry_paths(
    state: State<'_, AppState>,
    request: SourceSelectionRequest,
) -> Result<EntryPathsOutcome, IpcError> {
    request.validate()?;

    let listings = Arc::clone(&state.listings);
    let resolved = run_blocking(move || {
        let entries = match request.range {
            Some(range) => listings.resolve_range(&request.source, &range)?,
            None => request.entries,
        };
        crate::fs::operations::resolve_entries_for_source(&request.source, &entries)
    })
    .await?;

    let total = resolved.len() as u32;
    let names: Vec<String> = resolved.iter().map(|entry| entry.name.clone()).collect();
    // CRLF 换行：Windows 粘贴到记事本 / Explorer 地址栏的行序约定。
    let text = resolved
        .iter()
        .map(|entry| entry.source.to_string_lossy().to_string())
        .collect::<Vec<_>>()
        .join("\r\n");
    let os_clipboard = ole_drag::copy_text_to_clipboard(&text).is_ok();
    Ok(EntryPathsOutcome {
        total,
        os_clipboard,
        names,
    })
}

/// 从 OS 剪贴板粘贴文件（票 #336）：读 `CF_HDROP` + `Preferred DropEffect`
/// 后落进与 F5 / 拖入完全一致的 copy/move 共用管线。
///
/// 冲突固定「跳过并汇总」（票 #207）；OS 剪贴板没有文件内容、或全部来源就
/// 在落点目录本身时回执 `total = 0`（前端据此回退应用内载荷，#347 再补
/// 同目录「复制副本」）。剪切粘贴受理即清空 OS 剪贴板——Explorer 同口径：
/// 剪切的文件贴走后剪贴板失效，重复 `Ctrl+V` 静默无事可做。
#[tauri::command]
pub async fn paste_entries_from_clipboard(
    window: Window,
    app: AppHandle,
    state: State<'_, AppState>,
    settings: State<'_, crate::settings::SettingsService>,
    request: ClipboardPasteRequest,
) -> Result<ClipboardPasteOutcome, IpcError> {
    request.validate()?;
    let window_label = window.label().to_owned();
    let operation_id = request.operation_id.clone();

    // 剪贴板读取 + 逐条 stat 都是同步 IO，放阻塞线程池不占异步调度（§3.3）。
    let plan = run_blocking(move || {
        let destination_root = crate::fs::roots::resolve_target(&request.destination)?;
        let Some(payload) = ole_drag::read_file_payload()? else {
            return Ok(None);
        };
        let effect = fs_clipboard::resolve_effect(payload.preferred_effect);
        fs_clipboard::resolve_paste(&payload.paths, &destination_root, effect)
    })
    .await?;

    let Some(plan) = plan else {
        return Ok(ClipboardPasteOutcome {
            operation_id,
            total: 0,
            effect: DragEffect::Copy,
        });
    };
    let effect = if plan.kind == OperationKind::Move {
        DragEffect::Move
    } else {
        DragEffect::Copy
    };
    let total = u32::try_from(plan.entries.len()).unwrap_or(u32::MAX);

    // 剪切即消费：清空失败不致命——剪切照常落盘，最坏是重复 `Ctrl+V` 对已
    // 搬走的源报「源已不存在」，与 Explorer 的失效语义方向一致。
    if plan.kind == OperationKind::Move {
        let _ = ole_drag::clear_clipboard();
    }

    launch_operation(
        app,
        Arc::clone(&state.operations),
        Arc::clone(&state.undo),
        Arc::clone(&state.staging),
        Arc::clone(&state.scheduler),
        window_label,
        operation_id.clone(),
        plan.kind,
        plan.entries,
        crate::contract::ConflictPolicy::default(),
        true,
        settings.get().parallel_copy,
    )?;

    Ok(ClipboardPasteOutcome {
        operation_id,
        total,
        effect,
    })
}

/// OS 剪贴板当前是否挂着文件载荷（票 #336）：右键「粘贴」项的可用性依据。
///
/// 只做格式可用性快查（不需要打开剪贴板、不读内容），失败按 false 处理——
/// 按钮宁缺勿滥。
#[tauri::command]
pub fn clipboard_has_files() -> Result<bool, IpcError> {
    Ok(ole_drag::clipboard_has_file_payload())
}
