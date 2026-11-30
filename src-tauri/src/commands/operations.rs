//! 文件操作命令层：提交 Transaction、取消、查询进度。
//!
//! 执行体在阻塞线程池跑（大目录复制不能卡住 UI），进度经 Tauri 事件推送；
//! 前端只拿逻辑目标 + 条目 id，路径拼装与错误脱敏都在 `fs::operations`。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use tauri::{AppHandle, Emitter, State, Window};

use crate::contract::{
    FileOperationRequest, IpcError, OperationAccepted, OperationKind, OperationProgress,
    TransactionState,
};
use crate::fs::operations;
use crate::undo::{MoveBackItem, UndoStep};

/// 前端订阅进度的事件名；与 TS 镜像的 `OPERATION_PROGRESS_EVENT` 对应。
pub const OPERATION_PROGRESS_EVENT: &str = "buddyx://operation-progress";

/// 会话内的操作登记表：operation_id -> 取消标志 + 最近一次进度快照。
pub struct OperationRegistry {
    entries: Mutex<HashMap<String, OperationRecord>>,
}

struct OperationRecord {
    cancel: Arc<AtomicBool>,
    latest: OperationProgress,
}

impl OperationRegistry {
    /// 创建空的操作登记表。
    pub fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// 登记一个新 Transaction；重复 id 视为契约违规（前端应保证 id 唯一）。
    pub fn begin(
        &self,
        id: &str,
        total: u32,
        kind: OperationKind,
    ) -> Result<Arc<AtomicBool>, IpcError> {
        let mut entries = self.lock_entries();
        if entries.contains_key(id) {
            return Err(IpcError::contract_violation(
                "ipc.error.operationIdDuplicate",
            ));
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let latest = OperationProgress {
            operation_id: id.to_owned(),
            kind,
            state: TransactionState::Queued,
            completed: 0,
            failed: 0,
            total,
            current_name: String::new(),
            failures: Vec::new(),
        };
        entries.insert(
            id.to_owned(),
            OperationRecord {
                cancel: Arc::clone(&cancel),
                latest,
            },
        );
        Ok(cancel)
    }

    /// 置取消标志；未登记的 id 返回 `NotFound`。
    pub fn cancel(&self, id: &str) -> Result<(), IpcError> {
        let entries = self.lock_entries();
        let record = entries
            .get(id)
            .ok_or_else(|| IpcError::not_found("ipc.error.operationNotFound"))?;
        record.cancel.store(true, Ordering::Relaxed);
        Ok(())
    }

    /// 最近一次进度快照；查询不存在的 id 返回 `None`。
    pub fn snapshot(&self, id: &str) -> Option<OperationProgress> {
        self.lock_entries()
            .get(id)
            .map(|record| record.latest.clone())
    }

    /// 更新进度快照；事务已终态时仍允许写入（前端可能刚查询）。
    pub fn update(&self, id: &str, progress: &OperationProgress) {
        if let Some(record) = self.lock_entries().get_mut(id) {
            record.latest = progress.clone();
        }
    }

    /// 操作结束后移除记录。前端已有终态快照，不再需要取消标志。
    pub fn forget(&self, id: &str) {
        self.lock_entries().remove(id);
    }

    fn lock_entries(&self) -> MutexGuard<'_, HashMap<String, OperationRecord>> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Default for OperationRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// 提交一个复制/移动 Transaction，立即返回回执。
///
/// 请求只含逻辑目标与条目 id；句柄解析、路径拼装与越界校验在后端完成。
/// 移动完成后把成功的条目登记为一步撤销（复制不产生撤销，ADR-0003）。
#[tauri::command]
pub async fn start_file_operation(
    window: Window,
    app: AppHandle,
    state: State<'_, crate::state::AppState>,
    request: FileOperationRequest,
) -> Result<OperationAccepted, IpcError> {
    if operations::is_same_location(&request) {
        return Err(IpcError::contract_violation(
            "ipc.error.operationSameLocation",
        ));
    }

    let entries = operations::resolve_entries(&request, state.handles.as_ref())?;
    let total = operations::total_of(&request);
    let cancel = state
        .operations
        .begin(&request.operation_id, total, request.kind)?;

    let registry = Arc::clone(&state.operations);
    let undo = Arc::clone(&state.undo);
    let window_label = window.label().to_owned();
    let operation_id = request.operation_id.clone();
    let kind = request.kind;
    tauri::async_runtime::spawn_blocking(move || {
        let final_progress =
            operations::execute(&operation_id, kind, &entries, &cancel, |snapshot| {
                registry.update(&operation_id, snapshot);
                // emit 失败只影响 UI 展示，不能回滚已经完成的文件操作；
                // 但要留下诊断痕迹，不能静默吞错（§3.3）。
                if let Err(error) = app.emit(OPERATION_PROGRESS_EVENT, snapshot) {
                    eprintln!("[buddyx][operation-progress] emit failed: {error}");
                }
            });

        if kind == OperationKind::Move {
            let moved = completed_moves(&entries, &final_progress);
            if !moved.is_empty() {
                undo.push(&window_label, UndoStep::move_back(moved));
            }
        }

        registry.update(&operation_id, &final_progress);
        registry.forget(&operation_id);
    });

    Ok(OperationAccepted {
        operation_id: request.operation_id,
        total,
    })
}

/// 挑出真正移动成功的条目，供撤销回滚。
///
/// 不能只按 failures 过滤：取消发生在第 N 项之后时，后面的条目既没成功也不在
/// failures 里。`execute` 按顺序处理条目，所以「前 completed 个非失败条目」
/// 就是成功集合。
fn completed_moves(
    entries: &[operations::ResolvedEntry],
    progress: &OperationProgress,
) -> Vec<MoveBackItem> {
    let failed: std::collections::HashSet<&str> = progress
        .failures
        .iter()
        .map(|failure| failure.entry_id.as_str())
        .collect();
    let mut remaining = progress.completed as usize;
    let mut moved = Vec::new();
    for entry in entries {
        if remaining == 0 {
            break;
        }
        if failed.contains(entry.id.as_str()) {
            continue;
        }
        moved.push(MoveBackItem {
            from: entry.destination.clone(),
            to: entry.source.clone(),
            name: entry.name.clone(),
            kind: entry.kind,
        });
        remaining -= 1;
    }
    moved
}

/// 取消指定 Transaction；已在执行的条目会完成，下一个条目边界生效。
#[tauri::command]
pub fn cancel_file_operation(
    state: State<'_, crate::state::AppState>,
    operation_id: String,
) -> Result<(), IpcError> {
    state.operations.cancel(&operation_id)
}

/// 查询最近一次进度快照；已结束或被遗忘的 id 返回 `None`。
#[tauri::command]
pub fn get_operation_progress(
    state: State<'_, crate::state::AppState>,
    operation_id: String,
) -> Option<OperationProgress> {
    state.operations.snapshot(&operation_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_rejects_duplicate_operation_ids() {
        let registry = OperationRegistry::new();
        registry
            .begin("op-1", 3, OperationKind::Copy)
            .expect("首次登记成功");
        let error = registry
            .begin("op-1", 3, OperationKind::Copy)
            .expect_err("重复 id 必须被拒");
        assert_eq!(error.code, crate::contract::IpcErrorCode::ContractViolation);
    }

    #[test]
    fn cancel_marks_the_flag_without_removing_the_snapshot() {
        let registry = OperationRegistry::new();
        let flag = registry
            .begin("op-2", 2, OperationKind::Move)
            .expect("登记成功");
        assert!(!flag.load(Ordering::Relaxed));

        registry.cancel("op-2").expect("取消成功");
        assert!(flag.load(Ordering::Relaxed));
        assert!(registry.snapshot("op-2").is_some());
    }

    #[test]
    fn unknown_operation_cannot_be_cancelled() {
        let registry = OperationRegistry::new();
        assert!(registry.cancel("missing").is_err());
    }

    fn resolved(name: &str) -> operations::ResolvedEntry {
        operations::ResolvedEntry {
            id: format!("id-{name}"),
            name: name.to_owned(),
            kind: crate::contract::EntryKind::File,
            source: std::path::PathBuf::from(format!("C:\\from\\{name}")),
            destination: std::path::PathBuf::from(format!("C:\\to\\{name}")),
        }
    }

    fn progress(
        completed: u32,
        total: u32,
        failures: Vec<crate::contract::OperationFailure>,
    ) -> OperationProgress {
        OperationProgress {
            operation_id: "op".to_owned(),
            kind: OperationKind::Move,
            state: TransactionState::PartiallyCompleted,
            completed,
            failed: u32::try_from(failures.len()).unwrap_or(u32::MAX),
            total,
            current_name: String::new(),
            failures,
        }
    }

    #[test]
    fn completed_moves_only_includes_entries_that_actually_moved() {
        let entries = vec![resolved("a.txt"), resolved("b.txt"), resolved("c.txt")];
        let snapshot = progress(
            1,
            3,
            vec![crate::contract::OperationFailure {
                entry_id: "id-b.txt".to_owned(),
                name: "b.txt".to_owned(),
                kind: crate::contract::FailureKind::NameConflict,
                message_key: "ipc.error.operation.nameConflict".to_owned(),
                holder: None,
            }],
        );

        let moved = completed_moves(&entries, &snapshot);
        assert_eq!(moved.len(), 1);
        assert_eq!(moved[0].name, "a.txt");
        assert_eq!(moved[0].from, std::path::PathBuf::from("C:\\to\\a.txt"));
        assert_eq!(moved[0].to, std::path::PathBuf::from("C:\\from\\a.txt"));
    }

    #[test]
    fn completed_moves_ignores_entries_after_a_cancel() {
        let entries = vec![resolved("a.txt"), resolved("b.txt"), resolved("c.txt")];
        let snapshot = OperationProgress {
            state: TransactionState::Cancelled,
            ..progress(1, 3, Vec::new())
        };

        let moved = completed_moves(&entries, &snapshot);
        assert_eq!(moved.len(), 1, "取消后未处理的条目不得进入撤销栈");
        assert_eq!(moved[0].name, "a.txt");
    }
}
