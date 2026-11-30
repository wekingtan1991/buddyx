//! 临时诊断：GitHub Actions runner 上回收站是否可用（诊断后删除）。

#![cfg(windows)]

use std::path::Path;

#[test]
fn diagnose_trash_environment() {
    let mut report = String::new();
    report.push_str(&format!(
        "RECYCLE_ROOT_EXISTS={} ",
        Path::new("C:\\$Recycle.Bin").exists()
    ));
    if let Ok(entries) = std::fs::read_dir("C:\\$Recycle.Bin") {
        for entry in entries.flatten() {
            report.push_str(&format!("RECYCLE_SUBDIR={:?} ", entry.path()));
        }
    }

    let dir = tempfile::tempdir().expect("临时目录");
    let file = dir.path().join("diag.txt");
    std::fs::write(&file, b"x").expect("写入");
    let result = trash::delete(&file);
    report.push_str(&format!(
        "DELETE_RESULT={result:?} EXISTS_AFTER={} ",
        file.exists()
    ));

    match trash::os_limited::list() {
        Ok(items) => {
            let matched = items
                .iter()
                .filter(|item| item.original_path() == file)
                .count();
            report.push_str(&format!("BIN_ITEMS={} MATCHED={matched}", items.len()));
        }
        Err(error) => report.push_str(&format!("LIST_ERROR={error:?}")),
    }

    // 故意失败把诊断信息带进 CI 日志（诊断用例不会合入）。
    panic!("{report}");
}
