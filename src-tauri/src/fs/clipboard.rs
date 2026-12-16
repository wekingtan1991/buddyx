//! OS 剪贴板粘贴的解析层（票 #336）。
//!
//! `CF_HDROP` 里的真实路径由本模块换成 [`ResolvedEntry`]，落进既有
//! copy/move 共用管线；路径不出 fs 层（coding-standards §7）。同目录粘贴、
//! 源缺失与子树防线的口径都在这里收敛，命令层只做装配。

use std::path::{Path, PathBuf};

use crate::contract::{DragEffect, IpcError, OperationKind};
use crate::fs::operations::ResolvedEntry;

/// 一次粘贴的执行计划：操作种类（按 `Preferred DropEffect` 归一）与已解析条目。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardPastePlan {
    pub kind: OperationKind,
    pub entries: Vec<ResolvedEntry>,
}

/// `Preferred DropEffect` 位标记：Explorer 的剪切声明是 `DROPEFFECT_MOVE`。
pub const PREFERRED_DROPEFFECT_MOVE: u32 = 2;

/// 复制声明的 Explorer 口径：`DROPEFFECT_COPY | DROPEFFECT_LINK`。
/// 写入端（`ole_drag`）与读取端（`resolve_effect`）共用同一份词汇表。
pub const PREFERRED_DROPEFFECT_COPY_LINK: u32 = 5;

/// 把 `DROPEFFECT` 位图归一成拖入同款的复制 / 移动效果。
///
/// 剪贴板里没有效果声明时按复制处理（Explorer 缺省口径）；`MOVE` 位与
/// `COPY` 位并存时以 `MOVE` 为准——声明了移动的落点按移动交付。
pub fn resolve_effect(preferred: Option<u32>) -> DragEffect {
    match preferred {
        Some(effect) if effect & PREFERRED_DROPEFFECT_MOVE != 0 => DragEffect::Move,
        _ => DragEffect::Copy,
    }
}

/// 把剪贴板路径清单解析成粘贴计划。
///
/// 返回 `None` 表示无事可做（全部来源就在落点目录本身，与拖入「拖到来源
/// 目录」同口径静默忽略）；任一条目已不在盘上整单拒绝，绝不静默丢条目。
/// 条目 id 用 `clipboard:<序号>`：失败汇总只展示名称，id 不回传给前端。
pub fn resolve_paste(
    paths: &[PathBuf],
    destination: &Path,
    effect: DragEffect,
) -> Result<Option<ClipboardPastePlan>, IpcError> {
    if !crate::fs::paths::verbose_is_dir(destination) {
        return Err(IpcError::not_found("ipc.error.dropTargetInvalid"));
    }

    let mut entries = Vec::with_capacity(paths.len());
    let mut source_dirs = Vec::new();
    for (index, source) in paths.iter().enumerate() {
        // 盘符根之类的无名条目没法作为粘贴条目（Explorer 也不会复制它们）。
        let Some(name) = source.file_name() else {
            continue;
        };
        let name = name.to_string_lossy().into_owned();
        // 源在复制与粘贴之间被外部删掉：整单拒绝（同拖入句柄过期口径），
        // 不产生「少贴一半」的静默部分成功。
        let Some(kind) = crate::fs::mutations::entry_kind_on_disk(source) else {
            return Err(IpcError::not_found("ipc.error.clipboardSourceMissing")
                .with_param("index", index.to_string()));
        };
        if kind == crate::contract::EntryKind::Directory {
            source_dirs.push(source.clone());
        }
        entries.push(ResolvedEntry {
            id: format!("clipboard:{index}"),
            destination: destination.join(&name),
            name,
            kind,
            source: source.clone(),
        });
    }

    if entries.is_empty() {
        return Ok(None);
    }

    // 全部来源都在落点目录本身：移动是无操作，复制留给 #347 的「复制副本」。
    let same_place = entries.iter().all(|entry| {
        entry
            .source
            .parent()
            .is_some_and(|parent| crate::fs::paths::same_path_ignoring_case(parent, destination))
    });
    if same_place {
        return Ok(None);
    }

    // 子树防线与拖入同一条：落点落在任一来源目录之内（junction 物理包含也算）
    // 整单拒绝，否则递归复制会读到刚生成的副本直到栈溢出。
    crate::fs::drag::reject_destination_inside_dirs(destination, &source_dirs)?;

    Ok(Some(ClipboardPastePlan {
        kind: match effect {
            DragEffect::Copy => OperationKind::Copy,
            DragEffect::Move => OperationKind::Move,
        },
        entries,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(tag: &str) -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix(&format!("buddyx-clipboard-{tag}-"))
            .tempdir()
            .expect("临时目录必须可建")
    }

    #[test]
    fn missing_effect_falls_back_to_copy() {
        assert_eq!(resolve_effect(None), DragEffect::Copy);
        assert_eq!(resolve_effect(Some(0)), DragEffect::Copy);
    }

    #[test]
    fn move_bit_wins_over_copy_bit() {
        // Explorer 复制声明 COPY|LINK = 5；剪切声明 MOVE = 2。
        assert_eq!(resolve_effect(Some(5)), DragEffect::Copy);
        assert_eq!(resolve_effect(Some(2)), DragEffect::Move);
        assert_eq!(resolve_effect(Some(7)), DragEffect::Move);
    }

    #[test]
    fn rejects_when_destination_is_not_a_directory() {
        let dir = temp_dir("missing");
        let missing = dir.path().join("不存在");
        let source = dir.path().join("a.txt");
        fs::write(&source, b"x").expect("夹具文件必须可写");

        let error = resolve_paste(std::slice::from_ref(&source), &missing, DragEffect::Copy)
            .expect_err("落点不是真实目录必须整单拒绝");
        assert_eq!(error.message_key, "ipc.error.dropTargetInvalid");
    }

    #[test]
    fn missing_source_fails_the_whole_batch() {
        let dir = temp_dir("expired");
        let source = dir.path().join("a.txt");
        fs::write(&source, b"x").expect("夹具文件必须可写");
        let destination = dir.path().join("dest");
        fs::create_dir(&destination).expect("目的目录必须可建");

        let error = resolve_paste(
            &[source, dir.path().join("已被删除.txt")],
            &destination,
            DragEffect::Copy,
        )
        .expect_err("任一来源缺失必须整单拒绝");
        assert_eq!(error.message_key, "ipc.error.clipboardSourceMissing");
    }

    #[test]
    fn paste_into_source_directory_is_a_no_op() {
        let dir = temp_dir("same-place");
        let source = dir.path().join("a.txt");
        fs::write(&source, b"x").expect("夹具文件必须可写");

        let plan = resolve_paste(std::slice::from_ref(&source), dir.path(), DragEffect::Move)
            .expect("解析必须成功");
        assert!(plan.is_none(), "同目录粘贴无事可做");
    }

    #[test]
    fn paste_into_destination_inside_source_is_rejected() {
        let dir = temp_dir("subtree");
        let source_dir = dir.path().join("包");
        fs::create_dir(&source_dir).expect("夹具目录必须可建");
        fs::write(source_dir.join("inner.txt"), b"x").expect("夹具文件必须可写");
        let destination = source_dir.join("子目录");
        fs::create_dir(&destination).expect("目的目录必须可建");

        let error = resolve_paste(
            std::slice::from_ref(&source_dir),
            &destination,
            DragEffect::Copy,
        )
        .expect_err("落点落在来源目录内必须整单拒绝");
        assert_eq!(
            error.message_key,
            "ipc.error.operationDestinationInsideSource"
        );
    }

    #[test]
    fn resolves_copy_and_move_plans_with_destinations() {
        let dir = temp_dir("plan");
        let source = dir.path().join("报告.txt");
        fs::write(&source, b"x").expect("夹具文件必须可写");
        let nested = dir.path().join("包");
        fs::create_dir(&nested).expect("夹具目录必须可建");
        let destination = dir.path().join("dest");
        fs::create_dir(&destination).expect("目的目录必须可建");

        let plan = resolve_paste(&[source, nested], &destination, DragEffect::Move)
            .expect("解析必须成功")
            .expect("正常粘贴必须有计划");
        assert_eq!(plan.kind, OperationKind::Move);
        assert_eq!(plan.entries.len(), 2);
        assert_eq!(plan.entries[0].name, "报告.txt");
        assert_eq!(plan.entries[0].id, "clipboard:0");
        assert_eq!(plan.entries[0].kind, crate::contract::EntryKind::File);
        assert_eq!(plan.entries[1].kind, crate::contract::EntryKind::Directory);
        assert_eq!(plan.entries[0].destination, destination.join("报告.txt"));

        let plan = resolve_paste(
            &[dir.path().join("报告.txt")],
            &destination,
            DragEffect::Copy,
        )
        .expect("解析必须成功")
        .expect("正常粘贴必须有计划");
        assert_eq!(plan.kind, OperationKind::Copy);
    }
}
