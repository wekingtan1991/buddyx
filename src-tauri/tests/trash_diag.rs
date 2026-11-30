//! 临时诊断：GitHub Actions runner 上回收站是否可用（诊断后删除）。

#![cfg(windows)]

use std::path::Path;

#[test]
fn diagnose_trash_environment() {
    println!(
        "RECYCLE_ROOT_EXISTS={}",
        Path::new("C:\\$Recycle.Bin").exists()
    );
    if let Ok(entries) = std::fs::read_dir("C:\\$Recycle.Bin") {
        for entry in entries.flatten() {
            println!("RECYCLE_SUBDIR={:?}", entry.path());
        }
    }

    let dir = tempfile::tempdir().expect("临时目录");
    let file = dir.path().join("diag.txt");
    std::fs::write(&file, b"x").expect("写入");
    let result = trash::delete(&file);
    println!("DELETE_RESULT={result:?} EXISTS_AFTER={}", file.exists());

    match trash::os_limited::list() {
        Ok(items) => {
            let matched = items
                .iter()
                .filter(|item| item.original_path() == file)
                .count();
            println!("BIN_ITEMS={} MATCHED={matched}", items.len());
        }
        Err(error) => println!("LIST_ERROR={error:?}"),
    }
}
