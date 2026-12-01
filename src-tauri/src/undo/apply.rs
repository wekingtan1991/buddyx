//! 撤销动作的执行：把一步反向动作落到真实文件系统。
//!
//! 三条不可违反的规则（ADR-0003）：
//! 1. 绝不覆盖——目标位置被占用时自动改名 `原名 (冲突恢复)`，并回传改名清单；
//! 2. 条目级失败跳过并汇总，不中断整步；
//! 3. 撤销「新建文件夹」只在目录仍为空时删除，用户后来放进去的内容不动。

use std::path::Path;

use crate::contract::{OperationFailure, RestoreRename};

use super::stack::{
    MoveBackItem, OverwrittenItem, RemoveCreatedItem, RenameBackItem, UndoAction, UndoStep,
};
use crate::fs::failures::{EntryFailure, classify};
use crate::fs::mutations::directory_is_empty;
use crate::fs::names;
use crate::fs::operations;
use crate::fs::paths::{same_path_ignoring_case, verbose_exists, verbose_path};
use crate::fs::staging::StagingArea;
use crate::fs::trash;

/// 一步撤销的执行结果（栈状态由调用方补充）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UndoReport {
    pub completed: u32,
    pub skipped: u32,
    pub failures: Vec<OperationFailure>,
    pub renames: Vec<RestoreRename>,
}

impl UndoReport {
    fn new() -> Self {
        Self {
            completed: 0,
            skipped: 0,
            failures: Vec::new(),
            renames: Vec::new(),
        }
    }

    fn record_failure(&mut self, index: usize, name: &str, failure: EntryFailure) {
        self.skipped += 1;
        self.failures.push(OperationFailure {
            entry_id: format!("undo-{index}"),
            name: name.to_owned(),
            kind: failure.kind,
            message_key: failure.message_key.to_owned(),
            holder: failure.holder,
        });
    }

    fn record_rename(&mut self, from: &str, desired: &Path) {
        let to = desired
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| from.to_owned());
        if to != from {
            self.renames.push(RestoreRename {
                from: from.to_owned(),
                to,
            });
        }
    }
}

/// 执行一步撤销；调用方负责先从栈里弹出（失败也不回栈，v1 不做 redo）。
///
/// `staging` 只在覆盖还原时使用；其余步骤不碰暂存区。
pub fn apply(step: UndoStep, staging: &StagingArea) -> UndoReport {
    match step.action {
        UndoAction::RestoreDeleted(items) => restore_deleted(items),
        UndoAction::MoveBack(items) => move_back(items),
        UndoAction::RenameBack(item) => rename_back(item),
        UndoAction::RemoveCreated(item) => remove_created(item),
        UndoAction::RestoreOverwritten(items) => restore_overwritten(items, staging),
        UndoAction::OverwriteAndMoveBack { overwritten, moved } => {
            // 先把新文件移回源（腾出目标），再把旧文件从暂存区移回目标；
            // 任一步失败都按条目汇总，不中断其余条目。
            let mut report = move_back(moved);
            let restored = restore_overwritten(overwritten, staging);
            report.completed += restored.completed;
            report.skipped += restored.skipped;
            report.failures.extend(restored.failures);
            report.renames.extend(restored.renames);
            report
        }
    }
}

/// 把被覆盖的旧文件从暂存区移回原位；原位被占用时改名 `原名 (冲突恢复)`。
fn restore_overwritten(items: Vec<OverwrittenItem>, staging: &StagingArea) -> UndoReport {
    let mut report = UndoReport::new();
    for (index, item) in items.into_iter().enumerate() {
        let Some(parent) = item.path.parent() else {
            report.record_failure(index, &item.name, EntryFailure::source_missing());
            continue;
        };
        if !parent.is_dir() {
            report.record_failure(index, &item.name, EntryFailure::source_missing());
            continue;
        }
        let desired = if verbose_exists(&item.path) {
            names::conflict_path(parent, &item.name)
        } else {
            item.path.clone()
        };
        match staging.restore(&item.staging_key, &desired) {
            Ok(()) => {
                report.completed += 1;
                report.record_rename(&item.name, &desired);
            }
            Err(failure) => report.record_failure(index, &item.name, failure),
        }
    }
    report
}

fn restore_deleted(items: Vec<super::stack::DeletedItem>) -> UndoReport {
    let mut report = UndoReport::new();
    // 同一批可能同时含「子文件与其父目录」：先还原父目录，子项的落点才存在。
    // 按路径深度升序，稳定排序保持同深度内的原始顺序。
    let mut items = items;
    items.sort_by_key(|item| item.path.components().count());
    // 整批共用一个回收站索引：逐条定位会对同一卷做 N 次全量 read_dir，
    // 10 万条的大选区撤销会退化成 O(n²) 的 IO（票 #33）。
    let mut trash_index = trash::TrashIndex::new();
    for (index, item) in items.into_iter().enumerate() {
        let Some(parent) = item.path.parent() else {
            report.record_failure(index, &item.name, EntryFailure::source_missing());
            continue;
        };
        // 原目录已经不存在：没有可恢复的位置，也不能凭空造一个目录树。
        if !parent.is_dir() {
            report.record_failure(index, &item.name, EntryFailure::source_missing());
            continue;
        }

        let Some(location) = trash_index.find(&item.path, item.deleted_at) else {
            report.record_failure(index, &item.name, EntryFailure::not_in_trash());
            continue;
        };

        let desired = if verbose_exists(&item.path) {
            names::conflict_path(parent, &item.name)
        } else {
            item.path.clone()
        };

        match trash::restore(&location, &desired) {
            Ok(()) => {
                report.completed += 1;
                report.record_rename(&item.name, &desired);
            }
            Err(error) => {
                report.record_failure(index, &item.name, classify(&error, &desired));
            }
        }
    }
    report
}

fn move_back(items: Vec<MoveBackItem>) -> UndoReport {
    let mut report = UndoReport::new();
    for (index, item) in items.into_iter().enumerate() {
        if !verbose_exists(&item.from) {
            report.record_failure(index, &item.name, EntryFailure::source_missing());
            continue;
        }
        let Some(parent) = item.to.parent() else {
            report.record_failure(index, &item.name, EntryFailure::source_missing());
            continue;
        };
        if !parent.is_dir() {
            report.record_failure(index, &item.name, EntryFailure::source_missing());
            continue;
        }

        // Windows 文件系统大小写不敏感：目标命中 undo 条目自身（仅大小写差异）
        // 不算冲突；跨盘还原走与正向移动一致的「复制 + 删除」回退。
        let desired = if verbose_exists(&item.to) && !same_path_ignoring_case(&item.from, &item.to)
        {
            names::conflict_path(parent, &item.name)
        } else {
            item.to.clone()
        };

        match operations::move_entry_unattended(&item.from, &desired) {
            Ok(()) => {
                report.completed += 1;
                report.record_rename(&item.name, &desired);
            }
            Err(failure) => report.record_failure(index, &item.name, failure),
        }
    }
    report
}

fn rename_back(item: RenameBackItem) -> UndoReport {
    let mut report = UndoReport::new();
    if !item.parent.is_dir() {
        report.record_failure(0, &item.to, EntryFailure::source_missing());
        return report;
    }

    let current = item.parent.join(&item.from);
    if !verbose_exists(&current) {
        report.record_failure(0, &item.to, EntryFailure::source_missing());
        return report;
    }

    let wanted = item.parent.join(&item.to);
    // 仅大小写改名（`DRAFT.TXT` → `draft.txt`）时 wanted 命中的是文件自身，不算冲突。
    let desired = if verbose_exists(&wanted) && !same_path_ignoring_case(&current, &wanted) {
        names::conflict_path(&item.parent, &item.to)
    } else {
        wanted
    };

    match std::fs::rename(verbose_path(&current), verbose_path(&desired)) {
        Ok(()) => {
            report.completed += 1;
            report.record_rename(&item.to, &desired);
        }
        Err(error) => report.record_failure(0, &item.to, classify(&error, &current)),
    }
    report
}

fn remove_created(item: RemoveCreatedItem) -> UndoReport {
    let mut report = UndoReport::new();
    if !verbose_exists(&item.path) {
        // 已经不在原处：撤销目标自然达成，不算失败。
        report.completed += 1;
        return report;
    }

    match directory_is_empty(&item.path) {
        Ok(true) => {}
        Ok(false) => {
            report.record_failure(0, &item.name, EntryFailure::directory_not_empty());
            return report;
        }
        Err(error) => {
            // 读不了目录（占用/权限）不是「非空」，别用错误的理由拒绝撤销。
            report.record_failure(0, &item.name, classify(&error, &item.path));
            return report;
        }
    }

    match std::fs::remove_dir(verbose_path(&item.path)) {
        Ok(()) => report.completed += 1,
        Err(error) => report.record_failure(0, &item.name, classify(&error, &item.path)),
    }
    report
}
