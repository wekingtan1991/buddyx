//! 文件操作的按卷调度队列（票 #118）。
//!
//! # 为什么需要调度层
//!
//! 并发 Operation 的进度与取消由 #34 交付，但没有执行调度层：两个复制同时
//! 落到同一物理卷会争抢 IO（机械盘寻道尤甚），总吞吐可能低于串行。本模块按
//! **目标卷**分组：同卷 FIFO 串行、跨卷并行。卷判定口径见 `fs::volume`。
//!
//! # 分层
//!
//! - [`OperationQueue`] 是纯数据结构（不依赖 tauri）：管理 lane 分组、入队、
//!   出队与忙闲标记，逻辑可单测锁定「同卷不交叠 / 跨卷并行」。
//! - [`OperationScheduler`] 持有执行管线所需的 app 状态，包装队列：入队后若
//!   lane 空闲则 spawn 一个 worker 循环执行到队空；排队中的 Operation 被
//!   worker 取出时若已取消，只推 `Cancelled` 终态、不执行、不进撤销栈（开工
//!   拍板：排队未执行 ≠ 已开始）。
//!
//! 暂停 / 恢复按票面默认不做，本票只做排队。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use tauri::{AppHandle, Emitter};

use crate::contract::{OperationKind, OperationProgress, TransactionState};
use crate::fs::staging::StagingArea;
use crate::fs::volume::{VolumeKey, volume_key_of};
use crate::undo::UndoService;

use super::operations::{OPERATION_PROGRESS_EVENT, OperationRegistry, run_execute_pipeline};
use crate::contract::ConflictPolicy;
use crate::fs::operations::ResolvedEntry;

/// 执行一个 Operation 所需的全部参数。调度器只关心它归属哪个卷，不做任何
/// 路径拼装（coding-standards §7：卷判定在 Rust 端，前端不参与）。
pub(super) struct OperationJob {
    pub app: AppHandle,
    pub registry: Arc<OperationRegistry>,
    pub undo: Arc<UndoService>,
    pub staging: Arc<StagingArea>,
    pub window_label: String,
    pub operation_id: String,
    pub kind: OperationKind,
    pub entries: Vec<ResolvedEntry>,
    pub policy: ConflictPolicy,
    pub backup_overwrites: bool,
    pub parallel_copy: bool,
    /// 取消标志（registry.begin 分配）；排队中取消在出队时据此短路。
    pub cancel: Arc<AtomicBool>,
    /// 提交时由 `UndoService::claim_sequence` 分配，完成时按此序入栈。
    pub sequence: u64,
}

/// 纯调度队列：按卷分 lane，同 lane FIFO 串行，跨 lane 并行。
///
/// `busy` 标记某 lane 已有 worker 在跑；worker 取完本 lane 最后一项后调
/// [`mark_idle`](Self::mark_idle) 释放 lane，后续入队会重新 spawn worker。
#[derive(Debug)]
pub(super) struct OperationQueue<T> {
    lanes: HashMap<VolumeKey, VecDeque<T>>,
    busy: HashMap<VolumeKey, bool>,
}

impl<T> OperationQueue<T> {
    pub fn new() -> Self {
        Self {
            lanes: HashMap::new(),
            busy: HashMap::new(),
        }
    }

    /// 入队一项；返回 `true` 表示调用方需要为这个卷 spawn 一个 worker（该卷
    /// 此前空闲）。返回 `false` 表示已有 worker 在跑，这项会被它按 FIFO 取走。
    pub fn enqueue(&mut self, volume: VolumeKey, payload: T) -> bool {
        let was_idle = !self.busy.get(&volume).copied().unwrap_or(false);
        self.lanes
            .entry(volume.clone())
            .or_default()
            .push_back(payload);
        if was_idle {
            self.busy.insert(volume, true);
        }
        was_idle
    }

    /// 取出某卷队首；没有返回 `None`。返回 `None` 不自动释放 busy——worker
    /// 在确认队空后调 [`mark_idle`](Self::mark_idle)。
    pub fn next(&mut self, volume: &VolumeKey) -> Option<T> {
        self.lanes.get_mut(volume)?.pop_front()
    }

    /// 标记某卷 worker 已退出，后续入队会重新 spawn。
    pub fn mark_idle(&mut self, volume: &VolumeKey) {
        self.busy.insert(volume.clone(), false);
    }

    #[cfg(test)]
    pub fn is_busy(&self, volume: &VolumeKey) -> bool {
        self.busy.get(volume).copied().unwrap_or(false)
    }

    #[cfg(test)]
    pub fn pending(&self, volume: &VolumeKey) -> usize {
        self.lanes.get(volume).map_or(0, VecDeque::len)
    }
}

/// 同步排空一个 lane 的 worker 循环本体：逐项出队，`is_cancelled` 为真的项
/// 跳过执行，其余交给 `execute`。取出项后立刻释放队列锁，因此同一时刻只有
/// 「取/放」这一瞬持有锁，跨卷 worker 的执行阶段真正并行。
///
/// 生产路径的 [`OperationScheduler::run_lane`] 与单测共用这份逻辑，保证
/// 「同卷串行 + 排队取消不执行」被测的就是生产代码本身。
fn drain_lane<T, F, C>(
    queue: &Arc<Mutex<OperationQueue<T>>>,
    volume: &VolumeKey,
    mut execute: F,
    is_cancelled: C,
) -> (usize, usize)
where
    F: FnMut(T),
    C: Fn(&T) -> bool,
{
    let (mut ran, mut skipped) = (0, 0);
    loop {
        let item = {
            let mut guard = queue
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match guard.next(volume) {
                Some(item) => item,
                None => break,
            }
        };
        if is_cancelled(&item) {
            skipped += 1;
            continue;
        }
        execute(item);
        ran += 1;
    }
    (ran, skipped)
}

/// 应用级调度器：持有队列与执行状态，把 Operation 按卷串行化。
pub struct OperationScheduler {
    queue: Arc<Mutex<OperationQueue<OperationJob>>>,
}

impl OperationScheduler {
    pub fn new() -> Self {
        Self {
            queue: Arc::new(Mutex::new(OperationQueue::new())),
        }
    }

    /// 提交一个 Operation：按目标卷入队；卷空闲时 spawn worker 立即执行。
    /// 目标卷取条目目的地所在卷——空条目（total=0）用一个不可能与真实卷冲突
    /// 的键，仍走同一管线，行为与既有 `launch_operation` 一致。
    pub(super) fn submit(self: &Arc<Self>, job: OperationJob) {
        let volume = job
            .entries
            .first()
            .map(|entry| volume_key_of(&entry.destination))
            .unwrap_or_else(|| VolumeKey::Name("<empty-operation>".to_owned()));
        let should_spawn = self.lock_queue().enqueue(volume.clone(), job);
        if should_spawn {
            let scheduler = Arc::clone(self);
            tauri::async_runtime::spawn_blocking(move || scheduler.run_lane(&volume));
        }
    }

    /// 某个卷的 worker：排空该卷队列后释放 lane。执行与取消判断由 `drain_lane`
    /// 驱动，单测复用同一份循环逻辑。
    fn run_lane(&self, volume: &VolumeKey) {
        drain_lane(
            &self.queue,
            volume,
            |job| {
                run_execute_pipeline(
                    job.app,
                    job.registry,
                    job.undo,
                    job.staging,
                    job.window_label,
                    job.operation_id,
                    job.kind,
                    job.entries,
                    job.policy,
                    job.backup_overwrites,
                    job.parallel_copy,
                    job.cancel,
                    job.sequence,
                );
            },
            |job| {
                // 排队中被取消：不执行、不进撤销栈，只推 Cancelled 终态让前端
                // 收尾。「排队未执行 ≠ 已开始」——不留 Step。
                let cancelled = job.cancel.load(Ordering::Relaxed);
                if cancelled {
                    Self::emit_queued_cancellation(job);
                }
                cancelled
            },
        );
        self.lock_queue().mark_idle(volume);
    }

    /// 排队中取消的终态快照：completed/failed 都为 0，前端按 total 差额派生
    /// 「已取消」（票 #290），不产生任何撤销步。
    fn emit_queued_cancellation(job: &OperationJob) {
        let cancelled = OperationProgress {
            operation_id: job.operation_id.clone(),
            kind: job.kind,
            state: TransactionState::Cancelled,
            completed: 0,
            failed: 0,
            total: job.registry.total_of(&job.operation_id),
            current_name: String::new(),
            failures: Vec::new(),
            undo_degraded: false,
        };
        job.registry
            .update(&job.operation_id, Arc::new(cancelled.clone()));
        if let Err(error) = job.app.emit(OPERATION_PROGRESS_EVENT, &cancelled) {
            buddyx_diag!("[buddyx][operation-progress] queued cancel emit failed: {error}");
        }
    }

    fn lock_queue(&self) -> MutexGuard<'_, OperationQueue<OperationJob>> {
        self.queue
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Default for OperationScheduler {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn vol(letter: char) -> VolumeKey {
        // 测试里用 UNC 路径稳定构造不同键，不依赖真机盘符。
        VolumeKey::Name(format!(r"\\host\share{letter}"))
    }

    #[test]
    fn same_volume_is_fifo_and_single_worker() {
        let mut queue = OperationQueue::new();
        let key = vol('C');

        assert!(queue.enqueue(key.clone(), "a"), "第一项触发 worker");
        assert!(
            !queue.enqueue(key.clone(), "b"),
            "同卷已有 worker，直接排队"
        );
        assert!(!queue.enqueue(key.clone(), "c"), "同上");
        assert_eq!(queue.pending(&key), 3);
        assert!(queue.is_busy(&key));

        assert_eq!(queue.next(&key), Some("a"));
        assert_eq!(queue.next(&key), Some("b"));
        assert_eq!(queue.next(&key), Some("c"));
        assert_eq!(queue.next(&key), None);

        queue.mark_idle(&key);
        assert!(!queue.is_busy(&key));
    }

    #[test]
    fn different_volumes_each_get_their_own_worker() {
        let mut queue = OperationQueue::new();
        let c = vol('C');
        let d = vol('D');

        assert!(queue.enqueue(c.clone(), "c1"));
        assert!(queue.enqueue(d.clone(), "d1"), "不同卷各自起 worker");
        assert!(queue.is_busy(&c) && queue.is_busy(&d));

        // 两卷互不阻塞：取 C 不影响 D。
        assert_eq!(queue.next(&c), Some("c1"));
        assert_eq!(queue.next(&d), Some("d1"));
    }

    #[test]
    fn re_enqueue_after_idle_spawns_worker_again() {
        let mut queue = OperationQueue::new();
        let key = vol('C');

        assert!(queue.enqueue(key.clone(), "a"));
        assert_eq!(queue.next(&key), Some("a"));
        assert_eq!(queue.next(&key), None);
        queue.mark_idle(&key);
        assert!(
            queue.enqueue(key.clone(), "b"),
            "worker 退出后新任务须重新触发 worker"
        );
        assert_eq!(queue.next(&key), Some("b"));
    }

    #[test]
    fn volume_key_distinguishes_drives_and_unifies_case() {
        let a = volume_key_of(Path::new(r"\\NAS\Share\a"));
        let b = volume_key_of(Path::new(r"\\nas\share\b"));
        assert_eq!(a, b, "同一共享大小写不同仍归同卷");
        assert_ne!(a, volume_key_of(Path::new(r"\\nas\other\b")));
    }

    /// 行为级：worker 循环按 FIFO 执行，排队中已取消的项被跳过且不执行。
    /// 用生产同款 `drain_lane` 驱动，执行体只记录调用序列（调度器的被测行为
    /// 是「执行与否 + 顺序」，不是文件搬运本身——后者由 file_operations 测试覆盖）。
    #[test]
    fn drain_lane_executes_in_fifo_and_skips_queued_cancellations() {
        let key = vol('C');
        let queue = Arc::new(Mutex::new(OperationQueue::new()));
        for (id, cancelled) in [("a", false), ("b", true), ("c", false), ("d", true)] {
            queue.lock().unwrap().enqueue(key.clone(), (id, cancelled));
        }

        let executed: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&executed);
        let (ran, skipped) = drain_lane(
            &queue,
            &key,
            |(id, _)| log.lock().unwrap().push(id),
            |(_, cancelled)| *cancelled,
        );

        assert_eq!(ran, 2, "只有未取消的两项被执行");
        assert_eq!(skipped, 2, "两项排队中取消被跳过");
        assert_eq!(
            *executed.lock().unwrap(),
            vec!["a", "c"],
            "按 FIFO 顺序执行"
        );
    }
}
