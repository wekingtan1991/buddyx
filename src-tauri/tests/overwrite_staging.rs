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
use buddyx_lib::fs::operations::{self, OverwriteBackup, ResolvedEntry};
use buddyx_lib::fs::staging::{StagingArea, current_session_id, session_root_in};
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
        OverwriteBackup::staged(staging),
        &overwrite_policy(),
        false,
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

/// 票 #55：网络盘 / UNC 上的覆盖不搬旧文件进暂存区（跨卷备份等于整份下载再
/// 上传），旧文件直接消失，撤销标记为降级——与删除的强确认语义一致。
#[test]
fn overwriting_without_backup_replaces_the_file_and_degrades_undo() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("a.txt"), b"new").expect("源文件");
    std::fs::write(destination.join("a.txt"), b"old").expect("旧文件");

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = operations::execute(
        "op-no-backup",
        OperationKind::Copy,
        &[entry("a.txt", &source, &destination)],
        &AtomicBool::new(false),
        OverwriteBackup::direct(&staging),
        &overwrite_policy(),
        false,
        |_| {},
    );

    assert_eq!(outcome.progress.completed, 1);
    assert_eq!(
        std::fs::read(destination.join("a.txt")).unwrap(),
        b"new",
        "新文件必须落到目标位置"
    );
    assert!(
        outcome.undo_degraded,
        "旧文件没进暂存区，这一步必须标记为不可撤销"
    );
    assert!(outcome.progress.undo_degraded);
    assert!(outcome.completed_entries[0].staged.is_none());
    assert_eq!(staging.usage().items, 0, "网络目的地不该产生暂存备份");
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

// 条目数上限的 FIFO 淘汰由 `staging.rs::evicting_a_backup_notifies_the_registered_hook`
// 覆盖（同样 101 条，并额外断言淘汰 hook 被通知）；集成层不再重复造 101 个备份，
// 字节上限这一维度仍留在这里（单测只覆盖「单条超限拒绝」）——票 #282。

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

    // 模拟新进程：换到新的会话根，旧会话账本读不到，备份自然撤不回来。
    let base = dir.path();
    let next = StagingArea::with_root(base.join(current_session_id())).expect("新会话暂存区");
    next.clear_session().expect("清理残留会话");
    let report = undo::apply(
        UndoStep::restore_overwritten(vec![OverwrittenItem {
            staging_key: "op#0".to_owned(),
            path: file.clone(),
            name: "x.txt".to_owned(),
            kind: EntryKind::File,
        }]),
        &next,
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

#[test]
fn overwriting_more_items_than_the_limit_degrades_the_whole_step() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");

    let mut entries = Vec::new();
    for index in 0..150 {
        let name = format!("f{index:03}.txt");
        std::fs::write(source.join(&name), b"new").expect("源文件");
        std::fs::write(destination.join(&name), b"old").expect("旧文件");
        entries.push(entry(&name, &source, &destination));
    }

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = operations::execute(
        "op-many",
        OperationKind::Copy,
        &entries,
        &AtomicBool::new(false),
        OverwriteBackup::staged(&staging),
        &overwrite_policy(),
        false,
        |_| {},
    );

    assert_eq!(outcome.progress.state, TransactionState::Completed);
    assert_eq!(outcome.progress.completed, 150);
    assert!(outcome.undo_degraded, "超过暂存上限必须整步降级");
    assert!(outcome.progress.undo_degraded);
    assert_eq!(staging.usage().items, 0, "已暂存备份必须整步丢弃");
    assert!(
        outcome
            .completed_entries
            .iter()
            .all(|completed| completed.staged.is_none()),
        "降级后不得留下可登记的部分备份"
    );
    // 覆盖照常发生，用户只是失去了撤销能力。
    assert_eq!(std::fs::read(destination.join("f000.txt")).unwrap(), b"new");
    assert_eq!(std::fs::read(destination.join("f149.txt")).unwrap(), b"new");
}

#[test]
fn overwriting_a_file_larger_than_the_staging_byte_limit_degrades_without_staging() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("big.bin"), b"new").expect("源文件");
    let old = std::fs::File::create(destination.join("big.bin")).expect("旧文件");
    old.set_len(600 * 1024 * 1024).expect("稀疏旧文件");
    drop(old);

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = run_overwrite("op-huge", entry("big.bin", &source, &destination), &staging);

    assert_eq!(outcome.progress.state, TransactionState::Completed);
    assert!(outcome.undo_degraded, "单项超字节上限必须降级");
    assert_eq!(staging.usage().items, 0, "超限文件不得进入暂存区");
    // 旧文件是在新文件写入时被替换的，不是先被暂存区删掉。
    assert_eq!(std::fs::read(destination.join("big.bin")).unwrap(), b"new");
}

#[test]
fn cancelling_after_staging_restores_the_old_file() {
    use std::sync::atomic::Ordering;

    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("a.txt"), b"new").expect("源文件");
    std::fs::write(destination.join("a.txt"), b"old").expect("旧文件");

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let cancel = AtomicBool::new(false);
    let outcome = operations::execute(
        "op-cancel",
        OperationKind::Copy,
        &[entry("a.txt", &source, &destination)],
        &cancel,
        OverwriteBackup::staged(&staging),
        &overwrite_policy(),
        false,
        |snapshot| {
            // 条目开始上报时置取消：旧文件已暂存、新文件还没开始写。
            if !snapshot.current_name.is_empty() {
                cancel.store(true, Ordering::Relaxed);
            }
        },
    );

    assert_eq!(outcome.progress.state, TransactionState::Cancelled);
    assert_eq!(
        std::fs::read(destination.join("a.txt")).unwrap(),
        b"old",
        "取消后目标必须是完整的旧文件"
    );
    assert_eq!(staging.usage().items, 0, "暂存区不得留下孤儿");
    assert!(outcome.completed_entries.is_empty());
    assert_eq!(outcome.progress.failed, 0, "取消不计为失败");
}

#[test]
fn overwrite_write_failure_restores_the_old_file() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    // 源文件缺席：暂存旧文件后，写入阶段必然失败。
    std::fs::write(destination.join("a.txt"), b"old").expect("旧文件");

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = run_overwrite("op-fail", entry("a.txt", &source, &destination), &staging);

    assert_eq!(outcome.progress.state, TransactionState::Failed);
    assert_eq!(outcome.progress.failed, 1);
    assert_eq!(
        std::fs::read(destination.join("a.txt")).unwrap(),
        b"old",
        "写失败后旧文件必须回到原位"
    );
    assert_eq!(staging.usage().items, 0, "还原后暂存区必须清空");
}

#[test]
fn unavailable_staging_overwrites_but_degrades_undo() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("a.txt"), b"new").expect("源文件");
    std::fs::write(destination.join("a.txt"), b"old").expect("旧文件");

    let staging = StagingArea::disabled();
    let outcome = run_overwrite(
        "op-disabled",
        entry("a.txt", &source, &destination),
        &staging,
    );

    assert_eq!(outcome.progress.state, TransactionState::Completed);
    assert!(outcome.undo_degraded, "无暂存区时必须明示不可撤销");
    assert_eq!(std::fs::read(destination.join("a.txt")).unwrap(), b"new");
    assert_eq!(staging.usage().items, 0);
}

#[test]
fn staging_eviction_degrades_the_undo_step_that_referenced_the_backup() {
    let dir = temp_dir();
    let staging = Arc::new(StagingArea::with_root(dir.path().join("staging")).expect("暂存区"));
    let undo = Arc::new(UndoService::new());

    // 与 AppState 相同的接线：备份被淘汰 → 摘除/降级撤销步引用。
    let weak_undo = Arc::downgrade(&undo);
    staging.set_evict_hook(Arc::new(move |keys| {
        if let Some(undo) = weak_undo.upgrade() {
            undo.evict_staging_keys(keys);
        }
    }));

    let file = dir.path().join("victim.txt");
    std::fs::write(&file, b"old").expect("夹具");
    staging
        .stage("op#0", &file, "victim.txt", EntryKind::File)
        .expect("暂存成功");
    undo.push(
        "main",
        UndoStep::restore_overwritten(vec![OverwrittenItem {
            staging_key: "op#0".to_owned(),
            path: file.clone(),
            name: "victim.txt".to_owned(),
            kind: EntryKind::File,
        }]),
    );
    assert!(undo.state("main").can_undo);

    // 塞满暂存区，把 op#0 挤出去。
    for index in 0..100 {
        std::fs::write(&file, format!("v{index}")).expect("夹具");
        staging
            .stage(
                &format!("op#1-{index}"),
                &file,
                "victim.txt",
                EntryKind::File,
            )
            .expect("暂存成功");
    }

    assert!(!undo.state("main").can_undo, "备份被淘汰后不得再显示可撤销");
    assert!(
        staging
            .restore("op#0", &dir.path().join("gone.txt"))
            .is_err(),
        "备份确实已被淘汰"
    );
}

#[cfg(windows)]
const CHILD_MODE_ENV: &str = "BUDDYX_STAGING_TEST_CHILD_MODE";
#[cfg(windows)]
const CHILD_A_ID_ENV: &str = "BUDDYX_STAGING_TEST_A_ID";
#[cfg(windows)]
const CHILD_A_PAYLOAD_ENV: &str = "BUDDYX_STAGING_TEST_A_PAYLOAD";

/// 由父测试用 `current_exe()` 真实拉起的第二个进程；只在这个模式下做事。
#[cfg(windows)]
#[test]
fn staging_two_process_child() {
    let Ok(mode) = std::env::var(CHILD_MODE_ENV) else {
        return;
    };
    if mode != "clear" {
        return;
    }

    // 子进程走生产的 default_root()（LOCALAPPDATA 被父进程指向夹具目录）。
    let staging = StagingArea::with_root(StagingArea::default_root()).expect("子进程暂存区");
    staging.clear_session().expect("子进程启动清理");

    let a_id = std::env::var(CHILD_A_ID_ENV).expect("进程 A 的会话 id");
    let a_payload = std::env::var(CHILD_A_PAYLOAD_ENV).expect("进程 A 的备份路径");
    assert_ne!(a_id, current_session_id(), "两个实例必须有不同会话 id");
    assert!(
        Path::new(&a_payload).exists(),
        "进程 B 启动不得清掉进程 A 的备份"
    );
}

/// 票 #133 验收①：进程 A 覆盖 → 进程 B 真实启动 → 进程 A 撤销成功还原。
#[cfg(windows)]
#[test]
fn a_second_process_starting_does_not_destroy_the_first_process_backup() {
    let dir = temp_dir();
    let local = dir.path().join("localappdata");
    let base = local.join("buddyx").join("staging");
    std::fs::create_dir_all(&base).expect("暂存基目录");
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("报告.txt"), b"new content").expect("源文件");
    std::fs::write(destination.join("报告.txt"), b"old content").expect("旧文件");

    // A 的会话根与生产 default_root() 完全同构，基目录指向夹具。
    let staging_a = StagingArea::with_root(session_root_in(&base)).expect("进程 A");
    let outcome = run_overwrite(
        "op-dual",
        entry("报告.txt", &source, &destination),
        &staging_a,
    );
    assert_eq!(outcome.progress.state, TransactionState::Completed);
    let backup = outcome.completed_entries[0]
        .staged
        .as_ref()
        .expect("暂存备份")
        .clone();

    let child = std::process::Command::new(std::env::current_exe().expect("测试可执行文件"))
        .arg("--exact")
        .arg("staging_two_process_child")
        .arg("--nocapture")
        .env(CHILD_MODE_ENV, "clear")
        .env("LOCALAPPDATA", &local)
        .env(CHILD_A_ID_ENV, current_session_id())
        .env(CHILD_A_PAYLOAD_ENV, backup.data_dir.join("payload"))
        .output()
        .expect("拉起真实第二进程");
    assert!(
        child.status.success(),
        "第二进程失败: {}",
        String::from_utf8_lossy(&child.stderr)
    );

    let report = undo::apply(
        UndoStep::restore_overwritten(vec![OverwrittenItem {
            staging_key: backup.key,
            path: backup.original_path,
            name: backup.name,
            kind: backup.kind,
        }]),
        &staging_a,
    );
    assert_eq!(report.completed, 1, "B 启动后 A 仍必须能撤销");
    assert_eq!(report.skipped, 0);
    assert_eq!(
        std::fs::read(destination.join("报告.txt")).unwrap(),
        b"new content"
    );
    assert_eq!(
        std::fs::read(destination.join("报告 (冲突恢复).txt")).unwrap(),
        b"old content"
    );
}

/// 票 #139 断言助手：目标目录里不得残留任何 `.buddyx-tmp` 覆盖临时文件。
fn assert_no_tmp_residue(destination: &Path) {
    for item in std::fs::read_dir(destination).expect("列出目标目录") {
        let name = item.expect("目录项").file_name();
        assert!(
            !name.to_string_lossy().ends_with(".buddyx-tmp"),
            "覆盖临时文件必须被清理，发现残留：{name:?}"
        );
    }
}

/// 票 #139：降级覆盖在写入临时文件阶段失败（源被独占锁定），旧文件必须完好、
/// 无 tmp 残留——「先写 tmp 再原子替换」的前半段失败不碰目标。
#[cfg(windows)]
#[test]
fn degraded_overwrite_failure_at_tmp_write_keeps_the_old_file() {
    use std::os::windows::fs::OpenOptionsExt;

    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("报告.txt"), b"new").expect("源文件");
    std::fs::write(destination.join("报告.txt"), b"old").expect("旧文件");

    // 独占句柄：读源文件失败，tmp 都写不出来。
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(source.join("报告.txt"))
        .expect("独占打开源文件");

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = operations::execute(
        "op-tmp-fail",
        OperationKind::Copy,
        &[entry("报告.txt", &source, &destination)],
        &AtomicBool::new(false),
        OverwriteBackup::direct(&staging),
        &overwrite_policy(),
        false,
        |_| {},
    );
    drop(lock);

    assert_eq!(outcome.progress.completed, 0);
    assert_eq!(outcome.progress.failed, 1);
    assert_eq!(outcome.progress.failures[0].kind, FailureKind::FileLocked);
    assert_eq!(
        std::fs::read(destination.join("报告.txt")).expect("旧文件必须完好"),
        b"old"
    );
    assert_no_tmp_residue(&destination);
}

/// 票 #139：降级覆盖在原子替换阶段失败（目标被独占锁定），tmp 被清掉、
/// 旧文件完好——新代码路径专属的清理责任。
#[cfg(windows)]
#[test]
fn degraded_overwrite_failure_at_replace_keeps_the_old_file() {
    use std::os::windows::fs::OpenOptionsExt;

    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("报告.txt"), b"new").expect("源文件");
    std::fs::write(destination.join("报告.txt"), b"old").expect("旧文件");

    // 目标被锁：tmp 能写出来，rename 替换必失败。
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(destination.join("报告.txt"))
        .expect("独占打开目标文件");

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = operations::execute(
        "op-replace-fail",
        OperationKind::Copy,
        &[entry("报告.txt", &source, &destination)],
        &AtomicBool::new(false),
        OverwriteBackup::direct(&staging),
        &overwrite_policy(),
        false,
        |_| {},
    );
    drop(lock);

    assert_eq!(outcome.progress.completed, 0);
    assert_eq!(outcome.progress.failed, 1);
    assert_eq!(
        std::fs::read(destination.join("报告.txt")).expect("旧文件必须完好"),
        b"old"
    );
    assert_no_tmp_residue(&destination);
}

/// 票 #139：降级覆盖成功路径——新内容落地、无 tmp 残留、撤销照旧降级。
#[test]
fn degraded_overwrite_replaces_content_and_leaves_no_tmp() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("报告.txt"), b"new").expect("源文件");
    std::fs::write(destination.join("报告.txt"), b"old").expect("旧文件");

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = operations::execute(
        "op-degraded-ok",
        OperationKind::Copy,
        &[entry("报告.txt", &source, &destination)],
        &AtomicBool::new(false),
        OverwriteBackup::direct(&staging),
        &overwrite_policy(),
        false,
        |_| {},
    );

    assert_eq!(outcome.progress.completed, 1);
    assert_eq!(outcome.progress.failed, 0);
    assert_eq!(
        std::fs::read(destination.join("报告.txt")).expect("新内容落地"),
        b"new"
    );
    assert_no_tmp_residue(&destination);
    assert!(outcome.undo_degraded, "降级覆盖仍然不可撤销");
}

/// 票 #139：移动覆盖文件 → 文件改走单步 rename 原子替换。源被独占锁定时
/// rename 失败，旧目标必须完好（旧实现先删目标，会把它毁掉）。
#[cfg(windows)]
#[test]
fn degraded_move_overwrite_failure_keeps_the_old_file() {
    use std::os::windows::fs::OpenOptionsExt;

    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("报告.txt"), b"new").expect("源文件");
    std::fs::write(destination.join("报告.txt"), b"old").expect("旧文件");

    let lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(source.join("报告.txt"))
        .expect("独占打开源文件");

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = operations::execute(
        "op-move-overwrite-fail",
        OperationKind::Move,
        &[entry("报告.txt", &source, &destination)],
        &AtomicBool::new(false),
        OverwriteBackup::direct(&staging),
        &overwrite_policy(),
        false,
        |_| {},
    );
    drop(lock);

    assert_eq!(outcome.progress.completed, 0);
    assert_eq!(outcome.progress.failed, 1);
    assert_eq!(
        std::fs::read(destination.join("报告.txt")).expect("旧文件必须完好"),
        b"old"
    );
    assert!(source.join("报告.txt").exists(), "失败的移动不碰源");
}

/// 票 #139：移动覆盖文件 → 文件的成功路径——单步替换，源消失、新内容落地。
#[test]
fn degraded_move_overwrite_replaces_the_file_in_one_step() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("报告.txt"), b"new").expect("源文件");
    std::fs::write(destination.join("报告.txt"), b"old").expect("旧文件");

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = operations::execute(
        "op-move-overwrite-ok",
        OperationKind::Move,
        &[entry("报告.txt", &source, &destination)],
        &AtomicBool::new(false),
        OverwriteBackup::direct(&staging),
        &overwrite_policy(),
        false,
        |_| {},
    );

    assert_eq!(outcome.progress.completed, 1);
    assert_eq!(
        std::fs::read(destination.join("报告.txt")).expect("新内容落地"),
        b"new"
    );
    assert!(!source.join("报告.txt").exists(), "源已移走");
    assert_no_tmp_residue(&destination);
}

/// 票 #139：目录覆盖无法原地替换，保持先删后复制（删之前无备份本就是
/// 「强确认不可恢复」语义）；删除失败则条目失败，旧目录保持不动。
#[test]
fn degraded_overwrite_of_a_directory_still_replaces_it() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    let source_nested = source.join("大目录");
    let destination_nested = destination.join("大目录");
    std::fs::create_dir_all(&source_nested).expect("源目录");
    std::fs::create_dir_all(&destination_nested).expect("目标目录");
    std::fs::write(source_nested.join("新.txt"), b"new").expect("新子文件");
    std::fs::write(destination_nested.join("旧.txt"), b"old").expect("旧子文件");

    let dir_entry = ResolvedEntry {
        id: "id-大目录".to_owned(),
        name: "大目录".to_owned(),
        kind: EntryKind::Directory,
        source: source_nested.clone(),
        destination: destination_nested.clone(),
    };
    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = operations::execute(
        "op-dir-overwrite",
        OperationKind::Copy,
        &[dir_entry],
        &AtomicBool::new(false),
        OverwriteBackup::direct(&staging),
        &overwrite_policy(),
        false,
        |_| {},
    );

    assert_eq!(outcome.progress.completed, 1);
    assert_eq!(
        std::fs::read(destination_nested.join("新.txt")).expect("新内容落地"),
        b"new"
    );
    assert!(
        !destination_nested.join("旧.txt").exists(),
        "旧目录按先删后复制被整体替换"
    );
}

// 票 #337：junction 环防线——含自指 junction 的目录在覆盖流程里计量、暂存、
// 还原全程不炸栈、不复制副本。

/// 真实 NTFS junction：`cmd /C mklink /J <link> <target>`。
#[cfg(windows)]
fn create_junction(link: &Path, target: &Path) {
    assert!(target.is_dir(), "junction 目标必须已存在");
    // 参数逐个传：cmd /C 对「整条命令塞进一个 argv」的再转义会把引号带进路径。
    let output = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .output()
        .expect("mklink /J 必须可用");
    assert!(
        output.status.success(),
        "mklink /J 失败: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// 覆盖同名目录用的 ResolvedEntry（kind=Directory）。
#[cfg(windows)]
fn dir_entry(name: &str, source: &Path, destination: &Path) -> ResolvedEntry {
    ResolvedEntry {
        id: format!("id-{name}"),
        name: name.to_owned(),
        kind: EntryKind::Directory,
        source: source.join(name),
        destination: destination.join(name),
    }
}

#[cfg(windows)]
#[test]
fn overwriting_a_directory_with_a_self_junction_stages_once_and_completes() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    let old_dir = destination.join("数据");
    std::fs::create_dir_all(source.join("数据")).expect("源目录");
    std::fs::create_dir_all(&old_dir).expect("目标旧目录");
    std::fs::write(source.join("数据").join("新.txt"), b"new").expect("新内容");
    std::fs::write(old_dir.join("旧.txt"), b"old").expect("旧内容");
    // 自指 junction：loop 指回「数据」自己。
    create_junction(&old_dir.join("loop"), &old_dir);

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = run_overwrite(
        "op-junction-self",
        dir_entry("数据", &source, &destination),
        &staging,
    );

    assert_eq!(outcome.progress.state, TransactionState::Completed);
    assert_eq!(outcome.progress.completed, 1);
    assert_eq!(
        staging.usage().items,
        1,
        "旧目录（含自指 junction）整体暂存一次，计量不得在环里打转"
    );
    assert_eq!(
        std::fs::read(old_dir.join("新.txt")).expect("新内容落地"),
        b"new"
    );
    assert!(
        !old_dir.join("旧.txt").exists(),
        "旧目录按先删后复制被整体替换"
    );
}

#[cfg(windows)]
#[test]
fn overwriting_a_directory_with_an_ancestor_junction_stages_once_and_completes() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    let old_dir = destination.join("数据");
    std::fs::create_dir_all(source.join("数据").join("子")).expect("源目录");
    std::fs::create_dir_all(old_dir.join("子")).expect("目标旧目录");
    std::fs::write(source.join("数据").join("子").join("新.txt"), b"new").expect("新内容");
    std::fs::write(old_dir.join("子").join("旧.txt"), b"old").expect("旧内容");
    // 子目录里的 junction 指回祖先「数据」：计量与复制都只对它进一次。
    create_junction(&old_dir.join("子").join("loop"), &old_dir);

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = run_overwrite(
        "op-junction-ancestor",
        dir_entry("数据", &source, &destination),
        &staging,
    );

    assert_eq!(outcome.progress.state, TransactionState::Completed);
    assert_eq!(staging.usage().items, 1);
    assert_eq!(
        std::fs::read(old_dir.join("子").join("新.txt")).expect("新内容落地"),
        b"new"
    );
}

#[cfg(windows)]
#[test]
fn undoing_a_directory_overwrite_brings_the_junction_back() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    let old_dir = destination.join("数据");
    std::fs::create_dir_all(source.join("数据")).expect("源目录");
    std::fs::create_dir_all(&old_dir).expect("目标旧目录");
    std::fs::write(source.join("数据").join("新.txt"), b"new").expect("新内容");
    std::fs::write(old_dir.join("旧.txt"), b"old").expect("旧内容");
    create_junction(&old_dir.join("loop"), &old_dir);

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
    let outcome = run_overwrite(
        "op-junction-undo",
        dir_entry("数据", &source, &destination),
        &staging,
    );
    assert_eq!(outcome.progress.state, TransactionState::Completed);
    let backup = outcome.completed_entries[0]
        .staged
        .as_ref()
        .expect("暂存备份")
        .clone();

    // 用户删掉新目录：撤销时旧目录直接回原位，不需要改名。
    std::fs::remove_dir_all(&old_dir).expect("删除新目录");
    let report = undo::apply(
        UndoStep::restore_overwritten(vec![OverwrittenItem {
            staging_key: backup.key.clone(),
            path: backup.original_path.clone(),
            name: backup.name.clone(),
            kind: backup.kind,
        }]),
        &staging,
    );

    assert_eq!(report.completed, 1);
    assert_eq!(staging.usage().items, 0, "撤销后备份必须被消费掉");
    assert_eq!(
        std::fs::read(old_dir.join("旧.txt")).expect("旧内容回来"),
        b"old"
    );
    // junction 链接本体随目录一起搬进暂存区再搬回来，还原后仍是 reparse point。
    assert!(
        buddyx_lib::fs::paths::is_symlink(&old_dir.join("loop")),
        "junction 链接本体必须随暂存与还原存活"
    );
}
