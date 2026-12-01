//! 文件操作执行器：复制 / 移动的后台队列、进度、取消与错误矩阵第一批。
//!
//! 本模块是 GLOSSARY 里 `Operation → Transaction` 执行器的第一刀：前端提交一个
//! `FileOperationRequest`（一个 Operation 意图），后端为它启动一个 Transaction
//! 执行单元；条目级失败跳过并汇总，整体标记「部分完成」。撤销栈由后续票实现
//! （ADR-0003），这里只产出可回滚所需的状态。
//!
//! 执行逻辑刻意不依赖 Tauri：进度通过回调闭包上报，取消通过 `AtomicBool`
//! 传入。这样 cargo 集成测试能用真实临时目录覆盖重试、锁、权限与部分失败。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

use crate::contract::{
    ConflictEntry, ConflictPolicy, ConflictProbe, ConflictResolution, EntryKind, FailureKind,
    FileOperationRequest, IpcError, OperationFailure, OperationKind, OperationProgress,
    TransactionState,
};
use crate::fs::failures::{EntryFailure, classify, is_locked};
use crate::fs::paths::{verbose_exists, verbose_metadata, verbose_path};
use crate::fs::staging::{StagedBackup, StagingArea};
use crate::fs::{listing, media, mutations, names, roots};

/// 文件被锁时的重试次数（不含首次尝试）。
const LOCK_RETRY_ATTEMPTS: u32 = 3;
/// 每次重试前的退避时长；指数增长，避免和占用者抢锁。
const LOCK_RETRY_BACKOFF_MS: u64 = 40;

/// 已解析的单个条目：源与目标都是后端拼好的真实路径，前端从未见过。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedEntry {
    /// 前端回传的条目 id，用于失败汇总时前端定位展示行。
    pub id: String,
    /// 展示名片段（不含路径）。
    pub name: String,
    pub kind: EntryKind,
    pub source: PathBuf,
    pub destination: PathBuf,
}

/// 一条成功落地的条目：供命令层登记撤销。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompletedEntry {
    pub entry_id: String,
    pub name: String,
    pub kind: EntryKind,
    /// 最终落地的目标路径（keepBoth 时是改名后的路径）。
    pub destination: PathBuf,
    /// 被这条操作覆盖的旧文件备份；只有 `overwrite` 策略冲突时才有值。
    pub staged: Option<StagedBackup>,
}

/// 执行结果：进度 + 成功条目明细（含暂存备份）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionOutcome {
    pub progress: OperationProgress,
    /// 与 progress.completed 对应的成功条目；取消/失败的不在内。
    pub completed_entries: Vec<CompletedEntry>,
}

/// 对一组已解析条目执行复制或移动（票 #12：带同名冲突策略）。
///
/// # 参数
/// `cancel` 由调用方持有，置为 `true` 后执行器在下一个条目边界停止；已完成的
/// 条目不会回滚（回滚是撤销栈的职责）。`on_progress` 在每个条目边界收到快照。
/// `staging` 是会话级暂存区，`policy` 决定同名冲突怎么处理。
///
/// # 返回
/// 进度快照 + 成功条目明细（含被覆盖旧文件的备份句柄）。任何条目失败都会
/// 记录到 `failures` 并继续处理后续条目。
pub fn execute<F>(
    operation_id: &str,
    kind: OperationKind,
    entries: &[ResolvedEntry],
    cancel: &AtomicBool,
    staging: &StagingArea,
    policy: &ConflictPolicy,
    mut on_progress: F,
) -> ExecutionOutcome
where
    F: FnMut(&OperationProgress),
{
    let total = u32::try_from(entries.len()).unwrap_or(u32::MAX);
    let mut progress = OperationProgress {
        operation_id: operation_id.to_owned(),
        kind,
        state: TransactionState::Running,
        completed: 0,
        failed: 0,
        total,
        current_name: String::new(),
        failures: Vec::new(),
    };
    let mut completed_entries = Vec::new();
    on_progress(&progress);

    for (index, entry) in entries.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            progress.state = TransactionState::Cancelled;
            progress.current_name.clear();
            on_progress(&progress);
            return ExecutionOutcome {
                progress,
                completed_entries,
            };
        }

        progress.current_name = entry.name.clone();
        on_progress(&progress);

        let conflict = verbose_exists(&entry.destination);
        let resolution = if conflict {
            policy.resolution_for(&entry.id)
        } else {
            ConflictResolution::Skip
        };

        // keepBoth 会把落点改名，避免覆盖目标。
        let destination = if conflict && resolution == ConflictResolution::KeepBoth {
            if let Some(parent) = entry.destination.parent() {
                names::keep_both_path(parent, &entry.name)
            } else {
                entry.destination.clone()
            }
        } else {
            entry.destination.clone()
        };

        // 先备好暂存：overwrite 时必须在写入新文件之前把旧文件移走。
        let staged = if conflict && resolution == ConflictResolution::Overwrite {
            match staging.stage(
                &format!("{operation_id}#{index}"),
                &entry.destination,
                &entry.name,
                entry.kind,
            ) {
                Ok(backup) => Some(backup),
                Err(failure) => {
                    record_failure(&mut progress, entry, failure);
                    on_progress(&progress);
                    continue;
                }
            }
        } else {
            None
        };

        let attempted = if conflict && resolution == ConflictResolution::Skip {
            // 既有语义：同名视为跳过，不改写目标。
            Err(EntryFailure::new(
                FailureKind::NameConflict,
                "ipc.error.operation.nameConflict",
            ))
        } else {
            match kind {
                OperationKind::Copy => {
                    copy_entry(&entry.source, &destination, cancel, &mut |child| {
                        progress.current_name = child.to_owned();
                        on_progress(&progress);
                    })
                }
                OperationKind::Move => move_entry(&entry.source, &destination, cancel),
            }
        };

        // 取消导致的中断不计为失败：Transaction 状态已是 Cancelled。
        if cancel.load(Ordering::Relaxed) {
            progress.state = TransactionState::Cancelled;
            progress.current_name.clear();
            on_progress(&progress);
            return ExecutionOutcome {
                progress,
                completed_entries,
            };
        }

        match attempted {
            Ok(()) => {
                progress.completed += 1;
                completed_entries.push(CompletedEntry {
                    entry_id: entry.id.clone(),
                    name: entry.name.clone(),
                    kind: entry.kind,
                    destination: destination.clone(),
                    staged,
                });
            }
            Err(failure) => {
                // 暂存了但写入失败：旧文件还在暂存区，撤销栈没登记这一步，
                // 必须主动把旧文件移回原位，绝不能让数据悬空。
                if let Some(backup) = staged {
                    let _ = staging.restore(&backup.key, &entry.destination);
                }
                record_failure(&mut progress, entry, failure);
            }
        }
        // 条目一结束就上报：取消信号必须在下一个条目边界前被看到。
        on_progress(&progress);
    }

    progress.current_name.clear();
    progress.state = if cancel.load(Ordering::Relaxed) {
        TransactionState::Cancelled
    } else if progress.failed == 0 {
        TransactionState::Completed
    } else if progress.completed > 0 {
        TransactionState::PartiallyCompleted
    } else {
        TransactionState::Failed
    };
    on_progress(&progress);
    ExecutionOutcome {
        progress,
        completed_entries,
    }
}

fn record_failure(progress: &mut OperationProgress, entry: &ResolvedEntry, failure: EntryFailure) {
    progress.failures.push(OperationFailure {
        entry_id: entry.id.clone(),
        name: entry.name.clone(),
        kind: failure.kind,
        message_key: failure.message_key.to_owned(),
        holder: failure.holder,
    });
    progress.failed += 1;
}

/// 校验请求并把 id 解析成真实路径对。
///
/// 关键点：id 必须与「请求 source + 名称片段 + 磁盘真实种类」的重算值一致，
/// 防止前端把别的目录/名称铸造的 id 挂到这个 source 上做越界操作。条目不在
/// 盘上按过期处理（前端重新枚举即可）。目标同名冲突在执行层判为跳过项。
pub fn resolve_entries(request: &FileOperationRequest) -> Result<Vec<ResolvedEntry>, IpcError> {
    request.validate()?;
    let source_root = roots::resolve_target(&request.source)?;
    let destination_root = roots::resolve_target(&request.destination)?;

    let mut resolved = Vec::with_capacity(request.entries.len());
    for (index, entry) in request.entries.iter().enumerate() {
        let source = source_root.join(&entry.name);
        let Some(kind) = mutations::entry_kind_on_disk(&source) else {
            return Err(IpcError::not_found("ipc.error.entryHandleExpired")
                .with_param("index", index.to_string()));
        };
        if listing::mint_entry_id(&request.source, &entry.name, kind) != entry.id {
            return Err(IpcError::contract_violation("ipc.error.entryMismatch")
                .with_param("index", index.to_string()));
        }

        let destination = destination_root.join(&entry.name);
        resolved.push(ResolvedEntry {
            id: entry.id.clone(),
            name: entry.name.clone(),
            kind,
            source,
            destination,
        });
    }

    Ok(resolved)
}

/// 提交前探测同名冲突：后端解析真实路径并逐个检查目标是否已存在。
///
/// 只做只读检查，不修改文件系统。返回的 `conflicts` 与请求 entries 同序，
/// 前端据此弹对话框；`medium` 让前端在删除场景决定是否强确认。
pub fn probe_conflicts(request: &FileOperationRequest) -> Result<ConflictProbe, IpcError> {
    let entries = resolve_entries(request)?;
    let destination_root = roots::resolve_target(&request.destination)?;
    let conflicts = entries
        .into_iter()
        .filter(|entry| verbose_exists(&entry.destination))
        .map(|entry| ConflictEntry {
            entry_id: entry.id,
            name: entry.name,
        })
        .collect();
    Ok(ConflictProbe {
        conflicts,
        medium: media::medium_of(&destination_root),
    })
}

/// 请求是否指向自己复制/移动到自己——这类操作没有意义，命令层提前拒绝。
pub fn is_same_location(request: &FileOperationRequest) -> bool {
    request.source == request.destination
}

/// 返回本次 Transaction 的条目总数，用于提交回执与进度分母。
pub fn total_of(request: &FileOperationRequest) -> u32 {
    u32::try_from(request.entries.len()).unwrap_or(u32::MAX)
}

/// 复制一个条目；目录递归复制。`on_child` 在每个子条目边界上报活动名，
/// 让单个巨大目录复制时 UI 仍能显示进展（分母仍是顶层条目数）。
fn copy_entry(
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
    on_child: &mut dyn FnMut(&str),
) -> Result<(), EntryFailure> {
    if cancel.load(Ordering::Relaxed) {
        return cancelled();
    }
    if verbose_exists(destination) {
        return Err(EntryFailure::new(
            FailureKind::NameConflict,
            "ipc.error.operation.nameConflict",
        ));
    }

    let meta = verbose_metadata(source).map_err(|error| classify(&error, source))?;
    if meta.is_dir() {
        copy_directory(source, destination, cancel, on_child)
    } else {
        copy_file(source, destination, cancel)
    }
}

fn copy_directory(
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
    on_child: &mut dyn FnMut(&str),
) -> Result<(), EntryFailure> {
    verbose_create_dir(destination).map_err(|error| classify(&error, destination))?;

    let reader =
        std::fs::read_dir(verbose_path(source)).map_err(|error| classify(&error, source))?;
    for item in reader {
        // 目录枚举与属性读取之间条目可能被外部改删：跳过这一项而不是让整批失败。
        let Ok(item) = item else {
            continue;
        };
        if cancel.load(Ordering::Relaxed) {
            return cancelled();
        }
        let name = item.file_name();
        let child_source = item.path();
        let child_destination = destination.join(&name);
        let meta = match verbose_metadata(&child_source) {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        on_child(&name.to_string_lossy());
        let result = if meta.is_dir() {
            copy_directory(&child_source, &child_destination, cancel, on_child)
        } else {
            copy_file(&child_source, &child_destination, cancel)
        };
        // 目录内部失败也按条目级跳过处理：汇总一条即可，不中断整批。
        result?;
    }
    Ok(())
}

fn copy_file(source: &Path, destination: &Path, cancel: &AtomicBool) -> Result<(), EntryFailure> {
    with_lock_retries(cancel, || {
        std::fs::copy(verbose_path(source), verbose_path(destination)).map(|_| ())
    })
    .map_err(|error| classify(&error, source))
}

/// 取消在递归内部的表现：记一条失败并让外层循环停下。
fn cancelled() -> Result<(), EntryFailure> {
    Err(EntryFailure::new(
        FailureKind::IoError,
        "ipc.error.operation.ioError",
    ))
}

/// 移动条目：同盘用 `rename`（原子），跨盘回退为复制 + 删除。
fn move_entry(source: &Path, destination: &Path, cancel: &AtomicBool) -> Result<(), EntryFailure> {
    if cancel.load(Ordering::Relaxed) {
        return cancelled();
    }
    if verbose_exists(destination) {
        return Err(EntryFailure::new(
            FailureKind::NameConflict,
            "ipc.error.operation.nameConflict",
        ));
    }

    let result = with_lock_retries(cancel, || {
        std::fs::rename(verbose_path(source), verbose_path(destination))
    });
    match result {
        Ok(()) => Ok(()),
        Err(error) if is_cross_device(&error) => {
            copy_entry(source, destination, cancel, &mut |_| {})?;
            remove_entry(source)
        }
        Err(error) => Err(classify(&error, source)),
    }
}

/// 无取消通道的条目移动，供撤销路径（`undo::apply`）复用：同盘 rename（原子），
/// 跨盘回退为复制 + 删除，与正向移动语义一致——否则跨盘移动的撤销一步就会
/// 整条失败且不可重试（v1 无 redo）。
pub fn move_entry_unattended(source: &Path, destination: &Path) -> Result<(), EntryFailure> {
    move_entry(source, destination, &AtomicBool::new(false))
}

fn remove_entry(path: &Path) -> Result<(), EntryFailure> {
    let meta = verbose_metadata(path).map_err(|error| classify(&error, path))?;
    let result = if meta.is_dir() {
        std::fs::remove_dir_all(verbose_path(path))
    } else {
        std::fs::remove_file(verbose_path(path))
    };
    result.map_err(|error| classify(&error, path))
}

/// 对可重试的「文件被锁」错误做指数退避；其他错误立即返回。
fn with_lock_retries<T>(
    cancel: &AtomicBool,
    mut operation: impl FnMut() -> std::io::Result<T>,
) -> std::io::Result<T> {
    let mut attempt = 0;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "operation cancelled",
            ));
        }
        match operation() {
            Ok(value) => return Ok(value),
            Err(error) if is_locked(&error) && attempt < LOCK_RETRY_ATTEMPTS => {
                attempt += 1;
                // 退避期间也轮询取消标志：用户取消不该等满 40/80/160ms。
                let delay = Duration::from_millis(LOCK_RETRY_BACKOFF_MS << attempt);
                let deadline = std::time::Instant::now() + delay;
                while !cancel.load(Ordering::Relaxed) && std::time::Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(5));
                }
            }
            Err(error) => return Err(error),
        }
    }
}

fn verbose_create_dir(path: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(verbose_path(path))
}

#[cfg(windows)]
fn is_cross_device(error: &std::io::Error) -> bool {
    // ERROR_NOT_SAME_DEVICE：rename 跨盘失败，需回退到复制 + 删除。
    error.raw_os_error() == Some(17)
}

#[cfg(not(windows))]
fn is_cross_device(_error: &std::io::Error) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, source: &Path, destination: &Path) -> ResolvedEntry {
        ResolvedEntry {
            id: format!("id-{name}"),
            name: name.to_owned(),
            kind: EntryKind::File,
            source: source.join(name),
            destination: destination.join(name),
        }
    }

    fn staging_for(dir: &std::path::Path) -> StagingArea {
        StagingArea::with_root(dir.join("staging")).expect("测试暂存区")
    }

    #[test]
    fn copies_all_entries_and_reports_completed() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        std::fs::write(source.join("a.txt"), b"hello").expect("文件 a");
        std::fs::write(source.join("b.txt"), b"world").expect("文件 b");

        let entries = vec![
            entry("a.txt", &source, &destination),
            entry("b.txt", &source, &destination),
        ];
        let snapshots: std::cell::RefCell<Vec<OperationProgress>> =
            std::cell::RefCell::new(Vec::new());
        let staging = staging_for(dir.path());
        let progress = execute(
            "op-1",
            OperationKind::Copy,
            &entries,
            &AtomicBool::new(false),
            &staging,
            &ConflictPolicy::default(),
            |snapshot| snapshots.borrow_mut().push(snapshot.clone()),
        )
        .progress;

        assert_eq!(progress.state, TransactionState::Completed);
        assert_eq!(progress.completed, 2);
        assert_eq!(progress.failed, 0);
        assert_eq!(std::fs::read(destination.join("a.txt")).unwrap(), b"hello");
        assert_eq!(std::fs::read(destination.join("b.txt")).unwrap(), b"world");
        assert!(snapshots.borrow().len() >= 4, "每个条目边界都要上报进度");
    }

    #[test]
    fn skips_conflicts_and_marks_partially_completed() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        std::fs::write(source.join("a.txt"), b"new").expect("文件 a");
        std::fs::write(source.join("b.txt"), b"other").expect("文件 b");
        std::fs::write(destination.join("a.txt"), b"existing").expect("同名目标");

        let entries = vec![
            entry("a.txt", &source, &destination),
            entry("b.txt", &source, &destination),
        ];
        let staging = staging_for(dir.path());
        let progress = execute(
            "op-2",
            OperationKind::Copy,
            &entries,
            &AtomicBool::new(false),
            &staging,
            &ConflictPolicy::default(),
            |_| {},
        )
        .progress;

        assert_eq!(progress.state, TransactionState::PartiallyCompleted);
        assert_eq!(progress.completed, 1);
        assert_eq!(progress.failed, 1);
        assert_eq!(progress.failures[0].kind, FailureKind::NameConflict);
        assert_eq!(progress.failures[0].name, "a.txt");
        assert_eq!(
            std::fs::read(destination.join("a.txt")).unwrap(),
            b"existing"
        );
    }

    #[test]
    fn moves_entries_by_rename() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        std::fs::write(source.join("日历.md"), b"note").expect("测试文件");

        let entries = vec![entry("日历.md", &source, &destination)];
        let staging = staging_for(dir.path());
        let progress = execute(
            "op-3",
            OperationKind::Move,
            &entries,
            &AtomicBool::new(false),
            &staging,
            &ConflictPolicy::default(),
            |_| {},
        )
        .progress;

        assert_eq!(progress.state, TransactionState::Completed);
        assert!(!source.join("日历.md").exists());
        assert_eq!(std::fs::read(destination.join("日历.md")).unwrap(), b"note");
    }

    #[test]
    fn cancel_stops_before_the_next_entry() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        std::fs::write(source.join("a.txt"), b"a").expect("文件 a");
        std::fs::write(source.join("b.txt"), b"b").expect("文件 b");

        let cancel = AtomicBool::new(false);
        let entries = vec![
            entry("a.txt", &source, &destination),
            entry("b.txt", &source, &destination),
        ];
        let staging = staging_for(dir.path());
        let progress = execute(
            "op-4",
            OperationKind::Copy,
            &entries,
            &cancel,
            &staging,
            &ConflictPolicy::default(),
            |snapshot| {
                if snapshot.completed == 1 {
                    cancel.store(true, Ordering::Relaxed);
                }
            },
        )
        .progress;

        assert_eq!(progress.state, TransactionState::Cancelled);
        assert_eq!(progress.completed, 1);
        assert!(!destination.join("b.txt").exists(), "取消后不该处理下一项");
    }

    #[test]
    fn copies_nested_directories_recursively() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        let nested = source.join("项目 😀 资料");
        std::fs::create_dir_all(&nested).expect("中文目录");
        std::fs::write(nested.join("报告.txt"), b"docx").expect("深层文件");

        let mut item = entry("项目 😀 资料", &source, &destination);
        item.kind = EntryKind::Directory;
        let staging = staging_for(dir.path());
        let progress = execute(
            "op-5",
            OperationKind::Copy,
            &[item],
            &AtomicBool::new(false),
            &staging,
            &ConflictPolicy::default(),
            |_| {},
        )
        .progress;

        assert_eq!(progress.state, TransactionState::Completed);
        assert_eq!(
            std::fs::read(destination.join("项目 😀 资料").join("报告.txt")).unwrap(),
            b"docx"
        );
    }

    #[test]
    fn overwrite_stages_the_old_file_before_writing_the_new_one() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        std::fs::write(source.join("a.txt"), b"new").expect("新文件");
        std::fs::write(destination.join("a.txt"), b"old").expect("旧文件");

        let entries = vec![entry("a.txt", &source, &destination)];
        let staging = staging_for(dir.path());
        let policy = ConflictPolicy {
            default: ConflictResolution::Overwrite,
            overrides: std::collections::BTreeMap::new(),
        };
        let outcome = execute(
            "op-overwrite",
            OperationKind::Copy,
            &entries,
            &AtomicBool::new(false),
            &staging,
            &policy,
            |_| {},
        );

        assert_eq!(outcome.progress.state, TransactionState::Completed);
        assert_eq!(std::fs::read(destination.join("a.txt")).unwrap(), b"new");
        assert_eq!(outcome.completed_entries.len(), 1);
        let backup = outcome.completed_entries[0]
            .staged
            .as_ref()
            .expect("覆盖必须留下暂存备份");
        assert_eq!(backup.name, "a.txt");
        assert_eq!(staging.usage().items, 1);
    }

    #[test]
    fn keep_both_writes_a_second_file_without_touching_the_original() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        std::fs::write(source.join("报告.txt"), b"new").expect("新文件");
        std::fs::write(destination.join("报告.txt"), b"old").expect("旧文件");

        let entries = vec![entry("报告.txt", &source, &destination)];
        let staging = staging_for(dir.path());
        let policy = ConflictPolicy {
            default: ConflictResolution::KeepBoth,
            overrides: std::collections::BTreeMap::new(),
        };
        let outcome = execute(
            "op-keep",
            OperationKind::Copy,
            &entries,
            &AtomicBool::new(false),
            &staging,
            &policy,
            |_| {},
        );

        assert_eq!(outcome.progress.state, TransactionState::Completed);
        assert_eq!(std::fs::read(destination.join("报告.txt")).unwrap(), b"old");
        assert_eq!(
            std::fs::read(destination.join("报告 (2).txt")).unwrap(),
            b"new"
        );
        assert!(outcome.completed_entries[0].staged.is_none());
        assert_eq!(staging.usage().items, 0);
    }

    #[test]
    fn per_entry_override_beats_the_default_resolution() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        std::fs::write(source.join("a.txt"), b"new").expect("a 新文件");
        std::fs::write(source.join("b.txt"), b"new-b").expect("b 新文件");
        std::fs::write(destination.join("a.txt"), b"old-a").expect("a 旧文件");
        std::fs::write(destination.join("b.txt"), b"old-b").expect("b 旧文件");

        let entries = vec![
            entry("a.txt", &source, &destination),
            entry("b.txt", &source, &destination),
        ];
        let staging = staging_for(dir.path());
        let policy = ConflictPolicy {
            default: ConflictResolution::Skip,
            overrides: std::collections::BTreeMap::from([(
                "id-a.txt".to_owned(),
                ConflictResolution::Overwrite,
            )]),
        };
        let outcome = execute(
            "op-override",
            OperationKind::Copy,
            &entries,
            &AtomicBool::new(false),
            &staging,
            &policy,
            |_| {},
        );

        assert_eq!(outcome.progress.completed, 1);
        assert_eq!(outcome.progress.failed, 1);
        assert_eq!(std::fs::read(destination.join("a.txt")).unwrap(), b"new");
        assert_eq!(std::fs::read(destination.join("b.txt")).unwrap(), b"old-b");
        assert_eq!(staging.usage().items, 1);
    }
}
