//! IPC 契约快照测试。
//!
//! `tests/fixtures/` 下的 JSON 同时被 `src/ipc/contract.test.ts` 引用：
//! Rust 序列化形状变了 → 本测试红；只改 fixture 不同步 TS 镜像 → TS 测试红。
//! 契约变更是主动决策，两步都要走。

use buddyx_lib::contract::{
    BrowserHome, DEFAULT_PAGE_SIZE, DirListingPage, DirListingRequest, DirTarget, EntryKind,
    EntrySummary, FailureKind, FileOperationRequest, MAX_PAGE_SIZE, MAX_SEGMENT_DEPTH,
    MutationKind, MutationOutcome, NavigationTargetView, OperationAccepted, OperationEntry,
    OperationFailure, OperationKind, OperationProgress, PageRequest, QuickAccessEntry,
    RestoreRename, RootDescriptor, SortDirection, SortKey, SortSpec, TransactionState, UndoKind,
    UndoOutcome, UndoState,
};

const REQUEST_FIXTURE: &str = include_str!("fixtures/dir_listing_request.json");
const PAGE_FIXTURE: &str = include_str!("fixtures/dir_listing_page.json");
const LIMITS_FIXTURE: &str = include_str!("fixtures/contract_limits.json");
const HOME_FIXTURE: &str = include_str!("fixtures/browser_home.json");
const VIEW_FIXTURE: &str = include_str!("fixtures/navigation_target_view.json");
const OPERATION_REQUEST_FIXTURE: &str = include_str!("fixtures/file_operation_request.json");
const OPERATION_PROGRESS_FIXTURE: &str = include_str!("fixtures/operation_progress.json");
const OPERATION_ACCEPTED_FIXTURE: &str = include_str!("fixtures/operation_accepted.json");
const MUTATION_OUTCOME_FIXTURE: &str = include_str!("fixtures/mutation_outcome.json");
const UNDO_OUTCOME_FIXTURE: &str = include_str!("fixtures/undo_outcome.json");
const UNDO_STATE_FIXTURE: &str = include_str!("fixtures/undo_state.json");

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

fn sample_operation_request() -> FileOperationRequest {
    FileOperationRequest {
        operation_id: "op-1".to_owned(),
        kind: OperationKind::Copy,
        source: DirTarget {
            root_id: "drive-c".to_owned(),
            segments: vec!["Users".to_owned(), "示例 用户".to_owned()],
        },
        destination: DirTarget {
            root_id: "drive-c".to_owned(),
            segments: vec![
                "Users".to_owned(),
                "示例 用户".to_owned(),
                "归档".to_owned(),
            ],
        },
        entries: vec![
            OperationEntry {
                id: "a1b2c3d4e5f60718".to_owned(),
                name: "项目资料".to_owned(),
            },
            OperationEntry {
                id: "f0e1d2c3b4a59687".to_owned(),
                name: "report 😀 2026.pdf".to_owned(),
            },
        ],
    }
}

fn sample_operation_progress() -> OperationProgress {
    OperationProgress {
        operation_id: "op-1".to_owned(),
        kind: OperationKind::Move,
        state: TransactionState::PartiallyCompleted,
        completed: 1,
        failed: 1,
        total: 2,
        current_name: String::new(),
        failures: vec![OperationFailure {
            entry_id: "a1b2c3d4e5f60718".to_owned(),
            name: "项目资料".to_owned(),
            kind: FailureKind::FileLocked,
            message_key: "ipc.error.operation.fileLocked".to_owned(),
            holder: Some("explorer.exe".to_owned()),
        }],
    }
}

#[test]
fn file_operation_request_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_operation_request()).expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        OPERATION_REQUEST_FIXTURE,
        "file_operation_request.json",
    );
}

#[test]
fn operation_progress_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_operation_progress()).expect("进度必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        OPERATION_PROGRESS_FIXTURE,
        "operation_progress.json",
    );
}

#[test]
fn operation_accepted_serialization_matches_snapshot() {
    let accepted = OperationAccepted {
        operation_id: "op-1".to_owned(),
        total: 2,
    };
    let json = serde_json::to_string_pretty(&accepted).expect("回执必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        OPERATION_ACCEPTED_FIXTURE,
        "operation_accepted.json",
    );
}

fn sample_mutation_outcome() -> MutationOutcome {
    MutationOutcome {
        kind: MutationKind::Delete,
        completed: 1,
        skipped: 1,
        failures: vec![OperationFailure {
            entry_id: "a1b2c3d4e5f60718".to_owned(),
            name: "项目资料".to_owned(),
            kind: FailureKind::FileLocked,
            message_key: "ipc.error.operation.fileLocked".to_owned(),
            holder: Some("explorer.exe".to_owned()),
        }],
        created_name: None,
    }
}

fn sample_undo_outcome() -> UndoOutcome {
    UndoOutcome {
        kind: UndoKind::Delete,
        completed: 1,
        skipped: 0,
        failures: Vec::new(),
        renames: vec![RestoreRename {
            from: "报告.txt".to_owned(),
            to: "报告 (冲突恢复).txt".to_owned(),
        }],
        state: UndoState {
            can_undo: false,
            depth: 0,
            capacity: 20,
        },
    }
}

#[test]
fn mutation_outcome_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_mutation_outcome()).expect("变更结果必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        MUTATION_OUTCOME_FIXTURE,
        "mutation_outcome.json",
    );
}

#[test]
fn undo_outcome_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_undo_outcome()).expect("撤销结果必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        UNDO_OUTCOME_FIXTURE,
        "undo_outcome.json",
    );
}

#[test]
fn undo_state_serialization_matches_snapshot() {
    let state = UndoState {
        can_undo: true,
        depth: 3,
        capacity: 20,
    };
    let json = serde_json::to_string_pretty(&state).expect("撤销栈状态必须可序列化");
    assert_snapshot(&format!("{json}\n"), UNDO_STATE_FIXTURE, "undo_state.json");
}

#[test]
fn undo_and_mutation_results_expose_no_path_field() {
    for json in [
        serde_json::to_value(sample_mutation_outcome()).expect("可序列化"),
        serde_json::to_value(sample_undo_outcome()).expect("可序列化"),
    ] {
        let text = json.to_string();
        assert!(
            !text.contains("path"),
            "红线：变更/撤销结果不得出现 path 字段"
        );
        assert!(
            !text.contains("C:\\\\"),
            "红线：变更/撤销结果不得夹带盘符路径"
        );
    }
}

#[test]
fn operation_request_exposes_no_path_field() {
    let json = serde_json::to_value(sample_operation_request()).expect("请求必须可序列化");
    for key in json.as_object().expect("请求必须是对象").keys() {
        assert!(
            !key.to_lowercase().contains("path"),
            "红线：操作请求不得出现路径字段 `{key}`"
        );
    }
    let entries = json["entries"].as_array().expect("entries 必须是数组");
    for entry in entries {
        for key in entry.as_object().expect("条目必须是对象").keys() {
            assert!(
                !key.to_lowercase().contains("path"),
                "红线：操作条目不得出现路径字段 `{key}`"
            );
        }
    }
}

#[test]
fn operation_progress_exposes_no_path_field() {
    let json = serde_json::to_value(sample_operation_progress()).expect("进度必须可序列化");
    let text = json.to_string();
    assert!(!text.contains("path"), "红线：进度对象不得出现 path 字段");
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
