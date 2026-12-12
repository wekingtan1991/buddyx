//! 属性命令层（票 #200）：`show_entry_properties` 打开系统属性页。
//!
//! 「属性」是 Shell 属性对话框（ADR-0002 允许的选择性 Shell 调用）。路径
//! 解析与 id 验伪在阻塞线程池完成（真实路径只在 Rust 侧出现，§7）；对话框
//! 本体跑在独立 STA 线程（`fs::shell_props`），本命令立即回执，绝不冻结
//! 主窗口。解析后条目被外部改动 → `entryHandleExpired` 可见报错，不静默。

use tauri::Window;

use crate::contract::{EntryPropertiesRequest, IpcError, PropertiesAccepted};
use crate::fs::shell_props;

use super::run_blocking;

/// 打开单条目的系统属性对话框（票 #200）。
///
/// 单选交互（票面拍板：多选禁用入口），契约结构上只收一条。id 验伪是
/// 同步 IO（stat + 哈希重算），放阻塞线程池不占调度；通过后把真实路径
/// 交给属性线程（`SHOP_FILEPATH` 形态）。
#[tauri::command]
pub async fn show_entry_properties(
    window: Window,
    request: EntryPropertiesRequest,
) -> Result<PropertiesAccepted, IpcError> {
    request.validate()?;

    // 宿主窗口句柄：属性页按 owner 归属 Z 序与最小化行为。HWND 是指针
    // 包装，取裸值传参即可与 fs 层的 windows 依赖解耦。
    let owner_hwnd = match window.hwnd() {
        Ok(hwnd) => hwnd.0 as isize,
        Err(error) => {
            buddyx_diag!("[buddyx][properties] 获取宿主窗口句柄失败：{error}");
            return Err(IpcError::io_error("ipc.error.propertiesFailed"));
        }
    };

    let (target, entry) = (request.target, request.entry);
    let path = run_blocking(move || {
        let resolved = crate::fs::operations::resolve_entries_for_source(
            &target,
            std::slice::from_ref(&entry),
        )?;
        resolved
            .into_iter()
            .next()
            .map(|entry| entry.source)
            .ok_or_else(|| IpcError::not_found("ipc.error.entryHandleExpired"))
    })
    .await?;

    shell_props::open_properties(&path, owner_hwnd)?;
    Ok(PropertiesAccepted {})
}
