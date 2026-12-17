//! IPC 契约快照测试。
//!
//! `tests/fixtures/` 下的 JSON 同时被 `src/ipc/contract.test.ts` 引用：
//! Rust 序列化形状变了 → 本测试红；只改 fixture 不同步 TS 镜像 → TS 测试红。
//! 契约变更是主动决策，两步都要走。

use buddyx_lib::contract::{
    AppLanguage, AppPreferences, BrowserHome, ClipboardCopyOutcome, ClipboardPasteOutcome,
    ClipboardPasteRequest, ConflictEntry, ConflictProbe, ConflictResolution, CreateFolderRequest,
    DEFAULT_PAGE_SIZE, DRAG_REGISTRY_CAPACITY, DRAG_SUMMARY_NAME_LIMIT, DeleteProbe, DeleteRequest,
    DensityPreference, DirListingPage, DirListingRequest, DirTarget, DirectoryChange,
    DragDropPosition, DragEffect, DragInSummary, DropPathsRequest, EntryIcon, EntryIconRequest,
    EntryKind, EntryPathsOutcome, EntryPreview, EntryPreviewRequest, EntryPropertiesRequest,
    EntrySummary, ExternalToolView, FailureKind, FileOperationRequest, IpcError,
    LaunchExternalToolRequest, MAX_FILTER_LEN, MAX_PAGE_SIZE, MAX_SEGMENT_DEPTH, MutationKind,
    MutationOutcome, NavigationTargetView, OpenEntryRequest, OpenOutcome, OpenOutcomeKind,
    OperationAccepted, OperationEntry, OperationFailure, OperationKind, OperationProgress,
    PageRequest, PickProgramOutcome, PreviewKind, PropertiesAccepted, QuickAccessEntry,
    RenameRequest, RestoreRename, RootDescriptor, RootKind, STAGING_MAX_AGE_DAYS,
    STAGING_MAX_BYTES, STAGING_MAX_ITEMS, SortDirection, SortKey, SortSpec, SourceSelectionRequest,
    StartDragAccepted, StorageMedium, TransactionState, UNDO_STEP_MAX_BYTES, UNDO_STEP_MAX_ITEMS,
    UndoKind, UndoOutcome, UndoState, UpdateAvailability, UpdateCheckResult, UpdateDownloadEvent,
    UpdateDownloadEventKind, UpdateFailure, UpdateFailureStage, ViewModePreference, ViewRange,
};

const REQUEST_FIXTURE: &str = include_str!("fixtures/dir_listing_request.json");
const PAGE_FIXTURE: &str = include_str!("fixtures/dir_listing_page.json");
const ICON_REQUEST_FIXTURE: &str = include_str!("fixtures/entry_icon_request.json");
const ICON_FIXTURE: &str = include_str!("fixtures/entry_icon.json");
const PREVIEW_REQUEST_FIXTURE: &str = include_str!("fixtures/entry_preview_request.json");
const PREVIEW_FIXTURE: &str = include_str!("fixtures/entry_preview.json");
const LIMITS_FIXTURE: &str = include_str!("fixtures/contract_limits.json");
const HOME_FIXTURE: &str = include_str!("fixtures/browser_home.json");
const VIEW_FIXTURE: &str = include_str!("fixtures/navigation_target_view.json");
const DIRECTORY_CHANGE_FIXTURE: &str = include_str!("fixtures/directory_change.json");
const DRAG_IN_SUMMARY_FIXTURE: &str = include_str!("fixtures/drag_in_summary.json");
const DROP_PATHS_REQUEST_FIXTURE: &str = include_str!("fixtures/drop_paths_request.json");
const SOURCE_SELECTION_REQUEST_FIXTURE: &str =
    include_str!("fixtures/source_selection_request.json");
const SOURCE_SELECTION_REQUEST_RANGE_FIXTURE: &str =
    include_str!("fixtures/source_selection_request_range.json");
const START_DRAG_ACCEPTED_FIXTURE: &str = include_str!("fixtures/start_drag_accepted.json");
const CLIPBOARD_COPY_OUTCOME_FIXTURE: &str = include_str!("fixtures/clipboard_copy_outcome.json");
const CLIPBOARD_PASTE_REQUEST_FIXTURE: &str = include_str!("fixtures/clipboard_paste_request.json");
const CLIPBOARD_PASTE_OUTCOME_FIXTURE: &str = include_str!("fixtures/clipboard_paste_outcome.json");
const OPEN_ENTRY_REQUEST_FIXTURE: &str = include_str!("fixtures/open_entry_request.json");
const OPEN_ENTRY_REQUEST_EXTERNAL_FIXTURE: &str =
    include_str!("fixtures/open_entry_request_external.json");
const OPEN_OUTCOME_FIXTURE: &str = include_str!("fixtures/open_outcome.json");
const EXTERNAL_TOOL_VIEW_FIXTURE: &str = include_str!("fixtures/external_tool_view.json");
const PICK_PROGRAM_OUTCOME_FIXTURE: &str = include_str!("fixtures/pick_program_outcome.json");
const LAUNCH_EXTERNAL_TOOL_REQUEST_FIXTURE: &str =
    include_str!("fixtures/launch_external_tool_request.json");
const ENTRY_PROPERTIES_REQUEST_FIXTURE: &str =
    include_str!("fixtures/entry_properties_request.json");
const PROPERTIES_ACCEPTED_FIXTURE: &str = include_str!("fixtures/properties_accepted.json");
const ENTRY_PATHS_OUTCOME_FIXTURE: &str = include_str!("fixtures/entry_paths_outcome.json");
const OPERATION_REQUEST_FIXTURE: &str = include_str!("fixtures/file_operation_request.json");
const OPERATION_PROGRESS_FIXTURE: &str = include_str!("fixtures/operation_progress.json");
const OPERATION_ACCEPTED_FIXTURE: &str = include_str!("fixtures/operation_accepted.json");
const MUTATION_OUTCOME_FIXTURE: &str = include_str!("fixtures/mutation_outcome.json");
const UNDO_OUTCOME_FIXTURE: &str = include_str!("fixtures/undo_outcome.json");
const UNDO_STATE_FIXTURE: &str = include_str!("fixtures/undo_state.json");
const DELETE_REQUEST_FIXTURE: &str = include_str!("fixtures/delete_request.json");
const DELETE_REQUEST_RANGE_FIXTURE: &str = include_str!("fixtures/delete_request_range.json");
const OPERATION_REQUEST_RANGE_FIXTURE: &str =
    include_str!("fixtures/file_operation_request_range.json");
const RENAME_REQUEST_FIXTURE: &str = include_str!("fixtures/rename_request.json");
const CREATE_FOLDER_REQUEST_FIXTURE: &str = include_str!("fixtures/create_folder_request.json");
const IPC_ERROR_FIXTURE: &str = include_str!("fixtures/ipc_error.json");
const CONFLICT_PROBE_FIXTURE: &str = include_str!("fixtures/conflict_probe.json");
const DELETE_PROBE_FIXTURE: &str = include_str!("fixtures/delete_probe.json");
const APP_PREFERENCES_FIXTURE: &str = include_str!("fixtures/app_preferences.json");
const UPDATE_CHECK_RESULT_FIXTURE: &str = include_str!("fixtures/update_check_result.json");
const UPDATE_DOWNLOAD_EVENT_FIXTURE: &str = include_str!("fixtures/update_download_event.json");
const UPDATE_FAILURE_FIXTURE: &str = include_str!("fixtures/update_failure.json");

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
        filter: Some("报告 😀".to_owned()),
        show_hidden: false,
    }
}

fn sample_page() -> DirListingPage {
    DirListingPage {
        entries: vec![
            // e-01 带本地化名（#162）：zh-CN 下 Documents 目录显示「文档」，
            // 排序/过滤跟随 label，路径操作仍用 name。
            EntrySummary {
                id: "e-01".to_owned(),
                name: "Documents".to_owned(),
                label: Some("文档".to_owned()),
                kind: EntryKind::Directory,
                size_bytes: None,
                modified_at_ms: Some(1_796_112_000_000),
                is_placeholder: false,
                is_symlink: false,
            },
            EntrySummary {
                id: "e-02".to_owned(),
                name: "report 2026-Q4.pdf".to_owned(),
                label: None,
                kind: EntryKind::File,
                size_bytes: Some(2_483_921),
                modified_at_ms: Some(1_796_025_600_000),
                is_placeholder: true,
                is_symlink: false,
            },
        ],
        total: 137,
        next_offset: Some(2),
        revision: "9f2c1a7b4e6d8035".to_owned(),
    }
}

fn sample_icon_request() -> EntryIconRequest {
    EntryIconRequest {
        entry_id: "a1b2c3d4e5f60718".to_owned(),
    }
}

fn sample_icon() -> EntryIcon {
    EntryIcon {
        entry_id: "a1b2c3d4e5f60718".to_owned(),
        width: 2,
        height: 2,
        rgba: vec![
            255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
        ],
        is_fallback: false,
    }
}

fn sample_preview_request() -> EntryPreviewRequest {
    EntryPreviewRequest {
        entry_id: "a1b2c3d4e5f60718".to_owned(),
    }
}

fn sample_preview() -> EntryPreview {
    EntryPreview {
        entry_id: "a1b2c3d4e5f60718".to_owned(),
        name: "示例.png".to_owned(),
        kind: PreviewKind::Image,
        mime: "image/png".to_owned(),
        payload_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==".to_owned(),
        size_bytes: 70,
        truncated: false,
    }
}

fn sample_home() -> BrowserHome {
    BrowserHome {
        roots: vec![
            RootDescriptor {
                id: "drive-c".to_owned(),
                label: "C:".to_owned(),
                kind: RootKind::Drive,
            },
            RootDescriptor {
                id: "drive-d".to_owned(),
                label: "D:".to_owned(),
                kind: RootKind::Drive,
            },
            // UNC 共享根：标识是不透明编码，展示文案是用户可读的完整地址。
            RootDescriptor {
                id: "unc-6e61735c7368617265".to_owned(),
                label: "\\\\nas\\share".to_owned(),
                kind: RootKind::Unc,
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

fn sample_app_preferences() -> AppPreferences {
    AppPreferences {
        density: DensityPreference::Compact,
        default_sort: SortSpec {
            key: SortKey::Modified,
            direction: SortDirection::Desc,
        },
        language: AppLanguage::EnUs,
        sidebar_visible: false,
        default_view: ViewModePreference::Columns,
        parallel_copy: true,
        show_hidden: true,
    }
}

fn sample_view() -> NavigationTargetView {
    NavigationTargetView {
        target: DirTarget {
            root_id: "drive-c".to_owned(),
            segments: vec!["Users".to_owned(), "示例 用户".to_owned()],
        },
        root: RootDescriptor {
            id: "drive-c".to_owned(),
            label: "C:".to_owned(),
            kind: RootKind::Drive,
        },
        display_path: "C:\\Users\\示例 用户".to_owned(),
    }
}

fn sample_directory_change() -> DirectoryChange {
    DirectoryChange {
        changed: vec![sample_target()],
        degraded: vec![DirTarget {
            root_id: "drive-z".to_owned(),
            segments: vec!["备份".to_owned()],
        }],
    }
}

fn sample_drag_in_summary() -> DragInSummary {
    DragInSummary {
        handles: vec!["d0:1a2b3c4d".to_owned(), "d1:e5f60718".to_owned()],
        count: 2,
        names: vec!["项目资料".to_owned(), "report 😀 2026.pdf".to_owned()],
        contains_directory: true,
        cross_volume: false,
        position: DragDropPosition { x: 512.0, y: 384.0 },
        suggested_effect: DragEffect::Copy,
    }
}

fn sample_drop_paths_request() -> DropPathsRequest {
    DropPathsRequest {
        operation_id: "op-drop-1".to_owned(),
        destination: sample_target(),
        handles: vec!["d0:1a2b3c4d".to_owned()],
        effect: DragEffect::Move,
    }
}

/// 对外拖出 / OS 剪贴板共用同一份源选择描述（票 #205）。
fn sample_source_selection() -> SourceSelectionRequest {
    SourceSelectionRequest {
        source: sample_target(),
        entries: sample_operation_request().entries,
        range: None,
    }
}

/// 区间形态的源选择（票 #33 同口径）：无过滤词的视图，单行选区。
fn sample_source_selection_range() -> SourceSelectionRequest {
    SourceSelectionRequest {
        source: sample_target(),
        entries: Vec::new(),
        range: Some(ViewRange {
            start: 40,
            end: 40,
            expected_total: 137,
            expected_revision: "9f2c1a7b4e6d8035".to_owned(),
            sort: SortSpec {
                key: SortKey::Name,
                direction: SortDirection::Asc,
            },
            filter: None,
            show_hidden: false,
        }),
    }
}

fn sample_start_drag_accepted() -> StartDragAccepted {
    StartDragAccepted { total: 2 }
}

fn sample_clipboard_copy_outcome() -> ClipboardCopyOutcome {
    ClipboardCopyOutcome {
        total: 2,
        os_clipboard: true,
    }
}

/// 剪贴板粘贴请求（票 #336）：只有 Transaction 标识与逻辑目标。
fn sample_clipboard_paste_request() -> ClipboardPasteRequest {
    ClipboardPasteRequest {
        operation_id: "op-paste-1".to_owned(),
        destination: sample_target(),
    }
}

/// 剪贴板粘贴回执（票 #336）：剪切粘贴受理后回传归一效果。
fn sample_clipboard_paste_outcome() -> ClipboardPasteOutcome {
    ClipboardPasteOutcome {
        operation_id: "op-paste-1".to_owned(),
        total: 2,
        effect: DragEffect::Move,
    }
}

/// 文件打开请求的默认形态（票 #188）：`.url` 第一跳还没确认。
fn sample_open_entry_request() -> OpenEntryRequest {
    OpenEntryRequest {
        target: sample_target(),
        entry: OperationEntry {
            id: "a1b2c3d4e5f60718".to_owned(),
            name: "季度汇报.docx".to_owned(),
        },
        allow_external: false,
    }
}

/// 外部工具视图（票 #120）：只有不透明引用 + 展示名 + 模板，没有路径。
fn sample_external_tool_view() -> ExternalToolView {
    ExternalToolView {
        program_ref: "prog-19ab3c4d5e6f0123".to_owned(),
        display_name: "代码编辑器.exe".to_owned(),
        arg_template: "--folder {dir} {file}".to_owned(),
    }
}

/// 选程序回执（票 #120）：真实路径留在 Rust，不进这个结构。
fn sample_pick_program_outcome() -> PickProgramOutcome {
    PickProgramOutcome {
        program_ref: "prog-19ab3c4d5e6f0124".to_owned(),
        display_name: "终端.exe".to_owned(),
    }
}

/// 启动请求（票 #120）：只带引用与目标/条目逻辑标识。
fn sample_launch_external_tool_request() -> LaunchExternalToolRequest {
    LaunchExternalToolRequest {
        program_ref: "prog-19ab3c4d5e6f0123".to_owned(),
        target: sample_target(),
        entries: vec![OperationEntry {
            id: "a1b2c3d4e5f60718".to_owned(),
            name: "季度汇报.docx".to_owned(),
        }],
    }
}

/// 二次确认形态：前端确认 `.url` 外链后带 `allowExternal` 重发。
fn sample_open_entry_request_external() -> OpenEntryRequest {
    OpenEntryRequest {
        target: sample_target(),
        entry: OperationEntry {
            id: "f0e1d2c3b4a59687".to_owned(),
            name: "收藏导航.url".to_owned(),
        },
        allow_external: true,
    }
}

fn sample_open_outcome() -> OpenOutcome {
    OpenOutcome {
        result: OpenOutcomeKind::NeedsExternalConfirm,
        url: Some("https://example.com/handbook".to_owned()),
    }
}

/// 条目属性请求（票 #200）：单条目，形状与打开请求一致但无确认标志。
fn sample_entry_properties_request() -> EntryPropertiesRequest {
    EntryPropertiesRequest {
        target: sample_target(),
        entry: OperationEntry {
            id: "a1b2c3d4e5f60718".to_owned(),
            name: "季度汇报.docx".to_owned(),
        },
    }
}

fn sample_properties_accepted() -> PropertiesAccepted {
    PropertiesAccepted {}
}

/// 复制路径回执（票 #200）：只有条目名清单，路径不上线（§7）。
fn sample_entry_paths_outcome() -> EntryPathsOutcome {
    EntryPathsOutcome {
        total: 2,
        os_clipboard: true,
        names: vec!["季度汇报.docx".to_owned(), "收藏导航.url".to_owned()],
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
fn icon_request_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_icon_request()).expect("取图请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        ICON_REQUEST_FIXTURE,
        "entry_icon_request.json",
    );
}

#[test]
fn icon_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_icon()).expect("取图结果必须可序列化");
    assert_snapshot(&format!("{json}\n"), ICON_FIXTURE, "entry_icon.json");
}

#[test]
fn preview_request_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_preview_request()).expect("预览请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        PREVIEW_REQUEST_FIXTURE,
        "entry_preview_request.json",
    );
}

#[test]
fn preview_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_preview()).expect("预览结果必须可序列化");
    assert_snapshot(&format!("{json}\n"), PREVIEW_FIXTURE, "entry_preview.json");
}

#[test]
fn preview_request_exposes_no_path_field() {
    // 票 #338 红线：请求只有不透明条目 id，没有任何路径 / 目录目标 / 名称片段。
    let json = serde_json::to_value(sample_preview_request()).expect("可序列化");
    let object = json.as_object().expect("预览请求必须是对象");
    assert_eq!(object.len(), 1, "预览请求只允许一个 entryId 字段");
    for key in object.keys() {
        assert!(
            !key.to_lowercase().contains("path"),
            "红线：预览请求不得出现路径字段 `{key}`"
        );
    }
    assert_eq!(sample_preview_request().validate(), Ok(()));
    for smuggled in ["C:\\Users\\a.png", "../secret.png", "folder\\a.png"] {
        let request = EntryPreviewRequest {
            entry_id: smuggled.to_owned(),
        };
        assert!(
            request.validate().is_err(),
            "路径样式字符串不得伪装成条目 id"
        );
    }
}

#[test]
fn icon_request_exposes_no_path_field() {
    // 票 #14 红线：请求只有不透明条目 id，没有任何路径 / 目录目标 / 名称片段。
    let json = serde_json::to_value(sample_icon_request()).expect("可序列化");
    let object = json.as_object().expect("取图请求必须是对象");
    assert_eq!(object.len(), 1, "取图请求只允许一个 entryId 字段");
    for key in object.keys() {
        assert!(
            !key.to_lowercase().contains("path"),
            "红线：取图请求不得出现路径字段 `{key}`"
        );
    }
    assert_eq!(
        sample_icon_request().validate(),
        Ok(()),
        "16 位十六进制 id 合法"
    );
    for smuggled in ["C:\\Users\\a.png", "../secret.png", "folder\\a.png"] {
        let request = EntryIconRequest {
            entry_id: smuggled.to_owned(),
        };
        assert!(
            request.validate().is_err(),
            "路径样式字符串不得伪装成条目 id：{smuggled}"
        );
    }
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
fn directory_change_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_directory_change()).expect("目录变化事件必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        DIRECTORY_CHANGE_FIXTURE,
        "directory_change.json",
    );
}

#[test]
fn directory_change_exposes_no_path_field() {
    let json = serde_json::to_value(sample_directory_change()).expect("可序列化");
    let text = json.to_string().to_lowercase();
    assert!(
        !text.contains("path"),
        "红线：目录变化事件只带逻辑目标，不得出现路径字段"
    );
    assert!(
        !text.contains("c:\\\\") && !text.contains("c:/"),
        "红线：目录变化事件不得夹带盘符路径"
    );
}

#[test]
fn drag_in_summary_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_drag_in_summary()).expect("摘要必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        DRAG_IN_SUMMARY_FIXTURE,
        "drag_in_summary.json",
    );
}

#[test]
fn drop_paths_request_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_drop_paths_request()).expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        DROP_PATHS_REQUEST_FIXTURE,
        "drop_paths_request.json",
    );
}

#[test]
fn drag_payloads_expose_no_path_field() {
    // 票 #206 红线：拖入摘要与落盘请求只有句柄 + 逻辑目标，真实路径绝不过 IPC。
    // 名字里带 handles 的字段也不含路径片段——句柄是 d<序号>:<8 位十六进制> 令牌。
    for json in [
        serde_json::to_value(sample_drag_in_summary()).expect("摘要可序列化"),
        serde_json::to_value(sample_drop_paths_request()).expect("请求可序列化"),
        serde_json::to_value(sample_source_selection()).expect("请求可序列化"),
        serde_json::to_value(sample_source_selection_range()).expect("请求可序列化"),
    ] {
        let text = json.to_string();
        assert!(
            !text.to_lowercase().contains("path"),
            "红线：拖拽载荷不得出现路径字段"
        );
        assert!(
            !text.contains("c:\\\\") && !text.contains("c:/"),
            "红线：拖拽载荷不得夹带盘符路径"
        );
    }
    let summary = serde_json::to_value(sample_drag_in_summary()).expect("摘要可序列化");
    for name in summary["names"].as_array().expect("names 必须是数组") {
        let name = name.as_str().expect("名称必须是字符串");
        assert!(
            !name.contains('\\') && !name.contains('/') && !name.contains(':'),
            "红线：摘要名必须是名称片段，不得含路径分隔符：{name}"
        );
    }
}

#[test]
fn source_selection_request_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_source_selection()).expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        SOURCE_SELECTION_REQUEST_FIXTURE,
        "source_selection_request.json",
    );
}

#[test]
fn source_selection_request_range_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_source_selection_range()).expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        SOURCE_SELECTION_REQUEST_RANGE_FIXTURE,
        "source_selection_request_range.json",
    );
}

#[test]
fn start_drag_accepted_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_start_drag_accepted()).expect("回执必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        START_DRAG_ACCEPTED_FIXTURE,
        "start_drag_accepted.json",
    );
}

#[test]
fn clipboard_copy_outcome_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_clipboard_copy_outcome()).expect("回执必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        CLIPBOARD_COPY_OUTCOME_FIXTURE,
        "clipboard_copy_outcome.json",
    );
}

#[test]
fn clipboard_paste_request_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_clipboard_paste_request()).expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        CLIPBOARD_PASTE_REQUEST_FIXTURE,
        "clipboard_paste_request.json",
    );
    assert!(
        !json.contains("path"),
        "红线：粘贴请求不得携带任何路径字段（coding-standards §7）：{json}"
    );
}

#[test]
fn clipboard_paste_outcome_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_clipboard_paste_outcome()).expect("回执必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        CLIPBOARD_PASTE_OUTCOME_FIXTURE,
        "clipboard_paste_outcome.json",
    );
}

#[test]
fn source_selection_without_range_omits_the_key() {
    // 红线：`range` 为 None 时不出现在线上（票 #33 同口径）。
    let json = serde_json::to_value(sample_source_selection()).expect("请求可序列化");
    assert!(
        json.get("range").is_none(),
        "红线：源选择的清单形态不得新增 range 键：{json}"
    );
}

#[test]
fn open_entry_request_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_open_entry_request()).expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        OPEN_ENTRY_REQUEST_FIXTURE,
        "open_entry_request.json",
    );
}

#[test]
fn open_entry_request_external_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_open_entry_request_external())
        .expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        OPEN_ENTRY_REQUEST_EXTERNAL_FIXTURE,
        "open_entry_request_external.json",
    );
}

#[test]
fn external_tool_view_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_external_tool_view()).expect("视图必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        EXTERNAL_TOOL_VIEW_FIXTURE,
        "external_tool_view.json",
    );
    assert!(
        !json.contains("programPath") && !json.contains("path"),
        "红线：外部工具视图不得出现程序路径（coding-standards §7）"
    );
}

#[test]
fn pick_program_outcome_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_pick_program_outcome())
        .expect("选程序回执必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        PICK_PROGRAM_OUTCOME_FIXTURE,
        "pick_program_outcome.json",
    );
    assert!(
        !json.contains("path"),
        "红线：选程序回执不得带出路径（§6 目标分离 / §7）"
    );
}

#[test]
fn launch_external_tool_request_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_launch_external_tool_request())
        .expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        LAUNCH_EXTERNAL_TOOL_REQUEST_FIXTURE,
        "launch_external_tool_request.json",
    );
}

#[test]
fn open_outcome_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_open_outcome()).expect("回执必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        OPEN_OUTCOME_FIXTURE,
        "open_outcome.json",
    );
}

#[test]
fn open_outcome_without_url_omits_the_key() {
    // 红线：`url` 只在 needsExternalConfirm 时出现在线上，其余分类不带空键。
    let json = serde_json::to_value(OpenOutcome {
        result: OpenOutcomeKind::Opened,
        url: None,
    })
    .expect("回执可序列化");
    assert!(
        json.get("url").is_none(),
        "红线：打开回执无预览地址时不得出现 url 键：{json}"
    );
}

#[test]
fn open_entry_request_exposes_no_path_field() {
    // 票 #188 红线：请求只有逻辑目标 + 条目标识，路径拼装全在后端（coding-standards §7）。
    for request in [
        sample_open_entry_request(),
        sample_open_entry_request_external(),
    ] {
        let text = serde_json::to_value(&request)
            .expect("请求可序列化")
            .to_string()
            .to_lowercase();
        assert!(!text.contains("path"), "红线：打开请求不得出现路径字段");
        assert!(
            !text.contains("c:\\\\") && !text.contains("c:/"),
            "红线：打开请求不得夹带盘符路径"
        );
    }
    assert_eq!(sample_open_entry_request().validate(), Ok(()));
    assert_eq!(sample_open_entry_request_external().validate(), Ok(()));
    for smuggled in ["C:\\Users\\a.txt", "..\\secret.txt", "folder\\a.txt"] {
        let request = OpenEntryRequest {
            target: sample_target(),
            entry: OperationEntry {
                id: "a1b2c3d4e5f60718".to_owned(),
                name: smuggled.to_owned(),
            },
            allow_external: false,
        };
        assert!(
            request.validate().is_err(),
            "路径样式名称不得伪装成条目名：{smuggled}"
        );
    }
}

#[test]
fn entry_properties_request_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_entry_properties_request()).expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        ENTRY_PROPERTIES_REQUEST_FIXTURE,
        "entry_properties_request.json",
    );
}

#[test]
fn properties_accepted_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_properties_accepted()).expect("回执必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        PROPERTIES_ACCEPTED_FIXTURE,
        "properties_accepted.json",
    );
}

#[test]
fn entry_paths_outcome_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_entry_paths_outcome()).expect("回执必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        ENTRY_PATHS_OUTCOME_FIXTURE,
        "entry_paths_outcome.json",
    );
}

#[test]
fn entry_properties_request_exposes_no_path_field() {
    // 票 #200 红线：属性请求只有逻辑目标 + 条目标识，路径拼装全在后端（§7）。
    let text = serde_json::to_value(sample_entry_properties_request())
        .expect("请求可序列化")
        .to_string()
        .to_lowercase();
    assert!(!text.contains("path"), "红线：属性请求不得出现路径字段");
    assert!(
        !text.contains("c:\\\\") && !text.contains("c:/"),
        "红线：属性请求不得夹带盘符路径"
    );
    assert_eq!(sample_entry_properties_request().validate(), Ok(()));
    for smuggled in ["C:\\Users\\a.txt", "..\\secret.txt", "folder\\a.txt"] {
        let request = EntryPropertiesRequest {
            target: sample_target(),
            entry: OperationEntry {
                id: "a1b2c3d4e5f60718".to_owned(),
                name: smuggled.to_owned(),
            },
        };
        assert!(
            request.validate().is_err(),
            "路径样式名称不得伪装成条目名：{smuggled}"
        );
    }
}

#[test]
fn entry_paths_outcome_carries_names_only() {
    // 票 #200 红线：复制路径的回执只有条目名（列表展示名），不带路径——
    // 成功/失败与条目名是票面写死的回执面（§7）。
    let outcome = sample_entry_paths_outcome();
    let text = serde_json::to_value(&outcome)
        .expect("回执可序列化")
        .to_string()
        .to_lowercase();
    assert!(!text.contains("path"), "红线：复制路径回执不得出现路径字段");
    assert!(
        !text.contains("c:\\\\") && !text.contains("c:/"),
        "红线：复制路径回执不得夹带盘符路径"
    );
    for name in &outcome.names {
        assert!(
            !name.contains('\\') && !name.contains('/') && !name.contains(':'),
            "红线：回执条目名必须是名称片段，不得含路径分隔符：{name}"
        );
    }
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
        range: None,
        conflict_policy: Default::default(),
        allow_permanent_overwrite: false,
    }
}

/// 区间形态的操作请求（票 #33）：`entries` 为空、`range` 描述 source 视图的行号。
///
/// 旧前端只发 `entries`，新前端跨未加载页时改发 `range`；两种形状共用同一份
/// 契约，`range` 只在非空时出现，所以旧快照逐字节不变。
fn sample_operation_request_range() -> FileOperationRequest {
    FileOperationRequest {
        operation_id: "op-range".to_owned(),
        kind: OperationKind::Move,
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
        entries: Vec::new(),
        range: Some(ViewRange {
            start: 0,
            end: 99_999,
            expected_total: 100_000,
            expected_revision: "9f2c1a7b4e6d8035".to_owned(),
            sort: SortSpec {
                key: SortKey::Name,
                direction: SortDirection::Asc,
            },
            filter: Some("报告 😀".to_owned()),
            show_hidden: false,
        }),
        conflict_policy: Default::default(),
        allow_permanent_overwrite: false,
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
        undo_degraded: false,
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

fn sample_target() -> DirTarget {
    DirTarget {
        root_id: "drive-c".to_owned(),
        segments: vec![
            "Users".to_owned(),
            "示例 用户".to_owned(),
            "Documents".to_owned(),
        ],
    }
}

fn sample_delete_request() -> DeleteRequest {
    DeleteRequest {
        operation_id: "op-delete".to_owned(),
        target: sample_target(),
        entries: sample_operation_request().entries,
        range: None,
        allow_permanent: false,
    }
}

/// 区间形态的删除请求（票 #33）：无过滤词的视图，单行选区。
fn sample_delete_request_range() -> DeleteRequest {
    DeleteRequest {
        operation_id: "op-delete-range".to_owned(),
        target: sample_target(),
        entries: Vec::new(),
        range: Some(ViewRange {
            start: 40,
            end: 40,
            expected_total: 137,
            expected_revision: "9f2c1a7b4e6d8035".to_owned(),
            sort: SortSpec {
                key: SortKey::Name,
                direction: SortDirection::Asc,
            },
            filter: None,
            show_hidden: false,
        }),
        allow_permanent: false,
    }
}

fn sample_rename_request() -> RenameRequest {
    RenameRequest {
        target: sample_target(),
        entry: OperationEntry {
            id: "a1b2c3d4e5f60718".to_owned(),
            name: "draft.txt".to_owned(),
        },
        new_name: "final.txt".to_owned(),
    }
}

fn sample_create_folder_request() -> CreateFolderRequest {
    CreateFolderRequest {
        target: sample_target(),
        name: "新建文件夹".to_owned(),
    }
}

fn sample_ipc_error() -> IpcError {
    IpcError::contract_violation("ipc.error.operationEmpty").with_param("index", "1")
}

#[test]
fn delete_request_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_delete_request()).expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        DELETE_REQUEST_FIXTURE,
        "delete_request.json",
    );
}

#[test]
fn delete_request_range_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_delete_request_range()).expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        DELETE_REQUEST_RANGE_FIXTURE,
        "delete_request_range.json",
    );
}

#[test]
fn file_operation_request_range_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_operation_request_range()).expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        OPERATION_REQUEST_RANGE_FIXTURE,
        "file_operation_request_range.json",
    );
}

#[test]
fn explicit_entry_requests_still_serialize_without_a_range_key() {
    // 旧前端与旧快照看到的形状必须逐字节不变：`range` 为 None 时不出现在线上。
    for (name, json) in [
        (
            "delete",
            serde_json::to_value(sample_delete_request()).expect("可序列化"),
        ),
        (
            "operation",
            serde_json::to_value(sample_operation_request()).expect("可序列化"),
        ),
    ] {
        assert!(
            json.get("range").is_none(),
            "红线：{name} 的清单形态不得新增 range 键：{json}"
        );
    }
}

#[test]
fn rename_request_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_rename_request()).expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        RENAME_REQUEST_FIXTURE,
        "rename_request.json",
    );
}

#[test]
fn create_folder_request_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_create_folder_request()).expect("请求必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        CREATE_FOLDER_REQUEST_FIXTURE,
        "create_folder_request.json",
    );
}

#[test]
fn ipc_error_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_ipc_error()).expect("错误必须可序列化");
    assert_snapshot(&format!("{json}\n"), IPC_ERROR_FIXTURE, "ipc_error.json");
}

fn sample_conflict_probe() -> ConflictProbe {
    ConflictProbe {
        conflicts: vec![ConflictEntry {
            entry_id: "a1b2c3d4e5f60718".to_owned(),
            name: "项目资料".to_owned(),
        }],
        medium: StorageMedium::Fixed,
    }
}

fn sample_delete_probe() -> DeleteProbe {
    DeleteProbe {
        medium: StorageMedium::Removable,
        permanent: true,
    }
}

#[test]
fn conflict_probe_serialization_matches_snapshot() {
    let json =
        serde_json::to_string_pretty(&sample_conflict_probe()).expect("探测结果必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        CONFLICT_PROBE_FIXTURE,
        "conflict_probe.json",
    );
}

#[test]
fn delete_probe_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_delete_probe()).expect("探测结果必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        DELETE_PROBE_FIXTURE,
        "delete_probe.json",
    );
}

#[test]
fn app_preferences_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_app_preferences()).expect("偏好必须可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        APP_PREFERENCES_FIXTURE,
        "app_preferences.json",
    );
}

#[test]
fn mutation_requests_expose_no_path_field() {
    for (name, json) in [
        (
            "delete",
            serde_json::to_value(sample_delete_request()).expect("可序列化"),
        ),
        (
            "rename",
            serde_json::to_value(sample_rename_request()).expect("可序列化"),
        ),
        (
            "createFolder",
            serde_json::to_value(sample_create_folder_request()).expect("可序列化"),
        ),
    ] {
        let text = json.to_string();
        assert!(
            !text.to_lowercase().contains("path"),
            "红线：{name} 请求不得出现 path 字段"
        );
    }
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
fn range_requests_expose_no_path_field() {
    // 红线不变：区间只是行号 + 排序 + 过滤词，仍然不含任何路径字段。
    for (name, json) in [
        (
            "delete",
            serde_json::to_value(sample_delete_request_range()).expect("可序列化"),
        ),
        (
            "operation",
            serde_json::to_value(sample_operation_request_range()).expect("可序列化"),
        ),
    ] {
        let text = json.to_string().to_lowercase();
        assert!(
            !text.contains("path"),
            "红线：{name} 区间请求不得出现 path 字段"
        );
        assert!(
            !text.contains("c:\\\\") && !text.contains("c:/"),
            "红线：{name} 区间请求不得夹带盘符路径"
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
fn conflict_and_delete_probes_expose_no_path_field() {
    for json in [
        serde_json::to_value(sample_conflict_probe()).expect("探测结果可序列化"),
        serde_json::to_value(sample_delete_probe()).expect("探测结果可序列化"),
    ] {
        let text = json.to_string();
        assert!(
            !text.to_lowercase().contains("path"),
            "红线：探测结果不得出现路径字段"
        );
    }
}

#[test]
fn paging_limits_match_snapshot() {
    let json = serde_json::json!({
        "maxPageSize": MAX_PAGE_SIZE,
        "defaultPageSize": DEFAULT_PAGE_SIZE,
        "dragRegistryCapacity": DRAG_REGISTRY_CAPACITY,
        "dragSummaryNameLimit": DRAG_SUMMARY_NAME_LIMIT,
        "maxSegmentDepth": MAX_SEGMENT_DEPTH,
        "maxFilterLen": MAX_FILTER_LEN,
        "stagingMaxItems": STAGING_MAX_ITEMS,
        "stagingMaxBytes": STAGING_MAX_BYTES,
        "stagingMaxAgeDays": STAGING_MAX_AGE_DAYS,
        "undoStepMaxBytes": UNDO_STEP_MAX_BYTES,
        "undoStepMaxItems": UNDO_STEP_MAX_ITEMS,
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

// ── 票 #71：命令表面与枚举全变体锁 ──────────────────────────────
// 现有快照只覆盖每个枚举的一个变体，改掉未覆盖变体的 serde tag 两侧全绿。
// 下面用「穷举 match → serde 序列化 → 同一份 fixture」把每个变体都钉住，
// 新增变体时 match 非穷举直接编译红，逼迫同步两份清单。

use std::collections::BTreeMap;

use buddyx_lib::commands::drag::DRAG_IN_SUMMARY_EVENT;
use buddyx_lib::commands::operations::OPERATION_PROGRESS_EVENT;
use buddyx_lib::contract::IpcErrorCode;
use buddyx_lib::{
    DIRECTORY_CHANGED_EVENT, IPC_COMMANDS, SINGLE_INSTANCE_NAVIGATE_EVENT,
    reflected_command_arguments, reflected_command_names,
};

fn sample_update_check_result() -> UpdateCheckResult {
    UpdateCheckResult {
        status: UpdateAvailability::Available,
        version: Some("0.2.0".to_owned()),
        date: Some("2026-12-08T09:30:00Z".to_owned()),
        notes: Some("新增更新器与设置入口。".to_owned()),
    }
}

fn sample_update_download_event() -> UpdateDownloadEvent {
    UpdateDownloadEvent {
        kind: UpdateDownloadEventKind::Progress,
        downloaded: 1024,
        total: Some(4096),
    }
}

fn sample_update_failure() -> UpdateFailure {
    UpdateFailure {
        stage: UpdateFailureStage::Download,
    }
}

#[test]
fn update_check_result_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_update_check_result()).expect("可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        UPDATE_CHECK_RESULT_FIXTURE,
        "update_check_result.json",
    );
}

#[test]
fn update_download_event_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_update_download_event()).expect("可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        UPDATE_DOWNLOAD_EVENT_FIXTURE,
        "update_download_event.json",
    );
}

#[test]
fn update_failure_serialization_matches_snapshot() {
    let json = serde_json::to_string_pretty(&sample_update_failure()).expect("可序列化");
    assert_snapshot(
        &format!("{json}\n"),
        UPDATE_FAILURE_FIXTURE,
        "update_failure.json",
    );
}

#[test]
fn update_payloads_carry_no_local_paths() {
    for value in [
        serde_json::to_value(sample_update_check_result()).expect("可序列化"),
        serde_json::to_value(sample_update_download_event()).expect("可序列化"),
        serde_json::to_value(sample_update_failure()).expect("可序列化"),
    ] {
        let text = value.to_string();
        for forbidden in ["path", "filePath", "absolutePath", "\\\\", "C:"] {
            assert!(
                !text.contains(forbidden),
                "更新契约不得夹带路径字段或路径字符串：{text}"
            );
        }
    }
}

const IPC_COMMANDS_FIXTURE: &str = include_str!("fixtures/ipc_commands.json");
const ENUM_TAGS_FIXTURE: &str = include_str!("fixtures/enum_tags.json");

fn fixture_object(text: &str) -> serde_json::Map<String, serde_json::Value> {
    serde_json::from_str::<serde_json::Value>(text)
        .expect("fixture 必须是合法 JSON")
        .as_object()
        .expect("fixture 顶层必须是对象")
        .clone()
}

/// Tauri 注入的参数键：前端不传，比对时从反射结果里剔除。
/// `settings` 是 store 服务的 State 注入（票 #198），与 state/app 同性质：前端不传。
const INJECTED_ARGUMENTS: &[&str] = &["state", "window", "app", "watch", "settings"];

#[test]
fn ipc_command_names_match_snapshot() {
    let fixture = fixture_object(IPC_COMMANDS_FIXTURE);
    let expected: Vec<&str> = fixture["commands"]
        .as_object()
        .expect("commands 必须是对象")
        .keys()
        .map(String::as_str)
        .collect();
    let mut actual = reflected_command_names();
    actual.sort_unstable();
    assert_eq!(
        actual, expected,
        "命令名清单与 fixture 不一致：改了命令名请同时改 fixture + TS 常量表"
    );
}

#[test]
fn ipc_command_argument_keys_match_snapshot() {
    let fixture = fixture_object(IPC_COMMANDS_FIXTURE);
    let commands = fixture["commands"]
        .as_object()
        .expect("commands 必须是对象");

    for (name, arguments) in reflected_command_arguments() {
        let mut actual: Vec<&str> = arguments
            .into_iter()
            .filter(|key| !INJECTED_ARGUMENTS.contains(key))
            .collect();
        actual.sort_unstable();
        let mut expected: Vec<&str> = commands[name]
            .as_array()
            .expect("参数键清单必须是数组")
            .iter()
            .map(|value| value.as_str().expect("参数键必须是字符串"))
            .collect();
        expected.sort_unstable();
        assert_eq!(actual, expected, "命令 `{name}` 的参数键与 fixture 不一致");
    }
}

#[test]
fn ipc_constant_table_matches_reflected_commands() {
    // 常量表与反射结果逐项对齐：命令名或参数键只在 lib.rs 改一侧也会红。
    let mut table: BTreeMap<&str, Vec<&str>> = IPC_COMMANDS
        .iter()
        .map(|(name, args)| (*name, args.to_vec()))
        .collect();
    for (name, arguments) in reflected_command_arguments() {
        let mut keys: Vec<&str> = arguments
            .into_iter()
            .filter(|key| !INJECTED_ARGUMENTS.contains(key))
            .collect();
        keys.sort_unstable();
        let entry = table.get_mut(name).expect("常量表缺少反射出的命令");
        entry.sort_unstable();
        assert_eq!(entry, &keys, "命令 `{name}` 的常量表与真实签名不一致");
    }
}

#[test]
fn ipc_event_names_match_snapshot() {
    let fixture = fixture_object(IPC_COMMANDS_FIXTURE);
    let events = fixture["events"].as_object().expect("events 必须是对象");
    assert_eq!(
        events["OPERATION_PROGRESS_EVENT"].as_str(),
        Some(OPERATION_PROGRESS_EVENT)
    );
    assert_eq!(
        events["DIRECTORY_CHANGED_EVENT"].as_str(),
        Some(DIRECTORY_CHANGED_EVENT)
    );
    assert_eq!(
        events["DRAG_IN_SUMMARY_EVENT"].as_str(),
        Some(DRAG_IN_SUMMARY_EVENT)
    );
    assert_eq!(
        events["SINGLE_INSTANCE_NAVIGATE_EVENT"].as_str(),
        Some(SINGLE_INSTANCE_NAVIGATE_EVENT)
    );
}

/// 对每个变体做穷举 match 并序列化，得到「变体名 → serde tag」。
/// 改 tag 属性 → 与 fixture 不一致（断言红）。
///
/// 穷举守卫（票 #145）：宏内先做一次对枚举的**真穷举 match**——手工罗列的
/// 变体清单少列一个时，这个 match 非穷举，直接编译红、错误指向调用点。
/// 此前只逐个构造声明过的变体，新增变体漏改这里三处全绿，编译护栏并不存在。
macro_rules! enum_tags {
    ($enum:ty: $($variant:ident),+ $(,)?) => {{
        const _: fn($enum) -> &'static str = |value| match value {
            $(<$enum>::$variant => stringify!($variant),)+
        };
        let mut map = BTreeMap::new();
        $({
            let value = <$enum>::$variant;
            let tag = serde_json::to_value(value).expect("枚举变体必须可序列化");
            map.insert(stringify!($variant).to_owned(), tag);
        })+
        map
    }};
}

fn all_enum_tags() -> BTreeMap<String, BTreeMap<String, serde_json::Value>> {
    BTreeMap::from([
        ("RootKind".to_owned(), enum_tags!(RootKind: Drive, Unc)),
        (
            "SortKey".to_owned(),
            enum_tags!(SortKey: Name, Modified, Kind, Size),
        ),
        (
            "SortDirection".to_owned(),
            enum_tags!(SortDirection: Asc, Desc),
        ),
        (
            "DensityPreference".to_owned(),
            enum_tags!(DensityPreference: Compact, Comfortable, Spacious),
        ),
        (
            "AppLanguage".to_owned(),
            enum_tags!(AppLanguage: ZhCn, EnUs),
        ),
        (
            "ViewModePreference".to_owned(),
            enum_tags!(ViewModePreference: List, Grid, Columns),
        ),
        (
            "PreviewKind".to_owned(),
            enum_tags!(PreviewKind: Image, Audio, Video, Text, TooLarge, Unsupported),
        ),
        (
            "EntryKind".to_owned(),
            enum_tags!(EntryKind: Directory, File),
        ),
        (
            "IpcErrorCode".to_owned(),
            enum_tags!(IpcErrorCode: ContractViolation, NotImplemented, NotFound, AccessDenied, IoError, NotReady, ServerSilent),
        ),
        (
            "OperationKind".to_owned(),
            enum_tags!(OperationKind: Copy, Move, Delete),
        ),
        ("DragEffect".to_owned(), enum_tags!(DragEffect: Copy, Move)),
        (
            "OpenOutcomeKind".to_owned(),
            enum_tags!(
                OpenOutcomeKind: Opened, NoAssociation, NeedsDownload, NeedsExternalConfirm
            ),
        ),
        (
            "ConflictResolution".to_owned(),
            enum_tags!(ConflictResolution: Skip, Overwrite, KeepBoth),
        ),
        (
            "StorageMedium".to_owned(),
            enum_tags!(StorageMedium: Fixed, Removable, Network, Unknown),
        ),
        (
            "MutationKind".to_owned(),
            enum_tags!(MutationKind: Delete, Rename, CreateFolder),
        ),
        (
            "UndoKind".to_owned(),
            enum_tags!(UndoKind: Delete, Move, Rename, CreateFolder, Overwrite),
        ),
        (
            "TransactionState".to_owned(),
            enum_tags!(
                TransactionState: Queued, Running, PartiallyCompleted, Completed, Cancelled, Failed
            ),
        ),
        (
            "FailureKind".to_owned(),
            enum_tags!(
                FailureKind: PathTooLong, FileLocked, AccessDenied, NameConflict, IoError,
                DirectoryNotEmpty, NotInTrash, NotInStaging, NeedsPermanentConfirmation,
                ShellUnavailable, EngineNotStarted
            ),
        ),
        (
            "UpdateAvailability".to_owned(),
            enum_tags!(UpdateAvailability: UpToDate, Available),
        ),
        (
            "UpdateDownloadEventKind".to_owned(),
            enum_tags!(UpdateDownloadEventKind: Started, Progress, Finished),
        ),
        (
            "UpdateFailureStage".to_owned(),
            enum_tags!(
                UpdateFailureStage: Check, Download, Install, OperationActive
            ),
        ),
    ])
}

#[test]
fn all_enum_variants_match_snapshot() {
    let fixture = fixture_object(ENUM_TAGS_FIXTURE);
    let actual = serde_json::to_value(all_enum_tags()).expect("枚举表必须可序列化");
    assert_eq!(
        actual,
        serde_json::Value::Object(fixture),
        "枚举变体 / serde tag 与 fixture 不一致：新增变体或改 tag 请同步枚举全表"
    );
}
