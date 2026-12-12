//! 文件操作命令层：提交 Transaction、取消、查询进度。
//!
//! 执行体在阻塞线程池跑（大目录复制不能卡住 UI），进度经 Tauri 事件推送；
//! 前端只拿逻辑目标 + 条目 id，路径拼装与错误脱敏都在 `fs::operations`。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, State, Window};

use crate::contract::{
    ConflictPolicy, ConflictProbe, FileOperationRequest, IpcError, OperationAccepted,
    OperationKind, OperationProgress, TransactionState,
};
use crate::fs::listing::ListingService;
use crate::fs::operations::{self, OverwriteBackup, ResolvedEntry};
use crate::fs::staging::StagingArea;
use crate::undo::{MoveBackItem, OverwrittenItem, UndoService, UndoStep};

use super::run_blocking;

/// 前端订阅进度的事件名；与 TS 镜像的 `OPERATION_PROGRESS_EVENT` 对应。
pub const OPERATION_PROGRESS_EVENT: &str = "buddyx://operation-progress";

/// 非终态快照的最小 emit 间隔（票 #39 第 12 项）。
///
/// 10 万文件的目录复制会在每个子文件上报一次，逐条跨 IPC 发事件既拖慢执行器
/// 又让前端渲染疲于奔命。节流只影响展示频率：登记表仍逐条收到快照，UI 查询
/// 看到的进度不会变粗；终态快照无条件发送，保证前端一定能收到结束信号。
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(50);

/// 终态快照在登记表里的保留时长（票 #140）。
///
/// 终态 emit 失败时前端靠低频轮询兜底；若后端收到终态就立刻遗忘，轮询只能
/// 拿到 `null`、误报「进度丢失」。30s 远大于前端 10s 对账周期，又不至于让
/// 终态记录无限堆积（下次 begin / 查询时顺手清掉过期的）。
const TERMINAL_SNAPSHOT_TTL: Duration = Duration::from_secs(30);

/// 发送侧节流器：非终态快照距上次 emit 不足 50ms 时丢弃，终态恒发。
#[derive(Default)]
pub(super) struct ProgressThrottle {
    last_emit: Option<Instant>,
}

impl ProgressThrottle {
    /// 该快照是否应当跨 IPC 下发。
    pub(super) fn allow(&mut self, state: TransactionState) -> bool {
        if state.is_terminal() {
            self.last_emit = Some(Instant::now());
            return true;
        }
        let now = Instant::now();
        if self
            .last_emit
            .is_some_and(|last| now.duration_since(last) < PROGRESS_EMIT_INTERVAL)
        {
            return false;
        }
        self.last_emit = Some(now);
        true
    }
}

/// 会话内的操作登记表：operation_id -> 取消标志 + 最近一次进度快照。
pub struct OperationRegistry {
    entries: Mutex<HashMap<String, OperationRecord>>,
}

struct OperationRecord {
    cancel: Arc<AtomicBool>,
    /// 共享快照：执行器每次上报一个 Arc，登记只做引用计数，不复刻 failures。
    latest: Arc<OperationProgress>,
    /// 进入终态的时刻；非终态为 `None`，用于过期清理。
    terminal_at: Option<Instant>,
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
        Self::prune_expired_terminals(&mut entries, Instant::now());
        if entries.contains_key(id) {
            return Err(IpcError::contract_violation(
                "ipc.error.operationIdDuplicate",
            ));
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let latest = Arc::new(OperationProgress {
            operation_id: id.to_owned(),
            kind,
            state: TransactionState::Queued,
            completed: 0,
            failed: 0,
            total,
            current_name: String::new(),
            failures: Vec::new(),
            undo_degraded: false,
        });
        entries.insert(
            id.to_owned(),
            OperationRecord {
                cancel: Arc::clone(&cancel),
                latest,
                terminal_at: None,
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

    /// 最近一次进度快照；终态在保留期内仍可查到，超期或不存在返回 `None`。
    pub fn snapshot(&self, id: &str) -> Option<OperationProgress> {
        let mut entries = self.lock_entries();
        Self::prune_expired_terminals(&mut entries, Instant::now());
        entries.get(id).map(|record| (*record.latest).clone())
    }

    /// 最近一次进度快照的共享引用（票 #141）：轮询只抬引用计数，锁内不做
    /// 整份克隆——失败清单再长也不阻塞执行线程的 `update`。
    pub fn snapshot_arc(&self, id: &str) -> Option<Arc<OperationProgress>> {
        let mut entries = self.lock_entries();
        Self::prune_expired_terminals(&mut entries, Instant::now());
        entries.get(id).map(|record| Arc::clone(&record.latest))
    }

    /// 更新进度快照；事务已终态时仍允许写入（前端可能刚查询）。
    ///
    /// 接收 Arc 而非引用：登记只做引用计数赋值，不复制持续增长的 failures。
    pub fn update(&self, id: &str, progress: Arc<OperationProgress>) {
        let mut entries = self.lock_entries();
        if let Some(record) = entries.get_mut(id) {
            if progress.state.is_terminal() {
                record.terminal_at = Some(Instant::now());
            }
            record.latest = progress;
        }
    }

    /// 是否存在仍在进行中的 Operation（GLOSSARY：操作意图，不是 Transaction）。
    ///
    /// 安装更新会让 Windows 强制退出进程，撤销栈与覆盖暂存区随之清空
    ///（ADR-0003）；安装前必须能拦住这一刻。
    pub fn has_active(&self) -> bool {
        self.lock_entries()
            .values()
            .any(|record| !record.latest.state.is_terminal())
    }

    /// 清掉已过保留期的终态记录；进行中的操作永不因此消失。
    fn prune_expired_terminals(entries: &mut HashMap<String, OperationRecord>, now: Instant) {
        entries.retain(|_, record| match record.terminal_at {
            Some(at) => now.saturating_duration_since(at) < TERMINAL_SNAPSHOT_TTL,
            None => true,
        });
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

/// 把 `range` 形式的选区物化成显式条目清单（票 #33）。
///
/// 行号相对 `request.source` 的视图：前端只持可见窗口，Ctrl+A 与跨页 Shift
/// 覆盖的行大多没加载过，只能给区间；后端用同一份排序快照解析（提交时强制
/// 重扫并比对指纹，票 #70），整目录清单因此不必过 IPC（ADR-0005）。过期错误
/// 原样上抛，前端刷新后重选。
fn materialize_operation(
    listings: &ListingService,
    mut request: FileOperationRequest,
) -> Result<FileOperationRequest, IpcError> {
    if let Some(range) = request.range.take() {
        request.entries = listings.resolve_range(&request.source, &range)?;
    }
    Ok(request)
}

/// 子树复制/移动在 `begin` 之前整单拒绝（票 #69）。
///
/// 后端是唯一拼路径的一方，必须自守：把目录搬进自己的子目录会让递归复制
/// 读到自己刚生成的副本，直到栈溢出（进程 abort，不可汇总）。
fn reject_destination_inside_source(request: &FileOperationRequest) -> Result<(), IpcError> {
    if operations::is_destination_inside_source(request) {
        return Err(IpcError::contract_violation(
            "ipc.error.operationDestinationInsideSource",
        ));
    }
    Ok(())
}

/// 提交前探测同名冲突：只读检查，不修改文件系统（票 #12）。
///
/// 区间物化可能要扫 10 万项目录，和枚举一样放到阻塞线程池，不占异步调度。
#[tauri::command]
pub async fn probe_conflicts(
    state: State<'_, crate::state::AppState>,
    request: FileOperationRequest,
) -> Result<ConflictProbe, IpcError> {
    if operations::is_same_location(&request) {
        return Err(IpcError::contract_violation(
            "ipc.error.operationSameLocation",
        ));
    }
    let listings = Arc::clone(&state.listings);
    run_blocking(move || {
        let request = materialize_operation(&listings, request)?;
        reject_destination_inside_source(&request)?;
        operations::probe_conflicts(&request)
    })
    .await
}

/// 提交一个复制/移动 Transaction，立即返回回执。
///
/// 请求只含逻辑目标与条目 id；句柄解析、路径拼装与越界校验在后端完成。
/// 移动完成后把成功的条目登记为一步撤销；覆盖产生「还原旧文件」撤销步骤
/// （复制本身不撤销，ADR-0003；被覆盖的旧文件例外，票 #12）。
#[tauri::command]
pub async fn start_file_operation(
    window: Window,
    app: AppHandle,
    state: State<'_, crate::state::AppState>,
    settings: State<'_, crate::settings::SettingsService>,
    request: FileOperationRequest,
) -> Result<OperationAccepted, IpcError> {
    if operations::is_same_location(&request) {
        return Err(IpcError::contract_violation(
            "ipc.error.operationSameLocation",
        ));
    }

    // 票 #33：区间物化与 id 验伪都是同步 IO（10 万条 = 10 万次 stat），
    // 必须放在 begin 之前完成——进度分母要用物化后的条目数——且不能占着
    // 异步调度线程。
    let listings = Arc::clone(&state.listings);
    let (request, entries, backup_overwrites) = run_blocking(move || {
        let request = materialize_operation(&listings, request)?;
        reject_destination_inside_source(&request)?;
        let entries = operations::resolve_entries(&request)?;
        let backup_overwrites = operations::destination_backs_up_overwrites(&request)?;
        Ok((request, entries, backup_overwrites))
    })
    .await?;

    launch_operation(
        app,
        Arc::clone(&state.operations),
        Arc::clone(&state.undo),
        Arc::clone(&state.staging),
        window.label().to_owned(),
        request.operation_id.clone(),
        request.kind,
        entries,
        request.conflict_policy.clone(),
        backup_overwrites,
        settings.get().parallel_copy,
    )
}

/// 后台执行管线的本体：执行 → 撤销登记 → 终态推送 → 注销。
///
/// 拖入落盘（`drop_paths`，票 #206）与 `start_file_operation` 共用同一段执行
/// 语义：进度节流、覆盖备份、撤销合成与终态推送行为完全一致，禁止出现第二份
/// 执行器。`cancel` 由登记表发出的取消标志驱动。
#[allow(clippy::too_many_arguments)]
fn run_execute_pipeline(
    app: AppHandle,
    registry: Arc<OperationRegistry>,
    undo: Arc<UndoService>,
    staging: Arc<StagingArea>,
    window_label: String,
    operation_id: String,
    kind: OperationKind,
    entries: Vec<ResolvedEntry>,
    policy: ConflictPolicy,
    backup_overwrites: bool,
    parallel_copy: bool,
    cancel: Arc<AtomicBool>,
) {
    let mut throttle = ProgressThrottle::default();
    let outcome = operations::execute(
        &operation_id,
        kind,
        &entries,
        &cancel,
        if backup_overwrites {
            OverwriteBackup::staged(&staging)
        } else {
            OverwriteBackup::direct(&staging)
        },
        &policy,
        parallel_copy,
        |snapshot| {
            registry.update(&operation_id, Arc::clone(&snapshot));
            // emit 失败只影响 UI 展示，不能回滚已经完成的文件操作；
            // 但要留下诊断痕迹，不能静默吞错（§3.3）。
            // 非终态走 50ms 节流；终态由下方收尾统一发一次（带 undo_degraded），
            // 避免重复推送两份结束快照（票 #39 第 12 项）。
            if !snapshot.state.is_terminal()
                && throttle.allow(snapshot.state)
                && let Err(error) = app.emit(OPERATION_PROGRESS_EVENT, &*snapshot)
            {
                buddyx_diag!("[buddyx][operation-progress] emit failed: {error}");
            }
        },
    );
    let mut final_progress = outcome.progress;

    // 票 #69：暂存预算不足或暂存区不可用时，执行器已标记覆盖无备份。
    if outcome.undo_degraded {
        final_progress.undo_degraded = true;
    }

    // 一个 Operation 一步撤销：移动 + 覆盖合成一步，纯覆盖单独一步。
    let overwritten: Vec<OverwrittenItem> = outcome
        .completed_entries
        .iter()
        .filter_map(|completed| {
            completed.staged.as_ref().map(|backup| OverwrittenItem {
                staging_key: backup.key.clone(),
                path: backup.original_path.clone(),
                name: backup.name.clone(),
                kind: backup.kind,
            })
        })
        .collect();
    let moved: Vec<MoveBackItem> = if kind == OperationKind::Move {
        outcome
            .completed_entries
            .iter()
            .map(|completed| MoveBackItem {
                from: completed.destination.clone(),
                to: match entries.iter().find(|entry| entry.id == completed.entry_id) {
                    Some(entry) => entry.source.clone(),
                    None => completed.destination.clone(),
                },
                name: completed.name.clone(),
                kind: completed.kind,
            })
            .collect()
    } else {
        Vec::new()
    };

    let rejected = match (overwritten.is_empty(), moved.is_empty()) {
        (true, true) => None,
        (false, true) => undo.push(&window_label, UndoStep::restore_overwritten(overwritten)),
        (true, false) => undo.push(&window_label, UndoStep::move_back(moved)),
        (false, false) => undo.push(
            &window_label,
            UndoStep::overwrite_and_move_back(overwritten, moved),
        ),
    };
    if let Some(step) = rejected {
        buddyx_diag!(
            "[buddyx][operation] undo step degraded: operation={operation_id} bytes={}",
            step.estimated_bytes()
        );
        final_progress.undo_degraded = true;
    }

    let final_snapshot = Arc::new(final_progress);
    registry.update(&operation_id, Arc::clone(&final_snapshot));
    // undo_degraded 在执行器终态之后才定下来，这条快照必须让前端看到；
    // 终态无条件发送，不受节流影响（票 #39 第 12 项）。
    if let Err(error) = app.emit(OPERATION_PROGRESS_EVENT, &*final_snapshot) {
        // 不在这里重试：前端有低频对账，终态快照会在登记表里保留 30s（票 #140）。
        buddyx_diag!("[buddyx][operation-progress] emit failed: {error}");
    }
}

/// 提交后的公共尾段（票 #206 抽取）：登记 → 后台执行 → 立即返回回执。
///
/// `start_file_operation` 与拖入落盘 `drop_paths`（票 #206）共用这一条管线；
/// 条目必须已由调用方解析为真实路径对，登记 / 执行 / 撤销 / 终态推送走上面
/// 同一份 `run_execute_pipeline`。
#[allow(clippy::too_many_arguments)]
pub(super) fn launch_operation(
    app: AppHandle,
    operations: Arc<OperationRegistry>,
    undo: Arc<UndoService>,
    staging: Arc<StagingArea>,
    window_label: String,
    operation_id: String,
    kind: OperationKind,
    entries: Vec<ResolvedEntry>,
    policy: ConflictPolicy,
    backup_overwrites: bool,
    parallel_copy: bool,
) -> Result<OperationAccepted, IpcError> {
    let total = u32::try_from(entries.len()).unwrap_or(u32::MAX);
    let cancel = operations.begin(&operation_id, total, kind)?;

    let pipeline_id = operation_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        run_execute_pipeline(
            app,
            operations,
            undo,
            staging,
            window_label,
            pipeline_id,
            kind,
            entries,
            policy,
            backup_overwrites,
            parallel_copy,
            cancel,
        );
    });

    Ok(OperationAccepted {
        operation_id,
        total,
    })
}

/// 取消指定 Transaction；已在执行的条目会完成，下一个条目边界生效。
#[tauri::command]
pub fn cancel_file_operation(
    state: State<'_, crate::state::AppState>,
    operation_id: String,
) -> Result<(), IpcError> {
    state.operations.cancel(&operation_id)
}

/// 查询最近一次进度快照；终态保留 30s 供事件丢失时对账，超期返回 `None`。
///
/// 票 #141：主线程轮询只抬引用计数（`snapshot_arc`），不再整份克隆含失败清单
/// 的快照与执行线程抢锁。`Arc` 的序列化形状与裸值一致，线上契约不变。
#[tauri::command]
pub fn get_operation_progress(
    state: State<'_, crate::state::AppState>,
    operation_id: String,
) -> Option<Arc<OperationProgress>> {
    state.operations.snapshot_arc(&operation_id)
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
    fn has_active_counts_only_incomplete_operations() {
        let registry = OperationRegistry::new();
        assert!(!registry.has_active(), "空登记表没有进行中的 Operation");

        registry
            .begin("op-active", 1, OperationKind::Copy)
            .expect("登记成功");
        assert!(registry.has_active(), "刚提交的 Operation 必须拦住更新安装");

        let terminal = OperationProgress {
            operation_id: "op-active".to_owned(),
            kind: OperationKind::Copy,
            state: TransactionState::Completed,
            completed: 1,
            failed: 0,
            total: 1,
            current_name: String::new(),
            failures: Vec::new(),
            undo_degraded: false,
        };
        registry.update("op-active", Arc::new(terminal));
        assert!(!registry.has_active(), "终态快照不算进行中");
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

    #[test]
    fn throttle_drops_rapid_non_terminal_snapshots_but_keeps_first() {
        let mut throttle = ProgressThrottle::default();
        assert!(
            throttle.allow(TransactionState::Running),
            "首个非终态快照必须放行，前端才能立刻看到进度"
        );
        assert!(
            !throttle.allow(TransactionState::Running),
            "50ms 内的重复快照必须被节流"
        );
    }

    #[test]
    fn terminal_snapshot_survives_for_reconciliation_then_expires() {
        let registry = OperationRegistry::new();
        registry
            .begin("op-terminal", 1, OperationKind::Copy)
            .expect("登记成功");
        let terminal = OperationProgress {
            operation_id: "op-terminal".to_owned(),
            kind: OperationKind::Copy,
            state: TransactionState::Completed,
            completed: 1,
            failed: 0,
            total: 1,
            current_name: String::new(),
            failures: Vec::new(),
            undo_degraded: false,
        };
        registry.update("op-terminal", Arc::new(terminal.clone()));
        assert_eq!(registry.snapshot("op-terminal"), Some(terminal));

        registry
            .begin("op-running", 1, OperationKind::Move)
            .expect("登记成功");
        let future = Instant::now() + TERMINAL_SNAPSHOT_TTL + Duration::from_secs(1);
        {
            let mut entries = registry.lock_entries();
            OperationRegistry::prune_expired_terminals(&mut entries, future);
        }
        assert!(
            registry.snapshot("op-terminal").is_none(),
            "过期终态记录必须清掉"
        );
        assert!(
            registry.snapshot("op-running").is_some(),
            "进行中的操作永不被 TTL 清理"
        );
    }

    #[test]
    fn throttle_always_passes_terminal_snapshots() {
        let mut throttle = ProgressThrottle::default();
        for _ in 0..3 {
            assert!(
                throttle.allow(TransactionState::Completed),
                "终态无条件放行，不受节流影响"
            );
        }
    }
}
