//! 联接 / 符号链接的操作语义集成测试（票 #132）。
//!
//! 全部夹具用真实 `mklink /J` 创建，不用合成 mock 冒充链接行为：
//! - 复制跟随目标内容，但 canonicalize 环检测阻止自引用目录无限递归；
//! - 目标经联接指回源子树的复制/移动整单拒绝；
//! - 悬空链接仍可枚举、可删除，复制按条目级失败跳过而不 abort。

#![cfg(windows)]

use std::path::Path;
use std::sync::atomic::AtomicBool;

use buddyx_lib::contract::{
    ConflictPolicy, DirListingRequest, EntryKind, FailureKind, FileOperationRequest,
    OperationEntry, OperationKind, PageRequest, SortDirection, SortKey, SortSpec, TransactionState,
};
use buddyx_lib::fs::operations::{self, OverwriteBackup, ResolvedEntry};
use buddyx_lib::fs::staging::StagingArea;
use buddyx_lib::fs::{listing, paths, roots};
use tempfile::TempDir;

fn temp_dir() -> TempDir {
    tempfile::Builder::new()
        .prefix("buddyx-junction-")
        .tempdir()
        .expect("创建临时目录")
}

/// 真实 NTFS junction：`cmd /C mklink /J <link> <target>`。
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

fn copy_entry(name: &str, source: &Path, destination: &Path) -> ResolvedEntry {
    ResolvedEntry {
        id: format!("entry-{name}"),
        name: name.to_owned(),
        kind: EntryKind::Directory,
        source: source.join(name),
        destination: destination.join(name),
    }
}

fn run_copy(dir: &TempDir, entries: &[ResolvedEntry]) -> operations::ExecutionOutcome {
    let staging = StagingArea::with_root(dir.path().join("staging")).expect("测试暂存区");
    operations::execute(
        "op-junction",
        OperationKind::Copy,
        entries,
        &AtomicBool::new(false),
        OverwriteBackup::staged(&staging),
        &ConflictPolicy::default(),
        false,
        |_| {},
    )
}

#[test]
fn copying_a_directory_with_a_junction_follows_the_target_without_failing_the_batch() {
    let dir = temp_dir();
    let source = dir.path().join("src");
    let target = dir.path().join("target");
    let destination = dir.path().join("dst");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&target).expect("链接目标");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("plain.txt"), b"plain").expect("普通文件");
    std::fs::write(target.join("inside.txt"), b"inside").expect("链接目标内容");
    create_junction(&source.join("linked"), &target);

    let entry = copy_entry("src", dir.path(), &destination);
    let outcome = run_copy(&dir, &[entry]).progress;

    assert_eq!(outcome.state, TransactionState::Completed);
    assert!(
        outcome.failures.is_empty(),
        "含 junction 的目录复制不得整单失败"
    );
    assert_eq!(
        std::fs::read(destination.join("src").join("plain.txt")).expect("普通文件已复制"),
        b"plain"
    );
    assert_eq!(
        std::fs::read(destination.join("src").join("linked").join("inside.txt"))
            .expect("junction 目标内容应被跟随复制"),
        b"inside"
    );
    assert!(
        !paths::is_symlink(&destination.join("src").join("linked")),
        "复制产物是内容副本，不是新链接"
    );
    assert_eq!(
        std::fs::read(target.join("inside.txt")).expect("链接目标未被改动"),
        b"inside"
    );
}

#[test]
fn self_referential_junction_is_skipped_by_canonicalized_cycle_detection() {
    let dir = temp_dir();
    let source = dir.path().join("src");
    let destination = dir.path().join("dst");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::write(source.join("plain.txt"), b"plain").expect("普通文件");
    create_junction(&source.join("loop"), &source);

    let entry = ResolvedEntry {
        id: "entry-src".to_owned(),
        name: "src".to_owned(),
        kind: EntryKind::Directory,
        source: source.clone(),
        destination: destination.join("src"),
    };
    let outcome = run_copy(&dir, &[entry]).progress;

    assert_eq!(outcome.state, TransactionState::Completed);
    assert!(outcome.failures.is_empty());
    assert_eq!(
        std::fs::read(destination.join("src").join("plain.txt")).expect("普通文件已复制"),
        b"plain"
    );
    assert!(
        !destination.join("src").join("loop").exists(),
        "自引用 junction 必须跳过，不能生成无限递归的副本"
    );
}

#[test]
fn destination_reaching_back_into_source_through_a_junction_is_rejected() {
    let dir = temp_dir();
    let source = dir.path().join("source");
    std::fs::create_dir_all(source.join("tree")).expect("源子树");
    std::fs::write(source.join("tree").join("data.txt"), b"data").expect("夹具");
    let back = dir.path().join("back");
    create_junction(&back, &source);

    let request = FileOperationRequest {
        operation_id: "op-loop-destination".to_owned(),
        kind: OperationKind::Copy,
        source: roots::target_from_path(&source).expect("逻辑源"),
        destination: roots::target_from_path(&back).expect("逻辑目标"),
        entries: vec![OperationEntry {
            id: "entry-tree".to_owned(),
            name: "tree".to_owned(),
        }],
        range: None,
        conflict_policy: ConflictPolicy::default(),
        allow_permanent_overwrite: false,
    };

    assert!(
        operations::is_destination_inside_source(&request),
        "逻辑片段不同但经 junction 指回源子树，必须整单拒绝"
    );
    assert!(
        source.join("tree").join("data.txt").exists(),
        "检查过程不能改动源内容"
    );
}

#[test]
fn a_dangling_junction_is_listed_and_its_copy_fails_only_that_entry() {
    let dir = temp_dir();
    let source = dir.path().join("src");
    let destination = dir.path().join("dst");
    let target = dir.path().join("gone");
    std::fs::create_dir_all(&source).expect("源目录");
    std::fs::create_dir_all(&destination).expect("目标目录");
    std::fs::create_dir_all(&target).expect("链接目标");
    create_junction(&source.join("dangling"), &target);
    std::fs::remove_dir_all(&target).expect("制造悬空链接");

    let source_target = roots::target_from_path(&source).expect("逻辑目标");
    let page = listing::ListingService::new()
        .page(&DirListingRequest {
            target: source_target,
            page: PageRequest {
                offset: 0,
                limit: 20,
            },
            sort: SortSpec {
                key: SortKey::Name,
                direction: SortDirection::Asc,
            },
            filter: None,
            show_hidden: false,
        })
        .expect("悬空链接不得让目录枚举报错");
    assert_eq!(page.entries.len(), 1);
    assert!(page.entries[0].is_symlink);
    // 悬空链接读不到目标，按 lstat 的原始目录属性归类；种类与变更请求验伪一致。

    let entry = ResolvedEntry {
        id: page.entries[0].id.clone(),
        name: "dangling".to_owned(),
        kind: EntryKind::Directory,
        source: source.join("dangling"),
        destination: destination.join("dangling"),
    };
    let outcome = run_copy(&dir, &[entry]).progress;

    assert_eq!(outcome.state, TransactionState::Failed);
    assert_eq!(outcome.failed, 1);
    assert_eq!(
        outcome.failures[0].kind,
        FailureKind::IoError,
        "悬空链接只产生条目级 sourceMissing，不 abort、不整单失败"
    );
    assert_eq!(
        outcome.failures[0].message_key,
        "ipc.error.operation.sourceMissing"
    );
    assert!(!destination.join("dangling").exists());
    assert!(paths::is_symlink(&source.join("dangling")));
}

#[test]
fn permanent_deletion_of_a_dangling_junction_removes_only_the_link() {
    let dir = temp_dir();
    let target = dir.path().join("gone");
    std::fs::create_dir_all(&target).expect("链接目标");
    let link = dir.path().join("dangling");
    create_junction(&link, &target);
    std::fs::remove_dir_all(&target).expect("制造悬空链接");

    paths::remove_entry(&link).expect("永久删除也必须只删链接本身");

    assert!(
        paths::verbose_metadata(&link).is_err(),
        "junction 即使是悬空链接也要用 RemoveDirectoryW 移除"
    );
}
