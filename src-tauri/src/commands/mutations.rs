//! 变更命令层：删除进回收站、重命名、新建文件夹、撤销上一步。
//!
//! 删除在票 #44 后与复制/移动同构：提交后立即回执，执行在阻塞线程池跑，
//! 进度经 `buddyx://operation-progress` 推送、可用 `cancel_file_operation`
//! 取消。重命名/新建仍是单条目同步动作。路径拼装、句柄校验与撤销登记都在
//! 后端完成，前端只提交逻辑目标并刷新列表。

use std::sync::Arc;

use tauri::{AppHandle, Emitter, State, Window};

use crate::commands::operations::{OPERATION_PROGRESS_EVENT, ProgressThrottle};
use crate::contract::{
    CreateFolderRequest, DeleteProbe, DeleteRequest, DirTarget, IpcError, MutationOutcome,
    OperationAccepted, OperationKind, RenameRequest, UndoOutcome,
};
use crate::fs::listing::ListingService;
use crate::fs::media;
use crate::fs::mutations;
use crate::fs::operations;
use crate::fs::roots;
use crate::undo::UndoStep;
use crate::undo::apply as undo_apply;

use super::run_blocking;

/// 把 `range` 形式的选区物化成显式条目清单（票 #33）。
///
/// 前端只持可见窗口，Ctrl+A 覆盖的行绝大多数没加载过；`range` 让后端用枚举
/// 缓存里的**同一份**排序结果解析行号，整目录清单因此不必过 IPC（ADR-0005）。
/// 过期（指纹或 `expectedTotal` 对不上，票 #70）的错误原样上抛，由前端刷新后
/// 让用户重选。
///
/// 区间一旦解析成功，后续路径与既有 `entries` 流程完全一致——下游仍会按
/// 磁盘真实种类重算 id 验伪，行号来源不同不改变任何校验。
fn materialize_delete(
    listings: &ListingService,
    mut request: DeleteRequest,
) -> Result<DeleteRequest, IpcError> {
    if let Some(range) = request.range.take() {
        request.entries = listings.resolve_range(&request.target, &range)?;
    }
    Ok(request)
}

/// 删除前探测目标介质：前端据此弹强确认并明示「不可恢复」（票 #12）。
///
/// `GetDriveTypeW` 对断连映射盘可阻塞数秒（票 #141）：探测放阻塞线程池，
/// 用户在断连网络盘上按 Delete 时窗口不再冻结。
#[tauri::command]
pub async fn probe_delete_target(target: DirTarget) -> Result<DeleteProbe, IpcError> {
    run_blocking(move || {
        let path = roots::resolve_target(&target)?;
        let medium = media::medium_of(&path);
        Ok(DeleteProbe {
            medium,
            permanent: !medium.is_recyclable(),
        })
    })
    .await
}

/// 删除选中条目；立即回执，后台执行，进度与取消复用复制/移动的队列（票 #44）。
///
/// 固定盘进回收站可撤销，不可回收介质须强确认后永久删除（ADR-0003）。
/// 未确认的永久删除在提交阶段就拒绝：绝不「先删了再说」。
#[tauri::command]
pub async fn delete_entries(
    window: Window,
    app: AppHandle,
    state: State<'_, crate::state::AppState>,
    request: DeleteRequest,
) -> Result<OperationAccepted, IpcError> {
    let listings = Arc::clone(&state.listings);
    // 票 #33：区间物化 + id 验伪都是同步 IO（10 万条 = 10 万次 stat），
    // 必须在登记进度分母之前完成，且不占异步调度线程。
    let (request, entries, root) = run_blocking(move || {
        let request = materialize_delete(&listings, request)?;
        request.validate()?;
        let root = roots::resolve_target(&request.target)?;
        let entries = mutations::resolve_entries(&request.target, &request.entries)?;
        Ok((request, entries, root))
    })
    .await?;

    // 票 #12 / #146：闸门抽纯函数（`fs::media`），四种介质 × 是否已确认有单测锁定。
    // 没确认就什么都不做：结构化拒绝，前端的 probe 流程会弹强确认对话框。
    let medium = media::medium_of(&root);
    media::ensure_permanent_confirmed(medium, request.allow_permanent)?;
    let permanent = !medium.is_recyclable();

    let total = u32::try_from(entries.len()).unwrap_or(u32::MAX);
    let cancel = state
        .operations
        .begin(&request.operation_id, total, OperationKind::Delete)?;
    // 票 #118：提交序在此锁定，撤销按提交序而非完成序入栈（与复制/移动一致）。
    let sequence = state.undo.claim_sequence();

    let registry = Arc::clone(&state.operations);
    let undo = Arc::clone(&state.undo);
    let window_label = window.label().to_owned();
    let operation_id = request.operation_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut throttle = ProgressThrottle::default();
        let outcome =
            operations::execute_delete(&operation_id, &entries, permanent, &cancel, |snapshot| {
                registry.update(&operation_id, Arc::clone(&snapshot));
                // 终态由下方在登记撤销后统一 emit，避免前端收到两份快照；
                // 非终态走 50ms 节流，防止 10 万条目逐条跨 IPC（票 #39 第 12 项）。
                if !snapshot.state.is_terminal()
                    && throttle.allow(snapshot.state)
                    && let Err(error) = app.emit(OPERATION_PROGRESS_EVENT, &*snapshot)
                {
                    buddyx_diag!("[buddyx][operation-progress] emit failed: {error}");
                }
            });
        let mut final_progress = outcome.progress;

        // 永久删除不进撤销栈（ADR-0003）；回收站删除一步可撤销。
        // 超出单步上限时降级为不可撤销，并在终态快照里告知前端。
        if !permanent && !outcome.deleted.is_empty() {
            let step = UndoStep::restore_deleted(outcome.deleted_at, outcome.deleted);
            let outcome_kind = step.kind;
            if let Some(rejected) = undo.push_with_sequence(&window_label, step, sequence) {
                buddyx_diag!(
                    "[buddyx][delete] undo step degraded: kind={outcome_kind:?} bytes={}",
                    rejected.estimated_bytes()
                );
                final_progress.undo_degraded = true;
            }
        }

        let final_snapshot = Arc::new(final_progress);
        registry.update(&operation_id, Arc::clone(&final_snapshot));
        if let Err(error) = app.emit(OPERATION_PROGRESS_EVENT, &*final_snapshot) {
            // 终态快照留在登记表供前端低频对账，30s 后自动清理（票 #140）。
            buddyx_diag!("[buddyx][operation-progress] emit failed: {error}");
        }
    });

    Ok(OperationAccepted {
        operation_id: request.operation_id,
        total,
    })
}

/// 重命名单个条目；成功后登记一步撤销。
#[tauri::command]
pub async fn rename_entry(
    window: Window,
    state: State<'_, crate::state::AppState>,
    request: RenameRequest,
) -> Result<MutationOutcome, IpcError> {
    let undo = Arc::clone(&state.undo);
    let label = window.label().to_owned();

    run_blocking(move || {
        let report = mutations::rename(&request)?;
        if let Some(renamed) = report.renamed {
            undo.push(&label, UndoStep::rename_back(renamed));
        }
        Ok(report.outcome)
    })
    .await
}

/// 新建文件夹；实际名称（含冲突序号）由后端决定并回传。
#[tauri::command]
pub async fn create_folder(
    window: Window,
    state: State<'_, crate::state::AppState>,
    request: CreateFolderRequest,
) -> Result<MutationOutcome, IpcError> {
    let undo = Arc::clone(&state.undo);
    let label = window.label().to_owned();

    run_blocking(move || {
        let report = mutations::create_folder(&request)?;
        if let Some(created) = report.created {
            undo.push(&label, UndoStep::remove_created(created));
        }
        Ok(report.outcome)
    })
    .await
}

/// 撤销当前窗口最近一步；没有可撤销步骤时返回 `NOT_FOUND`。
#[tauri::command]
pub async fn undo_last(
    window: Window,
    state: State<'_, crate::state::AppState>,
) -> Result<UndoOutcome, IpcError> {
    let undo = Arc::clone(&state.undo);
    let staging = Arc::clone(&state.staging);
    let label = window.label().to_owned();

    run_blocking(move || {
        let Some(step) = undo.pop(&label) else {
            return Err(IpcError::not_found("ipc.error.undoEmpty"));
        };
        let kind = step.kind;
        let report = undo_apply(step, &staging);
        Ok(UndoOutcome {
            kind,
            completed: report.completed,
            skipped: report.skipped,
            failures: report.failures,
            renames: report.renames,
            state: undo.state(&label),
        })
    })
    .await
}

/// 查询当前窗口的撤销栈状态；前端据此禁用 Ctrl+Z。
#[tauri::command]
pub fn get_undo_state(
    window: Window,
    state: State<'_, crate::state::AppState>,
) -> crate::contract::UndoState {
    state.undo.state(window.label())
}
