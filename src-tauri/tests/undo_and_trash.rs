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
use std::sync::Arc;
use std::time::SystemTime;

use buddyx_lib::contract::{
    CreateFolderRequest, DeleteRequest, DirTarget, EntryKind, FailureKind, IpcErrorCode,
    MutationKind, OperationEntry, RenameRequest, UndoKind,
};
use buddyx_lib::fs::{listing, mutations, roots};
use buddyx_lib::undo::{self, UndoService, UndoStep};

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
            let kind = if dir.join(name).is_dir() {
                EntryKind::Directory
            } else {
                EntryKind::File
            };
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
        target: target.clone(),
        entries,
    }
}

/// 回收站整链路环境探针（见 docs/ci-gates.md「已知取舍」）。
///
/// 真实回收站用例依赖「Shell 删除 → `$I` 元数据 → 按原路径找回」整条链路；
/// 托管 CI runner 可能删除成功但找不回（硬删或路径形态差异，2026-11-30 诊断）。
/// 探针失败时带证据跳过并标注 ENVIRONMENT-LIMITED——不是静默 skip，CI 日志
/// 看得到原因；真回归由本地固定环境的 `pnpm test:rust` 把守。
fn trash_roundtrip_supported() -> bool {
    let dir = temp_dir();
    let target = target_of(dir.path());
    let entries = entries_for(&target, dir.path(), &["trash-probe.txt"]);
    let file = dir.path().join("trash-probe.txt");
    std::fs::write(&file, b"probe").expect("写入探针文件");

    let report = match mutations::delete(&delete_request(&target, entries)) {
        Ok(report) => report,
        Err(error) => {
            eprintln!("[env-skip] ENVIRONMENT-LIMITED：回收站删除不可用（{error:?}）");
            return false;
        }
    };
    if report.outcome.completed != 1 {
        eprintln!(
            "[env-skip] ENVIRONMENT-LIMITED：探针文件未进回收站（{:?}）",
            report.outcome
        );
        return false;
    }

    let outcome = undo::apply(UndoStep::restore_deleted(report.deleted_at, report.deleted));
    if outcome.completed != 1 {
        eprintln!(
            "[env-skip] ENVIRONMENT-LIMITED：回收站还原不可用（{:?}）",
            outcome
        );
        return false;
    }
    true
}

#[test]
fn deleting_to_trash_is_undoable_and_restores_content() {
    if !trash_roundtrip_supported() {
        eprintln!(
            "[env-skip] ENVIRONMENT-LIMITED SKIP: deleting_to_trash_is_undoable_and_restores_content"
        );
        return;
    }
    let dir = temp_dir();
    let target = target_of(dir.path());
    let file = dir.path().join("季度 报告 😀.txt");
    std::fs::write(&file, "不可丢失的内容".as_bytes()).expect("写入夹具");

    let entries = entries_for(&target, dir.path(), &["季度 报告 😀.txt"]);

    let report = mutations::delete(&delete_request(&target, entries)).expect("删除成功");
    assert_eq!(report.outcome.completed, 1);
    assert_eq!(report.outcome.kind, MutationKind::Delete);
    assert!(!file.exists(), "删除后原路径必须消失");

    let outcome = undo::apply(UndoStep::restore_deleted(report.deleted_at, report.deleted));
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
    if !trash_roundtrip_supported() {
        eprintln!(
            "[env-skip] ENVIRONMENT-LIMITED SKIP: restore_renames_with_conflict_marker_when_original_path_is_taken"
        );
        return;
    }
    let dir = temp_dir();
    let target = target_of(dir.path());
    let file = dir.path().join("报告.txt");
    std::fs::write(&file, "旧内容".as_bytes()).expect("写入夹具");

    let entries = entries_for(&target, dir.path(), &["报告.txt"]);
    let report = mutations::delete(&delete_request(&target, entries)).expect("删除成功");
    assert_eq!(report.outcome.completed, 1);

    // 原路径被新文件占用，模拟「删掉之后又建了同名文件」。
    std::fs::write(&file, "新内容".as_bytes()).expect("占用原路径");

    let outcome = undo::apply(UndoStep::restore_deleted(report.deleted_at, report.deleted));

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
    if !trash_roundtrip_supported() {
        eprintln!(
            "[env-skip] ENVIRONMENT-LIMITED SKIP: partially_completed_delete_still_rolls_back_the_successful_entries"
        );
        return;
    }
    let dir = temp_dir();
    let target = target_of(dir.path());
    let ok_file = dir.path().join("能删.txt");
    let locked_file = dir.path().join("被占用.txt");
    std::fs::write(&ok_file, b"ok").expect("写入可删文件");
    std::fs::write(&locked_file, b"locked").expect("写入被占用文件");

    let entries = entries_for(&target, dir.path(), &["能删.txt", "被占用.txt"]);

    let _lock = LockedFile::new(&locked_file);
    let report = mutations::delete(&delete_request(&target, entries)).expect("整批提交");

    assert_eq!(report.outcome.completed, 1, "只有一个条目真的进了回收站");
    assert_eq!(report.outcome.skipped, 1);
    assert_eq!(report.outcome.failures.len(), 1);
    assert_eq!(report.outcome.failures[0].name, "被占用.txt");
    assert_eq!(report.outcome.failures[0].kind, FailureKind::FileLocked);
    assert!(locked_file.exists(), "被占用文件必须留在原处");

    let outcome = undo::apply(UndoStep::restore_deleted(report.deleted_at, report.deleted));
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
    let outcome = undo::apply(UndoStep::rename_back(renamed));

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
    let outcome = undo::apply(UndoStep::remove_created(created));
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

    let outcome = undo::apply(UndoStep::remove_created(created));
    assert_eq!(outcome.completed, 0);
    assert_eq!(outcome.skipped, 1);
    assert_eq!(outcome.failures[0].kind, FailureKind::DirectoryNotEmpty);
}

#[test]
fn undo_reports_not_in_trash_when_the_item_was_already_purged() {
    let dir = temp_dir();
    let ghost = dir.path().join("已被清空.txt");

    let outcome = undo::apply(UndoStep::restore_deleted(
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

    let outcome = undo::apply(UndoStep::move_back(vec![undo::MoveBackItem {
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

    let outcome = undo::apply(UndoStep::move_back(vec![undo::MoveBackItem {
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
    let outcome = undo::apply(UndoStep::rename_back(renamed));
    assert_eq!(outcome.completed, 1);
    assert!(
        outcome.renames.is_empty(),
        "改回原名不算冲突，不该出现在改名清单里"
    );
    assert_eq!(on_disk_name(dir.path()), "draft.txt", "撤销必须改回原名");
}

#[test]
fn restored_file_is_not_hidden_or_system() {
    if !trash_roundtrip_supported() {
        eprintln!("[env-skip] ENVIRONMENT-LIMITED SKIP: restored_file_is_not_hidden_or_system");
        return;
    }

    let dir = temp_dir();
    let target = target_of(dir.path());
    let file = dir.path().join("可见性.txt");
    std::fs::write(&file, b"content").expect("写入夹具");

    let entries = entries_for(&target, dir.path(), &["可见性.txt"]);
    let report = mutations::delete(&delete_request(&target, entries)).expect("删除成功");
    assert_eq!(report.outcome.completed, 1);

    let outcome = undo::apply(UndoStep::restore_deleted(report.deleted_at, report.deleted));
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
