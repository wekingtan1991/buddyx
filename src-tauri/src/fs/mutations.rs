//! 立即变更：删除进回收站、重命名、新建文件夹。
//!
//! 这三类操作不经过后台队列（ADR-0003 的可撤销范围），但同样是
//! 「一个 Operation = 一个 Transaction = 一次撤销」。本模块只做文件系统动作
//! 与逐条失败汇总；撤销记录由调用方按返回的路径快照登记。
//!
//! 前端只回传 `DirTarget` + 条目 id/名称片段；路径拼装与越界校验在这里完成
//! （coding-standards §7）。

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::contract::{
    CreateFolderRequest, DeleteRequest, EntryKind, FailureKind, IpcError, MutationKind,
    MutationOutcome, OperationEntry, OperationFailure, RenameRequest,
};
use crate::fs::failures::{EntryFailure, classify};
use crate::fs::paths::{same_path_ignoring_case, verbose_exists, verbose_metadata, verbose_path};
use crate::fs::roots;
use crate::fs::{listing, names, trash};

/// 解析后的变更目标：后端拼好的真实路径，前端从未见过。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MutationEntry {
    pub id: String,
    pub name: String,
    pub kind: EntryKind,
    pub path: PathBuf,
}

/// 删除成功的条目快照，供撤销栈登记（含删除前记录的时间，用于回收站匹配）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeletedEntry {
    pub path: PathBuf,
    pub name: String,
    pub kind: EntryKind,
}

/// 重命名成功的记录：`current_name` 是现在的名字，`previous_name` 是撤销要改回的名字。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenamedEntry {
    pub parent: PathBuf,
    pub previous_name: String,
    pub current_name: String,
    pub kind: EntryKind,
}

/// 新建文件夹的实际落地结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedFolder {
    pub path: PathBuf,
    pub name: String,
}

/// 删除报告：IPC 结果 + 撤销所需快照。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeleteReport {
    pub outcome: MutationOutcome,
    /// 发起删除前的时刻；撤销时用它筛掉更早的同名回收站条目。
    pub deleted_at: SystemTime,
    pub deleted: Vec<DeletedEntry>,
}

/// 重命名报告。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenameReport {
    pub outcome: MutationOutcome,
    pub renamed: Option<RenamedEntry>,
}

/// 新建文件夹报告。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateFolderReport {
    pub outcome: MutationOutcome,
    pub created: Option<CreatedFolder>,
}

/// 删除一批条目到回收站。条目级失败跳过并汇总，成功的部分仍可整体撤销。
pub fn delete(request: &DeleteRequest) -> Result<DeleteReport, IpcError> {
    request.validate()?;
    let entries = resolve_entries(&request.target, &request.entries)?;
    let deleted_at = SystemTime::now();

    let paths: Vec<PathBuf> = entries.iter().map(|entry| entry.path.clone()).collect();
    let results = trash::delete_to_trash(&paths);

    let mut outcome = MutationOutcome {
        kind: MutationKind::Delete,
        completed: 0,
        skipped: 0,
        failures: Vec::new(),
        created_name: None,
    };
    let mut deleted = Vec::new();
    for (entry, result) in entries.iter().zip(results) {
        match result {
            Ok(()) => {
                outcome.completed += 1;
                deleted.push(DeletedEntry {
                    path: entry.path.clone(),
                    name: entry.name.clone(),
                    kind: entry.kind,
                });
            }
            Err(failure) => {
                outcome.skipped += 1;
                outcome.failures.push(to_failure(entry, failure));
            }
        }
    }

    Ok(DeleteReport {
        outcome,
        deleted_at,
        deleted,
    })
}

/// 重命名单个条目；同名视为无操作成功，不产生撤销步骤。
pub fn rename(request: &RenameRequest) -> Result<RenameReport, IpcError> {
    request.validate()?;
    let entry = resolve_entry(&request.target, &request.entry)?;

    if entry.name == request.new_name {
        return Ok(RenameReport {
            outcome: MutationOutcome {
                kind: MutationKind::Rename,
                completed: 0,
                skipped: 0,
                failures: Vec::new(),
                created_name: None,
            },
            renamed: None,
        });
    }

    let Some(parent) = entry.path.parent().map(PathBuf::from) else {
        return Ok(RenameReport {
            outcome: failed(
                MutationKind::Rename,
                to_failure(&entry, EntryFailure::source_missing()),
            ),
            renamed: None,
        });
    };
    let destination = parent.join(&request.new_name);

    if !verbose_exists(&entry.path) {
        return Ok(RenameReport {
            outcome: failed(
                MutationKind::Rename,
                to_failure(&entry, EntryFailure::source_missing()),
            ),
            renamed: None,
        });
    }
    // Windows 文件系统大小写不敏感：`A.txt` → `a.txt` 时 destination 命中的是
    // 文件自身，不算冲突，直接放行给 rename（资源管理器同款行为）。
    if verbose_exists(&destination) && !same_path_ignoring_case(&entry.path, &destination) {
        return Ok(RenameReport {
            outcome: failed(
                MutationKind::Rename,
                to_failure(
                    &entry,
                    EntryFailure::new(
                        FailureKind::NameConflict,
                        "ipc.error.operation.nameConflict",
                    ),
                ),
            ),
            renamed: None,
        });
    }

    match std::fs::rename(verbose_path(&entry.path), verbose_path(&destination)) {
        Ok(()) => Ok(RenameReport {
            outcome: MutationOutcome {
                kind: MutationKind::Rename,
                completed: 1,
                skipped: 0,
                failures: Vec::new(),
                created_name: None,
            },
            renamed: Some(RenamedEntry {
                parent,
                previous_name: entry.name.clone(),
                current_name: request.new_name.clone(),
                kind: entry.kind,
            }),
        }),
        Err(error) => Ok(RenameReport {
            outcome: failed(
                MutationKind::Rename,
                to_failure(&entry, classify(&error, &entry.path)),
            ),
            renamed: None,
        }),
    }
}

/// 在目标目录新建文件夹；同名时自动改成 `名称 (2)`。
pub fn create_folder(request: &CreateFolderRequest) -> Result<CreateFolderReport, IpcError> {
    request.validate()?;
    let dir = roots::resolve_target(&request.target)?;
    if !dir.is_dir() {
        return Err(IpcError::not_found("ipc.error.notDirectory"));
    }

    let path = names::unique_child_path(&dir, &request.name);
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| request.name.clone());

    let outcome = match std::fs::create_dir(verbose_path(&path)) {
        Ok(()) => MutationOutcome {
            kind: MutationKind::CreateFolder,
            completed: 1,
            skipped: 0,
            failures: Vec::new(),
            created_name: Some(name.clone()),
        },
        Err(error) => {
            let failure = classify(&error, &path);
            MutationOutcome {
                kind: MutationKind::CreateFolder,
                completed: 0,
                skipped: 1,
                failures: vec![OperationFailure {
                    entry_id: String::new(),
                    name: name.clone(),
                    kind: failure.kind,
                    message_key: failure.message_key.to_owned(),
                    holder: failure.holder,
                }],
                created_name: None,
            }
        }
    };

    let created = (outcome.completed == 1).then_some(CreatedFolder { path, name });
    Ok(CreateFolderReport { outcome, created })
}

/// 把请求条目解析成真实路径；id 按「根 + 片段 + 名称 + 磁盘真实种类」重算比对。
///
/// id 是枚举时铸造的确定性哈希（[`listing::mint_entry_id`]）：请求自带名称片段，
/// 后端重算即可验伪，不依赖任何服务端会话状态。条目已不在盘上返回 `NOT_FOUND`
/// （前端重新枚举即可）；id 与重算值不符属于契约违规——请求把别的目录/名称
/// 铸造的 id 挂到了这里。
pub fn resolve_entries(
    target: &crate::contract::DirTarget,
    entries: &[OperationEntry],
) -> Result<Vec<MutationEntry>, IpcError> {
    let dir = roots::resolve_target(target)?;
    let mut resolved = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let path = dir.join(&entry.name);
        let Some(kind) = entry_kind_on_disk(&path) else {
            return Err(IpcError::not_found("ipc.error.entryHandleExpired")
                .with_param("index", index.to_string()));
        };
        if listing::mint_entry_id(target, &entry.name, kind) != entry.id {
            return Err(IpcError::contract_violation("ipc.error.entryMismatch")
                .with_param("index", index.to_string()));
        }
        resolved.push(MutationEntry {
            id: entry.id.clone(),
            name: entry.name.clone(),
            kind,
            path,
        });
    }
    Ok(resolved)
}

fn resolve_entry(
    target: &crate::contract::DirTarget,
    entry: &OperationEntry,
) -> Result<MutationEntry, IpcError> {
    let mut resolved = resolve_entries(target, std::slice::from_ref(entry))?;
    resolved
        .pop()
        .ok_or_else(|| IpcError::not_found("ipc.error.entryHandleExpired"))
}

/// 条目在盘上的真实种类；不存在（或元数据不可读）返回 `None`。
pub(crate) fn entry_kind_on_disk(path: &Path) -> Option<EntryKind> {
    let metadata = verbose_metadata(path).ok()?;
    Some(if metadata.is_dir() {
        EntryKind::Directory
    } else {
        EntryKind::File
    })
}

fn to_failure(entry: &MutationEntry, failure: EntryFailure) -> OperationFailure {
    OperationFailure {
        entry_id: entry.id.clone(),
        name: entry.name.clone(),
        kind: failure.kind,
        message_key: failure.message_key.to_owned(),
        holder: failure.holder,
    }
}

fn failed(kind: MutationKind, failure: OperationFailure) -> MutationOutcome {
    MutationOutcome {
        kind,
        completed: 0,
        skipped: 1,
        failures: vec![failure],
        created_name: None,
    }
}

/// 目录是否为空；读目录失败时把系统错误交给调用方分类（不要谎报「非空」）。
pub fn directory_is_empty(path: &std::path::Path) -> std::io::Result<bool> {
    let mut entries = std::fs::read_dir(super::paths::verbose_path(path))?;
    Ok(entries.next().is_none())
}
