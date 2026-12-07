//! 后端排序：Windows 资源管理器口径。
//!
//! 两条容易被忽略、但用户一上手就能感觉到的规则：
//! 1. **目录永远排在文件之前**，升降序只作用在同一组内；
//! 2. **名称按自然序比较**（`file2` 在 `file10` 之前），忽略大小写。
//!
//! 排序必须发生在后端并覆盖整个目录——前端只有可见窗口，不具备全量排序的输入。

use std::cmp::Ordering;

use crate::contract::{EntryKind, EntrySummary, SortDirection, SortKey, SortSpec};

/// 参与排序的最小字段集（#191）。
///
/// 完整摘要（`EntrySummary`）与扫描中间行都只靠这几项排序；排序器因此不必
/// 要求调用方为 10 万条常驻 id 与展示字段，扫描期可以只保留主键列。
pub trait SortEntry {
    fn kind(&self) -> EntryKind;
    fn name(&self) -> &str;
    fn size_bytes(&self) -> Option<u64>;
    fn modified_at_ms(&self) -> Option<i64>;
}

impl SortEntry for EntrySummary {
    fn kind(&self) -> EntryKind {
        self.kind
    }

    fn name(&self) -> &str {
        &self.name
    }

    fn size_bytes(&self) -> Option<u64> {
        self.size_bytes
    }

    fn modified_at_ms(&self) -> Option<i64> {
        self.modified_at_ms
    }
}

/// 按请求的排序意图就地排序。
pub fn sort_entries<T: SortEntry>(entries: &mut [T], spec: SortSpec) {
    entries.sort_unstable_by(|left, right| compare(left, right, spec));
}

fn compare<T: SortEntry>(left: &T, right: &T, spec: SortSpec) -> Ordering {
    group_rank(left)
        .cmp(&group_rank(right))
        .then_with(|| primary_cmp(left, right, spec))
        // 主键相等时按名称收敛，保证同一目录的页序稳定、分页不重不漏。
        .then_with(|| natural_cmp_ci(left.name(), right.name()))
        .then_with(|| left.name().cmp(right.name()))
}

fn group_rank<T: SortEntry>(entry: &T) -> u8 {
    match entry.kind() {
        EntryKind::Directory => 0,
        EntryKind::File => 1,
    }
}

fn primary_cmp<T: SortEntry>(left: &T, right: &T, spec: SortSpec) -> Ordering {
    match spec.key {
        SortKey::Name => apply_direction(natural_cmp_ci(left.name(), right.name()), spec.direction),
        SortKey::Modified => optional_cmp(
            left.modified_at_ms(),
            right.modified_at_ms(),
            spec.direction,
        ),
        SortKey::Kind => apply_direction(
            natural_cmp_ci(extension_of(left.name()), extension_of(right.name())),
            spec.direction,
        ),
        SortKey::Size => optional_cmp(left.size_bytes(), right.size_bytes(), spec.direction),
    }
}

fn apply_direction(ordering: Ordering, direction: SortDirection) -> Ordering {
    match direction {
        SortDirection::Asc => ordering,
        SortDirection::Desc => ordering.reverse(),
    }
}

/// 缺失值（无时间戳、目录无大小）永远排在末尾，不随升降序翻到最前面。
fn optional_cmp<T: Ord>(left: Option<T>, right: Option<T>, direction: SortDirection) -> Ordering {
    match (left, right) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(left), Some(right)) => apply_direction(left.cmp(&right), direction),
    }
}

/// 类型排序键：文件扩展名（不含点），无扩展名按空串处理（排最前）。
fn extension_of(name: &str) -> &str {
    match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => extension,
        _ => "",
    }
}

/// 名称比较：忽略大小写，数字段按数值比较（`file2` < `file10`）。
///
/// 逐字符推进、不分配字符串：10 万项目录排序会调用上百万次，这里每省一次
/// 分配都是实打实的启动时间。
pub fn natural_cmp_ci(left: &str, right: &str) -> Ordering {
    let mut left_index = 0;
    let mut right_index = 0;

    while left_index < left.len() && right_index < right.len() {
        let Some(left_char) = left[left_index..].chars().next() else {
            break;
        };
        let Some(right_char) = right[right_index..].chars().next() else {
            break;
        };

        if left_char.is_ascii_digit() && right_char.is_ascii_digit() {
            let left_run = digit_run(&left[left_index..]);
            let right_run = digit_run(&right[right_index..]);
            let ordering = compare_digit_runs(left_run, right_run);
            if ordering != Ordering::Equal {
                return ordering;
            }
            left_index += left_run.len();
            right_index += right_run.len();
            continue;
        }

        let ordering = fold_cmp(left_char, right_char);
        if ordering != Ordering::Equal {
            return ordering;
        }
        left_index += left_char.len_utf8();
        right_index += right_char.len_utf8();
    }

    // 前缀相同则短者在前；此处最多只有一侧还剩字节。
    (left.len() - left_index).cmp(&(right.len() - right_index))
}

/// 取从串首开始的连续 ASCII 数字段。
fn digit_run(text: &str) -> &str {
    let end = text
        .find(|character: char| !character.is_ascii_digit())
        .unwrap_or(text.len());
    &text[..end]
}

/// 数字段按数值比较：先去掉前导零，再比位数、最后逐位比。
fn compare_digit_runs(left: &str, right: &str) -> Ordering {
    let left_digits = left.trim_start_matches('0');
    let right_digits = right.trim_start_matches('0');

    left_digits
        .len()
        .cmp(&right_digits.len())
        .then_with(|| left_digits.cmp(right_digits))
        .then_with(|| left.len().cmp(&right.len()))
}

fn fold_cmp(left: char, right: char) -> Ordering {
    if left.is_ascii() && right.is_ascii() {
        return left.to_ascii_lowercase().cmp(&right.to_ascii_lowercase());
    }

    let mut left_folded = left.to_lowercase();
    let mut right_folded = right.to_lowercase();
    loop {
        match (left_folded.next(), right_folded.next()) {
            (Some(left), Some(right)) if left == right => continue,
            (Some(left), Some(right)) => return left.cmp(&right),
            (Some(_), None) => return Ordering::Greater,
            (None, Some(_)) => return Ordering::Less,
            (None, None) => return Ordering::Equal,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, kind: EntryKind) -> EntrySummary {
        EntrySummary {
            id: name.to_owned(),
            name: name.to_owned(),
            kind,
            size_bytes: (kind == EntryKind::File).then_some(0),
            modified_at_ms: Some(0),
            is_placeholder: false,
            is_symlink: false,
        }
    }

    fn names(entries: &[EntrySummary]) -> Vec<&str> {
        entries.iter().map(|entry| entry.name.as_str()).collect()
    }

    fn spec(key: SortKey, direction: SortDirection) -> SortSpec {
        SortSpec { key, direction }
    }

    #[test]
    fn natural_order_puts_file2_before_file10() {
        assert_eq!(natural_cmp_ci("file2.txt", "file10.txt"), Ordering::Less);
        assert_eq!(natural_cmp_ci("file10.txt", "file2.txt"), Ordering::Greater);
        assert_eq!(
            natural_cmp_ci("file010.txt", "file10.txt"),
            Ordering::Greater
        );
    }

    #[test]
    fn name_compare_ignores_ascii_case_and_length_prefix() {
        assert_eq!(natural_cmp_ci("Alpha", "alpha"), Ordering::Equal);
        assert_eq!(natural_cmp_ci("abc", "abcd"), Ordering::Less);
        assert_eq!(natural_cmp_ci("中文2", "中文10"), Ordering::Less);
        assert_eq!(natural_cmp_ci("📁2", "📁10"), Ordering::Less);
    }

    #[test]
    fn directories_stay_first_in_both_directions() {
        let mut entries = vec![
            entry("a-file.txt", EntryKind::File),
            entry("z-folder", EntryKind::Directory),
            entry("b-file.txt", EntryKind::File),
            entry("a-folder", EntryKind::Directory),
        ];

        sort_entries(&mut entries, spec(SortKey::Name, SortDirection::Asc));
        assert_eq!(
            names(&entries),
            vec!["a-folder", "z-folder", "a-file.txt", "b-file.txt"]
        );

        sort_entries(&mut entries, spec(SortKey::Name, SortDirection::Desc));
        assert_eq!(
            names(&entries),
            vec!["z-folder", "a-folder", "b-file.txt", "a-file.txt"]
        );
    }

    #[test]
    fn size_sort_keeps_missing_sizes_last_in_both_directions() {
        let mut entries = vec![
            entry("small.bin", EntryKind::File),
            entry("big.bin", EntryKind::File),
            entry("folder", EntryKind::Directory),
        ];
        entries[0].size_bytes = Some(10);
        entries[1].size_bytes = Some(9_000);

        sort_entries(&mut entries, spec(SortKey::Size, SortDirection::Desc));
        assert_eq!(names(&entries), vec!["folder", "big.bin", "small.bin"]);

        sort_entries(&mut entries, spec(SortKey::Size, SortDirection::Asc));
        assert_eq!(names(&entries), vec!["folder", "small.bin", "big.bin"]);
    }

    #[test]
    fn kind_sort_groups_by_extension() {
        let mut entries = vec![
            entry("z.txt", EntryKind::File),
            entry("a.png", EntryKind::File),
            entry("no-extension", EntryKind::File),
        ];

        sort_entries(&mut entries, spec(SortKey::Kind, SortDirection::Asc));
        assert_eq!(names(&entries), vec!["no-extension", "a.png", "z.txt"]);
    }

    #[test]
    fn missing_modified_timestamps_sort_last() {
        let mut entries = vec![
            entry("unknown", EntryKind::File),
            entry("old", EntryKind::File),
            entry("new", EntryKind::File),
        ];
        entries[0].modified_at_ms = None;
        entries[1].modified_at_ms = Some(1_000);
        entries[2].modified_at_ms = Some(2_000);

        sort_entries(&mut entries, spec(SortKey::Modified, SortDirection::Desc));
        assert_eq!(names(&entries), vec!["new", "old", "unknown"]);
    }
}
