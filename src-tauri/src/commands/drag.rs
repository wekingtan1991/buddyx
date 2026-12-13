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
    DragDropPosition, DragEffect, DragOverNotice, DropPathsRequest, IpcError, OperationAccepted,
    OperationKind, SourceSelectionRequest, StartDragAccepted,
};
use crate::fs::drag::{self, DragPathRegistry};
use crate::fs::ole_drag;
use crate::fs::paths;
use crate::state::AppState;

use super::operations::launch_operation;
use super::run_blocking;

/// 拖入摘要事件名；与 TS 镜像的 `dragInSummary` 对应。
pub const DRAG_IN_SUMMARY_EVENT: &str = "buddyx://drag-in-summary";

/// 拖入悬停事件名（票 225）；与 TS 镜像的 `dragOver` 对应。
pub const DRAG_OVER_EVENT: &str = "buddyx://drag-over";

/// 拦截到的 `DragDrop::Over` / `DragDrop::Leave`（票 225）：只转发落点坐标给
/// 前端做命中高亮，`None` 表示拖拽已离开（清高亮）。仅坐标，无路径；高频
/// 事件发不出去只影响高亮及时性，留诊断痕迹即可（§3.3）。
pub fn emit_drag_over(app: &AppHandle, position: Option<DragDropPosition>) {
    let notice = DragOverNotice { position };
    if let Err(error) = app.emit(DRAG_OVER_EVENT, &notice) {
        buddyx_diag!("[buddyx][drag] 悬停事件发送失败：{error}");
    }
}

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
        buddyx_diag!("[buddyx][drag] 拖入摘要事件发送失败：{error}");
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
    settings: State<'_, crate::settings::SettingsService>,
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
        Arc::clone(&state.scheduler),
        window_label,
        request.operation_id,
        kind,
        entries,
        crate::contract::ConflictPolicy::default(),
        true,
        settings.get().parallel_copy,
    )
}

/// 对外拖出：把源选择解析成真实路径后交给 OLE 拖出（票 #205）。
///
/// 路径只在 Rust 侧出现这一次；`DoDragDrop` 阻塞到松手为止，跑在独立 STA
/// 线程上，本命令立即回执（UI 不冻结）。拖出不产生 Operation、不进撤销栈、
/// 不改选中态（票 #205 AC7）；效果恒声明 `DROPEFFECT_COPY`（fs/ole_drag.rs）。
#[tauri::command]
pub async fn start_drag(
    state: State<'_, AppState>,
    request: SourceSelectionRequest,
) -> Result<StartDragAccepted, IpcError> {
    request.validate()?;

    // 区间物化与 id 验伪都是同步 IO（10 万条 = 10 万次 stat），放阻塞线程池
    // 不占异步调度；拖出期间源文件被外部改动 / 删除时这里报错可见（票 #205 AC4）。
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
    ole_drag::launch_external_drag(paths)?;
    Ok(StartDragAccepted { total })
}
