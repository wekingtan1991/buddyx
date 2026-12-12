//! 撤销与删除的集成测试：真实临时目录 + 真实回收站（coding-standards §3.5）。
//!
//! 覆盖票 #11 的验收项：
//! - 删除进回收站后能整体还原（含内容校验）；
//! - 原路径被占用时自动改名 `(冲突恢复)` 并回传改名清单；
//! - 部分完成的批量删除可整体回滚（已成功部分）；
//! - 撤销栈 20 步溢出丢弃最旧；
//! - 移动 / 重命名 / 新建文件夹的反向动作。

#![cfg(windows)]

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::SystemTime;

use buddyx_lib::contract::{
    CreateFolderRequest, DeleteRequest, DirListingRequest, DirTarget, EntryKind, FailureKind,
    IpcErrorCode, MutationKind, OperationEntry, PageRequest, RenameRequest, SortDirection, SortKey,
    SortSpec, UndoKind, ViewRange,
};
use buddyx_lib::fs::{listing, mutations, paths, roots, staging::StagingArea};
use buddyx_lib::undo::{self, UndoService, UndoStep};

mod common;

use common::CleanupGuard;

/// 旧测试不涉及覆盖还原：临时造一个空暂存区驱动 apply。
///
/// 暂存根由 `TempDir` 承管：`apply` 返回后目录随 `TempDir` 一起删除，不再在
/// `%TEMP%` 里留 `buddyx-undo-apply-*` 空目录（票 #282）。
///
/// 收尾用 `close()` 而不是等 `Drop`：#285 实测跑完会剩下空目录，说明删除失败
/// 被 `Drop` 吞掉了。先放掉暂存区（可能还持有目录句柄 / 旧文件），再显式收尾，
/// 失败就打印出来——静默留垃圾正是要修掉的那个行为。
fn apply_step(step: UndoStep) -> undo::UndoReport {
    let dir = tempfile::Builder::new()
        .prefix("buddyx-undo-apply-")
        .tempdir()
        .expect("测试暂存区");
    let staging = StagingArea::with_root(dir.path().to_path_buf()).expect("测试暂存区");
    let report = undo::apply(step, &staging);
    drop(staging);
    let leftover = dir.path().to_path_buf();
    if let Err(error) = dir.close() {
        eprintln!(
            "[buddyx][test] 暂存区目录清理失败（{}）：{error:?}",
            leftover.display()
        );
    }
    report
}

fn temp_dir() -> tempfile::TempDir {
    tempfile::Builder::new()
        .prefix("buddyx-undo-")
        .tempdir()
        .expect("创建临时目录")
}

fn target_of(dir: &Path) -> DirTarget {
    roots::target_from_path(dir).expect("临时目录必须能解析为逻辑目标")
}

/// 按后端同款规则为目录条目铸造 id，返回可直接进请求的 `OperationEntry`。
///
/// 刻意不做任何「预先枚举/登记」：生产路径里 id 是确定性哈希，请求是否合法
/// 由后端按盘上真实种类重算判定——本文件的每个用例因此同时是「未枚举目录
/// 直接可操作」的回归测试（旧句柄注册表在 10 万目录下会拦住前段条目）。
fn entries_for(target: &DirTarget, dir: &Path, names: &[&str]) -> Vec<OperationEntry> {
    names
        .iter()
        .map(|name| {
            let kind = paths::kind_and_symlink(&dir.join(name))
                .map(|(kind, _)| kind)
                .unwrap_or(EntryKind::File);
            let id = listing::mint_entry_id(target, name, kind);
            OperationEntry {
                id,
                name: (*name).to_owned(),
            }
        })
        .collect()
}

fn delete_request(target: &DirTarget, entries: Vec<OperationEntry>) -> DeleteRequest {
    DeleteRequest {
        operation_id: "op-test-delete".to_owned(),
        target: target.clone(),
        entries,
        range: None,
        allow_permanent: false,
    }
}

/// 删除前把待删路径交给守卫登记，跑完由守卫从回收站取回（票 #285）。
///
/// 两条理由：用例本身不进还原路径（悬空联接）；还原路径删 `$I` 元数据失败时
/// 会留只剩 `$I` 的空壳条目（安全软件拦 `$Recycle.Bin` 下的删除时必然发生）。
/// 登记必须在删除**之前**，否则中途 panic 的条目就再也找不回来了。
fn delete_with_guard(
    guard: &CleanupGuard,
    target: &DirTarget,
    dir: &Path,
    entries: Vec<OperationEntry>,
) -> mutations::DeleteReport {
    guard.track(
        entries.iter().map(|entry| dir.join(&entry.name)),
        SystemTime::now(),
    );
    mutations::delete(&delete_request(target, entries)).expect("删除成功")
}

/// 视图区间选区（票 #33）：行号只在「根 + 片段 + 排序 + 过滤词」这套视图里有意义。
/// 票 #70 起还要带上选区所依据的快照指纹，否则后端会把整单当成过期。
fn view_range(start: u32, end: u32, expected_total: u64, expected_revision: &str) -> ViewRange {
    ViewRange {
        start,
        end,
        expected_total,
        expected_revision: expected_revision.to_owned(),
        sort: SortSpec {
            key: SortKey::Name,
            direction: SortDirection::Asc,
        },
        filter: None,
        show_hidden: false,
    }
}

/// 取目录当前快照指纹，等价于前端加载完第一页后记住的值。
fn snapshot_revision(service: &listing::ListingService, target: &DirTarget) -> String {
    service
        .page(&DirListingRequest {
            target: target.clone(),
            page: PageRequest {
                offset: 0,
                limit: 50,
            },
            sort: SortSpec {
                key: SortKey::Name,
                direction: SortDirection::Asc,
            },
            filter: None,
            show_hidden: false,
        })
        .expect("读取快照")
        .revision
}

/// 真实回收站用例独占进程级 Shell 资源。
///
/// 2026-11-30 CI 实测：并发跑多个 `IFileOperation` 时，部分调用返回 S_OK 却没有
/// 真正删除（同机串行跑必过）。这几条用例共用一把锁，避免把 Shell 的并发行为
/// 误判成产品回归；断言同时带上 `outcome`，若再现能区分「没删」与「找不回」。
static TRASH_LOCK: Mutex<()> = Mutex::new(());

fn exclusive_trash() -> MutexGuard<'static, ()> {
    TRASH_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[test]
fn deleting_to_trash_is_undoable_and_restores_content() {
    let _only_trash_user = exclusive_trash();
    let dir = temp_dir();
    let target = target_of(dir.path());
    let guard = CleanupGuard::new(dir.path().to_path_buf());
    let file = dir.path().join("季度 报告 😀.txt");
    std::fs::write(&file, "不可丢失的内容".as_bytes()).expect("写入夹具");

    let entries = entries_for(&target, dir.path(), &["季度 报告 😀.txt"]);

    let report = delete_with_guard(&guard, &target, dir.path(), entries);
    assert_eq!(
        report.outcome.completed, 1,
        "删除未落地：{:?}",
        report.outcome
    );
    assert_eq!(report.outcome.kind, MutationKind::Delete);
    assert!(!file.exists(), "删除后原路径必须消失");

    let outcome = apply_step(UndoStep::restore_deleted(report.deleted_at, report.deleted));
    assert_eq!(outcome.completed, 1);
    assert_eq!(outcome.skipped, 0);
    assert!(outcome.renames.is_empty());
    assert_eq!(
        std::fs::read(&file).expect("还原后文件必须存在"),
        "不可丢失的内容".as_bytes()
    );
}

#[test]
fn restore_renames_with_conflict_marker_when_original_path_is_taken() {
    let _only_trash_user = exclusive_trash();
    let dir = temp_dir();
    let target = target_of(dir.path());
    let guard = CleanupGuard::new(dir.path().to_path_buf());
    let file = dir.path().join("报告.txt");
    std::fs::write(&file, "旧内容".as_bytes()).expect("写入夹具");

    let entries = entries_for(&target, dir.path(), &["报告.txt"]);
    let report = delete_with_guard(&guard, &target, dir.path(), entries);
    assert_eq!(
        report.outcome.completed, 1,
        "删除未落地：{:?}",
        report.outcome
    );

    // 原路径被新文件占用，模拟「删掉之后又建了同名文件」。
    std::fs::write(&file, "新内容".as_bytes()).expect("占用原路径");

    let outcome = apply_step(UndoStep::restore_deleted(report.deleted_at, report.deleted));

    assert_eq!(outcome.completed, 1);
    assert_eq!(outcome.skipped, 0);
    assert_eq!(outcome.renames.len(), 1, "必须回传改名清单用于明显提示");
    assert_eq!(outcome.renames[0].from, "报告.txt");
    assert_eq!(outcome.renames[0].to, "报告 (冲突恢复).txt");

    assert_eq!(
        std::fs::read(&file).unwrap(),
        "新内容".as_bytes(),
        "占用者内容不得被覆盖"
    );
    let restored = dir.path().join("报告 (冲突恢复).txt");
    assert_eq!(
        std::fs::read(&restored).unwrap(),
        "旧内容".as_bytes(),
        "被删内容必须回来"
    );
}

/// 持有文件句柄且不共享删除权限，让回收站删除失败。
struct LockedFile(windows_sys::Win32::Foundation::HANDLE);

impl LockedFile {
    fn new(path: &Path) -> Self {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Foundation::{GENERIC_READ, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, FILE_ATTRIBUTE_NORMAL, OPEN_EXISTING,
        };

        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        // SAFETY: 路径缓冲区以 NUL 结尾且在本调用期间存活；失败时返回
        // INVALID_HANDLE_VALUE，由下面的断言暴露。
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ,
                0, // 不共享：删除会拿到 ERROR_SHARING_VIOLATION。
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            )
        };
        assert_ne!(handle, INVALID_HANDLE_VALUE, "锁定夹具必须能打开文件");
        Self(handle)
    }
}

impl Drop for LockedFile {
    fn drop(&mut self) {
        // SAFETY: 句柄来自成功的 CreateFileW，只在这里关闭一次。
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[test]
fn partially_completed_delete_still_rolls_back_the_successful_entries() {
    let _only_trash_user = exclusive_trash();
    let dir = temp_dir();
    let target = target_of(dir.path());
    let guard = CleanupGuard::new(dir.path().to_path_buf());
    let ok_file = dir.path().join("能删.txt");
    let locked_file = dir.path().join("被占用.txt");
    std::fs::write(&ok_file, b"ok").expect("写入可删文件");
    std::fs::write(&locked_file, b"locked").expect("写入被占用文件");

    let entries = entries_for(&target, dir.path(), &["能删.txt", "被占用.txt"]);

    let _lock = LockedFile::new(&locked_file);
    let report = delete_with_guard(&guard, &target, dir.path(), entries);

    assert_eq!(report.outcome.completed, 1, "只有一个条目真的进了回收站");
    assert_eq!(report.outcome.skipped, 1);
    assert_eq!(report.outcome.failures.len(), 1);
    assert_eq!(report.outcome.failures[0].name, "被占用.txt");
    assert_eq!(report.outcome.failures[0].kind, FailureKind::FileLocked);
    assert!(locked_file.exists(), "被占用文件必须留在原处");

    let outcome = apply_step(UndoStep::restore_deleted(report.deleted_at, report.deleted));
    assert_eq!(outcome.completed, 1, "成功的那一项必须能整体回滚");
    assert_eq!(std::fs::read(&ok_file).unwrap(), b"ok");
}

#[test]
fn undo_stack_keeps_only_the_latest_twenty_steps() {
    let service = UndoService::new();
    let dir = temp_dir();

    for index in 0..21 {
        let folder = mutations::CreatedFolder {
            path: dir.path().join(format!("folder-{index}")),
            name: format!("folder-{index}"),
        };
        service.push("main", UndoStep::remove_created(folder));
    }

    let state = service.state("main");
    assert_eq!(state.capacity, 20);
    assert_eq!(state.depth, 20, "第 21 步必须挤掉最旧的一步");

    // 栈顶是最新一步，最旧保留的是第 1 步（第 0 步已被丢弃）。
    let mut popped = Vec::new();
    while let Some(step) = service.pop("main") {
        popped.push(step);
    }
    assert_eq!(popped.len(), 20);
    assert_eq!(popped[0].kind, UndoKind::CreateFolder);
    assert_eq!(popped[19].kind, UndoKind::CreateFolder);
    match &popped[19].action {
        undo::UndoAction::RemoveCreated(item) => assert_eq!(item.name, "folder-1"),
        other => panic!("最旧保留项必须是 folder-1，实际 {other:?}"),
    }
}

#[test]
fn undo_rename_returns_the_previous_name() {
    let dir = temp_dir();
    let target = target_of(dir.path());
    let file = dir.path().join("draft.txt");
    std::fs::write(&file, b"text").expect("写入夹具");

    let entries = entries_for(&target, dir.path(), &["draft.txt"]);
    let entry = entries.into_iter().next().expect("单个条目");

    let report = mutations::rename(&RenameRequest {
        target: target.clone(),
        entry,
        new_name: "final.txt".to_owned(),
    })
    .expect("重命名成功");
    assert_eq!(report.outcome.completed, 1);
    assert!(dir.path().join("final.txt").exists());

    let renamed = report.renamed.expect("成功时必须记录撤销信息");
    let outcome = apply_step(UndoStep::rename_back(renamed));

    assert_eq!(outcome.completed, 1);
    assert!(!dir.path().join("final.txt").exists());
    assert_eq!(std::fs::read(&file).unwrap(), b"text");
}

#[test]
fn undo_create_folder_only_removes_it_when_still_empty() {
    let dir = temp_dir();
    let target = target_of(dir.path());

    let report = mutations::create_folder(&CreateFolderRequest {
        target: target.clone(),
        name: "新建文件夹".to_owned(),
    })
    .expect("新建成功");
    assert_eq!(report.outcome.completed, 1);
    assert_eq!(report.outcome.created_name.as_deref(), Some("新建文件夹"));

    let created = report.created.expect("成功时必须记录撤销信息");
    let created_path = created.path.clone();
    let outcome = apply_step(UndoStep::remove_created(created));
    assert_eq!(outcome.completed, 1);
    assert!(!created_path.exists(), "空目录应被撤销删除");

    // 再建一次，并放入文件：撤销必须拒绝删除非空目录。
    let report = mutations::create_folder(&CreateFolderRequest {
        target,
        name: "新建文件夹".to_owned(),
    })
    .expect("新建成功");
    let created = report.created.expect("成功时必须记录撤销信息");
    std::fs::write(created.path.join("用户数据.txt"), b"keep").expect("写入用户数据");

    let outcome = apply_step(UndoStep::remove_created(created));
    assert_eq!(outcome.completed, 0);
    assert_eq!(outcome.skipped, 1);
    assert_eq!(outcome.failures[0].kind, FailureKind::DirectoryNotEmpty);
}

#[test]
fn undo_reports_not_in_trash_when_the_item_was_already_purged() {
    let dir = temp_dir();
    let ghost = dir.path().join("已被清空.txt");

    let outcome = apply_step(UndoStep::restore_deleted(
        SystemTime::now(),
        vec![mutations::DeletedEntry {
            path: ghost,
            name: "已被清空.txt".to_owned(),
            kind: EntryKind::File,
        }],
    ));

    assert_eq!(outcome.completed, 0);
    assert_eq!(outcome.skipped, 1);
    assert_eq!(outcome.failures[0].kind, FailureKind::NotInTrash);
}

#[test]
fn undo_move_returns_entries_to_their_source_directory() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("搬走.txt"), b"payload").expect("写入夹具");

    let moved_from = source.join("搬走.txt");
    let moved_to = destination.join("搬走.txt");
    std::fs::rename(&moved_from, &moved_to).expect("模拟移动");

    let outcome = apply_step(UndoStep::move_back(vec![undo::MoveBackItem {
        from: moved_to.clone(),
        to: moved_from.clone(),
        name: "搬走.txt".to_owned(),
        kind: EntryKind::File,
    }]));

    assert_eq!(outcome.completed, 1);
    assert!(!moved_to.exists());
    assert_eq!(std::fs::read(&moved_from).unwrap(), b"payload");
}

#[test]
fn undo_move_renames_when_the_source_path_is_occupied_again() {
    let dir = temp_dir();
    let source = dir.path().join("from");
    let destination = dir.path().join("to");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("搬走.txt"), b"moved").expect("写入夹具");
    std::fs::write(destination.join("搬走.txt"), b"new").expect("占位");

    let outcome = apply_step(UndoStep::move_back(vec![undo::MoveBackItem {
        from: destination.join("搬走.txt"),
        to: source.join("搬走.txt"),
        name: "搬走.txt".to_owned(),
        kind: EntryKind::File,
    }]));

    assert_eq!(outcome.completed, 1);
    assert_eq!(outcome.renames.len(), 1);
    // 搬回来的是 destination 里那份（内容 `new`），冲突改名后落在源目录；
    // 源目录原有的占位文件（内容 `moved`）不得被覆盖。
    let restored = source.join(&outcome.renames[0].to);
    assert_eq!(std::fs::read(restored).unwrap(), b"new");
    assert_eq!(std::fs::read(source.join("搬走.txt")).unwrap(), b"moved");
}

/// 未使用的 `Arc` 引入保持与命令层一致的共享形态（服务可跨线程持有）。
#[test]
fn undo_service_is_shareable_across_threads() {
    let service = Arc::new(UndoService::new());
    let handle = Arc::clone(&service);
    std::thread::spawn(move || {
        handle.push(
            "main",
            UndoStep::remove_created(mutations::CreatedFolder {
                path: PathBuf::from("C:\\temp\\x"),
                name: "x".to_owned(),
            }),
        );
    })
    .join()
    .expect("线程正常结束");

    assert!(service.state("main").can_undo);
}

#[test]
fn case_only_rename_succeeds_and_undoes_back() {
    let dir = temp_dir();
    let target = target_of(dir.path());
    let file = dir.path().join("draft.txt");
    std::fs::write(&file, b"text").expect("写入夹具");

    let entries = entries_for(&target, dir.path(), &["draft.txt"]);
    let entry = entries.into_iter().next().expect("单个条目");

    let report = mutations::rename(&RenameRequest {
        target: target.clone(),
        entry,
        new_name: "DRAFT.TXT".to_owned(),
    })
    .expect("重命名提交");
    assert_eq!(
        report.outcome.completed, 1,
        "仅大小写改名不得报 NameConflict"
    );

    // Windows 文件系统大小写不敏感，`exists()` 分不出形态；盘上真实名称以
    // `read_dir` 返回为准——改名是否生效看它。
    fn on_disk_name(dir: &Path) -> String {
        std::fs::read_dir(dir)
            .expect("读取目录")
            .next()
            .expect("恰好一个条目")
            .expect("条目可读")
            .file_name()
            .to_string_lossy()
            .into_owned()
    }
    assert_eq!(
        on_disk_name(dir.path()),
        "DRAFT.TXT",
        "盘上名称必须变成大写形态"
    );

    let renamed = report.renamed.expect("成功时必须记录撤销信息");
    let outcome = apply_step(UndoStep::rename_back(renamed));
    assert_eq!(outcome.completed, 1);
    assert!(
        outcome.renames.is_empty(),
        "改回原名不算冲突，不该出现在改名清单里"
    );
    assert_eq!(on_disk_name(dir.path()), "draft.txt", "撤销必须改回原名");
}

#[test]
fn restored_file_is_not_hidden_or_system() {
    let _only_trash_user = exclusive_trash();

    let dir = temp_dir();
    let target = target_of(dir.path());
    let guard = CleanupGuard::new(dir.path().to_path_buf());
    let file = dir.path().join("可见性.txt");
    std::fs::write(&file, b"content").expect("写入夹具");

    let entries = entries_for(&target, dir.path(), &["可见性.txt"]);
    let report = delete_with_guard(&guard, &target, dir.path(), entries);
    assert_eq!(
        report.outcome.completed, 1,
        "删除未落地：{:?}",
        report.outcome
    );

    let outcome = apply_step(UndoStep::restore_deleted(report.deleted_at, report.deleted));
    assert_eq!(outcome.completed, 1);

    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM, GetFileAttributesW,
    };
    let wide: Vec<u16> = file.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: 宽字符串以 NUL 结尾且在本调用期间存活。
    let attributes = unsafe { GetFileAttributesW(wide.as_ptr()) };
    assert_ne!(attributes, u32::MAX, "还原后的文件必须存在");
    assert_eq!(
        attributes & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM),
        0,
        "还原后的文件不得带 HIDDEN/SYSTEM，否则在资源管理器默认视图里不可见"
    );
}

#[test]
fn forged_entry_ids_are_rejected_as_contract_violations() {
    let dir = temp_dir();
    let target = target_of(dir.path());
    let file = dir.path().join("真身.txt");
    std::fs::write(&file, b"x").expect("写入夹具");

    // id 用「另一个名称」铸造：不能把别的条目的 id 挂到这个请求上。
    let forged = listing::mint_entry_id(&target, "别的名字.txt", EntryKind::File);
    let error = mutations::delete(&delete_request(
        &target,
        vec![OperationEntry {
            id: forged,
            name: "真身.txt".to_owned(),
        }],
    ))
    .expect_err("伪造 id 必须被拒绝");

    assert_eq!(error.code, IpcErrorCode::ContractViolation);
    assert!(file.exists(), "被拒绝的请求不得碰文件系统");
}

#[test]
fn entries_missing_from_disk_report_expired_handles() {
    let dir = temp_dir();
    let target = target_of(dir.path());

    let id = listing::mint_entry_id(&target, "已消失.txt", EntryKind::File);
    let error = mutations::delete(&delete_request(
        &target,
        vec![OperationEntry {
            id,
            name: "已消失.txt".to_owned(),
        }],
    ))
    .expect_err("盘上不存在的条目必须按过期处理");

    assert_eq!(error.code, IpcErrorCode::NotFound);
}

/// 视图区间选区（票 #33）：Ctrl+A 覆盖的行前端根本没加载，由后端按同一份
/// 排序结果解析成一整批条目——删除与撤销都必须按「一个 Operation 一步撤销」
/// 的粒度工作（GLOSSARY / ADR-0003）。
#[test]
fn deleting_a_view_range_removes_every_row_and_undoes_as_one_step() {
    let _only_trash_user = exclusive_trash();
    let dir = temp_dir();
    let target = target_of(dir.path());
    let guard = CleanupGuard::new(dir.path().to_path_buf());
    for index in 0..5 {
        std::fs::write(
            dir.path().join(format!("批量-{index}.txt")),
            format!("内容{index}"),
        )
        .expect("写入夹具");
    }

    let service = listing::ListingService::new();
    let revision = snapshot_revision(&service, &target);
    let entries = service
        .resolve_range(&target, &view_range(0, 4, 5, &revision))
        .expect("区间必须解析成 5 个条目");
    assert_eq!(entries.len(), 5);

    let report = delete_with_guard(&guard, &target, dir.path(), entries);
    assert_eq!(
        report.outcome.completed, 5,
        "整段区间都要进回收站：{:?}",
        report.outcome
    );
    assert_eq!(report.outcome.skipped, 0);
    assert!(!dir.path().join("批量-0.txt").exists());

    let outcome = apply_step(UndoStep::restore_deleted(report.deleted_at, report.deleted));
    assert_eq!(outcome.completed, 5, "一步撤销还原整批");
    assert_eq!(outcome.skipped, 0);
    for index in 0..5 {
        let restored = dir.path().join(format!("批量-{index}.txt"));
        assert_eq!(
            std::fs::read(&restored).expect("还原后文件必须存在"),
            format!("内容{index}").as_bytes(),
            "第 {index} 个文件的内容必须原样回来"
        );
    }
}

/// 过期行号绝不动手：目录在选区之后变过，整单拒绝并让前端刷新重选。
#[test]
fn a_stale_view_range_is_rejected_before_anything_is_deleted() {
    let dir = temp_dir();
    let target = target_of(dir.path());
    for name in ["a.txt", "b.txt", "c.txt"] {
        std::fs::write(dir.path().join(name), b"x").expect("写入夹具");
    }

    let service = listing::ListingService::new();
    let revision = snapshot_revision(&service, &target);
    let error = service
        .resolve_range(&target, &view_range(0, 0, 4, &revision))
        .expect_err("视图总数不符必须拒绝");

    assert_eq!(error.code, IpcErrorCode::NotFound);
    assert_eq!(error.message_key, "ipc.error.selectionExpired");
    for name in ["a.txt", "b.txt", "c.txt"] {
        assert!(
            dir.path().join(name).exists(),
            "被拒绝的区间不得删除任何条目"
        );
    }
}

/// 票 #70 的核心回归：条目数不变、内容变了，光比总数挡不住。
///
/// 删除 / 复制 / 移动共用同一个 `resolve_range` 入口（commands 层只是把结果
/// 塞回 request），所以三种操作各跑一遍，确认都整单拒绝且磁盘没有动静。
#[test]
fn an_equal_count_but_different_content_rejects_every_range_operation() {
    let dir = temp_dir();
    let target = target_of(dir.path());
    for name in ["a.txt", "b.txt", "c.txt"] {
        std::fs::write(dir.path().join(name), b"x").expect("写入夹具");
    }

    let service = listing::ListingService::new();
    let stale_revision = snapshot_revision(&service, &target);

    // 外部进程在同一时间窗里删掉靠前的 a.txt、新建 x.txt：总数仍是 3。
    std::fs::remove_file(dir.path().join("a.txt")).expect("外部删除");
    std::fs::write(dir.path().join("x.txt"), b"x").expect("外部新建");

    for operation in ["删除", "复制", "移动"] {
        let error = service
            .resolve_range(&target, &view_range(0, 2, 3, &stale_revision))
            .expect_err("等量增删后过期行号必须整单拒绝");

        assert_eq!(error.code, IpcErrorCode::NotFound, "{operation}必须拒单");
        assert_eq!(
            error.message_key, "ipc.error.selectionExpired",
            "{operation}必须走「选区过期」而不是普通失败"
        );
    }

    for name in ["b.txt", "c.txt", "x.txt"] {
        assert!(
            dir.path().join(name).exists(),
            "被拒绝的区间不得动任何条目（{name} 不见了）"
        );
    }
}

/// 指纹不是单调代次：目录没变、缓存被挤掉，同一区间必须仍被接受。
#[test]
fn a_view_range_survives_cache_eviction_when_content_is_unchanged() {
    let root = temp_dir();
    let dir = root.path().join("目标");
    std::fs::create_dir(&dir).expect("创建目标目录");
    let target = target_of(&dir);
    for name in ["a.txt", "b.txt", "c.txt"] {
        std::fs::write(dir.join(name), b"x").expect("写入夹具");
    }

    let service = listing::ListingService::new();
    let revision = snapshot_revision(&service, &target);

    // 浏览 5 个同级目录（建在目标外面，不动目标自己的内容）：后端只留 4 份
    // 排序快照，本目录的必然被淘汰。
    for index in 0..5 {
        let other = root.path().join(format!("旁路-{index}"));
        std::fs::create_dir(&other).expect("创建旁路目录");
        std::fs::write(other.join("filler.txt"), b"x").expect("写入旁路条目");
        snapshot_revision(&service, &target_of(&other));
    }

    let entries = service
        .resolve_range(&target, &view_range(0, 2, 3, &revision))
        .expect("内容没变，同一指纹必须仍被接受");

    assert_eq!(entries.len(), 3);
}

/// 真实 NTFS junction 夹具（票 #132）。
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
    assert!(paths::is_symlink(link), "夹具必须真的是 reparse point");
}

#[test]
fn deleting_a_junction_recycles_only_the_link_and_the_undo_step_restores_it() {
    let _only_trash_user = exclusive_trash();
    let dir = temp_dir();
    let target = dir.path().join("真实目标");
    std::fs::create_dir_all(&target).expect("链接目标");
    std::fs::write(target.join("keep.txt"), b"must-survive").expect("目标内容");
    let link = dir.path().join("联接");
    create_junction(&link, &target);

    let target_root = target_of(dir.path());
    let guard = CleanupGuard::new(dir.path().to_path_buf());
    let entries = entries_for(&target_root, dir.path(), &["联接"]);
    let report = delete_with_guard(&guard, &target_root, dir.path(), entries);
    assert_eq!(report.outcome.completed, 1, "链接本身必须能进回收站");
    assert!(
        paths::verbose_metadata(&link).is_err(),
        "链接自身必须已经从原位消失"
    );
    assert_eq!(
        std::fs::read(target.join("keep.txt")).expect("目标内容绝不能被删"),
        b"must-survive"
    );

    // 现有 TrashIndex / 撤销链能直接承接链接回收，不需要第二套索引。
    let step = UndoStep::restore_deleted(report.deleted_at, report.deleted);
    let applied = apply_step(step);
    assert_eq!(applied.completed, 1, "链接必须能从回收站撤销回来");
    assert!(paths::is_symlink(&link), "还原后仍应是链接而不是普通目录");
    assert_eq!(
        std::fs::read(target.join("keep.txt")).expect("撤销后目标内容仍在"),
        b"must-survive"
    );
    paths::remove_entry(&link).expect("清理还原后的链接夹具");
}

#[test]
fn deleting_a_dangling_junction_removes_the_link_without_reporting_an_error() {
    let _only_trash_user = exclusive_trash();
    let dir = temp_dir();
    // 悬空联接会被真的推进回收站：登记后由守卫在退出时清掉，否则每次跑
    // `cargo test` 都在用户回收站留 1 条 `悬空联接`（票 #282 / #98）。
    let guard = CleanupGuard::new(dir.path().to_path_buf());
    let target = dir.path().join("已删除的目标");
    std::fs::create_dir_all(&target).expect("链接目标");
    let link = dir.path().join("悬空联接");
    create_junction(&link, &target);
    std::fs::remove_dir_all(&target).expect("制造悬空链接");

    let target_root = target_of(dir.path());
    let entries = entries_for(&target_root, dir.path(), &["悬空联接"]);
    let report = delete_with_guard(&guard, &target_root, dir.path(), entries);

    assert_eq!(report.outcome.completed, 1, "悬空链接也必须能删掉");
    assert_eq!(report.outcome.skipped, 0);
    assert!(
        paths::verbose_metadata(&link).is_err(),
        "悬空链接本身必须已经从原位消失"
    );
}
