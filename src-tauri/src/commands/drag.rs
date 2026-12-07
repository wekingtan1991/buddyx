//! 拖入命令层：`DragDrop` 拦截的摘要事件 + `drop_paths` 落盘（票 #206）。
//!
//! 真实路径只在 `WindowEvent::DragDrop` 里出现一次，lib.rs 拦截后立即调本层
//! 句柄化；前端只见摘要与句柄（coding-standards §7）。落盘复用
//! `operations::launch_operation` 共用管线：进度 / 取消 / 撤销行为与 F5 复制
//! 完全一致（票 #207 拍板口径——拖入默认复制、`Ctrl` 反转、同名跳过并汇总）。

use std::path::PathBuf;
use std::sync::Arc;

use tauri::{AppHandle, Emitter, State, Window};

use crate::contract::{
    DragDropPosition, DragEffect, DropPathsRequest, IpcError, OperationAccepted, OperationKind,
};
use crate::fs::drag::{self, DragPathRegistry};
use crate::fs::paths;
use crate::state::AppState;

use super::operations::launch_operation;
use super::run_blocking;

/// 拖入摘要事件名；与 TS 镜像的 `dragInSummary` 对应。
pub const DRAG_IN_SUMMARY_EVENT: &str = "buddyx://drag-in-summary";

/// 拦截到的 `DragDrop::Drop`：注册句柄并推送摘要事件（绝不把路径交给前端）。
///
/// 事件发不出去只影响「立即看到摘要」的及时性，句柄仍有效（用户重试落盘）；
/// 留诊断痕迹，不静默吞错（§3.3）。
pub fn emit_drag_in_summary(
    app: &AppHandle,
    registry: &DragPathRegistry,
    window_label: &str,
    dropped: Vec<PathBuf>,
    position: DragDropPosition,
) {
    if dropped.is_empty() {
        return;
    }
    let batch = registry.register_batch(window_label, dropped);
    if batch.handles.is_empty() {
        return;
    }
    let summary = drag::drag_in_summary(&batch, position);
    if let Err(error) = app.emit(DRAG_IN_SUMMARY_EVENT, &summary) {
        eprintln!("[buddyx][drag] 拖入摘要事件发送失败：{error}");
    }
}

/// 拖入落盘：句柄反查回真实路径后走既有复制/移动管线（票 #206）。
///
/// 同名冲突按拍板固定「跳过并汇总」（票 #207），没有逐项对话框；冲突策略
/// 因此不含覆盖，网络目的地强确认与备份降级在固定跳过策略下都不会触发。
#[tauri::command]
pub async fn drop_paths(
    window: Window,
    app: AppHandle,
    state: State<'_, AppState>,
    request: DropPathsRequest,
) -> Result<OperationAccepted, IpcError> {
    request.validate()?;
    let window_label = window.label().to_owned();

    // 句柄反查是逐个 stat（10 万拖入 = 10 万次 stat），放阻塞线程池不占调度。
    let registry = Arc::clone(&state.drag);
    let lookup_label = window_label.clone();
    let (destination_root, entries) = run_blocking(move || {
        let destination_root = crate::fs::roots::resolve_target(&request.destination)?;
        let entries =
            registry.resolve_for_drop(&lookup_label, &request.handles, &destination_root)?;
        Ok((destination_root, entries))
    })
    .await?;

    // 拖到来源目录本身（Explorer → 同一目录）：拍板口径是静默忽略，不产生
    // 任何 Step；回执 total = 0 让前端直接结束，不进进度流。
    let same_place = !entries.is_empty()
        && entries.iter().all(|entry| {
            entry
                .source
                .parent()
                .is_some_and(|parent| paths::same_path_ignoring_case(parent, &destination_root))
        });
    if same_place {
        return Ok(OperationAccepted {
            operation_id: request.operation_id,
            total: 0,
        });
    }

    let kind = match request.effect {
        DragEffect::Copy => OperationKind::Copy,
        DragEffect::Move => OperationKind::Move,
    };
    launch_operation(
        app,
        Arc::clone(&state.operations),
        Arc::clone(&state.undo),
        Arc::clone(&state.staging),
        window_label,
        request.operation_id,
        kind,
        entries,
        crate::contract::ConflictPolicy::default(),
        true,
    )
}
