//! 撤销栈：每个窗口一份、会话内有效、默认 20 步（ADR-0003 补充决策）。
//!
//! 栈里存的是「反向动作」而不是历史状态：删除记下原路径与删除时刻（撤销时
//! 去回收站按原路径找回），移动记下源/目标，重命名记下前后名称，新建记下
//! 目录路径。这样一次撤销 = 一次反向 Transaction，回滚粒度与 GLOSSARY 一致。

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::SystemTime;

use crate::contract::{
    EntryKind, OperationKind, UNDO_STEP_MAX_BYTES, UNDO_STEP_MAX_ITEMS, UndoKind, UndoState,
};
use crate::fs::mutations::{CreatedFolder, DeletedEntry, RenamedEntry};
use crate::fs::operations::{CompletedEntry, ResolvedEntry};

/// 默认容量：20 步，超出丢弃最旧的一步。
pub const UNDO_CAPACITY: usize = 20;

/// 一个被删除的条目：撤销时按原路径 + 删除时刻在回收站里匹配。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeletedItem {
    pub path: PathBuf,
    pub name: String,
    pub kind: EntryKind,
    pub deleted_at: SystemTime,
}

/// 一次移动的一个条目：`from` 是现在的位置，`to` 是撤销后要回到的位置。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MoveBackItem {
    pub from: PathBuf,
    pub to: PathBuf,
    pub name: String,
    pub kind: EntryKind,
}

/// 一次重命名：`from` 是现在的名字，`to` 是原名字。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenameBackItem {
    pub parent: PathBuf,
    pub from: String,
    pub to: String,
    pub kind: EntryKind,
}

/// 一次新建文件夹：撤销时删除它（仅在仍为空时）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoveCreatedItem {
    pub path: PathBuf,
    pub name: String,
}

/// 一个被覆盖的旧文件：撤销时从暂存区移回 `path`（票 #12）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OverwrittenItem {
    /// 暂存区里的不透明键（纯序号，不含路径）。
    pub staging_key: String,
    /// 被覆盖前的原路径。
    pub path: PathBuf,
    pub name: String,
    pub kind: EntryKind,
}

/// 一步撤销的反向动作。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UndoAction {
    RestoreDeleted(Vec<DeletedItem>),
    MoveBack(Vec<MoveBackItem>),
    RenameBack(RenameBackItem),
    RemoveCreated(RemoveCreatedItem),
    /// 覆盖还原：把被覆盖的旧文件从暂存区移回原位。
    RestoreOverwritten(Vec<OverwrittenItem>),
    /// 移动 + 覆盖的复合撤销：先把新文件移回源，再恢复旧文件到目标。
    OverwriteAndMoveBack {
        overwritten: Vec<OverwrittenItem>,
        moved: Vec<MoveBackItem>,
    },
}

/// 栈内一步：种类 + 反向动作。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UndoStep {
    pub kind: UndoKind,
    pub action: UndoAction,
}

impl UndoStep {
    /// 由删除结果构造：一次批量删除是**一步**撤销，成功的条目一起回滚。
    pub fn restore_deleted(deleted_at: SystemTime, entries: Vec<DeletedEntry>) -> Self {
        let items = entries
            .into_iter()
            .map(|entry| DeletedItem {
                path: entry.path,
                name: entry.name,
                kind: entry.kind,
                deleted_at,
            })
            .collect();
        Self {
            kind: UndoKind::Delete,
            action: UndoAction::RestoreDeleted(items),
        }
    }

    /// 由移动结果构造：只包含真正完成的条目。
    pub fn move_back(entries: Vec<MoveBackItem>) -> Self {
        Self {
            kind: UndoKind::Move,
            action: UndoAction::MoveBack(entries),
        }
    }

    /// 由重命名结果构造。
    pub fn rename_back(entry: RenamedEntry) -> Self {
        Self {
            kind: UndoKind::Rename,
            action: UndoAction::RenameBack(RenameBackItem {
                parent: entry.parent,
                from: entry.current_name,
                to: entry.previous_name,
                kind: entry.kind,
            }),
        }
    }

    /// 由新建结果构造。
    pub fn remove_created(folder: CreatedFolder) -> Self {
        Self {
            kind: UndoKind::CreateFolder,
            action: UndoAction::RemoveCreated(RemoveCreatedItem {
                path: folder.path,
                name: folder.name,
            }),
        }
    }

    /// 由覆盖结果构造：旧文件从暂存区移回原位。
    pub fn restore_overwritten(items: Vec<OverwrittenItem>) -> Self {
        Self {
            kind: UndoKind::Overwrite,
            action: UndoAction::RestoreOverwritten(items),
        }
    }

    /// 由「移动 + 覆盖」结果构造：一个 Operation 一步撤销（GLOSSARY）。
    pub fn overwrite_and_move_back(
        overwritten: Vec<OverwrittenItem>,
        moved: Vec<MoveBackItem>,
    ) -> Self {
        Self {
            kind: UndoKind::Overwrite,
            action: UndoAction::OverwriteAndMoveBack { overwritten, moved },
        }
    }

    /// 这一步撤销占据的条目数。
    pub fn item_count(&self) -> usize {
        match &self.action {
            UndoAction::RestoreDeleted(items) => items.len(),
            UndoAction::MoveBack(items) => items.len(),
            UndoAction::RestoreOverwritten(items) => items.len(),
            UndoAction::OverwriteAndMoveBack { overwritten, moved } => {
                overwritten.len() + moved.len()
            }
            UndoAction::RenameBack(_) | UndoAction::RemoveCreated(_) => 1,
        }
    }

    /// 估算这一步撤销在内存里占的字节数（票 #44）。
    ///
    /// 统计每条反向动作里实际持有的字符串与路径字节，加上结构固定开销。
    /// 不做精确 sizeof：目的是把「一步 10 万条 = 20MB」这类量级挡在栈外，
    /// 宁可高估也不能让内存被撤销栈打穿（ADR-0005）。
    pub fn estimated_bytes(&self) -> usize {
        match &self.action {
            UndoAction::RestoreDeleted(items) => items
                .iter()
                .map(|item| estimate_strings(&[item.path.to_string_lossy().as_ref(), &item.name]))
                .sum(),
            UndoAction::MoveBack(items) => items
                .iter()
                .map(|item| {
                    estimate_strings(&[
                        item.from.to_string_lossy().as_ref(),
                        item.to.to_string_lossy().as_ref(),
                        &item.name,
                    ])
                })
                .sum(),
            UndoAction::RestoreOverwritten(items) => items
                .iter()
                .map(|item| {
                    estimate_strings(&[
                        &item.staging_key,
                        item.path.to_string_lossy().as_ref(),
                        &item.name,
                    ])
                })
                .sum(),
            UndoAction::OverwriteAndMoveBack { overwritten, moved } => {
                overwritten
                    .iter()
                    .map(|item| {
                        estimate_strings(&[
                            &item.staging_key,
                            item.path.to_string_lossy().as_ref(),
                            &item.name,
                        ])
                    })
                    .sum::<usize>()
                    + moved
                        .iter()
                        .map(|item| {
                            estimate_strings(&[
                                item.from.to_string_lossy().as_ref(),
                                item.to.to_string_lossy().as_ref(),
                                &item.name,
                            ])
                        })
                        .sum::<usize>()
            }
            UndoAction::RenameBack(item) => {
                estimate_strings(&[item.parent.to_string_lossy().as_ref(), &item.from, &item.to])
            }
            UndoAction::RemoveCreated(item) => {
                estimate_strings(&[item.path.to_string_lossy().as_ref(), &item.name])
            }
        }
    }

    /// 是否超出单步撤销的内存/条目上限（票 #44）。
    pub fn exceeds_limit(&self) -> bool {
        self.item_count() > UNDO_STEP_MAX_ITEMS || self.estimated_bytes() > UNDO_STEP_MAX_BYTES
    }

    /// 摘除引用已淘汰暂存备份的条目（票 #69）。
    ///
    /// 返回 `None` 表示这一步已没有任何可执行内容，应从栈里移除。部分条目
    /// 被摘除时保留步骤——撤销本就按条目跳过并汇总失败，保留仍可还原的
    /// 部分比整步丢弃对用户更有利。
    fn without_staging_keys(&self, keys: &HashSet<&str>) -> Option<Self> {
        match &self.action {
            UndoAction::RestoreOverwritten(items) => {
                let kept: Vec<OverwrittenItem> = items
                    .iter()
                    .filter(|item| !keys.contains(item.staging_key.as_str()))
                    .cloned()
                    .collect();
                if kept.is_empty() {
                    None
                } else {
                    Some(Self {
                        kind: self.kind,
                        action: UndoAction::RestoreOverwritten(kept),
                    })
                }
            }
            UndoAction::OverwriteAndMoveBack { overwritten, moved } => {
                let kept: Vec<OverwrittenItem> = overwritten
                    .iter()
                    .filter(|item| !keys.contains(item.staging_key.as_str()))
                    .cloned()
                    .collect();
                match (kept.is_empty(), moved.is_empty()) {
                    (true, true) => None,
                    // 覆盖还原已无内容可做，只剩移动回退：改用移动步描述，
                    // 撤销结果里的 kind 才不会谎报成 overwrite。
                    (true, false) => Some(Self {
                        kind: UndoKind::Move,
                        action: UndoAction::MoveBack(moved.clone()),
                    }),
                    (false, _) => Some(Self {
                        kind: self.kind,
                        action: UndoAction::OverwriteAndMoveBack {
                            overwritten: kept,
                            moved: moved.clone(),
                        },
                    }),
                }
            }
            _ => Some(self.clone()),
        }
    }
}

/// 一组字符串持有成本：字节点数 + 每项固定结构开销（票 #44）。
fn estimate_strings(parts: &[&str]) -> usize {
    const PATH_OVERHEAD: usize = 96; // PathBuf / String 的控制结构
    const ITEM_OVERHEAD: usize = 64; // 枚举标签 / 时间戳等字段
    parts.iter().map(|part| part.len()).sum::<usize>()
        + (PATH_OVERHEAD + ITEM_OVERHEAD) * parts.len()
}

/// 由一次复制 / 移动的执行结果合成一步撤销（GLOSSARY「一个 Operation 一步撤销」）。
///
/// 纯合成规则（票 #146 抽出，命令层只负责推栈与降级判定）：
/// - 移动完成的条目 → `move_back`（`to` 按请求条目回查源路径，回查不到以目标
///   兜底，撤销时该条目按失败跳过）；
/// - 覆盖成功且拿到暂存备份 → `restore_overwritten`；
/// - 两者并存（移动 + 覆盖）→ `overwrite_and_move_back` 合成一步；
/// - 都没有 → `None`，不登记。
///
/// 条目 / 字节上限由 [`UndoService::push`] 判定（被拒记 `undoDegraded`），
/// 本函数不裁剪清单，保证三形态构造可独立断言。
pub fn compose_operation_undo_step(
    kind: OperationKind,
    completed: &[CompletedEntry],
    entries: &[ResolvedEntry],
) -> Option<UndoStep> {
    let overwritten: Vec<OverwrittenItem> = completed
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
        completed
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

    match (overwritten.is_empty(), moved.is_empty()) {
        (true, true) => None,
        (false, true) => Some(UndoStep::restore_overwritten(overwritten)),
        (true, false) => Some(UndoStep::move_back(moved)),
        (false, false) => Some(UndoStep::overwrite_and_move_back(overwritten, moved)),
    }
}

/// 栈内一步及其提交序号。栈按 sequence 升序维护，`pop` 取最大（最后提交）。
#[derive(Debug, Clone, PartialEq, Eq)]
struct SequencedStep {
    sequence: u64,
    step: UndoStep,
}

/// 单窗口的撤销栈。按提交序号排序（票 #118），容量满时丢弃提交最早的一步
/// ——这是票 #11 的验收项。
///
/// 跨卷并行时操作的完成序会交错：后提交的复制可能先完成。若按完成序入栈，
/// Ctrl+Z 撤的就是「最后完成」而非「最后提交」的操作，与用户操作顺序相反。
/// 因此每步带一个提交时分配的序号，入栈时按序号定位，`pop` 永远取最后提交
/// 的那一步。同卷 FIFO 串行时提交序 == 完成序，行为与旧 LIFO 完全一致。
#[derive(Debug)]
pub struct UndoStack {
    capacity: usize,
    steps: VecDeque<SequencedStep>,
    /// 仅供不经 `UndoService` 的直连调用（单测）使用；生产路径统一走全局序号。
    next_sequence: u64,
}

impl UndoStack {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity,
            steps: VecDeque::with_capacity(capacity.min(64)),
            next_sequence: 0,
        }
    }

    /// 兼容入口：本地分配提交序号。生产代码请走 [`UndoService::push`] /
    /// [`UndoService::push_sequenced`] 以使用全局提交序号。
    pub fn push(&mut self, step: UndoStep) -> Option<UndoStep> {
        let sequence = self.next_sequence;
        self.next_sequence += 1;
        self.push_sequenced(sequence, step)
    }

    /// 按提交序号入栈；乱序完成时仍保持栈内按提交序排列。
    /// 溢出丢弃提交最早（sequence 最小）的一步，返回供调用方清理暂存备份。
    pub fn push_sequenced(&mut self, sequence: u64, step: UndoStep) -> Option<UndoStep> {
        self.next_sequence = self.next_sequence.max(sequence.saturating_add(1));
        if self.capacity == 0 {
            return None;
        }
        let position = self
            .steps
            .iter()
            .position(|entry| entry.sequence > sequence)
            .unwrap_or(self.steps.len());
        self.steps
            .insert(position, SequencedStep { sequence, step });
        let mut evicted = None;
        while self.steps.len() > self.capacity {
            evicted = self.steps.pop_front().map(|entry| entry.step).or(evicted);
        }
        evicted
    }

    pub fn pop(&mut self) -> Option<UndoStep> {
        self.steps.pop_back().map(|entry| entry.step)
    }

    pub fn depth(&self) -> usize {
        self.steps.len()
    }

    pub fn state(&self) -> UndoState {
        UndoState {
            can_undo: !self.steps.is_empty(),
            depth: u32::try_from(self.steps.len()).unwrap_or(u32::MAX),
            capacity: u32::try_from(self.capacity).unwrap_or(u32::MAX),
        }
    }
}

/// 步骤被挤出撤销栈时的清理回调（票 #12：同步删掉对应的暂存备份）。
pub type EvictHook = Arc<dyn Fn(&UndoStep) + Send + Sync>;

/// 全应用共享的撤销服务：按窗口标签隔离栈。
///
/// 窗口关闭后栈会留在表里直到进程退出——单窗口 v1 下最多一份，没必要为它
/// 引入窗口生命周期回调；M3+ 多窗口时在此清理即可。
pub struct UndoService {
    capacity: usize,
    stacks: Mutex<HashMap<String, UndoStack>>,
    /// 步骤被挤出时调用；持有者负责处理覆盖步骤的暂存备份。
    on_evict: Option<EvictHook>,
    /// 全应用共享的提交序号（票 #118）：在任何 Operation **提交**时分配，
    /// 完成时按此序号入栈，保证撤销顺序与用户提交顺序一致而非完成顺序。
    next_sequence: AtomicU64,
}

impl UndoService {
    pub fn new() -> Self {
        Self::with_capacity(UNDO_CAPACITY)
    }

    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            capacity,
            stacks: Mutex::new(HashMap::new()),
            on_evict: None,
            next_sequence: AtomicU64::new(0),
        }
    }

    /// 提交时分配序号；只在 Operation 入队那一刻调一次，完成入栈时原样带回。
    pub fn claim_sequence(&self) -> u64 {
        self.next_sequence.fetch_add(1, Ordering::Relaxed)
    }

    /// 设置步骤挤出回调；重复调用以最后一次为准。
    pub fn with_evict_hook(mut self, hook: EvictHook) -> Self {
        self.on_evict = Some(hook);
        self
    }

    /// 登记一步撤销；容量满时被挤出的最旧步骤会触发清理回调。
    ///
    /// 单步超过内存/条目上限时**拒绝入栈**并原样返回该步骤（票 #44），调用方
    /// 据此在进度终态里标 `undo_degraded` 提示用户。这一步不占撤销栈名额，
    /// 也不会挤掉已有的步骤。
    /// 登记一步撤销，序号在入栈时现取（同步 mutation 用：rename / 新建 / 删除
    /// 在完成瞬间入栈，「提交 ≈ 完成」，现取即提交序，兼容既有调用点）。
    pub fn push(&self, window: &str, step: UndoStep) -> Option<UndoStep> {
        self.push_with_sequence(window, step, self.claim_sequence())
    }

    /// 登记一步撤销并显式带上提交时分配的序号（异步 Operation 用：复制/移动
    /// 在提交时 claim，跨卷乱序完成后仍按提交序入栈，票 #118）。
    pub fn push_with_sequence(
        &self,
        window: &str,
        step: UndoStep,
        sequence: u64,
    ) -> Option<UndoStep> {
        if step.exceeds_limit() {
            return Some(step);
        }
        let evicted = self
            .lock_stacks()
            .entry(window.to_owned())
            .or_insert_with(|| UndoStack::new(self.capacity))
            .push_sequenced(sequence, step);
        if let (Some(step), Some(hook)) = (evicted, &self.on_evict) {
            hook(&step);
        }
        None
    }

    /// 取出最近一步；没有可撤销步骤时返回 `None`。
    pub fn pop(&self, window: &str) -> Option<UndoStep> {
        let mut stacks = self.lock_stacks();
        let stack = stacks.get_mut(window)?;
        let step = stack.pop();
        if stack.depth() == 0 {
            stacks.remove(window);
        }
        step
    }

    pub fn state(&self, window: &str) -> UndoState {
        match self.lock_stacks().get(window) {
            Some(stack) => stack.state(),
            None => UndoState {
                can_undo: false,
                depth: 0,
                capacity: u32::try_from(self.capacity).unwrap_or(u32::MAX),
            },
        }
    }

    /// 丢弃某窗口的整个栈（窗口关闭时用）。
    pub fn clear(&self, window: &str) {
        self.lock_stacks().remove(window);
    }

    /// 暂存备份被淘汰后，摘除/降级所有窗口里引用这些 key 的撤销步（票 #69）。
    ///
    /// 与 [`with_evict_hook`](Self::with_evict_hook) 的方向相反：那条是
    /// 「撤销步被挤出 → 丢弃备份」，这条是「备份被挤出 → 摘除撤销步引用」。
    /// 两条合起来保证 `can_undo` 不虚报，撤销不会报 `NOT_IN_STAGING`。
    ///
    /// 返回被整步移除的步数（诊断用）。
    pub fn evict_staging_keys(&self, keys: &[String]) -> usize {
        if keys.is_empty() {
            return 0;
        }
        let removed: HashSet<&str> = keys.iter().map(String::as_str).collect();
        let mut stacks = self.lock_stacks();
        let mut dropped = 0;
        for stack in stacks.values_mut() {
            let mut retained = VecDeque::with_capacity(stack.steps.len());
            while let Some(entry) = stack.steps.pop_front() {
                match entry.step.without_staging_keys(&removed) {
                    Some(step) => retained.push_back(SequencedStep {
                        sequence: entry.sequence,
                        step,
                    }),
                    None => dropped += 1,
                }
            }
            stack.steps = retained;
        }
        stacks.retain(|_, stack| !stack.steps.is_empty());
        dropped
    }

    fn lock_stacks(&self) -> MutexGuard<'_, HashMap<String, UndoStack>> {
        // 临界区只做容器操作、不会 panic；毒化后继续用旧数据比让撤销整体失效合理。
        self.stacks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Default for UndoService {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn created(index: usize) -> UndoStep {
        UndoStep {
            kind: UndoKind::CreateFolder,
            action: UndoAction::RemoveCreated(RemoveCreatedItem {
                path: PathBuf::from(format!("C:\\temp\\folder-{index}")),
                name: format!("folder-{index}"),
            }),
        }
    }

    #[test]
    fn overflow_drops_the_oldest_step() {
        let mut stack = UndoStack::new(UNDO_CAPACITY);
        for index in 0..UNDO_CAPACITY + 5 {
            stack.push(created(index));
        }

        assert_eq!(stack.depth(), UNDO_CAPACITY);
        // 最新的仍在栈顶，最旧的 5 步已被丢弃。
        let top = stack.pop().expect("栈顶存在");
        assert_eq!(top, created(UNDO_CAPACITY + 4));

        let mut remaining = Vec::new();
        while let Some(step) = stack.pop() {
            remaining.push(step);
        }
        assert_eq!(remaining.len(), UNDO_CAPACITY - 1);
        assert_eq!(remaining.last(), Some(&created(5)));
    }

    #[test]
    fn completion_order_does_not_override_submission_order() {
        // 票 #118：跨卷并行时后提交的复制先完成，Ctrl+Z 仍须先撤最后提交的那步。
        let mut stack = UndoStack::new(UNDO_CAPACITY);
        stack.push_sequenced(20, created(2)); // 提交 #20，先完成
        stack.push_sequenced(21, created(1)); // 提交 #21，后完成
        stack.push_sequenced(19, created(0)); // 提交 #19，最后完成（乱序）

        let first = stack.pop().expect("栈顶存在");
        assert_eq!(first, created(1), "撤的是最后提交的 #21");
        let second = stack.pop().expect("第二步存在");
        assert_eq!(second, created(2), "再撤 #20");
        let third = stack.pop().expect("第三步存在");
        assert_eq!(third, created(0), "最后撤 #19");
        assert!(stack.pop().is_none());
    }

    #[test]
    fn overflow_drops_the_earliest_submitted_not_the_first_finished() {
        // 容量满时淘汰的是提交最早的一步，不受完成/入栈先后影响。
        let mut stack = UndoStack::new(3);
        stack.push_sequenced(10, created(10));
        stack.push_sequenced(11, created(11));
        stack.push_sequenced(12, created(12));
        let evicted = stack.push_sequenced(9, created(9)); // 提交最早，最后完成

        assert_eq!(evicted, Some(created(9)), "淘汰提交最早的 #9");
        assert_eq!(stack.depth(), 3);
        assert_eq!(stack.pop(), Some(created(12)));
    }

    #[test]
    fn service_claims_monotonic_sequences() {
        let service = UndoService::new();
        let first = service.claim_sequence();
        let second = service.claim_sequence();
        assert!(second > first, "提交序号必须单调递增");
    }

    #[test]
    fn stacks_are_isolated_per_window() {
        let service = UndoService::with_capacity(4);
        service.push("main", created(1));

        assert!(service.state("main").can_undo);
        assert!(!service.state("other").can_undo);
        assert!(service.pop("other").is_none());

        assert!(service.pop("main").is_some());
        assert!(!service.state("main").can_undo);
    }

    #[test]
    fn state_reports_capacity_and_depth() {
        let service = UndoService::with_capacity(3);
        assert_eq!(
            service.state("main"),
            UndoState {
                can_undo: false,
                depth: 0,
                capacity: 3,
            }
        );

        service.push("main", created(1));
        service.push("main", created(2));
        assert_eq!(service.state("main").depth, 2);
        assert_eq!(service.state("main").capacity, 3);
    }

    #[test]
    fn oversized_undo_step_is_rejected_without_evicting_existing_steps() {
        let service = UndoService::new();
        service.push("main", created(0));
        let before = service.state("main").depth;

        // 造一个条目数超上限的删除步：不能入栈，也不能挤掉已有的一步。
        let deleted = (0..UNDO_STEP_MAX_ITEMS + 1)
            .map(|index| crate::fs::mutations::DeletedEntry {
                path: PathBuf::from(format!("C:\\temp\\{index}")),
                name: format!("file-{index}"),
                kind: EntryKind::File,
            })
            .collect();
        let rejected = service.push(
            "main",
            UndoStep::restore_deleted(SystemTime::now(), deleted),
        );

        assert!(rejected.is_some(), "超限步骤必须原样退回");
        assert!(rejected.expect("被拒步骤").exceeds_limit());
        assert_eq!(service.state("main").depth, before, "超限步不占栈名额");
        assert!(service.pop("main").is_some(), "原有步骤不能被挤掉");
    }

    #[test]
    fn estimated_bytes_tracks_the_payload_it_holds() {
        let small = UndoStep::restore_deleted(
            SystemTime::now(),
            vec![crate::fs::mutations::DeletedEntry {
                path: PathBuf::from("C:\\temp\\a.txt"),
                name: "a.txt".to_owned(),
                kind: EntryKind::File,
            }],
        );
        let large = UndoStep::restore_deleted(
            SystemTime::now(),
            vec![
                crate::fs::mutations::DeletedEntry {
                    path: PathBuf::from("C:\\temp\\a-very-long-directory-name\\b.txt"),
                    name: "b.txt".to_owned(),
                    kind: EntryKind::File,
                };
                2
            ],
        );
        assert!(large.estimated_bytes() > small.estimated_bytes());
        assert_eq!(large.item_count(), 2);
        assert!(!small.exceeds_limit());
    }

    #[test]
    fn clearing_a_window_keeps_other_windows_untouched() {
        let service = UndoService::new();
        service.push("main", created(1));
        service.push("second", created(2));

        service.clear("main");

        assert!(!service.state("main").can_undo);
        assert!(service.state("second").can_undo);
    }

    fn overwritten(key: &str, path: &str) -> OverwrittenItem {
        OverwrittenItem {
            staging_key: key.to_owned(),
            path: PathBuf::from(path),
            name: key.to_owned(),
            kind: EntryKind::File,
        }
    }

    #[test]
    fn evicting_a_staging_key_drops_the_step_that_referenced_it() {
        let service = UndoService::new();
        service.push(
            "main",
            UndoStep::restore_overwritten(vec![overwritten("op#0", "C:\\temp\\a.txt")]),
        );
        assert!(service.state("main").can_undo);

        let dropped = service.evict_staging_keys(&["op#0".to_owned()]);

        assert_eq!(dropped, 1);
        assert!(
            !service.state("main").can_undo,
            "备份没了就不能再显示可撤销"
        );
    }

    #[test]
    fn evicting_one_of_several_keys_keeps_the_restorable_items() {
        let service = UndoService::new();
        service.push(
            "main",
            UndoStep::restore_overwritten(vec![
                overwritten("op#0", "C:\\temp\\a.txt"),
                overwritten("op#1", "C:\\temp\\b.txt"),
            ]),
        );

        service.evict_staging_keys(&["op#0".to_owned()]);

        let step = service.pop("main").expect("步骤仍在");
        match step.action {
            UndoAction::RestoreOverwritten(items) => {
                assert_eq!(items.len(), 1);
                assert_eq!(items[0].staging_key, "op#1");
            }
            other => panic!("动作类型变了: {other:?}"),
        }
    }

    #[test]
    fn overwrite_and_move_back_falls_back_to_a_move_step() {
        let service = UndoService::new();
        service.push(
            "main",
            UndoStep::overwrite_and_move_back(
                vec![overwritten("op#0", "C:\\temp\\a.txt")],
                vec![MoveBackItem {
                    from: PathBuf::from("C:\\to\\a.txt"),
                    to: PathBuf::from("C:\\from\\a.txt"),
                    name: "a.txt".to_owned(),
                    kind: EntryKind::File,
                }],
            ),
        );

        service.evict_staging_keys(&["op#0".to_owned()]);

        let step = service.pop("main").expect("移动回退仍可撤销");
        assert_eq!(step.kind, UndoKind::Move);
        assert!(matches!(step.action, UndoAction::MoveBack(_)));
    }

    // ---- 票 #146：compose_operation_undo_step 的形态矩阵 ----
    // 命令层（commands/operations.rs）的合成规则已抽到这里，四种组合
    // （移动/复制 × 有无覆盖）必须各自产出正确的反形态，缺一就是撤销语义回归。

    fn staged_backup(key: &str, original: &str) -> crate::fs::staging::StagedBackup {
        crate::fs::staging::StagedBackup {
            key: key.to_owned(),
            name: "a.txt".to_owned(),
            kind: EntryKind::File,
            original_path: PathBuf::from(original),
            data_dir: PathBuf::from(format!(r"C:\staging\{key}")),
            bytes: 12,
        }
    }

    fn completed(
        entry_id: &str,
        staged: Option<crate::fs::staging::StagedBackup>,
    ) -> CompletedEntry {
        CompletedEntry {
            entry_id: entry_id.to_owned(),
            name: "a.txt".to_owned(),
            kind: EntryKind::File,
            destination: PathBuf::from(r"C:\to\a.txt"),
            staged,
        }
    }

    fn resolved(entry_id: &str, source: &str) -> ResolvedEntry {
        ResolvedEntry {
            id: entry_id.to_owned(),
            name: "a.txt".to_owned(),
            kind: EntryKind::File,
            source: PathBuf::from(source),
            destination: PathBuf::from(r"C:\to\a.txt"),
        }
    }

    #[test]
    fn plain_move_composes_a_move_back_step() {
        let entries = [resolved("op#0", r"C:\from\a.txt")];
        let completed = [completed("op#0", None)];

        let step = compose_operation_undo_step(OperationKind::Move, &completed, &entries)
            .expect("移动完成必须可撤销");

        assert_eq!(step.kind, UndoKind::Move);
        match step.action {
            UndoAction::MoveBack(items) => {
                assert_eq!(items.len(), 1);
                assert_eq!(items[0].from, PathBuf::from(r"C:\to\a.txt"));
                assert_eq!(items[0].to, PathBuf::from(r"C:\from\a.txt"), "回到源位置");
            }
            other => panic!("动作类型变了: {other:?}"),
        }
    }

    #[test]
    fn copy_overwrite_composes_a_restore_overwritten_step() {
        let entries = [resolved("op#0", r"C:\from\a.txt")];
        let completed = [completed(
            "op#0",
            Some(staged_backup("op#0", r"C:\to\a.txt")),
        )];

        let step = compose_operation_undo_step(OperationKind::Copy, &completed, &entries)
            .expect("覆盖完成必须可撤销");

        assert_eq!(step.kind, UndoKind::Overwrite);
        match step.action {
            UndoAction::RestoreOverwritten(items) => {
                assert_eq!(items.len(), 1);
                assert_eq!(items[0].staging_key, "op#0");
                assert_eq!(
                    items[0].path,
                    PathBuf::from(r"C:\to\a.txt"),
                    "旧文件回到原位"
                );
            }
            other => panic!("动作类型变了: {other:?}"),
        }
    }

    #[test]
    fn move_overwrite_composes_one_combined_step() {
        let entries = [resolved("op#0", r"C:\from\a.txt")];
        let completed = [completed(
            "op#0",
            Some(staged_backup("op#0", r"C:\to\a.txt")),
        )];

        // 一个 Operation 一步撤销（GLOSSARY）：移动 + 覆盖不能拆成两步，
        // 否则先撤销移动会把暂存区里的旧文件孤立在新文件下面。
        let step = compose_operation_undo_step(OperationKind::Move, &completed, &entries)
            .expect("移动+覆盖必须可撤销");

        assert_eq!(step.kind, UndoKind::Overwrite);
        match step.action {
            UndoAction::OverwriteAndMoveBack { overwritten, moved } => {
                assert_eq!(overwritten.len(), 1);
                assert_eq!(overwritten[0].path, PathBuf::from(r"C:\to\a.txt"));
                assert_eq!(moved.len(), 1);
                assert_eq!(moved[0].from, PathBuf::from(r"C:\to\a.txt"));
                assert_eq!(moved[0].to, PathBuf::from(r"C:\from\a.txt"));
            }
            other => panic!("动作类型变了: {other:?}"),
        }
    }

    #[test]
    fn plain_copy_and_empty_outcome_compose_nothing() {
        // 复制不覆盖没有反向动作：撤销栈不该出现「无可回滚」的一步。
        let entries = [resolved("op#0", r"C:\from\a.txt")];
        let completed = [completed("op#0", None)];
        assert!(
            compose_operation_undo_step(OperationKind::Copy, &completed, &entries).is_none(),
            "纯复制不该进撤销栈"
        );
        assert!(
            compose_operation_undo_step(OperationKind::Copy, &[], &entries).is_none(),
            "空完成集不该进撤销栈"
        );
    }

    #[test]
    fn move_back_falls_back_to_destination_when_entry_id_is_missing() {
        // 防御兜底：id 对不上（不应发生）时 to 退化为当前位置，宁可原地不动
        // 也不能把文件搬去错误路径。
        let completed = [completed("op#0", None)];
        let step = compose_operation_undo_step(OperationKind::Move, &completed, &[])
            .expect("移动完成必须可撤销");
        match step.action {
            UndoAction::MoveBack(items) => assert_eq!(items[0].to, PathBuf::from(r"C:\to\a.txt")),
            other => panic!("动作类型变了: {other:?}"),
        }
    }
}
