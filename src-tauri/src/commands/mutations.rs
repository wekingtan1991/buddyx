//! 变更命令层：删除进回收站、重命名、新建文件夹、撤销上一步。
//!
//! 这些操作是同步的文件系统动作（回收站批量删除 ~200ms），放到阻塞线程池执行，
//! 不占用 IPC 的异步调度；路径拼装、句柄校验与撤销登记都在后端完成，
//! 前端只提交逻辑目标并刷新列表。

use std::sync::Arc;

use tauri::{State, Window};

use crate::contract::{
    CreateFolderRequest, DeleteProbe, DeleteRequest, DirTarget, FailureKind, IpcError,
    MutationKind, MutationOutcome, OperationFailure, RenameRequest, UndoOutcome,
};
use crate::fs::failures::EntryFailure;
use crate::fs::listing::ListingService;
use crate::fs::media;
use crate::fs::mutations;
use crate::fs::paths::{verbose_exists, verbose_path};
use crate::fs::roots;
use crate::undo::UndoStep;
use crate::undo::apply as undo_apply;

use super::run_blocking;

/// 把 `range` 形式的选区物化成显式条目清单（票 #33）。
///
/// 前端只持可见窗口，Ctrl+A 覆盖的行绝大多数没加载过；`range` 让后端用枚举
/// 缓存里的**同一份**排序结果解析行号，整目录清单因此不必过 IPC（ADR-0005）。
/// 过期（`expectedTotal` 对不上）的错误原样上抛，由前端刷新后让用户重选。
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
#[tauri::command]
pub fn probe_delete_target(target: DirTarget) -> Result<DeleteProbe, IpcError> {
    let path = roots::resolve_target(&target)?;
    let medium = media::medium_of(&path);
    let permanent = !medium.is_recyclable();
    Ok(DeleteProbe { medium, permanent })
}

/// 删除选中条目；固定盘进回收站可撤销，不可回收介质须强确认后永久删除。
#[tauri::command]
pub async fn delete_entries(
    window: Window,
    state: State<'_, crate::state::AppState>,
    request: DeleteRequest,
) -> Result<MutationOutcome, IpcError> {
    let undo = Arc::clone(&state.undo);
    let listings = Arc::clone(&state.listings);
    let label = window.label().to_owned();

    run_blocking(move || {
        // 票 #33：跨页选区只带视图行号，先物化成条目再走既有删除流程。
        let request = materialize_delete(&listings, request)?;
        let root = roots::resolve_target(&request.target)?;
        let permanent = !media::medium_of(&root).is_recyclable();

        if permanent && !request.allow_permanent {
            // 没确认就什么都不做：逐条汇总 NeedsPermanentConfirmation，
            // 前端看到后弹强确认对话框。绝不「先删了再说」。
            return Ok(MutationOutcome {
                kind: MutationKind::Delete,
                completed: 0,
                skipped: u32::try_from(request.entries.len()).unwrap_or(u32::MAX),
                failures: request
                    .entries
                    .iter()
                    .map(|entry| OperationFailure {
                        entry_id: entry.id.clone(),
                        name: entry.name.clone(),
                        kind: FailureKind::NeedsPermanentConfirmation,
                        message_key: "ipc.error.operation.needsPermanentConfirmation".to_owned(),
                        holder: None,
                    })
                    .collect(),
                created_name: None,
            });
        }

        if permanent {
            // 强确认后永久删除：不进回收站、不进撤销栈（ADR-0003）。
            return Ok(permanently_delete(&root, &request));
        }

        let report = mutations::delete(&request)?;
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

/// 在不可回收介质上直接删除条目；逐条汇总失败，成功的部分不可撤销。
fn permanently_delete(root: &std::path::Path, request: &DeleteRequest) -> MutationOutcome {
    let mut outcome = MutationOutcome {
        kind: MutationKind::Delete,
        completed: 0,
        skipped: 0,
        failures: Vec::new(),
        created_name: None,
    };
    for (index, entry) in request.entries.iter().enumerate() {
        let path = root.join(&entry.name);
        if !verbose_exists(&path) {
            outcome.skipped += 1;
            let failure = EntryFailure::source_missing();
            outcome.failures.push(OperationFailure {
                entry_id: entry.id.clone(),
                name: entry.name.clone(),
                kind: failure.kind,
                message_key: failure.message_key.to_owned(),
                holder: failure.holder,
            });
            continue;
        }
        let result = if path.is_dir() {
            std::fs::remove_dir_all(verbose_path(&path))
        } else {
            std::fs::remove_file(verbose_path(&path))
        };
        match result {
            Ok(()) => outcome.completed += 1,
            Err(error) => {
                let failure = crate::fs::failures::classify(&error, &path);
                eprintln!("[buddyx][delete] permanent delete index={index} failed: {failure:?}");
                outcome.skipped += 1;
                outcome.failures.push(OperationFailure {
                    entry_id: entry.id.clone(),
                    name: entry.name.clone(),
                    kind: failure.kind,
                    message_key: failure.message_key.to_owned(),
                    holder: failure.holder,
                });
            }
        }
    }
    outcome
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
