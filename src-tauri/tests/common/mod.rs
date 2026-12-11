//! 集成测试共用夹具（票 #282）。
//!
//! 目前只有 [`CleanupGuard`]：真实回收站用例的退出清理。原先它长在
//! `tests/undo_perf.rs` 里，但那个文件已按 `perf-bench` feature 默认不编译，
//! 而「panic 后守卫仍清回收站」是**默认测试**要守的安全回归 —— 抽到这里，
//! 让 `undo_guard.rs`（默认跑）与 `undo_perf.rs`（手动跑）共用同一份实现。

#![cfg(windows)]
// 每个 test target 是独立 crate，只用一部分方法时会报 dead_code。
#![allow(dead_code)]

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use buddyx_lib::fs::trash::TrashIndex;

/// 与回收站 `$I` 同口径的 Unix 秒，用于筛掉更早的同名删除。
fn unix_seconds(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .map(|since| since.as_secs() as i64)
        .unwrap_or_else(|before| -(before.duration().as_secs() as i64))
}

/// 一条登记过的删除：原路径 + 发起删除前的时刻。
struct TrashedPath {
    original: PathBuf,
    deleted_at: SystemTime,
}

/// 测试夹具清理守卫：Drop 时删夹具目录、尽力清掉本次进回收站的条目（票 #97）。
///
/// 断言 panic 或中途失败也会触发 Drop，所以正常环境不再需要「跑完手动清空
/// 回收站」。回收站条目用与撤销同一条 [`TrashIndex`] 按原路径找回，只碰本次
/// 登记过的路径；找不到的（删除失败、已还原）自然跳过。
pub struct CleanupGuard {
    root: PathBuf,
    staging: Option<PathBuf>,
    trashed: RefCell<Vec<TrashedPath>>,
    cleaned: Cell<bool>,
}

impl CleanupGuard {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            staging: None,
            trashed: RefCell::new(Vec::new()),
            cleaned: Cell::new(false),
        }
    }

    /// 登记撤销用的暂存目录；存在就一并删掉。
    pub fn with_staging(mut self, staging: PathBuf) -> Self {
        self.staging = Some(staging);
        self
    }

    /// 在发起删除**之前**登记路径：删除可能中途失败或 panic，先登记才能保证
    /// 已经进回收站的那部分也被清掉。
    pub fn track(&self, paths: impl IntoIterator<Item = PathBuf>, deleted_at: SystemTime) {
        self.trashed
            .borrow_mut()
            .extend(paths.into_iter().map(|original| TrashedPath {
                original,
                deleted_at,
            }));
    }

    /// 清回收站测试条目 + 夹具目录 + 暂存目录；可重复调用。
    pub fn cleanup(&self) {
        if self.cleaned.replace(true) {
            return;
        }

        let tracked = self.trashed.borrow();
        if !tracked.is_empty() {
            self.purge_tracked(&tracked);
        }
        drop(tracked);

        // 还原后的夹具可能还在 root 里；删目录同时兜住「删除失败仍在原位」的条目。
        if let Err(error) = std::fs::remove_dir_all(&self.root)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            eprintln!("[buddyx][perf] 夹具目录清理失败：{error:?}");
        }
        if let Some(staging) = &self.staging
            && let Err(error) = std::fs::remove_dir_all(staging)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            eprintln!("[buddyx][perf] 暂存目录清理失败：{error:?}");
        }
    }

    /// 按原路径把本次进回收站的条目清掉；Shell 与直接删除各试一次。
    ///
    /// 先用 [`trash::os_limited::purge_all`]（Explorer 清空回收站走的同一条
    /// `IFileOperation` 路径）；Windows 11 对 `$Recycle.Bin` 下的直接 `DeleteFile`
    /// 会回 `ACCESS_DENIED`，所以直接删只作兜底。装了安全软件（如火绒「回收站
    /// 保护」）的机器会连 Shell 路径一起拦掉，此时只剩手动清空——打印剩余条数
    /// 提醒，不在 Drop 里 panic。
    fn purge_tracked(&self, tracked: &[TrashedPath]) {
        let wanted: HashSet<String> = tracked
            .iter()
            .map(|record| record.original.to_string_lossy().to_lowercase())
            .collect();
        let earliest = tracked
            .iter()
            .map(|record| unix_seconds(record.deleted_at))
            .min()
            .unwrap_or(0)
            .saturating_sub(5);

        let selected: Vec<_> = match trash::os_limited::list() {
            Ok(items) => items
                .into_iter()
                .filter(|item| item.time_deleted >= earliest)
                .filter(|item| {
                    wanted.contains(&item.original_path().to_string_lossy().to_lowercase())
                })
                .collect(),
            Err(error) => {
                // 枚举失败也继续走直接删除兜底，别把条目默默留在回收站。
                eprintln!("[buddyx][perf] 回收站枚举失败：{error:?}");
                Vec::new()
            }
        };
        let selected_count = selected.len();
        if let Err(error) = trash::os_limited::purge_all(&selected) {
            eprintln!("[buddyx][perf] 回收站清理失败：{error:?}");
        }

        // Shell 的 PerformOperations 可能报成功却跳过条目；直接删兜底后再复核。
        let mut index = TrashIndex::new();
        for record in tracked {
            if let Some(location) = index.find(&record.original, record.deleted_at) {
                let _ = std::fs::remove_file(&location.data_path);
                let _ = std::fs::remove_file(&location.info_path);
            }
        }

        // 索引是快照，复核必须重建。
        let mut index = TrashIndex::new();
        let remaining = tracked
            .iter()
            .filter(|record| index.find(&record.original, record.deleted_at).is_some())
            .count();
        println!(
            "回收站清理        : {}/{} 条（Shell 命中 {selected_count}）",
            tracked.len() - remaining,
            tracked.len()
        );
        if remaining > 0 {
            eprintln!(
                "[buddyx][perf] 回收站仍有 {remaining} 条测试条目未清掉：\
                 疑似安全软件保护回收站（如火绒），请在资源管理器里手动清空"
            );
        }
    }
}

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        self.cleanup();
    }
}
