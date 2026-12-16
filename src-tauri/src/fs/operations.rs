//! 文件操作执行器：复制 / 移动的后台队列、进度、取消与错误矩阵第一批。
//!
//! 本模块是 GLOSSARY 里 `Operation → Transaction` 执行器的第一刀：前端提交一个
//! `FileOperationRequest`（一个 Operation 意图），后端为它启动一个 Transaction
//! 执行单元；条目级失败跳过并汇总，整体标记「部分完成」。撤销栈由后续票实现
//! （ADR-0003），这里只产出可回滚所需的状态。
//!
//! 执行逻辑刻意不依赖 Tauri：进度通过回调闭包上报，取消通过 `AtomicBool`
//! 传入。这样 cargo 集成测试能用真实临时目录覆盖重试、锁、权限与部分失败。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, SystemTime};

use crate::contract::{
    ConflictEntry, ConflictPolicy, ConflictProbe, ConflictResolution, DirTarget, EntryKind,
    FailureKind, FileOperationRequest, IpcError, MAX_PROGRESS_FAILURES, OperationEntry,
    OperationFailure, OperationKind, OperationProgress, STAGING_MAX_BYTES, STAGING_MAX_ITEMS,
    StorageMedium, TransactionState,
};
use crate::fs::failures::{EntryFailure, classify, is_locked};
use crate::fs::paths::{
    is_placeholder_metadata, remove_entry, verbose_exists, verbose_metadata, verbose_path,
};
use crate::fs::staging::{StagedBackup, StagingArea};
use crate::fs::{listing, media, mutations, names, roots, trash};

/// 文件被锁时的重试次数（不含首次尝试）。
const LOCK_RETRY_ATTEMPTS: u32 = 3;
/// 每次重试前的退避时长；指数增长，避免和占用者抢锁。
const LOCK_RETRY_BACKOFF_MS: u64 = 40;

/// 回收站删除每批提交给 Shell 的条目数（票 #44）。
///
/// Shell 的 `IFileOperation` 一次提交才有批量性能（逐条提交 ~200ms/条），
/// 但整批 10 万条一次提交既没有进度也无法取消。折中成固定大小的块：
/// 每块一次 Shell 提交，块与块之间检查取消并上报进度。块大小由性能实测
/// （`docs/reports/大规模删除与撤销性能.md`）校准，兼顾取消延迟与总时长。
pub const DELETE_CHUNK_SIZE: usize = 128;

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
    /// 本次有覆盖成功、但没有备份可撤销（票 #69）。
    ///
    /// 与「撤销步被拒入栈」不同：这里是暂存预算不足或暂存区不可用，
    /// 命令层必须把它合并进终态快照的 `undoDegraded`。
    pub undo_degraded: bool,
}

/// 目的地是否允许把被覆盖的旧文件搬进暂存区（票 #55）。
///
/// 网络盘 / UNC 到本机是跨卷：把旧文件「暂存」到 `%LOCALAPPDATA%` 等于整份
/// 下载再上传，流量翻倍、大文件还会撞 512 MiB 上限。所以那边的覆盖直接接管，
/// 旧文件一去不回——与删除的强确认语义对称（ADR-0003 的介质例外），必须先
/// 拿到 `allow_permanent_overwrite` 才放行。
///
/// 返回 `Ok(false)` 表示本次操作不备份覆盖，执行器会把撤销标记为降级。
///
/// # 错误
/// 网络目的地 + 可能覆盖 + 没拿到强确认 → `ipc.error.operation.needsPermanentConfirmation`。
pub fn destination_backs_up_overwrites(request: &FileOperationRequest) -> Result<bool, IpcError> {
    let root = roots::resolve_target(&request.destination)?;
    if media::medium_of(&root) != StorageMedium::Network {
        return Ok(true);
    }
    if request.conflict_policy.may_overwrite() && !request.allow_permanent_overwrite {
        return Err(IpcError::contract_violation(
            "ipc.error.operation.needsPermanentConfirmation",
        ));
    }
    Ok(false)
}

/// 覆盖备份策略：会话级暂存区 + 这一趟要不要真的备份被覆盖的旧文件。
///
/// 网络盘 / UNC 目的地不备份（票 #55）：跨卷「备份」等于把旧文件整份下载到
/// 本机再上传新文件，流量翻倍还受 512 MiB 上限约束；那边的覆盖直接接管目标，
/// 旧文件不可恢复，与删除的强确认语义对称（ADR-0003 介质例外）。
#[derive(Debug, Clone, Copy)]
pub struct OverwriteBackup<'a> {
    pub area: &'a StagingArea,
    /// `false`：覆盖不搬旧文件进暂存区，撤销必然降级。
    pub backup: bool,
}

impl<'a> OverwriteBackup<'a> {
    /// 固定盘等可跨卷快速 rename 的目的地：照旧备份，覆盖可撤销。
    pub fn staged(area: &'a StagingArea) -> Self {
        Self { area, backup: true }
    }

    /// 网络目的地：不备份，覆盖不可撤销。
    pub fn direct(area: &'a StagingArea) -> Self {
        Self {
            area,
            backup: false,
        }
    }
}

/// 对一组已解析条目执行复制或移动（票 #12：带同名冲突策略）。
///
/// # 参数
/// `cancel` 由调用方持有，置为 `true` 后执行器在下一个条目边界停止；已完成的
/// 条目不会回滚（回滚是撤销栈的职责）。`on_progress` 在每个条目边界收到快照。
/// `overwrite` 决定覆盖时旧文件进不进暂存区，`policy` 决定同名冲突怎么处理。
/// `parallel` 只对复制生效：无冲突小文件条目按 chunk 并行（票 #161），关闭或
/// 移动时与并行层引入前的串行行为完全一致。
///
/// # 返回
/// 进度快照 + 成功条目明细（含被覆盖旧文件的备份句柄）。任何条目失败都会
/// 记录到 `failures` 并继续处理后续条目。
/// 并行复制段的攒批大小（票 #161）。与删除的 [`DELETE_CHUNK_SIZE`] 同构：
/// 取消粒度（最多滞后一批）与并行收益的折中——万级小文件在 NVMe 上一批
/// 约 1s 内完成。
const COPY_PARALLEL_CHUNK: usize = 64;

/// 单条目超过这个字节数不进并行段（基准：大文件并行无收益，串行保留
/// 取消粒度与逐条进度）。
const PARALLEL_MAX_ENTRY_BYTES: u64 = 16 * 1024 * 1024;

/// 攒批的无冲突复制条目（并行段输入）；`entry` 借用外层条目切片。
struct BufferedCopy<'a> {
    entry: &'a ResolvedEntry,
    destination: PathBuf,
}

/// 无冲突 File 条目是否可进并行段（票 #161 验收：链接/junction/占位退回安全路径）。
///
/// `verbose_metadata` 是 lstat：链接自己按串行处理（跟随目标的语义交还给
/// 串行路径）；大文件并行无收益（基准报告），超过上限走串行保留取消粒度。
/// 占位文件（云盘未水合，GLOSSARY）同样退回串行（票 #289）：`fs::copy` 会
/// 触发云端召回，8 worker × chunk 64 并发召回是网络与 CPU 双爆的风暴，
/// 串行逐个召回一次一个。属性直接读已取回的 lstat 元数据——非链接时与
/// `is_placeholder` 的口径一致，不多一次 stat 往返。
/// 判定失败（源不可见等）保守回串行——失败由串行路径如实记录。
fn parallel_copy_eligible(source: &Path) -> bool {
    match verbose_metadata(source) {
        Ok(meta) => {
            !meta.is_symlink()
                && meta.len() <= PARALLEL_MAX_ENTRY_BYTES
                && !is_placeholder_metadata(&meta)
        }
        Err(_) => false,
    }
}

/// 攒批复制条目的结果槽：`None` 表示被取消跳过，`Ok` 携带目录子项级失败
/// 明细（文件条目恒为空，票 #138）。
type CopySlot = Option<Result<Vec<ChildCopyFailure>, EntryFailure>>;

/// 执行并聚合一批无冲突复制条目；chunk 边界上报一次进度。
///
/// `workers > 1` 且攒到多条时按 worker 数均分连续段，每段一个作用域线程
/// 顺序调 [`copy_entry`]（每条目前查取消），段间无共享可变状态、结果槽归
/// 各线程独有，join 后按原条目顺序聚合——失败记录与成功登记的顺序与串行
/// 完全一致（目录子项级失败同样按序汇总，票 #138）。返回 `true` 表示取消
/// 已生效：chunk 内已完成的条目全部登记，调用方应立即以 `Cancelled` 终态
/// 收尾（与串行的条目边界语义一致）。
fn flush_copy_buffer(
    buffer: &mut Vec<BufferedCopy<'_>>,
    progress: &mut OperationProgress,
    completed_entries: &mut Vec<CompletedEntry>,
    cancel: &AtomicBool,
    workers: usize,
    on_progress: &mut dyn FnMut(Arc<OperationProgress>),
) -> bool {
    if buffer.is_empty() {
        return false;
    }
    progress.current_name = buffer[0].entry.name.clone();
    on_progress(Arc::new(progress.clone()));

    let mut slots: Vec<CopySlot> = (0..buffer.len()).map(|_| None).collect();
    if workers > 1 && buffer.len() > 1 {
        // 均分连续段；join 收集顺序 = 段顺序 = 原条目顺序。
        let per_worker = buffer.len().div_ceil(workers);
        let collected: Vec<Vec<CopySlot>> = thread::scope(|scope| {
            let handles: Vec<_> = buffer
                .chunks(per_worker)
                .map(|chunk| {
                    scope.spawn(move || {
                        let mut owned: Vec<CopySlot> = (0..chunk.len()).map(|_| None).collect();
                        for (slot, buffered) in owned.iter_mut().zip(chunk) {
                            if cancel.load(Ordering::Relaxed) {
                                break;
                            }
                            *slot = Some(copy_entry(
                                &buffered.entry.source,
                                &buffered.destination,
                                cancel,
                                &mut |_| {},
                            ));
                        }
                        owned
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().expect("copy worker panicked"))
                .collect()
        });
        for (slot, chunk) in slots.chunks_mut(per_worker).zip(collected) {
            slot.clone_from_slice(&chunk);
        }
    } else {
        for (slot, buffered) in slots.iter_mut().zip(buffer.iter()) {
            if cancel.load(Ordering::Relaxed) {
                break;
            }
            *slot = Some(copy_entry(
                &buffered.entry.source,
                &buffered.destination,
                cancel,
                &mut |_| {},
            ));
        }
    }

    // 按原条目顺序聚合：成功登记（撤销需要）、失败记录；chunk 全部聚合完
    // 才响应取消——并行段里已完成的条目不能丢登记。
    for (slot, buffered) in slots.into_iter().zip(buffer.iter()) {
        match slot {
            Some(Ok(child_failures)) => {
                // 票 #138：攒批条目虽只有文件，路径仍按目录子项语义统一处理。
                record_child_failures(progress, buffered.entry, child_failures);
                progress.completed += 1;
                completed_entries.push(CompletedEntry {
                    entry_id: buffered.entry.id.clone(),
                    name: buffered.entry.name.clone(),
                    kind: buffered.entry.kind,
                    destination: buffered.destination.clone(),
                    staged: None,
                });
            }
            Some(Err(failure)) if !cancel.load(Ordering::Relaxed) => {
                record_failure(progress, buffered.entry, failure);
            }
            // 取消后的失败与被取消跳过的条目（None）都不再记失败。
            _ => {}
        }
    }

    let cancelled = cancel.load(Ordering::Relaxed);
    buffer.clear();
    on_progress(Arc::new(progress.clone()));
    cancelled
}

#[allow(clippy::too_many_arguments)]
pub fn execute<F>(
    operation_id: &str,
    kind: OperationKind,
    entries: &[ResolvedEntry],
    cancel: &AtomicBool,
    overwrite: OverwriteBackup<'_>,
    policy: &ConflictPolicy,
    parallel: bool,
    mut on_progress: F,
) -> ExecutionOutcome
where
    F: FnMut(Arc<OperationProgress>),
{
    let total = u32::try_from(entries.len()).unwrap_or(u32::MAX);
    // 执行器持有可变的 owned 快照；上报时才构造 Arc 交给命令层。命令层的
    // registry 只存 Arc（引用计数），不再为每次回调深拷贝整份 failures（票 #39 第 12 项）。
    let mut progress = OperationProgress {
        operation_id: operation_id.to_owned(),
        kind,
        state: TransactionState::Running,
        completed: 0,
        failed: 0,
        total,
        current_name: String::new(),
        failures: Vec::new(),
        undo_degraded: false,
    };
    let mut completed_entries = Vec::new();
    // 票 #69：本次 Operation 的暂存预算。一旦判定将超上限就整步降级——
    // 后续条目不再暂存，已暂存的备份丢弃，终态标 undo_degraded。
    let mut staging_degraded = false;
    // 只有「覆盖成功但没备份」才算撤销降级；纯移动仍可撤销。
    let mut overwrite_undo_degraded = false;

    // 票 #161：并行段只吃「无冲突小文件复制」条目；开关关闭或场景不满足时
    // parallel_workers 为 1，全程走原串行路径，行为与并行层引入前一致。
    // 线程数按目标盘介质判定（基准见 docs/reports/复制串行基准-2026-12-10.md）。
    let parallel_workers = if parallel && kind == OperationKind::Copy {
        match entries
            .first()
            .and_then(|entry| entry.destination.parent())
            .map(Path::to_path_buf)
        {
            Some(dir) => media::copy_workers_for(&dir),
            None => 1,
        }
    } else {
        1
    };
    let mut buffer: Vec<BufferedCopy<'_>> = Vec::new();

    on_progress(Arc::new(progress.clone()));

    for (index, entry) in entries.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            progress.state = TransactionState::Cancelled;
            progress.current_name.clear();
            on_progress(Arc::new(progress.clone()));
            return ExecutionOutcome {
                progress,
                completed_entries,
                undo_degraded: overwrite_undo_degraded,
            };
        }

        progress.current_name = entry.name.clone();
        on_progress(Arc::new(progress.clone()));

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
        //
        // 票 #69：先按大小做预算，超出双上限就整步降级。不能等 stage 登记
        // 后再被 enforce_limits 淘汰——那会在新文件写入前删掉旧文件。
        let staged = if conflict && resolution == ConflictResolution::Overwrite && overwrite.backup
        {
            if staging_degraded || !overwrite.area.is_available() {
                staging_degraded = true;
                if drop_all_staged(overwrite.area, &mut completed_entries) {
                    overwrite_undo_degraded = true;
                }
                None
            } else {
                match StagingArea::measure(&entry.destination) {
                    Ok(bytes) => {
                        let usage = overwrite.area.usage();
                        let exceeds = bytes > STAGING_MAX_BYTES
                            || u64::from(usage.items) + 1 > u64::from(STAGING_MAX_ITEMS)
                            || usage.bytes.saturating_add(bytes) > STAGING_MAX_BYTES;
                        if exceeds {
                            staging_degraded = true;
                            if drop_all_staged(overwrite.area, &mut completed_entries) {
                                overwrite_undo_degraded = true;
                            }
                            None
                        } else {
                            // 票 #337 顺带项：上面刚量出的字节数直接带进 stage，
                            // 含 junction 的目录不再做第二遍递归计量。
                            match overwrite.area.stage_measured(
                                &format!("{operation_id}#{index}"),
                                &entry.destination,
                                &entry.name,
                                entry.kind,
                                bytes,
                            ) {
                                Ok(backup) => Some(backup),
                                Err(failure) => {
                                    record_failure(&mut progress, entry, failure);
                                    on_progress(Arc::new(progress.clone()));
                                    continue;
                                }
                            }
                        }
                    }
                    Err(failure) => {
                        // 量不出大小就不冒险：无备份的覆盖等于赌数据。
                        record_failure(&mut progress, entry, failure);
                        on_progress(Arc::new(progress.clone()));
                        continue;
                    }
                }
            }
        } else {
            None
        };

        // 暂存降级时目标仍在原位：覆盖必须走「直接接管」路径，
        // 否则 copy_entry 的同名检查会把整批覆盖全挡成失败。
        let overwriting = staged.is_none() && resolution == ConflictResolution::Overwrite;
        // 票 #161：无冲突的小文件复制条目先攒批并行；冲突、覆盖、大文件、
        // 链接、占位（票 #289）与移动条目打断攒批，先清缓冲再走原串行路径（行为不变）。
        let parallel_eligible = parallel_workers > 1
            && !conflict
            && entry.kind == EntryKind::File
            && parallel_copy_eligible(&entry.source);
        if parallel_eligible {
            buffer.push(BufferedCopy {
                entry,
                destination: destination.clone(),
            });
            if buffer.len() >= COPY_PARALLEL_CHUNK
                && flush_copy_buffer(
                    &mut buffer,
                    &mut progress,
                    &mut completed_entries,
                    cancel,
                    parallel_workers,
                    &mut on_progress,
                )
            {
                return ExecutionOutcome {
                    progress,
                    completed_entries,
                    undo_degraded: overwrite_undo_degraded,
                };
            }
            continue;
        }
        if flush_copy_buffer(
            &mut buffer,
            &mut progress,
            &mut completed_entries,
            cancel,
            parallel_workers,
            &mut on_progress,
        ) {
            return ExecutionOutcome {
                progress,
                completed_entries,
                undo_degraded: overwrite_undo_degraded,
            };
        }
        let attempted = if conflict && resolution == ConflictResolution::Skip {
            // 既有语义：同名视为跳过，不改写目标。
            Err(EntryFailure::new(
                FailureKind::NameConflict,
                "ipc.error.operation.nameConflict",
            ))
        } else {
            match kind {
                OperationKind::Copy => {
                    if overwriting {
                        copy_entry_overwriting(&entry.source, &destination, cancel, &mut |child| {
                            progress.current_name = child.to_owned();
                            on_progress(Arc::new(progress.clone()));
                        })
                    } else {
                        copy_entry(&entry.source, &destination, cancel, &mut |child| {
                            progress.current_name = child.to_owned();
                            on_progress(Arc::new(progress.clone()));
                        })
                    }
                }
                OperationKind::Move => {
                    // 移动没有子项级跳过（跳过子项会在源删除里丢数据）；但跨盘
                    // 回退的「源删除失败」以残留明细随 Ok 返回（票 #139）。
                    if overwriting {
                        move_entry_overwriting(&entry.source, &destination, cancel)
                    } else {
                        move_entry(&entry.source, &destination, cancel)
                    }
                }
                // 删除走 execute_delete，不进复制/移动执行器；到这里是调用方错误。
                OperationKind::Delete => Err(EntryFailure::new(
                    FailureKind::IoError,
                    "ipc.error.operation.ioError",
                )),
            }
        };

        match attempted {
            Ok(child_failures) => {
                // 票 #138：目录部分成功时子项失败逐条计入明细与 failed 计数，
                // 目录本身仍按完成计数（全部子项失败才升级为条目失败）；终态
                // PartiallyCompleted 由收尾处的 failed/completed 推导。
                record_child_failures(&mut progress, entry, child_failures);
                progress.completed += 1;
                if resolution == ConflictResolution::Overwrite && staged.is_none() {
                    overwrite_undo_degraded = true;
                }
                completed_entries.push(CompletedEntry {
                    entry_id: entry.id.clone(),
                    name: entry.name.clone(),
                    kind: entry.kind,
                    destination: destination.clone(),
                    staged,
                });
                // 票 #69：已落地的条目必须先计数并登记，再响应取消——
                // 否则移动场景文件已经移走、撤销栈却没有记录。
                if cancel.load(Ordering::Relaxed) {
                    progress.state = TransactionState::Cancelled;
                    progress.current_name.clear();
                    on_progress(Arc::new(progress.clone()));
                    return ExecutionOutcome {
                        progress,
                        completed_entries,
                        undo_degraded: overwrite_undo_degraded,
                    };
                }
            }
            Err(failure) => {
                // 只有旧文件确实已进暂存区时，目标位置才一定是本次写入的
                // 产物（半截文件/目录）。先清掉才能把旧文件 rename 回去；
                // 降级路径没有备份，目标可能还是未被碰过的旧文件，不能碰。
                if let Some(backup) = staged {
                    if resolution == ConflictResolution::Overwrite {
                        remove_partial_destination(&destination);
                    }
                    if let Err(error) = overwrite.area.restore(&backup.key, &entry.destination) {
                        // 还原失败不能静默：旧文件仍在暂存区，账本有记录。
                        buddyx_diag!(
                            "[buddyx][operation] restore overwritten failed: \
                             key={} error={error:?} original={}",
                            backup.key,
                            entry.destination.display()
                        );
                    }
                }
                // 用户主动取消导致的中断不算失败。
                if !cancel.load(Ordering::Relaxed) {
                    record_failure(&mut progress, entry, failure);
                }
                if cancel.load(Ordering::Relaxed) {
                    progress.state = TransactionState::Cancelled;
                    progress.current_name.clear();
                    on_progress(Arc::new(progress.clone()));
                    return ExecutionOutcome {
                        progress,
                        completed_entries,
                        undo_degraded: overwrite_undo_degraded,
                    };
                }
            }
        }
        // 条目一结束就上报：取消信号必须在下一个条目边界前被看到。
        on_progress(Arc::new(progress.clone()));
    }

    // 收尾：flush 最后一批攒批条目；取消时已完成条目已在 chunk 内登记。
    if flush_copy_buffer(
        &mut buffer,
        &mut progress,
        &mut completed_entries,
        cancel,
        parallel_workers,
        &mut on_progress,
    ) {
        return ExecutionOutcome {
            progress,
            completed_entries,
            undo_degraded: overwrite_undo_degraded,
        };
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
    progress.undo_degraded = overwrite_undo_degraded;
    on_progress(Arc::new(progress.clone()));
    ExecutionOutcome {
        progress,
        completed_entries,
        undo_degraded: overwrite_undo_degraded,
    }
}

/// 删除执行的结果：进度 + 撤销所需快照。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeleteExecutionOutcome {
    pub progress: OperationProgress,
    /// 发起删除前的时刻；撤销时用它筛掉更早的同名回收站条目。
    pub deleted_at: SystemTime,
    /// 真正进了回收站（或被永久删除）的条目；失败/取消的不在内。
    pub deleted: Vec<mutations::DeletedEntry>,
}

/// 对已解析的变更条目执行删除（票 #44：可取消、有进度的后台 Transaction）。
///
/// 回收站路径按 [`DELETE_CHUNK_SIZE`] 分批提交给 Shell：每批一次 IFileOperation
/// 批量删除，批与批之间检查 `cancel` 并上报进度——取消在条目边界（批边界）生效，
/// 已完成的批不回滚。不可回收介质的永久删除逐条处理，取消粒度更细。
///
/// 只依赖 Tauri 无关的类型，集成测试能用真实临时目录覆盖进度、取消与部分失败。
pub fn execute_delete<F>(
    operation_id: &str,
    entries: &[mutations::MutationEntry],
    permanent: bool,
    cancel: &AtomicBool,
    mut on_progress: F,
) -> DeleteExecutionOutcome
where
    F: FnMut(Arc<OperationProgress>),
{
    let total = u32::try_from(entries.len()).unwrap_or(u32::MAX);
    let mut progress = OperationProgress {
        operation_id: operation_id.to_owned(),
        kind: OperationKind::Delete,
        state: TransactionState::Running,
        completed: 0,
        failed: 0,
        total,
        current_name: String::new(),
        failures: Vec::new(),
        undo_degraded: false,
    };
    let deleted_at = SystemTime::now();
    let mut deleted = Vec::new();
    on_progress(Arc::new(progress.clone()));

    if permanent {
        execute_permanent_delete(
            entries,
            cancel,
            &mut progress,
            &mut deleted,
            &mut on_progress,
        );
    } else {
        for chunk in entries.chunks(DELETE_CHUNK_SIZE) {
            if cancel.load(Ordering::Relaxed) {
                finish_cancelled(&mut progress, &mut on_progress);
                return DeleteExecutionOutcome {
                    progress,
                    deleted_at,
                    deleted,
                };
            }
            progress.current_name = chunk
                .first()
                .map(|entry| entry.name.clone())
                .unwrap_or_default();
            on_progress(Arc::new(progress.clone()));

            let paths: Vec<PathBuf> = chunk.iter().map(|entry| entry.path.clone()).collect();
            let results = trash::delete_to_trash(&paths);
            for (entry, result) in chunk.iter().zip(results) {
                match result {
                    Ok(()) => {
                        progress.completed += 1;
                        deleted.push(mutations::DeletedEntry {
                            path: entry.path.clone(),
                            name: entry.name.clone(),
                            kind: entry.kind,
                        });
                    }
                    Err(failure) => record_mutation_failure(&mut progress, entry, failure),
                }
            }
            on_progress(Arc::new(progress.clone()));
        }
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
    on_progress(Arc::new(progress.clone()));
    DeleteExecutionOutcome {
        progress,
        deleted_at,
        deleted,
    }
}

/// 不可回收介质：逐条删除，取消在每条之间生效。
fn execute_permanent_delete<F>(
    entries: &[mutations::MutationEntry],
    cancel: &AtomicBool,
    progress: &mut OperationProgress,
    deleted: &mut Vec<mutations::DeletedEntry>,
    on_progress: &mut F,
) where
    F: FnMut(Arc<OperationProgress>),
{
    for entry in entries {
        if cancel.load(Ordering::Relaxed) {
            finish_cancelled(progress, on_progress);
            return;
        }
        progress.current_name = entry.name.clone();
        on_progress(Arc::new(progress.clone()));

        // 链接只删链接本身：is_dir() 会跟随 junction 指到目标，递归删会毁掉数据（票 #132）。
        let result = remove_entry(&entry.path);
        match result {
            Ok(()) => {
                progress.completed += 1;
                deleted.push(mutations::DeletedEntry {
                    path: entry.path.clone(),
                    name: entry.name.clone(),
                    kind: entry.kind,
                });
            }
            Err(error) => {
                let failure = classify(&error, &entry.path);
                buddyx_diag!("[buddyx][delete] permanent delete failed: {failure:?}");
                record_mutation_failure(progress, entry, failure);
            }
        }
        on_progress(Arc::new(progress.clone()));
    }
}

fn finish_cancelled<F>(progress: &mut OperationProgress, on_progress: &mut F)
where
    F: FnMut(Arc<OperationProgress>),
{
    progress.state = TransactionState::Cancelled;
    progress.current_name.clear();
    on_progress(Arc::new(progress.clone()));
}

fn record_mutation_failure(
    progress: &mut OperationProgress,
    entry: &mutations::MutationEntry,
    failure: EntryFailure,
) {
    // 票 #140：明细有界，计数无界。前端用 failed - failures.len() 显示省略数。
    if progress.failures.len() < MAX_PROGRESS_FAILURES {
        progress.failures.push(OperationFailure {
            entry_id: entry.id.clone(),
            name: entry.name.clone(),
            kind: failure.kind,
            message_key: failure.message_key.to_owned(),
            holder: failure.holder,
        });
    }
    progress.failed += 1;
}

fn record_failure(progress: &mut OperationProgress, entry: &ResolvedEntry, failure: EntryFailure) {
    if progress.failures.len() < MAX_PROGRESS_FAILURES {
        progress.failures.push(OperationFailure {
            entry_id: entry.id.clone(),
            name: entry.name.clone(),
            kind: failure.kind,
            message_key: failure.message_key.to_owned(),
            holder: failure.holder,
        });
    }
    progress.failed += 1;
}

/// 票 #138：目录内子项级失败——其余子项照常复制，失败逐条汇总进进度明细。
#[derive(Clone)]
struct ChildCopyFailure {
    /// 相对父目录的子路径（嵌套失败已带上祖先目录名），展示时拼成 `目录\子文件`。
    relative: String,
    failure: EntryFailure,
}

/// 票 #138：子项级失败计入进度。明细有界（MAX_PROGRESS_FAILURES），计数无界；
/// 名称是父目录名 + 子路径的层级形态，`entry_id` 沿用父目录的 id。`failed`
/// 按子项数累加——`completed`（父目录条目）+ `failed` 因此可能超过 `total`，
/// 前端百分比与差额展示都已夹持非负（票 #290 的 `Math.max(0, …)`）。
fn record_child_failures(
    progress: &mut OperationProgress,
    entry: &ResolvedEntry,
    failures: Vec<ChildCopyFailure>,
) {
    for failure in failures {
        if progress.failures.len() < MAX_PROGRESS_FAILURES {
            // relative 为空表示残留的就是源条目自身（跨盘移动源删除失败，
            // 票 #139），名称不带目录前缀。
            let name = if failure.relative.is_empty() {
                entry.name.clone()
            } else {
                format!("{}\\{}", entry.name, failure.relative)
            };
            progress.failures.push(OperationFailure {
                entry_id: entry.id.clone(),
                name,
                kind: failure.failure.kind,
                message_key: failure.failure.message_key.to_owned(),
                holder: failure.failure.holder,
            });
        }
        progress.failed += 1;
    }
}

/// 整步降级时丢弃本步已暂存的备份（票 #69）。
///
/// 一个 Operation 一步撤销，必须完整；既然后续不再暂存，前面这些备份也
/// 不能留给撤销栈。旧文件会被新文件替换，终态 `undoDegraded` 明示。
///
/// 返回是否真的丢掉了备份——用于在「当前条目随后失败」时仍能标记降级。
fn drop_all_staged(staging: &StagingArea, completed: &mut [CompletedEntry]) -> bool {
    let mut dropped = false;
    for entry in completed.iter_mut() {
        if let Some(backup) = entry.staged.take() {
            staging.discard(&backup.key);
            dropped = true;
        }
    }
    dropped
}

/// 清掉本次失败写入留在目标位置上的半截产物（票 #69）。
///
/// 只在 overwrite 流程调用：此时目标位置归本次操作支配，旧文件已暂存。
/// 目录复制的中途失败由 `DirectoryCopyCleanup` 负责，这里兜底文件与
/// 竞态残留；删除失败只留诊断，不阻断旧文件还原。
fn remove_partial_destination(destination: &Path) {
    if verbose_metadata(destination).is_err() {
        return;
    }
    if let Err(error) = remove_entry(destination) {
        buddyx_diag!("[buddyx][operation] cleanup partial destination failed: {error}");
    }
}

/// 校验请求并把 id 解析成真实路径对。
///
/// 关键点：id 必须与「请求 source + 名称片段 + 磁盘真实种类」的重算值一致，
/// 防止前端把别的目录/名称铸造的 id 挂到这个 source 上做越界操作。条目不在
/// 盘上按过期处理（前端重新枚举即可）。目标同名冲突在执行层判为跳过项。
pub fn resolve_entries(request: &FileOperationRequest) -> Result<Vec<ResolvedEntry>, IpcError> {
    request.validate()?;
    let destination_root = roots::resolve_target(&request.destination)?;
    let mut resolved = resolve_entries_for_source(&request.source, &request.entries)?;
    for (entry, request_entry) in resolved.iter_mut().zip(&request.entries) {
        entry.destination = destination_root.join(&request_entry.name);
    }
    Ok(resolved)
}

/// 只解析源侧：id 防伪 + 磁盘真实种类；destination 留空由调用方按需补齐。
///
/// 对外拖出 / OS 剪贴板（票 #205）没有目的地，取 `source` 就够；复制/移动
/// 由 `resolve_entries` 在此之上补 destination。防伪口径两处完全一致：id
/// 必须与「source + 名称片段 + 磁盘真实种类」的重算值相同，条目不在盘上
/// 按过期处理（前端重新枚举即可）。
pub fn resolve_entries_for_source(
    source: &DirTarget,
    entries: &[OperationEntry],
) -> Result<Vec<ResolvedEntry>, IpcError> {
    let source_root = roots::resolve_target(source)?;
    let mut resolved = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let source_path = source_root.join(&entry.name);
        let Some(kind) = mutations::entry_kind_on_disk(&source_path) else {
            return Err(IpcError::not_found("ipc.error.entryHandleExpired")
                .with_param("index", index.to_string()));
        };
        if listing::mint_entry_id(source, &entry.name, kind) != entry.id {
            return Err(IpcError::contract_violation("ipc.error.entryMismatch")
                .with_param("index", index.to_string()));
        }

        resolved.push(ResolvedEntry {
            id: entry.id.clone(),
            name: entry.name.clone(),
            kind,
            source: source_path,
            // 拖出场景没有目的地；复制/移动由 resolve_entries 逐条补齐。
            destination: PathBuf::new(),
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

/// 目标是否落在「源目录 + 任一条目名」之内（票 #69 / 票 #132）。
///
/// 把目录复制/移动进自己的子树，会让递归复制读到自己刚生成的副本，
/// 直到栈溢出——`spawn_blocking` 线程栈溢出是进程 abort，不是可汇总的失败。
/// 这里先做逻辑目标逐段比较（大小写不敏感、不拼路径），再做一次**物理**包含
/// 检查：junction / 符号链接可以让逻辑上无关的两条路径指向同一棵子树，只比
/// 片段会被绕过。canonicalize 只出现在这道防线与复制的环检测里，绝不扩散到
/// 路径拼装链路。命令层在 `begin` 之前整单拒绝。
pub fn is_destination_inside_source(request: &FileOperationRequest) -> bool {
    if logical_inside_source(request) {
        return true;
    }
    physically_inside_source(request)
}

fn logical_inside_source(request: &FileOperationRequest) -> bool {
    if request.source.root_id != request.destination.root_id {
        return false;
    }
    let destination: Vec<String> = request
        .destination
        .segments
        .iter()
        .map(|segment| segment.to_lowercase())
        .collect();
    request.entries.iter().any(|entry| {
        if entry.name.is_empty() || request.source.segments.len() >= destination.len() {
            return false;
        }
        let mut prefix: Vec<String> = request
            .source
            .segments
            .iter()
            .map(|segment| segment.to_lowercase())
            .collect();
        prefix.push(entry.name.to_lowercase());
        destination.len() >= prefix.len() && destination[..prefix.len()] == prefix[..]
    })
}

/// junction 绕过时的物理包含检查：canonicalize 源根、每个选中的源条目与目标根，
/// 目标物理路径只要落在任一源物理路径之内（含相等）就拒绝。
///
/// 票 #337 顺带项：解析失败要区分「不存在 / 不可解析」——悬空 junction 的目标
/// 不存在，空子树物理上装不下目的地，跳过该路径是安全的；权限之类的其它失败
/// 说明「无法证明不含」，按包含处理整单拒绝（宁枉勿纵）。
fn physically_inside_source(request: &FileOperationRequest) -> bool {
    let (Ok(source_root), Ok(destination_root)) = (
        roots::resolve_target(&request.source),
        roots::resolve_target(&request.destination),
    ) else {
        return false;
    };
    let destination = match std::fs::canonicalize(verbose_path(&destination_root)) {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // 目标还不存在（典型的新子目录）：逻辑检查已经覆盖这一段。
            return false;
        }
        Err(_) => return true,
    };
    let mut source_paths = Vec::new();
    match std::fs::canonicalize(verbose_path(&source_root)) {
        Ok(root) => source_paths.push(root),
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return true,
        Err(_) => {}
    }
    for entry in &request.entries {
        if entry.name.is_empty() {
            continue;
        }
        match std::fs::canonicalize(verbose_path(&source_root.join(&entry.name))) {
            Ok(path) => source_paths.push(path),
            // 悬空链接的目标不存在：空子树装不下目的地，跳过而不是放行存疑路径。
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return true,
        }
    }
    source_paths
        .iter()
        .any(|source| path_starts_with(&destination, source))
}

/// Windows 大小写不敏感，`canonicalize` 又统一返回 verbatim 形态；先归一大小写
/// 再按组件比前缀，避免 `C:\\src2` 误命中 `C:\\src`。
/// 大小写不敏感的组件前缀比较；`fs::drag` 的物理子树防线复用（票 #206）。
pub(crate) fn path_starts_with(path: &Path, prefix: &Path) -> bool {
    let path = PathBuf::from(path.to_string_lossy().to_lowercase());
    let prefix = PathBuf::from(prefix.to_string_lossy().to_lowercase());
    path.starts_with(prefix)
}

/// 复制一个条目；目录递归复制。`on_child` 在每个子条目边界上报活动名，
/// 让单个巨大目录复制时 UI 仍能显示进展（分母仍是顶层条目数）。
///
/// 票 #138：目录内部的子项失败不拖垮整条目录——失败子项收集进返回的
/// `Vec<ChildCopyFailure>`，其余子项照常落地；致命错误（取消、建目录失败等）
/// 仍走 `Err` 让整条条目失败。
fn copy_entry(
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
    on_child: &mut dyn FnMut(&str),
) -> Result<Vec<ChildCopyFailure>, EntryFailure> {
    if cancel.load(Ordering::Relaxed) {
        return Err(cancelled());
    }
    if verbose_exists(destination) {
        return Err(EntryFailure::new(
            FailureKind::NameConflict,
            "ipc.error.operation.nameConflict",
        ));
    }

    let meta = followed_metadata(source)?;
    if meta.is_dir() {
        copy_directory(source, destination, cancel, on_child, &mut HashSet::new())
    } else {
        copy_file(source, destination, cancel).map(|_| Vec::new())
    }
}

/// 跟随链接读源元数据（票 #132）。
///
/// `verbose_metadata` 是 lstat，链接自己永远不是「目标目录」；跟随目标才能按
/// Explorer 语义复制内容。悬空链接目标已不存在，按条目级 sourceMissing 跳过，
/// 绝不把 Win32 ERROR_ACCESS_DENIED(5) 冒泡成整单失败。
fn followed_metadata(source: &Path) -> Result<std::fs::Metadata, EntryFailure> {
    match std::fs::metadata(verbose_path(source)) {
        Ok(meta) => Ok(meta),
        Err(_) if verbose_metadata(source).is_ok() => Err(EntryFailure::source_missing()),
        Err(error) => Err(classify(&error, source)),
    }
}

/// 无备份覆盖（暂存降级专用）：目标旧文件可能仍在原位，直接接管。
///
/// 用户已在冲突对话框确认覆盖，终态会明示不可撤销。文件改走
/// [`copy_file_overwriting`] 的「临时名写入 + 原子替换」（票 #139）；目录无法
/// 原地合并，保持先整体删除再复制（删之前无备份本就是「强确认不可恢复」
/// 语义，票 #55；删除失败则条目失败，旧目录保持不动）。子项级语义与
/// [`copy_entry`] 一致（票 #138）：目录内部的子项失败收集返回，不拖垮整条目录。
fn copy_entry_overwriting(
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
    on_child: &mut dyn FnMut(&str),
) -> Result<Vec<ChildCopyFailure>, EntryFailure> {
    if cancel.load(Ordering::Relaxed) {
        return Err(cancelled());
    }
    let meta = followed_metadata(source)?;
    if meta.is_dir() {
        remove_existing_destination(destination)?;
        copy_directory(source, destination, cancel, on_child, &mut HashSet::new())
    } else {
        copy_file_overwriting(source, destination, cancel).map(|_| Vec::new())
    }
}

/// 覆盖写入用的临时名：与目标同目录（同卷才能原子 rename 替换）。
fn overwriting_tmp_path(destination: &Path) -> PathBuf {
    let mut name = destination
        .file_name()
        .map(|name| name.to_owned())
        .unwrap_or_default();
    name.push(".buddyx-tmp");
    destination.with_file_name(name)
}

/// 无备份覆盖的文件变体（票 #139）：先写 `<name>.buddyx-tmp`，成功后
/// `rename` 原子替换目标（Windows `MoveFileEx(REPLACE_EXISTING)`）。
///
/// 中途失败（盘满 / 断网 / 源被锁）只留下 tmp——清掉即可，旧目标自始至终
/// 未被触碰；消除「先删后写 / 原地截断」把旧文件毁在半路的窗口。
fn copy_file_overwriting(
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
) -> Result<(), EntryFailure> {
    let tmp = overwriting_tmp_path(destination);
    if let Err(error) = copy_file(source, &tmp, cancel) {
        // 写 tmp 失败：清掉残留，目标原样。
        if let Err(cleanup) = std::fs::remove_file(verbose_path(&tmp)) {
            buddyx_diag!("[buddyx][operation] cleanup overwrite tmp failed: {cleanup}");
        }
        return Err(error);
    }
    let result = with_lock_retries(cancel, || {
        std::fs::rename(verbose_path(&tmp), verbose_path(destination))
    });
    if let Err(error) = result {
        if let Err(cleanup) = std::fs::remove_file(verbose_path(&tmp)) {
            buddyx_diag!("[buddyx][operation] cleanup overwrite tmp failed: {cleanup}");
        }
        return Err(classify(&error, destination));
    }
    Ok(())
}

/// 无备份覆盖的移动变体（票 #139）。
///
/// 文件 → 非目录目的地：`rename` 自带 `MOVEFILE_REPLACE_EXISTING`，一步原子
/// 替换，不再先删目标；涉及目录仍先删后移（目录无法原地替换，删之前无备份
/// 本就是「强确认不可恢复」语义，票 #55）。
fn move_entry_overwriting(
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
) -> Result<Vec<ChildCopyFailure>, EntryFailure> {
    if cancel.load(Ordering::Relaxed) {
        return Err(cancelled());
    }
    let source_is_file = verbose_metadata(source)
        .map(|meta| !meta.is_dir())
        .unwrap_or(false);
    let destination_is_dir = verbose_metadata(destination)
        .map(|meta| meta.is_dir())
        .unwrap_or(false);
    if source_is_file && !destination_is_dir {
        return with_lock_retries(cancel, || {
            std::fs::rename(verbose_path(source), verbose_path(destination))
        })
        .map(|_| Vec::new())
        .map_err(|error| classify(&error, source));
    }
    remove_existing_destination(destination)?;
    move_entry(source, destination, cancel)
}

/// 删除目标位置上的旧条目；目标不存在视为成功。
fn remove_existing_destination(destination: &Path) -> Result<(), EntryFailure> {
    if verbose_metadata(destination).is_err() {
        return Ok(());
    }
    remove_entry(destination).map_err(|error| classify(&error, destination))
}

/// 目录复制的半成品清理守卫（票 #39 P2-2）。
///
/// `copy_directory` 只在目标不存在时被调用，目标由本次调用新建。任何中途致命
/// 失败或取消都会让外层把整条目录条目当作失败跳过；若不删掉已建目标，重试会
/// 永远撞 NameConflict。仅当本次调用正常收尾后才提交（票 #138：有子项级跳过
/// 也算正常收尾——部分落地的内容保留，撤销时随条目登记一并清理）。
struct DirectoryCopyCleanup<'a> {
    destination: &'a Path,
    committed: bool,
}

impl Drop for DirectoryCopyCleanup<'_> {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        // 清理失败无法向上冒泡（Drop 上下文）；写入诊断供本地排查（§3.3）。
        if let Err(error) = remove_entry(self.destination) {
            buddyx_diag!("[buddyx][copy] cleanup partial directory failed: {error}");
        }
    }
}

/// 递归复制目录；`ancestors` 是跟随链接后的物理祖先栈，用于环检测（票 #132）。
///
/// 自引用 junction 会让「跟随目标复制」无限递归直到 `spawn_blocking` 线程栈溢出
/// （进程 abort，不是可汇总的失败）。canonicalize 只在这里与嵌套防线出现：物理
/// 路径已在祖先栈中就直接跳过该子目录，既不建空目录也不复制副本。
///
/// 票 #138：子项失败按子项级跳过并收集返回（嵌套失败已带上本层目录名前缀），
/// 其余子项照常落地；只有取消或本层根本无法进行（建目录 / 枚举失败）才走
/// `Err` 让整条目录条目失败。
fn copy_directory(
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
    on_child: &mut dyn FnMut(&str),
    ancestors: &mut HashSet<PathBuf>,
) -> Result<Vec<ChildCopyFailure>, EntryFailure> {
    let physical =
        std::fs::canonicalize(verbose_path(source)).unwrap_or_else(|_| verbose_path(source));
    if !ancestors.insert(physical.clone()) {
        return Ok(Vec::new());
    }
    let result = copy_directory_children(source, destination, cancel, on_child, ancestors);
    ancestors.remove(&physical);
    result
}

fn copy_directory_children(
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
    on_child: &mut dyn FnMut(&str),
    ancestors: &mut HashSet<PathBuf>,
) -> Result<Vec<ChildCopyFailure>, EntryFailure> {
    verbose_create_dir(destination).map_err(|error| classify(&error, destination))?;
    let mut cleanup = DirectoryCopyCleanup {
        destination,
        committed: false,
    };

    let reader =
        std::fs::read_dir(verbose_path(source)).map_err(|error| classify(&error, source))?;
    // 本层尝试过的子项数与其中直接失败的子项数（嵌套目录的部分失败不算直接
    // 失败——它自身已落地，明细照样上报但“全部失败”判定只看本层）。
    let mut child_total = 0usize;
    let mut child_failures = 0usize;
    let mut details: Vec<ChildCopyFailure> = Vec::new();
    for item in reader {
        // 目录枚举与属性读取之间条目可能被外部改删：跳过这一项而不是让整批失败。
        let Ok(item) = item else {
            continue;
        };
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        let name = item.file_name();
        let child_source = item.path();
        let child_destination = destination.join(&name);
        // 跟随链接决定子项是目录还是文件。目标读不出但条目本身还在（悬空链接、
        // 被占用）按子项级失败汇总（票 #138）；条目已被外部删掉才维持静默跳过。
        let meta = match std::fs::metadata(verbose_path(&child_source)) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                continue;
            }
            Err(_) if verbose_metadata(&child_source).is_ok() => {
                child_total += 1;
                child_failures += 1;
                details.push(ChildCopyFailure {
                    relative: name.to_string_lossy().into_owned(),
                    failure: EntryFailure::source_missing(),
                });
                continue;
            }
            Err(error) => {
                child_total += 1;
                child_failures += 1;
                details.push(ChildCopyFailure {
                    relative: name.to_string_lossy().into_owned(),
                    failure: classify(&error, &child_source),
                });
                continue;
            }
        };
        on_child(&name.to_string_lossy());
        child_total += 1;
        let result = if meta.is_dir() {
            copy_directory(
                &child_source,
                &child_destination,
                cancel,
                on_child,
                ancestors,
            )
        } else {
            copy_file(&child_source, &child_destination, cancel).map(|_| Vec::new())
        };
        // 票 #138：子项失败按子项级跳过，其余子项照常复制；取消导致的失败
        // 例外——它必须停下整单，先于入清单判定，守卫会清掉已建目标。
        let nested = match result {
            Err(failure) if cancel.load(Ordering::Relaxed) => return Err(failure),
            Err(failure) => {
                child_failures += 1;
                details.push(ChildCopyFailure {
                    relative: name.to_string_lossy().into_owned(),
                    failure,
                });
                continue;
            }
            Ok(mut nested) => {
                // 嵌套子目录返回的失败还要补上本层目录名作前缀。
                for failure in &mut nested {
                    failure.relative = format!("{}\\{}", name.to_string_lossy(), failure.relative);
                }
                nested
            }
        };
        details.extend(nested);
    }
    // 票 #138：全部子项失败才算条目失败——此时守卫尚未提交，返回 Err 会
    // 删掉已建目标，与旧「一败全弃」在无落地场景的行为一致。
    if child_total > 0 && child_failures == child_total {
        return Err(details.swap_remove(0).failure);
    }
    cleanup.committed = true;
    Ok(details)
}

fn copy_file(source: &Path, destination: &Path, cancel: &AtomicBool) -> Result<(), EntryFailure> {
    with_lock_retries(cancel, || {
        std::fs::copy(verbose_path(source), verbose_path(destination)).map(|_| ())
    })
    .map_err(|error| classify(&error, source))
}

/// 取消在递归内部的表现：记一条失败并让外层循环停下。
fn cancelled() -> EntryFailure {
    EntryFailure::new(FailureKind::IoError, "ipc.error.operation.ioError")
}

/// 移动条目：同盘用 `rename`（原子），跨盘回退为复制 + 删除。
///
/// 票 #139：跨盘回退里「复制成功、源删除失败」不再整条报失败——目标已完整
/// 落地，改报「成功 + 失败清单记源残留」（`Ok` 携带残留明细），避免重试时
/// 复制出第二份副本。
fn move_entry(
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
) -> Result<Vec<ChildCopyFailure>, EntryFailure> {
    if cancel.load(Ordering::Relaxed) {
        return Err(cancelled());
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
        Ok(()) => Ok(Vec::new()),
        Err(error) if is_cross_device(&error) => {
            copy_then_remove_source(source, destination, cancel)
        }
        Err(error) => Err(classify(&error, source)),
    }
}

/// 跨盘移动的回退：复制到目的地后删除源。
///
/// 移动必须全有全无（票 #138 的子项级语义只属于纯复制）：跳过的子项会在
/// 随后的源删除里丢数据，任一子项失败就按条目级失败收场，源目录原样保留。
/// 复制成功而源删除失败时按「源残留」上报（票 #139）：目标是完整的，残留
/// 明细的 `relative` 为空，表示残留的就是源条目自身。
fn copy_then_remove_source(
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
) -> Result<Vec<ChildCopyFailure>, EntryFailure> {
    let child_failures = copy_entry(source, destination, cancel, &mut |_| {})?;
    if let Some(first) = child_failures.into_iter().next() {
        return Err(first.failure);
    }
    match remove_entry(source) {
        Ok(()) => Ok(Vec::new()),
        Err(error) => {
            buddyx_diag!(
                "[buddyx][move] source leftover after copy: {error} source={}",
                source.display()
            );
            Ok(vec![ChildCopyFailure {
                relative: String::new(),
                failure: EntryFailure::new(
                    FailureKind::IoError,
                    "ipc.error.operation.sourceLeftBehind",
                ),
            }])
        }
    }
}

/// 无取消通道的条目移动，供撤销路径（`undo::apply`）复用：同盘 rename（原子），
/// 跨盘回退为复制 + 删除，与正向移动语义一致——否则跨盘移动的撤销一步就会
/// 整条失败且不可重试（v1 无 redo）。
///
/// 撤销路径不吞差异（票 #139）：正向移动把「源删除失败」降级为成功 + 残留
/// 明细，撤销这里仍按整步失败上报（可重试），不静默成功。
pub fn move_entry_unattended(source: &Path, destination: &Path) -> Result<(), EntryFailure> {
    let leftovers = move_entry(source, destination, &AtomicBool::new(false))?;
    if let Some(first) = leftovers.into_iter().next() {
        return Err(first.failure);
    }
    Ok(())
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
            OverwriteBackup::staged(&staging),
            &ConflictPolicy::default(),
            false,
            |snapshot| snapshots.borrow_mut().push((*snapshot).clone()),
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
            OverwriteBackup::staged(&staging),
            &ConflictPolicy::default(),
            false,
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
            OverwriteBackup::staged(&staging),
            &ConflictPolicy::default(),
            false,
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
            OverwriteBackup::staged(&staging),
            &ConflictPolicy::default(),
            false,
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
            OverwriteBackup::staged(&staging),
            &ConflictPolicy::default(),
            false,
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
    fn failed_directory_copy_removes_the_partial_destination() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        let bundle = source.join("bundle");
        std::fs::create_dir_all(&bundle).expect("代理录");
        std::fs::write(bundle.join("victim.txt"), b"data").expect("将被移除的子项");

        let mut item = entry("bundle", &source, &destination);
        item.kind = EntryKind::Directory;
        let staging = staging_for(dir.path());
        let progress = execute(
            "op-partial-dir",
            OperationKind::Copy,
            &[item],
            &AtomicBool::new(false),
            OverwriteBackup::staged(&staging),
            &ConflictPolicy::default(),
            false,
            |snapshot| {
                // on_child 在读取子项元数据后、实际复制前上报名字；此刻移走源文件，
                // 制造真实的「目录复制到一半失败」，不靠 mock。
                if snapshot.current_name == "victim.txt" {
                    let _ = std::fs::remove_file(bundle.join("victim.txt"));
                }
            },
        )
        .progress;

        assert_eq!(progress.state, TransactionState::Failed);
        assert_eq!(progress.failed, 1);
        assert!(
            !destination.join("bundle").exists(),
            "复制中途失败后不得留下半成品目标目录，否则重试永远撞 NameConflict"
        );
    }

    #[test]
    fn cancelled_directory_copy_removes_the_partial_destination() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        let bundle = source.join("bundle");
        std::fs::create_dir_all(&bundle).expect("代理录");
        std::fs::write(bundle.join("a.txt"), b"a").expect("文件 a");
        std::fs::write(bundle.join("b.txt"), b"b").expect("文件 b");
        std::fs::write(bundle.join("c.txt"), b"c").expect("文件 c");

        let cancel = AtomicBool::new(false);
        let child_seen = std::cell::Cell::new(0u32);
        let mut item = entry("bundle", &source, &destination);
        item.kind = EntryKind::Directory;
        let staging = staging_for(dir.path());
        let progress = execute(
            "op-cancel-dir",
            OperationKind::Copy,
            &[item],
            &cancel,
            OverwriteBackup::staged(&staging),
            &ConflictPolicy::default(),
            false,
            |snapshot| {
                if snapshot.current_name.ends_with(".txt") {
                    child_seen.set(child_seen.get() + 1);
                    if child_seen.get() == 2 {
                        cancel.store(true, Ordering::Relaxed);
                    }
                }
            },
        )
        .progress;

        assert_eq!(progress.state, TransactionState::Cancelled);
        assert!(
            !destination.join("bundle").exists(),
            "取消后同样不得留下半成品目标目录"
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
            OverwriteBackup::staged(&staging),
            &policy,
            false,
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
            OverwriteBackup::staged(&staging),
            &policy,
            false,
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

    /// 构造删除用的已解析条目（测试里路径直接拼，生产路径只在 resolve_entries 拼）。
    fn deletion_entry(dir: &Path, name: &str) -> mutations::MutationEntry {
        let path = dir.join(name);
        let kind = mutations::entry_kind_on_disk(&path).expect("夹具必须在盘上");
        mutations::MutationEntry {
            id: format!("id-{name}"),
            name: name.to_owned(),
            kind,
            path,
        }
    }

    #[test]
    fn delete_reports_progress_and_removes_every_entry() {
        let dir = tempfile::tempdir().expect("临时目录");
        let files: Vec<String> = (0..DELETE_CHUNK_SIZE + 3)
            .map(|index| format!("f{index:04}.txt"))
            .collect();
        for name in &files {
            std::fs::write(dir.path().join(name), b"payload").expect("写入夹具");
        }
        let entries: Vec<_> = files
            .iter()
            .map(|name| deletion_entry(dir.path(), name))
            .collect();
        let snapshots: std::cell::RefCell<Vec<OperationProgress>> =
            std::cell::RefCell::new(Vec::new());
        // 走**永久删除**而不是回收站：这两个用例验证的是进度上报、计数与
        // 取消语义，不验证回收站分批。每跑一次默认测试就往用户回收站塞 131 条
        // 测试文件（10 次运行 = 2594 条）是对 SSD 的纯浪费（票 #282）。
        // 回收站分批路径由 `tests/undo_perf.rs`（perf-bench 门控，手动）覆盖。
        let outcome = execute_delete(
            "op-delete",
            &entries,
            true,
            &AtomicBool::new(false),
            |snapshot| snapshots.borrow_mut().push((*snapshot).clone()),
        );

        assert_eq!(outcome.progress.state, TransactionState::Completed);
        assert_eq!(outcome.progress.completed as usize, files.len());
        assert_eq!(outcome.deleted.len(), files.len());
        assert_eq!(outcome.progress.kind, OperationKind::Delete);
        // 每条至少上报「开始处理」与「处理完」两张快照，外加初始与终态。
        assert!(
            snapshots.borrow().len() >= files.len() * 2,
            "每个条目都要上报进度"
        );
        assert!(snapshots.borrow().iter().all(|s| !s.undo_degraded));
    }

    #[test]
    fn delete_cancel_stops_between_entries() {
        let dir = tempfile::tempdir().expect("临时目录");
        let files: Vec<String> = (0..DELETE_CHUNK_SIZE * 3)
            .map(|index| format!("g{index:04}.txt"))
            .collect();
        for name in &files {
            std::fs::write(dir.path().join(name), b"payload").expect("写入夹具");
        }
        let entries: Vec<_> = files
            .iter()
            .map(|name| deletion_entry(dir.path(), name))
            .collect();
        let cancel = AtomicBool::new(false);
        // 与上一个用例同理：永久删除不进回收站（票 #282）；取消在条目边界生效，
        // 断言「已完成的停在哪、剩余条目仍在原位」不受删除方式影响。
        let outcome = execute_delete("op-cancel", &entries, true, &cancel, |snapshot| {
            if snapshot.completed as usize >= DELETE_CHUNK_SIZE {
                cancel.store(true, Ordering::Relaxed);
            }
        });

        assert_eq!(outcome.progress.state, TransactionState::Cancelled);
        assert_eq!(
            outcome.progress.completed as usize, DELETE_CHUNK_SIZE,
            "取消后不得继续处理下一条"
        );
        assert!(
            dir.path().join(&files[DELETE_CHUNK_SIZE]).exists(),
            "取消后的条目必须仍在原位"
        );
    }

    #[test]
    fn permanent_delete_removes_entries_and_skips_missing_ones() {
        let dir = tempfile::tempdir().expect("临时目录");
        std::fs::write(dir.path().join("present.txt"), b"x").expect("写入夹具");
        let entries = vec![
            deletion_entry(dir.path(), "present.txt"),
            mutations::MutationEntry {
                id: "id-gone".to_owned(),
                name: "gone.txt".to_owned(),
                kind: EntryKind::File,
                path: dir.path().join("gone.txt"),
            },
        ];

        let outcome = execute_delete(
            "op-permanent",
            &entries,
            true,
            &AtomicBool::new(false),
            |_| {},
        );

        assert_eq!(outcome.progress.state, TransactionState::PartiallyCompleted);
        assert_eq!(outcome.progress.completed, 1);
        assert_eq!(outcome.progress.failed, 1);
        assert_eq!(outcome.deleted.len(), 1);
        assert!(!dir.path().join("present.txt").exists());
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
            OverwriteBackup::staged(&staging),
            &policy,
            false,
            |_| {},
        );

        assert_eq!(outcome.progress.completed, 1);
        assert_eq!(outcome.progress.failed, 1);
        assert_eq!(std::fs::read(destination.join("a.txt")).unwrap(), b"new");
        assert_eq!(std::fs::read(destination.join("b.txt")).unwrap(), b"old-b");
        assert_eq!(staging.usage().items, 1);
    }

    fn operation_request(
        source: (&str, &[&str]),
        destination: (&str, &[&str]),
        names: &[&str],
    ) -> FileOperationRequest {
        FileOperationRequest {
            operation_id: "op-guard".to_owned(),
            kind: OperationKind::Copy,
            source: crate::contract::DirTarget {
                root_id: source.0.to_owned(),
                segments: source
                    .1
                    .iter()
                    .map(|segment| (*segment).to_owned())
                    .collect(),
            },
            destination: crate::contract::DirTarget {
                root_id: destination.0.to_owned(),
                segments: destination
                    .1
                    .iter()
                    .map(|segment| (*segment).to_owned())
                    .collect(),
            },
            entries: names
                .iter()
                .map(|name| crate::contract::OperationEntry {
                    id: format!("id-{name}"),
                    name: (*name).to_owned(),
                })
                .collect(),
            range: None,
            conflict_policy: ConflictPolicy::default(),
            allow_permanent_overwrite: false,
        }
    }

    #[test]
    fn network_destination_overwrite_needs_explicit_confirmation() {
        let unc =
            crate::fs::roots::target_from_path(Path::new(r"\\nas\share")).expect("UNC 目标可解析");

        let mut request =
            operation_request(("drive-c", &["Users"]), ("drive-c", &["归档"]), &["a.txt"]);
        request.destination = unc;
        request.conflict_policy = ConflictPolicy {
            default: ConflictResolution::Overwrite,
            overrides: std::collections::BTreeMap::new(),
        };

        // 没强确认：一个字节都不许动。
        let error = destination_backs_up_overwrites(&request).expect_err("未确认的覆盖必须被拒");
        assert_eq!(
            error.message_key,
            "ipc.error.operation.needsPermanentConfirmation"
        );

        // 确认之后放行，但不再搬旧文件进暂存区（跨卷备份 = 流量翻倍）。
        request.allow_permanent_overwrite = true;
        assert!(
            !destination_backs_up_overwrites(&request).expect("确认后放行"),
            "网络目的地的覆盖不备份"
        );

        // 策略里不会覆盖时不需要确认。
        request.allow_permanent_overwrite = false;
        request.conflict_policy = ConflictPolicy {
            default: ConflictResolution::KeepBoth,
            overrides: std::collections::BTreeMap::new(),
        };
        assert!(!destination_backs_up_overwrites(&request).expect("不覆盖时无需确认"));
    }

    #[test]
    fn local_destination_keeps_the_overwrite_backup() {
        let request =
            operation_request(("drive-c", &["Users"]), ("drive-c", &["归档"]), &["a.txt"]);
        assert!(
            destination_backs_up_overwrites(&request).expect("固定盘不需要确认"),
            "固定盘的覆盖必须照旧进暂存区"
        );
    }

    #[test]
    fn destination_inside_a_copied_directory_is_rejected() {
        // C:\a 里的 b 复制到 C:\a\b\sub：destination 位于 source + b 之内。
        let nested =
            operation_request(("drive-c", &["a"]), ("drive-c", &["a", "b", "sub"]), &["b"]);
        assert!(is_destination_inside_source(&nested));

        // 相等也算：把 b 覆盖到自己的子树根上同样会递归。
        let equal = operation_request(("drive-c", &["a"]), ("drive-c", &["a", "b"]), &["b"]);
        assert!(is_destination_inside_source(&equal));

        // Windows 语义：大小写不敏感。
        let mixed = operation_request(
            ("drive-c", &["Users"]),
            ("drive-c", &["users", "Bob"]),
            &["Bob"],
        );
        assert!(is_destination_inside_source(&mixed));
    }

    #[test]
    fn destination_outside_the_copied_directory_is_allowed() {
        // 同名前缀但不是同一段：C:\a\bb 不在 C:\a\b 之内。
        let sibling = operation_request(
            ("drive-c", &["a"]),
            ("drive-c", &["a", "bb", "sub"]),
            &["b"],
        );
        assert!(!is_destination_inside_source(&sibling));

        let other_drive = operation_request(("drive-c", &["a"]), ("drive-d", &["a", "b"]), &["b"]);
        assert!(!is_destination_inside_source(&other_drive));

        // 目标就是源目录本身（is_same_location 负责）不算子树。
        let same = operation_request(("drive-c", &["a"]), ("drive-c", &["a"]), &["b"]);
        assert!(!is_destination_inside_source(&same));
    }

    /// 票 #289：占位文件（云盘未水合）不得进并行段——并行召回是风暴，
    /// 退回串行逐个召回。夹具用真实 OFFLINE 属性（icons.rs 同款惯用法）。
    #[cfg(windows)]
    #[test]
    fn placeholder_files_are_not_parallel_eligible() {
        use std::os::windows::ffi::OsStrExt;

        let dir = tempfile::tempdir().expect("临时目录");
        let file = dir.path().join("cloud.txt");
        std::fs::write(&file, b"stub").expect("占位夹具");

        const FILE_ATTRIBUTE_OFFLINE: u32 = 0x0000_1000;
        const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
        let wide: Vec<u16> = file
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let result = unsafe {
            windows_sys::Win32::Storage::FileSystem::SetFileAttributesW(
                wide.as_ptr(),
                FILE_ATTRIBUTE_OFFLINE,
            )
        };
        assert_ne!(result, 0, "设置离线属性失败");
        assert!(!parallel_copy_eligible(&file), "占位文件必须退回串行段");

        // 属性清掉后同一个文件回到并行段：确认拦的是占位属性，不是文件本身。
        let reset = unsafe {
            windows_sys::Win32::Storage::FileSystem::SetFileAttributesW(
                wide.as_ptr(),
                FILE_ATTRIBUTE_NORMAL,
            )
        };
        assert_ne!(reset, 0, "清除离线属性失败");
        assert!(parallel_copy_eligible(&file), "普通小文件仍应可进并行段");

        // 源不可见的保守口径不变：不可见即串行。
        assert!(!parallel_copy_eligible(&dir.path().join("missing.txt")));
    }

    /// 票 #139：跨盘回退里复制成功而源删除失败时，改报「成功 + 源残留」明细，
    /// 不再把整条移动报成失败。用只允许读、不允许删的共享模式制造删除失败。
    #[cfg(windows)]
    #[test]
    fn cross_device_move_leftover_reports_success_with_source_row() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        std::fs::write(source.join("a.txt"), b"hello").expect("源文件");

        // FILE_SHARE_READ：复制（读）能成，删除（需要 DELETE 共享位）必撞共享冲突。
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0x0000_0001)
            .open(source.join("a.txt"))
            .expect("以只读共享打开源文件");

        let outcome = copy_then_remove_source(
            &source.join("a.txt"),
            &destination.join("a.txt"),
            &AtomicBool::new(false),
        );
        drop(lock);

        let leftovers = outcome.expect("复制成功后源删除失败必须按成功 + 残留上报");
        assert_eq!(leftovers.len(), 1);
        assert_eq!(leftovers[0].relative, String::new(), "残留的就是源条目自身");
        assert_eq!(
            leftovers[0].failure.message_key,
            "ipc.error.operation.sourceLeftBehind"
        );
        assert_eq!(
            std::fs::read(destination.join("a.txt")).expect("目标已完整落地"),
            b"hello"
        );
        assert!(source.join("a.txt").exists(), "源残留仍在原位");
    }

    /// 票 #139：覆盖写入的临时名与目标同目录（同卷才能原子替换），形态是
    /// `<名称>.buddyx-tmp`。
    #[test]
    fn overwriting_tmp_path_stays_beside_the_destination() {
        let tmp = overwriting_tmp_path(Path::new("D:\\dest\\报告.txt"));
        assert_eq!(tmp, Path::new("D:\\dest\\报告.txt.buddyx-tmp"));
        assert_eq!(tmp.parent(), Some(Path::new("D:\\dest")));
    }
}
