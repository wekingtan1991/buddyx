//! 变更命令层：删除进回收站、重命名、新建文件夹、撤销上一步。
//!
//! 这些操作是同步的文件系统动作（回收站批量删除 ~200ms），放到阻塞线程池执行，
//! 不占用 IPC 的异步调度；路径拼装、句柄校验与撤销登记都在后端完成，
//! 前端只提交逻辑目标并刷新列表。

use std::sync::Arc;

use tauri::{State, Window};

use crate::contract::{
    CreateFolderRequest, DeleteRequest, IpcError, MutationOutcome, RenameRequest, UndoOutcome,
};
use crate::fs::mutations;
use crate::undo::UndoStep;
use crate::undo::apply as undo_apply;

/// 把一个阻塞的变更任务搬到后台线程池执行，并统一转换 join 失败。
async fn run_blocking<T, F>(task: F) -> Result<T, IpcError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, IpcError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| {
            eprintln!("[buddyx][mutation] blocking task failed: {error}");
            IpcError::io_error("ipc.error.ioError")
        })?
}

/// 删除选中条目到回收站；成功的部分整体可撤销（一步）。
#[tauri::command]
pub async fn delete_entries(
    window: Window,
    state: State<'_, crate::state::AppState>,
    request: DeleteRequest,
) -> Result<MutationOutcome, IpcError> {
    let handles = Arc::clone(&state.handles);
    let undo = Arc::clone(&state.undo);
    let label = window.label().to_owned();

    run_blocking(move || {
        let report = mutations::delete(&request, &handles)?;
        if !report.deleted.is_empty() {
            undo.push(
                &label,
                UndoStep::restore_deleted(report.deleted_at, report.deleted),
            );
        }
        Ok(report.outcome)
    })
    .await
}

/// 重命名单个条目；成功后登记一步撤销。
#[tauri::command]
pub async fn rename_entry(
    window: Window,
    state: State<'_, crate::state::AppState>,
    request: RenameRequest,
) -> Result<MutationOutcome, IpcError> {
    let handles = Arc::clone(&state.handles);
    let undo = Arc::clone(&state.undo);
    let label = window.label().to_owned();

    run_blocking(move || {
        let report = mutations::rename(&request, &handles)?;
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
    let label = window.label().to_owned();

    run_blocking(move || {
        let Some(step) = undo.pop(&label) else {
            return Err(IpcError::not_found("ipc.error.undoEmpty"));
        };
        let kind = step.kind;
        let report = undo_apply(step);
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
