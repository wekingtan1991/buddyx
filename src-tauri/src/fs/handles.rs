//! 条目句柄注册表：把前端手里的不透明 `EntrySummary.id` 反解回逻辑位置。
//!
//! M0 的 id 是「根 + 片段 + 名称 + 种类」的稳定哈希，只用于选择键；M1 的
//! 复制/移动需要按 id 找到源条目，但不能让前端回传路径（coding-standards §7）。
//! 本注册表在枚举时记录 `id -> (父目录, 名称, 种类)`，操作时由后端查表拼路径。
//!
//! 容量有上限：10 万项目录的句柄若长期驻留会顶破内存预算（ADR-0005），
//! 达到上限后丢弃最旧的句柄；前端此时只需重新枚举即可拿到新句柄。

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};

use crate::contract::{DirTarget, EntryKind};

/// 注册表最多保留的句柄数（约 2 万条；单条 <200B，远低于 150MB 硬上限）。
const HANDLE_CAPACITY: usize = 20_000;

/// 一个句柄解析出的逻辑位置：父目录 + 单个名称片段 + 种类。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EntryHandle {
    pub parent: DirTarget,
    pub name: String,
    pub kind: EntryKind,
}

/// 句柄注册表，由 `ListingService` 与 `AppState` 共享同一份 `Arc`。
pub struct HandleRegistry {
    entries: Mutex<HashMap<String, EntryHandle>>,
    order: Mutex<VecDeque<String>>,
}

impl HandleRegistry {
    /// 创建空的句柄注册表。
    pub fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            order: Mutex::new(VecDeque::with_capacity(HANDLE_CAPACITY)),
        }
    }

    /// 记录一个句柄。重复注册同一 id 只更新逻辑位置，不重复占用容量。
    pub fn register(&self, id: &str, parent: &DirTarget, name: &str, kind: EntryKind) {
        let handle = EntryHandle {
            parent: parent.clone(),
            name: name.to_owned(),
            kind,
        };

        let mut entries = self.lock_entries();
        if let Some(existing) = entries.get_mut(id) {
            *existing = handle;
            return;
        }

        let mut order = self.lock_order();
        while order.len() >= HANDLE_CAPACITY {
            if let Some(oldest) = order.pop_front() {
                entries.remove(&oldest);
            }
        }
        entries.insert(id.to_owned(), handle);
        order.push_back(id.to_owned());
    }

    /// 按 id 查逻辑位置。id 不存在（过期/淘汰）时返回 `None`。
    pub fn resolve(&self, id: &str) -> Option<EntryHandle> {
        self.lock_entries().get(id).cloned()
    }

    /// 当前持有的句柄数，供诊断与测试使用。
    pub fn len(&self) -> usize {
        self.lock_entries().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn lock_entries(&self) -> MutexGuard<'_, HashMap<String, EntryHandle>> {
        // 临界区只做容器操作、不会 panic；毒化后继续用旧数据比让文件操作整体挂掉合理。
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_order(&self) -> MutexGuard<'_, VecDeque<String>> {
        self.order
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Default for HandleRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// 与注册表配套的共享句柄，便于命令层与枚举层持有同一份。
pub type SharedHandles = Arc<HandleRegistry>;

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> DirTarget {
        DirTarget {
            root_id: "drive-c".to_owned(),
            segments: vec!["Users".to_owned()],
        }
    }

    #[test]
    fn resolves_a_registered_handle_to_its_logical_position() {
        let registry = HandleRegistry::new();
        registry.register("abcd", &target(), "报告.txt", EntryKind::File);

        let handle = registry.resolve("abcd").expect("句柄应可解析");
        assert_eq!(handle.parent, target());
        assert_eq!(handle.name, "报告.txt");
        assert_eq!(handle.kind, EntryKind::File);
    }

    #[test]
    fn unknown_handle_returns_none() {
        let registry = HandleRegistry::new();
        assert!(registry.resolve("missing").is_none());
    }

    #[test]
    fn reregistering_the_same_id_does_not_grow_the_registry() {
        let registry = HandleRegistry::new();
        registry.register("same", &target(), "a.txt", EntryKind::File);
        registry.register("same", &target(), "a.txt", EntryKind::File);

        assert_eq!(registry.len(), 1);
    }
}
