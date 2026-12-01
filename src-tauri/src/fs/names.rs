//! 名称冲突的命名策略：不覆盖、不丢数据，只换一个能落地的名字。
//!
//! 两条策略：
//! - 还原/回滚冲突 → `原名 (冲突恢复).扩展名`，仍被占用就 `(冲突恢复 2)`。
//! - 新建文件夹 → `建议名`，被占用就 `建议名 (2)`。

use std::path::{Path, PathBuf};

use super::paths::verbose_exists;

/// 还原冲突时插入的标记，与 ADR-0003 / 票 #11 的文案一致。
pub const CONFLICT_MARKER: &str = "冲突恢复";

/// 名字里的扩展名切分：返回 `(stem, ext)`，`ext` 含前导点。
///
/// `.gitignore` 这类点开头且无第二个点的名字视为无扩展名；
/// 以点结尾的名字（`foo.`）同样不切分——Windows 上它本身就是非法/怪异的形态，
/// 交给文件系统报错，不在这里猜。
pub fn split_extension(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(index) if index > 0 && index + 1 < name.len() => (&name[..index], &name[index..]),
        _ => (name, ""),
    }
}

/// 在 `dir` 下为 `name` 找一个空闲路径：`原名 (冲突恢复).ext` 起，逐次加序号。
///
/// 只负责生成名字，不创建/移动任何东西；调用方随后执行的操作仍可能因
/// 竞态失败，那一层由文件系统错误兜底。
pub fn conflict_path(dir: &Path, name: &str) -> PathBuf {
    let (stem, ext) = split_extension(name);
    for attempt in 1..=MAX_ATTEMPTS {
        let suffix = if attempt == 1 {
            CONFLICT_MARKER.to_owned()
        } else {
            format!("{CONFLICT_MARKER} {attempt}")
        };
        let candidate = dir.join(format!("{stem} ({suffix}){ext}"));
        if !verbose_exists(&candidate) {
            return candidate;
        }
    }
    // 极端情况下用一个几乎不可能撞的名字收场，绝不回退成覆盖。
    dir.join(format!(
        "{stem} ({CONFLICT_MARKER} {}){ext}",
        std::process::id()
    ))
}

/// 为「保留两者」生成空闲路径：`原名 (2).ext`，仍占用则递增序号。
///
/// 与 `unique_child_path` 的区别：序号插在扩展名之前（`报告 (2).docx`），
/// 而不是追加在整个名字后面——后者会变成 `报告.docx (2)`，不符合 Windows
/// 资源管理器的命名习惯。
pub fn keep_both_path(dir: &Path, name: &str) -> PathBuf {
    let (stem, ext) = split_extension(name);
    for attempt in 2..=MAX_ATTEMPTS {
        let candidate = dir.join(format!("{stem} ({attempt}){ext}"));
        if !verbose_exists(&candidate) {
            return candidate;
        }
    }
    dir.join(format!("{stem} ({}){ext}", std::process::id()))
}

/// 为新建文件夹生成空闲路径：`base`，被占用则 `base (2)`、`base (3)`…
pub fn unique_child_path(dir: &Path, base: &str) -> PathBuf {
    let first = dir.join(base);
    if !verbose_exists(&first) {
        return first;
    }
    for attempt in 2..=MAX_ATTEMPTS {
        let candidate = dir.join(format!("{base} ({attempt})"));
        if !verbose_exists(&candidate) {
            return candidate;
        }
    }
    dir.join(format!("{base} ({})", std::process::id()))
}

/// 冲突命名的最大尝试次数；超过它说明目录里堆满了同前缀条目。
const MAX_ATTEMPTS: u32 = 500;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_extension_the_way_windows_shows_it() {
        assert_eq!(split_extension("report.txt"), ("report", ".txt"));
        assert_eq!(split_extension("archive.tar.gz"), ("archive.tar", ".gz"));
        assert_eq!(split_extension(".gitignore"), (".gitignore", ""));
        assert_eq!(split_extension("没有扩展名"), ("没有扩展名", ""));
        assert_eq!(split_extension("trailing."), ("trailing.", ""));
    }

    #[test]
    fn conflict_names_keep_extension_and_escalate() {
        let dir = tempfile::tempdir().expect("临时目录");
        let first = conflict_path(dir.path(), "报告 2026.docx");
        assert_eq!(
            first.file_name().and_then(|name| name.to_str()),
            Some("报告 2026 (冲突恢复).docx")
        );

        std::fs::write(&first, b"occupied").expect("占位");
        let second = conflict_path(dir.path(), "报告 2026.docx");
        assert_eq!(
            second.file_name().and_then(|name| name.to_str()),
            Some("报告 2026 (冲突恢复 2).docx")
        );
    }

    #[test]
    fn keep_both_names_insert_the_number_before_the_extension() {
        let dir = tempfile::tempdir().expect("临时目录");
        let original = dir.path().join("报告.docx");
        std::fs::write(&original, b"original").expect("占用原名");

        let first = keep_both_path(dir.path(), "报告.docx");
        assert_eq!(
            first.file_name().and_then(|name| name.to_str()),
            Some("报告 (2).docx")
        );

        std::fs::write(&first, b"occupied").expect("占用 (2)");
        let second = keep_both_path(dir.path(), "报告.docx");
        assert_eq!(
            second.file_name().and_then(|name| name.to_str()),
            Some("报告 (3).docx")
        );
    }

    #[test]
    fn folder_names_escalate_with_parentheses_number() {
        let dir = tempfile::tempdir().expect("临时目录");
        let first = unique_child_path(dir.path(), "新建文件夹");
        assert_eq!(
            first.file_name().and_then(|name| name.to_str()),
            Some("新建文件夹")
        );

        std::fs::create_dir(&first).expect("占位目录");
        let second = unique_child_path(dir.path(), "新建文件夹");
        assert_eq!(
            second.file_name().and_then(|name| name.to_str()),
            Some("新建文件夹 (2)")
        );
    }
}
