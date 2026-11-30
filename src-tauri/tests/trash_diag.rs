//! 临时诊断：CI runner 上 CJK/emoji 名称进回收站的行为（诊断后删除）。

#![cfg(windows)]

use std::path::Path;
use std::sync::Arc;

use buddyx_lib::contract::{DeleteRequest, EntryKind, OperationEntry};
use buddyx_lib::fs::handles::HandleRegistry;
use buddyx_lib::fs::{mutations, paths, roots};

fn our_items(dir: &Path) -> Vec<trash::TrashItem> {
    trash::os_limited::list()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| item.original_parent.starts_with(dir))
        .collect()
}

#[test]
fn diagnose_trash_environment() {
    let mut note = String::new();
    let dir = tempfile::tempdir().expect("临时目录");
    let name = "季度 报告 😀.txt";
    let file = dir.path().join(name);
    std::fs::write(&file, b"x").expect("写入");

    note.push_str(&format!("TEMP_DIR={:?} ", dir.path()));

    if let Some(target) = roots::target_from_path(dir.path())
        && let Ok(resolved) = roots::resolve_target(&target)
    {
        note.push_str(&format!("RESOLVED_SAME={} ", resolved == dir.path()));
    }

    // 1) 直接调用 trash crate。
    let before = paths::verbose_exists(&file);
    let direct = trash::delete_all([&file]);
    note.push_str(&format!(
        "DIRECT before={before} result={direct:?} after={} ",
        paths::verbose_exists(&file)
    ));
    note.push_str(&format!("BIN_OURS={} ", our_items(dir.path()).len()));

    // 2) 走产品的删除路径（batch + 存在性判定）。
    let second = dir.path().join("第二 份.txt");
    std::fs::write(&second, b"y").expect("写入");
    let registry = Arc::new(HandleRegistry::new());
    let target = roots::target_from_path(dir.path()).expect("目标");
    registry.register("h1", &target, "第二 份.txt", EntryKind::File);
    let report = mutations::delete(
        &DeleteRequest {
            target,
            entries: vec![OperationEntry {
                id: "h1".to_owned(),
                name: "第二 份.txt".to_owned(),
            }],
        },
        &registry,
    );
    note.push_str(&format!(
        "MUTATION={:?} SECOND_EXISTS={} ",
        report.map(|r| r.outcome),
        paths::verbose_exists(&second)
    ));

    // 3) 回收站条目里到底记了什么（只列我们这两个）。
    for item in our_items(dir.path()) {
        note.push_str(&format!(
            "ITEM={:?} NAME={:?} ",
            item.original_path(),
            item.name
        ));
    }

    // 清理：还原本次诊断的条目。
    let restored = trash::os_limited::restore_all(our_items(dir.path())).is_ok();
    note.push_str(&format!("CLEANUP={restored}"));

    panic!("{note}");
}
