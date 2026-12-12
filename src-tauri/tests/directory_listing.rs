//! 目录枚举集成测试：真实临时目录 + 真实文件系统行为。
//!
//! 不用 mock 替代 IO（ADR-0003 / coding-standards §3.5）——排序、分页、
//! 中文 / emoji / 超长文件名这些恰恰是合成数据测不出来的部分。

use std::fs::{self, File, FileTimes};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use buddyx_lib::contract::{
    DEFAULT_PAGE_SIZE, DirListingPage, DirListingRequest, DirTarget, EntryKind, IpcErrorCode,
    PageRequest, SortDirection, SortKey, SortSpec,
};
use buddyx_lib::fs::listing::ListingService;
use buddyx_lib::fs::roots::target_from_path;
use tempfile::TempDir;

fn temp_dir() -> TempDir {
    tempfile::Builder::new()
        .prefix("buddyx-listing-")
        .tempdir()
        .expect("创建临时目录")
}

fn target_of(path: &Path) -> DirTarget {
    target_from_path(path).expect("临时目录必须能映射成根标识 + 相对片段")
}

fn request_for(
    target: DirTarget,
    key: SortKey,
    direction: SortDirection,
    offset: u32,
    limit: u16,
) -> DirListingRequest {
    DirListingRequest {
        target,
        page: PageRequest { offset, limit },
        sort: SortSpec { key, direction },
        filter: None,
        show_hidden: false,
    }
}

fn filtered_request_at(path: &Path, filter: &str) -> DirListingRequest {
    let mut request = request_at(path, SortKey::Name, SortDirection::Asc);
    request.filter = Some(filter.to_owned());
    request
}

fn request_at(path: &Path, key: SortKey, direction: SortDirection) -> DirListingRequest {
    request_for(target_of(path), key, direction, 0, DEFAULT_PAGE_SIZE)
}

fn write_file(dir: &Path, name: &str, bytes: usize) -> PathBuf {
    let path = dir.join(name);
    fs::write(&path, vec![0u8; bytes]).expect("写入测试文件");
    path
}

fn set_modified(path: &Path, millis: u64) {
    let file = File::options()
        .write(true)
        .open(path)
        .expect("打开待改时间的文件");
    file.set_times(
        FileTimes::new().set_modified(SystemTime::UNIX_EPOCH + Duration::from_millis(millis)),
    )
    .expect("设置修改时间");
}

fn names(page: &DirListingPage) -> Vec<&str> {
    page.entries
        .iter()
        .map(|entry| entry.name.as_str())
        .collect()
}

#[test]
fn enumerates_chinese_emoji_and_long_names_exactly() {
    let dir = temp_dir();
    let long_name = format!("{}.txt", "很长的文件名".repeat(16));
    assert!(long_name.chars().count() > 80, "夹具要足够长才有意义");

    for name in ["中文 文档.txt", "📁 表情 😀.txt", long_name.as_str()] {
        write_file(dir.path(), name, 8);
    }

    let service = ListingService::new();
    let page = service
        .page(&request_at(dir.path(), SortKey::Name, SortDirection::Asc))
        .expect("应能枚举临时目录");

    assert_eq!(page.total, 3);
    let listed = names(&page);
    assert!(listed.contains(&"中文 文档.txt"));
    assert!(listed.contains(&"📁 表情 😀.txt"));
    assert!(listed.contains(&long_name.as_str()));
    assert!(
        page.entries
            .iter()
            .all(|entry| entry.kind == EntryKind::File)
    );
    assert!(page.entries.iter().all(|entry| !entry.is_placeholder));
}

#[test]
fn navigates_into_chinese_and_emoji_directory_by_segment() {
    let dir = temp_dir();
    let nested_name = "中文 😀 文件夹";
    let nested = dir.path().join(nested_name);
    fs::create_dir(&nested).expect("创建中文目录");
    write_file(&nested, "深层.txt", 4);

    let mut target = target_of(dir.path());
    target.segments.push(nested_name.to_owned());

    let service = ListingService::new();
    let page = service
        .page(&request_for(
            target,
            SortKey::Name,
            SortDirection::Asc,
            0,
            DEFAULT_PAGE_SIZE,
        ))
        .expect("中文 / emoji 片段必须能定位到真实目录");

    assert_eq!(names(&page), vec!["深层.txt"]);
}

#[test]
fn sorts_by_name_naturally_with_directories_first() {
    let dir = temp_dir();
    for name in ["file10.txt", "file2.txt", "Beta.txt"] {
        write_file(dir.path(), name, 1);
    }
    for name in ["zz-folder", "aa-folder"] {
        fs::create_dir(dir.path().join(name)).expect("创建目录");
    }

    let service = ListingService::new();
    let asc = service
        .page(&request_at(dir.path(), SortKey::Name, SortDirection::Asc))
        .expect("名称升序");

    assert_eq!(
        names(&asc),
        vec![
            "aa-folder",
            "zz-folder",
            "Beta.txt",
            "file2.txt",
            "file10.txt"
        ]
    );

    let desc = service
        .page(&request_at(dir.path(), SortKey::Name, SortDirection::Desc))
        .expect("名称降序");

    assert_eq!(
        names(&desc),
        vec![
            "zz-folder",
            "aa-folder",
            "file10.txt",
            "file2.txt",
            "Beta.txt"
        ],
        "目录在降序下仍须排在文件之前"
    );
}

#[test]
fn sorts_by_modified_time_size_and_kind() {
    let dir = temp_dir();
    let old = write_file(dir.path(), "old.log", 10);
    let middle = write_file(dir.path(), "middle.png", 5_000);
    let new = write_file(dir.path(), "new.txt", 900);

    set_modified(&old, 1_700_000_000_000);
    set_modified(&middle, 1_700_000_100_000);
    set_modified(&new, 1_700_000_200_000);
    fs::create_dir(dir.path().join("folder")).expect("创建目录");

    let service = ListingService::new();

    let by_modified = service
        .page(&request_at(
            dir.path(),
            SortKey::Modified,
            SortDirection::Asc,
        ))
        .expect("按修改时间升序");
    assert_eq!(
        names(&by_modified),
        vec!["folder", "old.log", "middle.png", "new.txt"]
    );

    let by_size = service
        .page(&request_at(dir.path(), SortKey::Size, SortDirection::Desc))
        .expect("按大小降序");
    assert_eq!(
        names(&by_size),
        vec!["folder", "middle.png", "new.txt", "old.log"]
    );
    assert_eq!(by_size.entries[0].size_bytes, None, "目录没有大小");
    assert_eq!(by_size.entries[1].size_bytes, Some(5_000));

    let by_kind = service
        .page(&request_at(dir.path(), SortKey::Kind, SortDirection::Asc))
        .expect("按类型升序");
    assert_eq!(
        names(&by_kind),
        vec!["folder", "old.log", "middle.png", "new.txt"],
        "类型排序按扩展名：log < png < txt"
    );
}

#[test]
fn paginates_without_gaps_or_duplicates() {
    let dir = temp_dir();
    for index in 0..5 {
        write_file(dir.path(), &format!("entry-{index}.txt"), index + 1);
    }

    let service = ListingService::new();
    let mut collected = Vec::new();
    let mut offset = 0;
    let mut pages = 0;

    loop {
        let page = service
            .page(&request_for(
                target_of(dir.path()),
                SortKey::Name,
                SortDirection::Asc,
                offset,
                2,
            ))
            .expect("分页枚举");

        assert_eq!(page.total, 5);
        collected.extend(names(&page).into_iter().map(str::to_owned));
        pages += 1;

        match page.next_offset {
            Some(next) => offset = next,
            None => break,
        }
        assert!(pages < 10, "分页必须收敛");
    }

    assert_eq!(pages, 3);
    assert_eq!(
        collected,
        vec![
            "entry-0.txt",
            "entry-1.txt",
            "entry-2.txt",
            "entry-3.txt",
            "entry-4.txt"
        ]
    );
}

#[test]
fn reports_not_found_for_missing_directory() {
    let dir = temp_dir();
    let mut target = target_of(dir.path());
    target.segments.push("不存在的目录".to_owned());

    let service = ListingService::new();
    let error = service
        .page(&request_for(
            target,
            SortKey::Name,
            SortDirection::Asc,
            0,
            DEFAULT_PAGE_SIZE,
        ))
        .expect_err("不存在的目录必须报错");

    assert_eq!(error.code, IpcErrorCode::NotFound);
    assert!(error.params.is_empty(), "错误参数不得夹带路径信息");
}

#[test]
fn reports_not_found_when_target_is_a_file() {
    let dir = temp_dir();
    let file = write_file(dir.path(), "计划.txt", 3);

    let service = ListingService::new();
    let error = service
        .page(&request_at(&file, SortKey::Name, SortDirection::Asc))
        .expect_err("文件不能当目录枚举");

    assert_eq!(error.code, IpcErrorCode::NotFound);
    assert_eq!(error.message_key, "ipc.error.notDirectory");
}

#[test]
fn entry_ids_are_unique_and_stable_across_requests() {
    let dir = temp_dir();
    write_file(dir.path(), "a.txt", 1);
    write_file(dir.path(), "b.txt", 1);

    let service = ListingService::new();
    let first = service
        .page(&request_at(dir.path(), SortKey::Name, SortDirection::Asc))
        .expect("第一次枚举");
    let second = service
        .page(&request_at(dir.path(), SortKey::Name, SortDirection::Asc))
        .expect("第二次枚举（命中缓存）");

    let first_ids: Vec<&str> = first
        .entries
        .iter()
        .map(|entry| entry.id.as_str())
        .collect();
    let second_ids: Vec<&str> = second
        .entries
        .iter()
        .map(|entry| entry.id.as_str())
        .collect();

    assert_eq!(first_ids, second_ids);
    assert_ne!(first_ids[0], first_ids[1]);
}

#[test]
fn cache_picks_up_entries_added_after_the_first_page() {
    let dir = temp_dir();
    write_file(dir.path(), "已有.txt", 1);

    let service = ListingService::new();
    let before = service
        .page(&request_at(dir.path(), SortKey::Name, SortDirection::Asc))
        .expect("初始枚举");
    assert_eq!(before.total, 1);

    // 目录 mtime 变化是缓存失效的依据；给它一个明确的更新窗口。
    std::thread::sleep(Duration::from_millis(20));
    write_file(dir.path(), "新增.txt", 1);

    let after = service
        .page(&request_at(dir.path(), SortKey::Name, SortDirection::Asc))
        .expect("目录变更后重新枚举");

    assert_eq!(after.total, 2);
    assert_eq!(
        names(&after),
        vec!["新增.txt", "已有.txt"],
        "补丁路径与全量扫描同一套排序：拼音序 新(xin) < 已(yi)（票 #162）"
    );
}

#[test]
fn filters_the_current_directory_without_touching_the_disk() {
    let dir = temp_dir();
    for name in [
        "Report 2026-Q4.pdf",
        "report draft.txt",
        "notes.md",
        "报告 😀.txt",
    ] {
        write_file(dir.path(), name, 1);
    }

    let service = ListingService::new();
    let page = service
        .page(&filtered_request_at(dir.path(), "REPORT"))
        .expect("大小写不敏感的子串过滤");

    assert_eq!(page.total, 2, "total 是命中数，不是目录条目数");
    assert_eq!(names(&page), vec!["Report 2026-Q4.pdf", "report draft.txt"]);

    let cjk = service
        .page(&filtered_request_at(dir.path(), "报告"))
        .expect("中文过滤词");
    assert_eq!(names(&cjk), vec!["报告 😀.txt"]);
}

#[test]
fn filter_tokens_must_all_match_and_paginate_over_matches() {
    let dir = temp_dir();
    for index in 0..5 {
        write_file(dir.path(), &format!("报告 {index}.txt"), index + 1);
    }
    write_file(dir.path(), "报告 附录.txt", 1);

    let service = ListingService::new();
    let mut request = filtered_request_at(dir.path(), "报告 txt");
    request.page = PageRequest {
        offset: 0,
        limit: 2,
    };

    let first = service.page(&request).expect("过滤分页");
    assert_eq!(first.total, 6);
    assert_eq!(first.entries.len(), 2);
    assert_eq!(first.next_offset, Some(2));

    request.page = PageRequest {
        offset: 4,
        limit: 2,
    };
    let last = service.page(&request).expect("过滤分页尾页");
    assert_eq!(last.total, 6);
    assert_eq!(
        names(&last),
        vec!["报告 4.txt", "报告 附录.txt"],
        "过滤后分页仍按名称自然序（数字在中文之前）"
    );
    assert_eq!(last.next_offset, None);
}

#[test]
fn filter_without_matches_reports_zero_total_and_never_leaks_all_entries() {
    let dir = temp_dir();
    for index in 0..3 {
        write_file(dir.path(), &format!("file-{index}.txt"), 1);
    }

    let service = ListingService::new();
    let page = service
        .page(&filtered_request_at(dir.path(), "找不到的名字"))
        .expect("无命中不是错误");

    assert_eq!(page.total, 0);
    assert!(page.entries.is_empty());
    assert_eq!(page.next_offset, None);
}

#[test]
fn blank_filter_behaves_like_no_filter_and_reuses_the_cache() {
    let dir = temp_dir();
    write_file(dir.path(), "一.txt", 1);
    write_file(dir.path(), "二.txt", 1);

    let service = ListingService::new();
    let unfiltered = service
        .page(&request_at(dir.path(), SortKey::Name, SortDirection::Asc))
        .expect("不过滤");
    let blank = service
        .page(&filtered_request_at(dir.path(), "   "))
        .expect("空白过滤词等同于不过滤");

    assert_eq!(blank.total, unfiltered.total);
    assert_eq!(names(&blank), names(&unfiltered));
    // 过滤词不参与缓存键：换过滤词不该让目录重新扫描（同一批 id 原样返回）。
    assert_eq!(
        blank
            .entries
            .iter()
            .map(|entry| entry.id.as_str())
            .collect::<Vec<_>>(),
        unfiltered
            .entries
            .iter()
            .map(|entry| entry.id.as_str())
            .collect::<Vec<_>>()
    );
}

/// 隐藏 / 系统属性的可见性口径（票 #232）：默认两者都不列出；打开「显示
/// 隐藏文件」只放行 hidden——受保护的系统文件仍隐藏（二级开关属 #299）。
#[cfg(windows)]
#[test]
fn hidden_files_follow_the_visibility_switch_and_system_files_stay_hidden() {
    fn set_attributes(path: &Path, flag: &str) {
        let output = std::process::Command::new("attrib")
            .arg(flag)
            .arg(path)
            .output()
            .expect("attrib 必须可用");
        assert!(output.status.success(), "attrib {flag} 失败: {path:?}");
    }

    let dir = temp_dir();
    write_file(dir.path(), "普通.txt", 1);
    let hidden = write_file(dir.path(), "隐藏.txt", 1);
    let system = write_file(dir.path(), "系统.txt", 1);
    set_attributes(&hidden, "+H");
    set_attributes(&system, "+S");

    let service = ListingService::new();
    let default_view = service
        .page(&request_at(dir.path(), SortKey::Name, SortDirection::Asc))
        .expect("默认视图");
    assert_eq!(names(&default_view), vec!["普通.txt"]);

    let mut request = request_at(dir.path(), SortKey::Name, SortDirection::Asc);
    request.show_hidden = true;
    let with_hidden = service.page(&request).expect("显示隐藏文件");
    assert_eq!(names(&with_hidden), vec!["普通.txt", "隐藏.txt"]);
    assert_eq!(with_hidden.total, 2);
    assert_ne!(
        with_hidden.revision, default_view.revision,
        "口径不同 = 不同快照，指纹必须分开"
    );

    // 过滤与可见性组合：过滤只在当前口径的命中集里找，默认视图搜不到隐藏条目。
    let mut filtered = filtered_request_at(dir.path(), "隐藏");
    assert_eq!(
        service.page(&filtered).expect("默认视图过滤").total,
        0,
        "默认视图里隐藏条目根本不存在，过滤词不该把它捞出来"
    );
    filtered.show_hidden = true;
    assert_eq!(
        service.page(&filtered).expect("显示隐藏后过滤").total,
        1,
        "打开显示隐藏文件后同一过滤词必须命中"
    );
}
