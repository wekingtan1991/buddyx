//! 覆盖暂存区集成测试：真实临时目录 + 真实 IO（coding-standards §3.5）。
//!
//! 覆盖票 #12 的验收项：
//! - 覆盖 → 撤销还原，新文件保留、旧文件回来；
//! - 目标被新文件占用时旧文件改名 `(冲突恢复)`；
//! - 暂存区 100 项 / 512 MiB 双上限、FIFO 淘汰；
//! - 撤销步挤出栈时同步丢弃对应备份；
//! - 新文件被外部改动后撤销仍不覆盖它（安全降级）。

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use buddyx_lib::contract::{
    ConflictPolicy, ConflictResolution, EntryKind, FailureKind, OperationKind, TransactionState,
    UndoKind,
};
use buddyx_lib::fs::operations::{self, ResolvedEntry};
use buddyx_lib::fs::staging::StagingArea;
use buddyx_lib::undo::{self, OverwrittenItem, UndoAction, UndoService, UndoStep};

fn temp_dir() -> tempfile::TempDir {
    tempfile::Builder::new()
        .prefix("buddyx-staging-")
        .tempdir()
        .expect("创建临时目录")
}

fn entry(name: &str, source: &Path, destination: &Path) -> ResolvedEntry {
    ResolvedEntry {
        id: format!("id-{name}"),
        name: name.to_owned(),
        kind: EntryKind::File,
        source: source.join(name),
        destination: destination.join(name),
    }
}

fn overwrite_policy() -> ConflictPolicy {
    ConflictPolicy {
        default: ConflictResolution::Overwrite,
        overrides: std::collections::BTreeMap::new(),
    }
}

fn run_overwrite(
    operation_id: &str,
    entry: ResolvedEntry,
    staging: &StagingArea,
) -> operations::ExecutionOutcome {
    operations::execute(
        operation_id,
        OperationKind::Copy,
        std::slice::from_ref(&entry),
        &AtomicBool::new(false),
        staging,
        &overwrite_policy(),
        |_| {},
    )
}

#[test]
fn overwrite_then_undo_restores_the_old_file_while_keeping_the_new_one() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("报告.txt"), b"new content").expect("源文件");
    std::fs::write(destination.join("报告.txt"), b"old content").expect("旧文件");

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = run_overwrite("op-1", entry("报告.txt", &source, &destination), &staging);

    assert_eq!(outcome.progress.state, TransactionState::Completed);
    assert_eq!(
        std::fs::read(destination.join("报告.txt")).unwrap(),
        b"new content"
    );
    assert_eq!(staging.usage().items, 1);

    let backup = &outcome.completed_entries[0]
        .staged
        .as_ref()
        .expect("暂存备份");
    let step = UndoStep::restore_overwritten(vec![OverwrittenItem {
        staging_key: backup.key.clone(),
        path: backup.original_path.clone(),
        name: backup.name.clone(),
        kind: backup.kind,
    }]);
    let report = undo::apply(step, &staging);

    assert_eq!(report.completed, 1);
    assert_eq!(report.skipped, 0);
    // 新文件仍在原位（用户后来改过的内容不能丢），旧文件改名回来。
    assert_eq!(
        std::fs::read(destination.join("报告.txt")).unwrap(),
        b"new content"
    );
    assert_eq!(
        std::fs::read(destination.join("报告 (冲突恢复).txt")).unwrap(),
        b"old content"
    );
    assert_eq!(report.renames.len(), 1);
    assert_eq!(staging.usage().items, 0, "撤销后备份必须被消费掉");
}

#[test]
fn overwrite_undo_restores_in_place_when_the_new_file_was_removed() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("a.txt"), b"new").expect("源文件");
    std::fs::write(destination.join("a.txt"), b"old").expect("旧文件");

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = run_overwrite("op-2", entry("a.txt", &source, &destination), &staging);
    let backup = outcome.completed_entries[0]
        .staged
        .as_ref()
        .expect("暂存备份")
        .clone();

    // 用户手动删掉了新文件：撤销时旧文件直接回原位，不需要改名。
    std::fs::remove_file(destination.join("a.txt")).expect("删除新文件");
    let report = undo::apply(
        UndoStep::restore_overwritten(vec![OverwrittenItem {
            staging_key: backup.key,
            path: backup.original_path,
            name: backup.name,
            kind: backup.kind,
        }]),
        &staging,
    );

    assert_eq!(report.completed, 1);
    assert!(report.renames.is_empty());
    assert_eq!(std::fs::read(destination.join("a.txt")).unwrap(), b"old");
}

#[test]
fn staging_evicts_the_oldest_item_when_the_item_limit_is_exceeded() {
    let dir = temp_dir();
    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let file = dir.path().join("victim.txt");

    // 造 101 个备份：第 1 个必须被 FIFO 淘汰。
    for index in 0..101 {
        std::fs::write(&file, format!("v{index}")).expect("夹具");
        staging
            .stage(
                &format!("op#{}", index),
                &file,
                "victim.txt",
                EntryKind::File,
            )
            .expect("暂存成功");
    }

    let usage = staging.usage();
    assert_eq!(usage.items, 100, "条目数上限 100");
    assert_eq!(
        staging
            .restore("op#0", &dir.path().join("evicted.txt"))
            .expect_err("最旧备份必须已被淘汰")
            .message_key,
        "ipc.error.operation.notInStaging"
    );
    assert!(
        staging
            .restore("op#100", &dir.path().join("newest.txt"))
            .is_ok(),
        "最新备份必须仍在"
    );
}

#[test]
fn staging_evicts_by_total_bytes_when_the_byte_limit_is_exceeded() {
    let dir = temp_dir();
    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let file = dir.path().join("big.bin");

    // 稀疏文件：set_len 立刻分配逻辑大小，不实际写满磁盘。
    // 2 × 300 MiB > 512 MiB 上限，第二个进来时第一个必须被淘汰。
    for index in 0..2 {
        let handle = std::fs::File::create(&file).expect("创建稀疏文件");
        handle.set_len(300 * 1024 * 1024).expect("设置逻辑大小");
        drop(handle);
        staging
            .stage(&format!("big#{}", index), &file, "big.bin", EntryKind::File)
            .expect("暂存成功");
    }

    let usage = staging.usage();
    assert!(usage.bytes <= usage.max_bytes, "总字节不得超上限");
    assert!(
        staging
            .restore("big#0", &dir.path().join("old.bin"))
            .is_err()
    );
    assert!(
        staging
            .restore("big#1", &dir.path().join("new.bin"))
            .is_ok()
    );
}

#[test]
fn undo_stack_overflow_discards_the_backup_of_the_evicted_step() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    let staging = Arc::new(StagingArea::with_root(dir.path().join("staging")).expect("暂存区"));

    let evict_staging = Arc::clone(&staging);
    let undo = UndoService::with_capacity(2).with_evict_hook(Arc::new(move |step| {
        if let UndoAction::RestoreOverwritten(items) = &step.action {
            for item in items {
                evict_staging.discard(&item.staging_key);
            }
        }
    }));

    for index in 0..3 {
        let name = format!("f{index}.txt");
        std::fs::write(source.join(&name), b"new").expect("源文件");
        std::fs::write(destination.join(&name), b"old").expect("旧文件");
        let outcome = run_overwrite(
            &format!("op-{index}"),
            entry(&name, &source, &destination),
            &staging,
        );
        let backup = outcome.completed_entries[0]
            .staged
            .as_ref()
            .expect("暂存备份");
        undo.push(
            "main",
            UndoStep::restore_overwritten(vec![OverwrittenItem {
                staging_key: backup.key.clone(),
                path: backup.original_path.clone(),
                name: backup.name.clone(),
                kind: backup.kind,
            }]),
        );
    }

    assert_eq!(undo.state("main").depth, 2);
    assert_eq!(staging.usage().items, 2, "被挤出步骤的备份必须同步丢弃");
    assert!(
        staging
            .restore("op-0#0", &dir.path().join("gone.txt"))
            .is_err()
    );
}

#[test]
fn undo_of_overwritten_file_reports_not_in_staging_after_session_clear() {
    let dir = temp_dir();
    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let file = dir.path().join("x.txt");
    std::fs::write(&file, b"old").expect("夹具");
    staging
        .stage("op#0", &file, "x.txt", EntryKind::File)
        .expect("暂存成功");

    // 模拟会话重启：整个暂存区被清空，撤销栈却还留有步骤。
    staging.clear_session().expect("清空会话");
    let report = undo::apply(
        UndoStep::restore_overwritten(vec![OverwrittenItem {
            staging_key: "op#0".to_owned(),
            path: file.clone(),
            name: "x.txt".to_owned(),
            kind: EntryKind::File,
        }]),
        &staging,
    );

    assert_eq!(report.completed, 0);
    assert_eq!(report.skipped, 1);
    assert_eq!(report.failures[0].kind, FailureKind::NotInStaging);
    assert_eq!(
        report.failures[0].message_key,
        "ipc.error.operation.notInStaging"
    );
}

#[test]
fn staged_undo_step_is_labelled_overwrite() {
    let dir = temp_dir();
    let file = dir.path().join("x.txt");
    std::fs::write(&file, b"old").expect("夹具");
    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    staging
        .stage("op#0", &file, "x.txt", EntryKind::File)
        .expect("暂存成功");
    let step = UndoStep::restore_overwritten(vec![OverwrittenItem {
        staging_key: "op#0".to_owned(),
        path: file,
        name: "x.txt".to_owned(),
        kind: EntryKind::File,
    }]);
    assert_eq!(step.kind, UndoKind::Overwrite);
}
