//! IPC 契约快照测试。
//!
//! `tests/fixtures/` 下的 JSON 同时被 `src/ipc/contract.test.ts` 引用：
//! Rust 序列化形状变了 → 本测试红；只改 fixture 不同步 TS 镜像 → TS 测试红。
//! 契约变更是主动决策，两步都要走。

use buddyx_lib::contract::{
    BrowserHome, DEFAULT_PAGE_SIZE, DirListingPage, DirListingRequest, DirTarget, EntryKind,
    EntrySummary, MAX_PAGE_SIZE, MAX_SEGMENT_DEPTH, NavigationTargetView, PageRequest,
    QuickAccessEntry, RootDescriptor, SortDirection, SortKey, SortSpec,
};

const REQUEST_FIXTURE: &str = include_str!("fixtures/dir_listing_request.json");
const PAGE_FIXTURE: &str = include_str!("fixtures/dir_listing_page.json");
const LIMITS_FIXTURE: &str = include_str!("fixtures/contract_limits.json");
const HOME_FIXTURE: &str = include_str!("fixtures/browser_home.json");
const VIEW_FIXTURE: &str = include_str!("fixtures/navigation_target_view.json");

fn sample_request() -> DirListingRequest {
    DirListingRequest {
        target: DirTarget {
            root_id: "drive-local".to_owned(),
            segments: vec![
                "Users".to_owned(),
                "示例 用户".to_owned(),
                "Documents".to_owned(),
            ],
        },
        page: PageRequest {
            offset: 0,
            limit: DEFAULT_PAGE_SIZE,
        },
        sort: SortSpec {
            key: SortKey::Name,
            direction: SortDirection::Asc,
        },
    }
}

fn sample_page() -> DirListingPage {
    DirListingPage {
        entries: vec![
            EntrySummary {
                id: "e-01".to_owned(),
                name: "项目资料".to_owned(),
                kind: EntryKind::Directory,
                size_bytes: None,
                modified_at_ms: Some(1_796_112_000_000),
                is_placeholder: false,
            },
            EntrySummary {
                id: "e-02".to_owned(),
                name: "report 2026-Q4.pdf".to_owned(),
                kind: EntryKind::File,
                size_bytes: Some(2_483_921),
                modified_at_ms: Some(1_796_025_600_000),
                is_placeholder: true,
            },
        ],
        total: 137,
        next_offset: Some(2),
    }
}

fn sample_home() -> BrowserHome {
    BrowserHome {
        roots: vec![
            RootDescriptor {
                id: "drive-c".to_owned(),
                label: "C:".to_owned(),
            },
            RootDescriptor {
                id: "drive-d".to_owned(),
                label: "D:".to_owned(),
            },
        ],
        initial_target: Some(DirTarget {
            root_id: "drive-c".to_owned(),
            segments: vec!["Users".to_owned(), "示例 用户".to_owned()],
        }),
        quick_access: vec![
            QuickAccessEntry {
                id: "quick-home".to_owned(),
                label_key: "browser.sidebar.home".to_owned(),
                target: DirTarget {
                    root_id: "drive-c".to_owned(),
                    segments: vec!["Users".to_owned(), "示例 用户".to_owned()],
                },
            },
            QuickAccessEntry {
                id: "quick-desktop".to_owned(),
                label_key: "browser.sidebar.desktop".to_owned(),
                target: DirTarget {
                    root_id: "drive-c".to_owned(),
                    segments: vec![
                        "Users".to_owned(),
                        "示例 用户".to_owned(),
                        "Desktop".to_owned(),
                    ],
                },
            },
        ],
    }
}

fn sample_view() -> NavigationTargetView {
    NavigationTargetView {
        target: DirTarget {
            root_id: "drive-c".to_owned(),
            segments: vec!["Users".to_owned(), "示例 用户".to_owned()],
        },
        display_path: "C:\\Users\\示例 用户".to_owned(),
    }
}

/// 快照按 JSON 语义比较，不把检出时的换行符差异算成契约变更。
/// Windows 上 `core.autocrlf=true` 会把 fixture 检出成 CRLF，而 `serde_json::to_string_pretty`
/// 只会产出 LF——不归一化的话，同一份代码在本机能过、在另一个 checkout 就红。
fn normalize_eol(text: &str) -> String {
    text.replace("\r\n", "\n")
}

fn assert_snapshot(actual: &str, expected: &str, fixture: &str) {
    let expected = normalize_eol(expected);
    assert_eq!(
        actual,
        expected.as_str(),
        "契约快照不一致（{fixture}）。契约变更属主动决策：同步改 src/ipc/contract.ts \
         与该 fixture，再跑 pnpm test / pnpm test:rust。"
    );
}

#[test]
fn request_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_request()).expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        REQUEST_FIXTURE,
        "dir_listing_request.json",
    );
}

#[test]
fn page_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_page()).expect("结果页必须可序列化");
    assert_snapshot(&format!("{json}\n"), PAGE_FIXTURE, "dir_listing_page.json");
}

#[test]
fn browser_home_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_home()).expect("启动信息必须可序列化");
    assert_snapshot(&format!("{json}\n"), HOME_FIXTURE, "browser_home.json");
}

#[test]
fn navigation_target_view_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_view()).expect("地址栏结果必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        VIEW_FIXTURE,
        "navigation_target_view.json",
    );
}

#[test]
fn paging_limits_match_snapshot() {
    let json = serde_json::json!({
        "maxPageSize": MAX_PAGE_SIZE,
        "defaultPageSize": DEFAULT_PAGE_SIZE,
        "maxSegmentDepth": MAX_SEGMENT_DEPTH,
    });
    let pretty = serde_json::to_string_pretty(&json).expect("上限值必须可序列化");
    assert_snapshot(
        &format!("{pretty}\n"),
        LIMITS_FIXTURE,
        "contract_limits.json",
    );
}

#[test]
fn page_entries_expose_no_path_field() {
    let json = serde_json::to_value(sample_page()).expect("结果页必须可序列化");
    let entries = json["entries"].as_array().expect("entries 必须是数组");

    for entry in entries {
        for key in entry.as_object().expect("条目必须是对象").keys() {
            assert!(
                !key.to_lowercase().contains("path"),
                "红线：条目 DTO 不得出现路径字段 `{key}`"
            );
        }
    }
}

#[test]
fn request_exposes_no_path_field() {
    let json = serde_json::to_value(sample_request()).expect("请求必须可序列化");
    let target = json["target"].as_object().expect("target 必须是对象");

    for key in target.keys() {
        assert!(
            !key.to_lowercase().contains("path"),
            "红线：请求 DTO 不得出现路径字段 `{key}`"
        );
    }
}
