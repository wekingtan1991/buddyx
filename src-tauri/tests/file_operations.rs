//! 文件操作集成测试：真实临时目录 + 真实 IO（coding-standards §3.5）。
//!
//! 覆盖错误矩阵第一批：同名冲突、无权限、超长名、中文/emoji 夹具；
//! 以及 ADR-0003 的 Transaction 四场景之一：部分失败跳过并汇总。

use std::sync::atomic::AtomicBool;

use buddyx_lib::contract::{
    ConflictPolicy, DirTarget, EntryKind, FailureKind, FileOperationRequest, IpcErrorCode,
    MAX_PROGRESS_FAILURES, OperationEntry, OperationKind, OperationProgress, TransactionState,
};
use buddyx_lib::fs::{
    listing,
    operations::{self, OverwriteBackup, ResolvedEntry},
    roots,
    staging::StagingArea,
};
use tempfile::TempDir;

fn temp_dir() -> TempDir {
    tempfile::Builder::new()
        .prefix("buddyx-ops-")
        .tempdir()
        .expect("创建临时目录")
}

fn paths(dir: &TempDir) -> (std::path::PathBuf, std::path::PathBuf) {
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    (source, destination)
}

fn entry(
    name: &str,
    kind: EntryKind,
    source: &std::path::Path,
    destination: &std::path::Path,
) -> ResolvedEntry {
    ResolvedEntry {
        id: format!("handle-{name}"),
        name: name.to_owned(),
        kind,
        source: source.join(name),
        destination: destination.join(name),
    }
}

fn target_of(dir: &std::path::Path) -> DirTarget {
    roots::target_from_path(dir).expect("临时目录必须能解析为逻辑目标")
}

/// 票 #146：id 防伪 / 过期句柄用例的请求构造。
fn operation_request(
    kind: OperationKind,
    source: &DirTarget,
    destination: &DirTarget,
    entries: Vec<OperationEntry>,
) -> FileOperationRequest {
    FileOperationRequest {
        operation_id: "op-test-entries".to_owned(),
        kind,
        source: source.clone(),
        destination: destination.clone(),
        entries,
        range: None,
        conflict_policy: ConflictPolicy::default(),
        allow_permanent_overwrite: false,
    }
}

/// 既有用例不涉及覆盖：用临时暂存区 + 默认 skip 策略驱动执行器。
fn run(
    dir: &TempDir,
    operation_id: &str,
    kind: OperationKind,
    entries: &[ResolvedEntry],
    cancel: &AtomicBool,
) -> OperationProgress {
    let staging = StagingArea::with_root(dir.path().join("staging")).expect("测试暂存区");
    operations::execute(
        operation_id,
        kind,
        entries,
        cancel,
        OverwriteBackup::staged(&staging),
        &ConflictPolicy::default(),
        false,
        |_| {},
    )
    .progress
}

#[test]
fn chinese_emoji_and_oversized_names_copy_exactly() {
    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    let long_name = format!("{}.txt", "超长文件名".repeat(12));
    assert!(long_name.chars().count() > 60, "长名夹具要足够长");

    let names = ["中文 报告.txt", "📊 数据 😀.csv", long_name.as_str()];
    for name in names {
        std::fs::write(source.join(name), name.as_bytes()).expect("写入夹具");
    }

    let entries: Vec<_> = names
        .iter()
        .map(|name| entry(name, EntryKind::File, &source, &destination))
        .collect();
    let progress = run(
        &dir,
        "op-cjk",
        OperationKind::Copy,
        &entries,
        &AtomicBool::new(false),
    );

    assert_eq!(progress.state, TransactionState::Completed);
    assert_eq!(progress.total, 3);
    assert_eq!(progress.completed, 3);
    for name in names {
        assert_eq!(
            std::fs::read(destination.join(name)).expect("目标文件必须存在"),
            name.as_bytes()
        );
    }
}

#[cfg(windows)]
#[test]
fn path_beyond_legacy_max_path_is_handled_with_verbatim_prefix() {
    let dir = temp_dir();
    let (source, destination) = paths(&dir);

    // 单层文件名受 255 限制，靠嵌套目录累积到 >260 字符。
    let mut nested = source.clone();
    for index in 0..22 {
        let segment = format!("d{index}-{}", "长".repeat(6));
        nested.push(&segment);
        std::fs::create_dir_all(verbose(&nested)).expect("深层目录需要 verbatim 前缀");
    }
    let full = nested.join("目标.txt");
    let depth = full.to_string_lossy().chars().count();
    assert!(depth > 260, "夹具必须真的超过 MAX_PATH（实际 {depth}）");
    std::fs::write(verbose(&full), b"deep").expect("超长路径写入需要 verbatim 前缀");

    // 目标放在浅层，避免目标路径同样超长带来的干扰。
    let item = ResolvedEntry {
        id: "long-path-handle".to_owned(),
        name: "目标.txt".to_owned(),
        kind: EntryKind::File,
        source: full,
        destination: destination.join("目标.txt"),
    };
    let progress = run(
        &dir,
        "op-long-path",
        OperationKind::Copy,
        &[item],
        &AtomicBool::new(false),
    );

    assert_eq!(progress.state, TransactionState::Completed);
    assert_eq!(
        std::fs::read(destination.join("目标.txt")).unwrap(),
        b"deep"
    );
}

#[cfg(windows)]
fn verbose(path: &std::path::Path) -> std::path::PathBuf {
    let text = path.to_string_lossy();
    std::path::PathBuf::from(format!(r"\\?\{text}"))
}

#[test]
fn skipped_name_conflicts_do_not_overwrite_existing_data() {
    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    std::fs::write(source.join("same.txt"), b"new").expect("源文件");
    std::fs::write(destination.join("same.txt"), b"original").expect("已存在目标");

    let entries = vec![entry("same.txt", EntryKind::File, &source, &destination)];
    let progress = run(
        &dir,
        "op-conflict",
        OperationKind::Copy,
        &entries,
        &AtomicBool::new(false),
    );

    assert_eq!(progress.state, TransactionState::Failed);
    assert_eq!(progress.failures[0].kind, FailureKind::NameConflict);
    assert_eq!(
        std::fs::read(destination.join("same.txt")).expect("原文件仍在"),
        b"original"
    );
}

#[test]
fn batch_continues_after_a_failure_and_reports_partial_completion() {
    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    std::fs::write(source.join("a.txt"), b"a").expect("a");
    std::fs::write(source.join("b.txt"), b"b").expect("b");
    std::fs::write(source.join("c.txt"), b"c").expect("c");
    std::fs::write(destination.join("b.txt"), b"keep").expect("冲突夹具");

    let entries = ["a.txt", "b.txt", "c.txt"]
        .iter()
        .map(|name| entry(name, EntryKind::File, &source, &destination))
        .collect::<Vec<_>>();
    let progress = run(
        &dir,
        "op-partial",
        OperationKind::Copy,
        &entries,
        &AtomicBool::new(false),
    );

    assert_eq!(progress.state, TransactionState::PartiallyCompleted);
    assert_eq!(progress.completed, 2);
    assert_eq!(progress.failed, 1);
    assert_eq!(progress.failures.len(), 1);
    assert_eq!(progress.failures[0].name, "b.txt");
    assert!(destination.join("a.txt").exists());
    assert!(destination.join("c.txt").exists());
}

#[test]
fn moving_a_directory_preserves_nested_files() {
    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    let nested = source.join("项目 😀");
    std::fs::create_dir_all(&nested).expect("嵌套目录");
    std::fs::write(nested.join("深层.txt"), b"deep").expect("深层文件");

    let entries = vec![entry(
        "项目 😀",
        EntryKind::Directory,
        &source,
        &destination,
    )];
    let progress = run(
        &dir,
        "op-move-dir",
        OperationKind::Move,
        &entries,
        &AtomicBool::new(false),
    );

    assert_eq!(progress.state, TransactionState::Completed);
    assert!(!source.join("项目 😀").exists());
    assert_eq!(
        std::fs::read(destination.join("项目 😀").join("深层.txt")).expect("移动后文件仍在"),
        b"deep"
    );
}

#[test]
fn cancelling_mid_directory_removes_the_partial_destination() {
    use std::sync::atomic::Ordering;

    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    let nested = source.join("大目录");
    std::fs::create_dir_all(&nested).expect("嵌套目录");
    for index in 0..8 {
        std::fs::write(nested.join(format!("file-{index}.txt")), b"x").expect("子文件");
    }

    let cancel = AtomicBool::new(false);
    let mut item = entry("大目录", EntryKind::Directory, &source, &destination);
    item.id = "big-dir".to_owned();
    // 递归处理到一半就取消：目录内部必须检查取消标志。
    let staging = StagingArea::with_root(dir.path().join("staging")).expect("测试暂存区");
    let progress = operations::execute(
        "op-cancel-mid",
        OperationKind::Copy,
        &[item],
        &cancel,
        OverwriteBackup::staged(&staging),
        &ConflictPolicy::default(),
        false,
        |snapshot| {
            if snapshot.current_name.starts_with("file-") {
                cancel.store(true, Ordering::Relaxed);
            }
        },
    )
    .progress;

    assert_eq!(progress.state, TransactionState::Cancelled);
    // 票 #39 P2-2：取消中途的目录复制不留半成品，否则重试永远撞 NameConflict。
    assert!(
        !destination.join("大目录").exists(),
        "取消后不得留下半成品目标目录"
    );
}

#[test]
fn failures_never_expose_paths_or_system_error_text() {
    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    std::fs::write(source.join("conflict.txt"), b"new").expect("源文件");
    std::fs::write(destination.join("conflict.txt"), b"old").expect("冲突文件");

    let entries = vec![entry(
        "conflict.txt",
        EntryKind::File,
        &source,
        &destination,
    )];
    let progress = run(
        &dir,
        "op-sanitize",
        OperationKind::Copy,
        &entries,
        &AtomicBool::new(false),
    );

    let serialized = serde_json::to_string(&progress).expect("进度必须可序列化");
    let source_text = source.to_string_lossy();
    let destination_text = destination.to_string_lossy();
    assert!(
        !serialized.contains(source_text.as_ref()),
        "不得回传源目录路径"
    );
    assert!(
        !serialized.contains(destination_text.as_ref()),
        "不得回传目标目录路径"
    );
    assert!(!serialized.contains(dir.path().to_string_lossy().as_ref()));
    for failure in &progress.failures {
        assert!(failure.message_key.starts_with("ipc.error."));
        assert!(!failure.message_key.contains('\\'));
    }
}

/// 无权限目录（Windows 上用只读属性模拟；真正 ACL 在 CI 需管理员权限）。
/// 目录只读时在其中创建文件会失败，执行器应跳过并汇总而不是 panic。
#[cfg(windows)]
#[test]
fn read_only_destination_is_skipped_and_summarized() {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::SetFileAttributesW;

    const FILE_ATTRIBUTE_READONLY: u32 = 0x0000_0001;
    const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;

    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    std::fs::write(source.join("locked.txt"), b"data").expect("源文件");

    let wide: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    // SAFETY: 合法以 NUL 结尾的绝对路径，属性常量来自 Win32 文档。
    let marked = unsafe { SetFileAttributesW(wide.as_ptr(), FILE_ATTRIBUTE_READONLY) };
    assert_ne!(marked, 0, "设置只读属性必须成功");

    let entries = vec![entry("locked.txt", EntryKind::File, &source, &destination)];
    let progress = run(
        &dir,
        "op-readonly",
        OperationKind::Copy,
        &entries,
        &AtomicBool::new(false),
    );

    // 恢复属性，让 TempDir 清理不会因只读目录失败。
    // SAFETY: 同上，同一路径，恢复为 NORMAL。
    unsafe {
        SetFileAttributesW(wide.as_ptr(), FILE_ATTRIBUTE_NORMAL);
    }

    // 管理员令牌下只读目录仍可能可写；只断言结果自洽，不假设必然失败。
    assert_eq!(
        progress.completed + progress.failed,
        progress.total,
        "成功与跳过之和必须等于总数"
    );
}

#[test]
fn failure_details_are_capped_while_failed_counts_every_entry() {
    const TOTAL: u32 = MAX_PROGRESS_FAILURES as u32 + 7;

    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    let entries: Vec<_> = (0..TOTAL)
        .map(|index| {
            entry(
                &format!("missing-{index}.txt"),
                EntryKind::File,
                &source,
                &destination,
            )
        })
        .collect();

    let progress = run(
        &dir,
        "op-capped-failures",
        OperationKind::Copy,
        &entries,
        &AtomicBool::new(false),
    );

    assert_eq!(progress.state, TransactionState::Failed);
    assert_eq!(progress.failed, TOTAL, "计数必须是全量失败条目数");
    assert_eq!(
        progress.failures.len(),
        MAX_PROGRESS_FAILURES,
        "明细只能保留前 200 条"
    );
    let json = serde_json::to_string(&progress).expect("快照必须可序列化");
    assert!(
        json.len() < 64 * 1024,
        "终态快照不得随失败数线性膨胀（实际 {} 字节）",
        json.len()
    );
}

/// 票 #161：并行段语义不回归——completed_entries 顺序与条目顺序一致（撤销
/// 登记依赖这个顺序），计数与目标文件全部落地。
#[test]
fn parallel_copy_keeps_entry_order_and_completes_every_item() {
    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    // 200 条 ≈ 3 个并行 chunk（COPY_PARALLEL_CHUNK = 64），足够覆盖多 worker
    // 抢任务与聚合顺序；原先 500 条对判定力没有增量，只是多写 300 个文件（票 #282）。
    let count = 200;
    for index in 0..count {
        std::fs::write(source.join(format!("f{index:04}.txt")), b"payload").expect("夹具");
    }
    let entries: Vec<_> = (0..count)
        .map(|index| {
            entry(
                &format!("f{index:04}.txt"),
                EntryKind::File,
                &source,
                &destination,
            )
        })
        .collect();
    let staging = StagingArea::with_root(dir.path().join("staging")).expect("测试暂存区");

    let outcome = operations::execute(
        "op-parallel-copy",
        OperationKind::Copy,
        &entries,
        &AtomicBool::new(false),
        OverwriteBackup::staged(&staging),
        &ConflictPolicy::default(),
        true,
        |_| {},
    );

    assert_eq!(outcome.progress.state, TransactionState::Completed);
    assert_eq!(outcome.progress.completed, count);
    assert_eq!(outcome.completed_entries.len(), count as usize);
    for (completed, item) in outcome.completed_entries.iter().zip(&entries) {
        assert_eq!(completed.entry_id, item.id, "聚合顺序必须与条目顺序一致");
        assert_eq!(completed.destination, item.destination);
        assert!(item.destination.exists(), "目标文件必须落地");
    }
}

/// 票 #161：并行开启时冲突条目仍被拦截——重复目的地在冲突判定处走原串行
/// 冲突路径（Skip → NameConflict），失败按条目顺序汇总，不破坏已落地文件。
#[test]
fn parallel_copy_still_rejects_duplicate_destinations() {
    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    // 65 条刚过 64 条 chunk 边界：足以让「前一批落地后冲突判定才看得到」成立，
    // 不必为同一个判定多写 84 个文件（票 #282）。
    let count = 65;
    for index in 0..count {
        std::fs::write(source.join(format!("f{index:04}.txt")), b"payload").expect("夹具");
    }
    let mut entries: Vec<_> = (0..count)
        .map(|index| {
            entry(
                &format!("f{index:04}.txt"),
                EntryKind::File,
                &source,
                &destination,
            )
        })
        .collect();
    // 第 66 条与第 1 条同目的地：前面的条目落地后，冲突判定看得到 → 必然 Skip。
    std::fs::write(source.join("dup.txt"), b"duplicate").expect("夹具");
    entries.push(ResolvedEntry {
        id: "handle-dup".to_owned(),
        name: "dup.txt".to_owned(),
        kind: EntryKind::File,
        source: source.join("dup.txt"),
        destination: destination.join("f0000.txt"),
    });

    let staging = StagingArea::with_root(dir.path().join("staging")).expect("测试暂存区");
    let outcome = operations::execute(
        "op-parallel-conflict",
        OperationKind::Copy,
        &entries,
        &AtomicBool::new(false),
        OverwriteBackup::staged(&staging),
        &ConflictPolicy::default(),
        true,
        |_| {},
    );

    assert_eq!(outcome.progress.state, TransactionState::PartiallyCompleted);
    assert_eq!(outcome.progress.completed, count);
    assert_eq!(outcome.progress.failed, 1);
    assert_eq!(outcome.progress.failures.len(), 1);
    assert_eq!(outcome.progress.failures[0].kind, FailureKind::NameConflict);
    assert_eq!(outcome.progress.failures[0].entry_id, "handle-dup");
    assert_eq!(
        std::fs::read(destination.join("f0000.txt")).expect("首条目文件"),
        b"payload"
    );
    assert!(!destination.join("dup.txt").exists(), "dup 条目不应落地");
}

/// 票 #161：并行段取消——chunk 内已完成条目全部登记（撤销需要），终态
/// Cancelled，剩余条目不再处理。
#[test]
fn parallel_copy_cancel_keeps_completed_entries_registered() {
    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    let count = 200;
    for index in 0..count {
        std::fs::write(source.join(format!("f{index:04}.txt")), b"payload").expect("夹具");
    }
    let entries: Vec<_> = (0..count)
        .map(|index| {
            entry(
                &format!("f{index:04}.txt"),
                EntryKind::File,
                &source,
                &destination,
            )
        })
        .collect();
    let staging = StagingArea::with_root(dir.path().join("staging")).expect("测试暂存区");
    let cancel = AtomicBool::new(false);

    let outcome = operations::execute(
        "op-parallel-cancel",
        OperationKind::Copy,
        &entries,
        &cancel,
        OverwriteBackup::staged(&staging),
        &ConflictPolicy::default(),
        true,
        |snapshot| {
            // 第一个 chunk（64 条）聚合完成上报后置取消；取消在 chunk 边界生效。
            if snapshot.completed >= 64 {
                cancel.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        },
    );

    assert_eq!(outcome.progress.state, TransactionState::Cancelled);
    assert!(outcome.progress.completed >= 64, "至少第一个 chunk 完成");
    assert!(outcome.progress.completed < count, "取消后剩余条目不再处理");
    assert_eq!(
        outcome.completed_entries.len(),
        outcome.progress.completed as usize
    );
    for completed in &outcome.completed_entries {
        assert!(completed.destination.exists(), "已登记条目必须真实落地");
    }
}

/// 票 #161：同卷移动不进并行段——parallel 开关对移动无副作用，行为不变。
#[test]
fn parallel_flag_leaves_moves_untouched() {
    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    for index in 0..50 {
        std::fs::write(source.join(format!("m{index:03}.txt")), b"payload").expect("夹具");
    }
    let entries: Vec<_> = (0..50)
        .map(|index| {
            entry(
                &format!("m{index:03}.txt"),
                EntryKind::File,
                &source,
                &destination,
            )
        })
        .collect();
    let staging = StagingArea::with_root(dir.path().join("staging")).expect("测试暂存区");

    let outcome = operations::execute(
        "op-parallel-move",
        OperationKind::Move,
        &entries,
        &AtomicBool::new(false),
        OverwriteBackup::staged(&staging),
        &ConflictPolicy::default(),
        true,
        |_| {},
    );

    assert_eq!(outcome.progress.state, TransactionState::Completed);
    assert_eq!(outcome.progress.completed, 50);
    for item in &entries {
        assert!(!item.source.exists(), "移动后源必须消失");
        assert!(item.destination.exists(), "目标必须存在");
    }
}

// ---- 票 #146：id 防伪与过期句柄在复制/移动提交阶段必须被拦下 ----
// 删除侧（`mutations::delete`）的同类用例在 `undo_and_trash.rs`；复制/移动走
// `resolve_entries`，与删除共用「source + 名称片段 + 盘上真实种类」重算口径，
// 两种 kind 都锁住，防止以后给某个 kind 单独开旁路。

/// 用「另一个名称」铸造的 id 挂到真身条目上：必须 ContractViolation，
/// 且不碰文件系统——这是防越界操作的最后一道闸。
#[test]
fn forged_ids_are_rejected_before_copy_or_move_touch_the_filesystem() {
    let dir = temp_dir();
    let (source_path, destination_path) = paths(&dir);
    let source = target_of(&source_path);
    let destination = target_of(&destination_path);
    let file = source_path.join("真身.txt");
    std::fs::write(&file, b"x").expect("写入夹具");

    let forged = listing::mint_entry_id(&source, "别的名字.txt", EntryKind::File);
    for kind in [OperationKind::Copy, OperationKind::Move] {
        let request = operation_request(
            kind,
            &source,
            &destination,
            vec![OperationEntry {
                id: forged.clone(),
                name: "真身.txt".to_owned(),
            }],
        );
        let error = operations::resolve_entries(&request).expect_err("伪造 id 必须被拒绝");
        assert_eq!(error.code, IpcErrorCode::ContractViolation);
        assert!(file.exists(), "被拒绝的请求不得碰文件系统");
        assert!(
            destination_path
                .read_dir()
                .expect("目标目录")
                .next()
                .is_none(),
            "被拒绝的请求不得在目标目录留任何产物"
        );
    }
}

/// 条目已从盘上消失（前端列表过期）：必须 NotFound，让前端刷新后重选。
#[test]
fn expired_entry_handles_expire_before_copy_or_move_start() {
    let dir = temp_dir();
    let (source_path, destination_path) = paths(&dir);
    let source = target_of(&source_path);
    let destination = target_of(&destination_path);

    let id = listing::mint_entry_id(&source, "已消失.txt", EntryKind::File);
    for kind in [OperationKind::Copy, OperationKind::Move] {
        let request = operation_request(
            kind,
            &source,
            &destination,
            vec![OperationEntry {
                id: id.clone(),
                name: "已消失.txt".to_owned(),
            }],
        );
        let error =
            operations::resolve_entries(&request).expect_err("盘上不存在的条目必须按过期处理");
        assert_eq!(error.code, IpcErrorCode::NotFound);
    }
}

/// 票 #138：目录内一个子文件被独占打开（分享模式 0）——其余子文件照常落地，
/// 失败清单列出该子项（层级名），目录按完成计数、终态部分完成。
#[cfg(windows)]
#[test]
fn locked_child_inside_a_directory_is_skipped_and_listed() {
    use std::os::windows::fs::OpenOptionsExt;

    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    let nested = source.join("大目录");
    std::fs::create_dir_all(&nested).expect("嵌套目录");
    std::fs::write(nested.join("可复制.txt"), b"ok").expect("普通子文件");
    std::fs::write(nested.join("被占用.txt"), b"locked").expect("锁定子文件");

    // 独占句柄（share_mode 0）让子文件的属性读取与复制都撞共享冲突。
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(nested.join("被占用.txt"))
        .expect("独占打开子文件");

    let mut item = entry("大目录", EntryKind::Directory, &source, &destination);
    item.id = "locked-child-dir".to_owned();
    let progress = run(
        &dir,
        "op-locked-child",
        OperationKind::Copy,
        &[item],
        &AtomicBool::new(false),
    );
    drop(lock);

    assert_eq!(progress.state, TransactionState::PartiallyCompleted);
    assert_eq!(progress.completed, 1, "部分成功的目录仍按完成计数");
    assert_eq!(progress.failed, 1, "子项级失败逐条计入 failed");
    assert_eq!(progress.failures.len(), 1);
    assert_eq!(
        progress.failures[0].name, "大目录\\被占用.txt",
        "失败名带目录层级"
    );
    assert_eq!(progress.failures[0].kind, FailureKind::FileLocked);
    assert_eq!(
        std::fs::read(destination.join("大目录").join("可复制.txt")).expect("其余子文件落地"),
        b"ok"
    );
    assert!(
        !destination.join("大目录").join("被占用.txt").exists(),
        "失败子项不落地"
    );
}

/// 票 #138：嵌套子目录部分成功时失败带完整层级名；全部子项失败的子目录
/// 升级为自身一条失败（清理守卫删掉已建目标）；顶层其余子项照常落地。
#[cfg(windows)]
#[test]
fn nested_child_failures_keep_hierarchy_and_collapse_all_failed_dirs() {
    use std::os::windows::fs::OpenOptionsExt;

    let dir = temp_dir();
    let (source, destination) = paths(&dir);
    let nested = source.join("大目录");
    // 全败子目录：唯一子文件被锁 → 升级为一条失败，目标子目录被清理。
    let all_failed = nested.join("全败子目录");
    // 部分成功子目录：一个被锁、一个能复制 → 层级名明细，目录本体落地。
    let partial = nested.join("部分子目录");
    std::fs::create_dir_all(&all_failed).expect("全败子目录");
    std::fs::create_dir_all(&partial).expect("部分子目录");
    std::fs::write(nested.join("顶层.txt"), b"top").expect("顶层子文件");
    std::fs::write(all_failed.join("内层.txt"), b"locked").expect("全败子文件");
    std::fs::write(partial.join("内层.txt"), b"locked").expect("部分子目录的锁定文件");
    std::fs::write(partial.join("好的.txt"), b"fine").expect("部分子目录的正常文件");

    let lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(all_failed.join("内层.txt"))
        .expect("独占打开全败子文件");
    let lock2 = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(partial.join("内层.txt"))
        .expect("独占打开部分子文件");

    let mut item = entry("大目录", EntryKind::Directory, &source, &destination);
    item.id = "nested-locked-dir".to_owned();
    let progress = run(
        &dir,
        "op-nested-locked",
        OperationKind::Copy,
        &[item],
        &AtomicBool::new(false),
    );
    drop(lock);
    drop(lock2);

    assert_eq!(progress.state, TransactionState::PartiallyCompleted);
    assert_eq!(progress.completed, 1, "顶层目录部分成功，按完成计数");
    assert_eq!(progress.failed, 2, "两个子项级失败");
    assert_eq!(progress.failures.len(), 2);
    let names: Vec<&str> = progress
        .failures
        .iter()
        .map(|failure| failure.name.as_str())
        .collect();
    assert!(
        names.contains(&"大目录\\全败子目录"),
        "全败子目录折叠为自身一条失败：{names:?}"
    );
    assert!(
        names.contains(&"大目录\\部分子目录\\内层.txt"),
        "部分成功子目录的失败带完整层级名：{names:?}"
    );
    for failure in &progress.failures {
        assert_eq!(failure.kind, FailureKind::FileLocked);
    }
    assert_eq!(
        std::fs::read(destination.join("大目录").join("顶层.txt")).expect("顶层子文件落地"),
        b"top"
    );
    assert_eq!(
        std::fs::read(
            destination
                .join("大目录")
                .join("部分子目录")
                .join("好的.txt")
        )
        .expect("部分成功子目录的内容落地"),
        b"fine"
    );
    assert!(
        !destination.join("大目录").join("全败子目录").exists(),
        "全部子项失败的子目录被清理守卫删除"
    );
}
