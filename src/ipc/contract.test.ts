/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

import rustContractSource from "../../src-tauri/src/contract/mod.rs?raw";
import tsContractSource from "./contract.ts?raw";

import limitsFixture from "../../src-tauri/tests/fixtures/contract_limits.json";
import preferencesFixture from "../../src-tauri/tests/fixtures/app_preferences.json";
import homeFixture from "../../src-tauri/tests/fixtures/browser_home.json";
import conflictProbeFixture from "../../src-tauri/tests/fixtures/conflict_probe.json";
import createFolderRequestFixture from "../../src-tauri/tests/fixtures/create_folder_request.json";
import deleteProbeFixture from "../../src-tauri/tests/fixtures/delete_probe.json";
import deleteRequestFixture from "../../src-tauri/tests/fixtures/delete_request.json";
import deleteRequestRangeFixture from "../../src-tauri/tests/fixtures/delete_request_range.json";
import directoryChangeFixture from "../../src-tauri/tests/fixtures/directory_change.json";
import dragInSummaryFixture from "../../src-tauri/tests/fixtures/drag_in_summary.json";
import dropPathsRequestFixture from "../../src-tauri/tests/fixtures/drop_paths_request.json";
import clipboardCopyOutcomeFixture from "../../src-tauri/tests/fixtures/clipboard_copy_outcome.json";
import clipboardPasteOutcomeFixture from "../../src-tauri/tests/fixtures/clipboard_paste_outcome.json";
import clipboardPasteRequestFixture from "../../src-tauri/tests/fixtures/clipboard_paste_request.json";
import sourceSelectionRequestFixture from "../../src-tauri/tests/fixtures/source_selection_request.json";
import sourceSelectionRequestRangeFixture from "../../src-tauri/tests/fixtures/source_selection_request_range.json";
import startDragAcceptedFixture from "../../src-tauri/tests/fixtures/start_drag_accepted.json";
import openEntryRequestFixture from "../../src-tauri/tests/fixtures/open_entry_request.json";
import openEntryRequestExternalFixture from "../../src-tauri/tests/fixtures/open_entry_request_external.json";
import openOutcomeFixture from "../../src-tauri/tests/fixtures/open_outcome.json";
import externalToolViewFixture from "../../src-tauri/tests/fixtures/external_tool_view.json";
import pickProgramOutcomeFixture from "../../src-tauri/tests/fixtures/pick_program_outcome.json";
import launchExternalToolRequestFixture from "../../src-tauri/tests/fixtures/launch_external_tool_request.json";
import entryPropertiesRequestFixture from "../../src-tauri/tests/fixtures/entry_properties_request.json";
import propertiesAcceptedFixture from "../../src-tauri/tests/fixtures/properties_accepted.json";
import entryPathsOutcomeFixture from "../../src-tauri/tests/fixtures/entry_paths_outcome.json";
import pageFixture from "../../src-tauri/tests/fixtures/dir_listing_page.json";
import requestFixture from "../../src-tauri/tests/fixtures/dir_listing_request.json";
import iconFixture from "../../src-tauri/tests/fixtures/entry_icon.json";
import iconRequestFixture from "../../src-tauri/tests/fixtures/entry_icon_request.json";
import previewFixture from "../../src-tauri/tests/fixtures/entry_preview.json";
import previewRequestFixture from "../../src-tauri/tests/fixtures/entry_preview_request.json";
import ipcErrorFixture from "../../src-tauri/tests/fixtures/ipc_error.json";
import renameRequestFixture from "../../src-tauri/tests/fixtures/rename_request.json";
import viewFixture from "../../src-tauri/tests/fixtures/navigation_target_view.json";
import acceptedFixture from "../../src-tauri/tests/fixtures/operation_accepted.json";
import progressFixture from "../../src-tauri/tests/fixtures/operation_progress.json";
import operationRequestFixture from "../../src-tauri/tests/fixtures/file_operation_request.json";
import operationRequestRangeFixture from "../../src-tauri/tests/fixtures/file_operation_request_range.json";
import mutationFixture from "../../src-tauri/tests/fixtures/mutation_outcome.json";
import undoOutcomeFixture from "../../src-tauri/tests/fixtures/undo_outcome.json";
import undoStateFixture from "../../src-tauri/tests/fixtures/undo_state.json";
import updateCheckResultFixture from "../../src-tauri/tests/fixtures/update_check_result.json";
import updateDownloadEventFixture from "../../src-tauri/tests/fixtures/update_download_event.json";
import updateFailureFixture from "../../src-tauri/tests/fixtures/update_failure.json";

import {
  DEFAULT_PAGE_SIZE,
  DRAG_REGISTRY_CAPACITY,
  DRAG_SUMMARY_NAME_LIMIT,
  MAX_FILTER_LEN,
  MAX_PAGE_SIZE,
  MAX_SEGMENT_DEPTH,
  STAGING_MAX_AGE_DAYS,
  STAGING_MAX_BYTES,
  STAGING_MAX_ITEMS,
  UNDO_STEP_MAX_BYTES,
  UNDO_STEP_MAX_ITEMS,
  type AppLanguage,
  type AppPreferences,
  type BrowserHome,
  type ClipboardCopyOutcome,
  type ClipboardPasteOutcome,
  type ClipboardPasteRequest,
  type ConflictProbe,
  type CreateFolderRequest,
  type DeleteProbe,
  type DeleteRequest,
  type DensityPreference,
  type DirectoryChange,
  type DirListingPage,
  type DirListingRequest,
  type DragDropPosition,
  type DragEffect,
  type DragInSummary,
  type DropPathsRequest,
  type EntryIcon,
  type EntryIconRequest,
  type EntryPreview,
  type EntryPreviewRequest,
  type PreviewKind,
  type EntryPathsOutcome,
  type EntryPropertiesRequest,
  type ExternalToolView,
  type FileOperationRequest,
  type IpcError,
  type LaunchExternalToolRequest,
  type MutationOutcome,
  type NavigationTargetView,
  type OpenEntryRequest,
  type OpenOutcome,
  type PickProgramOutcome,
  type PropertiesAccepted,
  type OpenOutcomeKind,
  type OperationAccepted,
  type OperationProgress,
  type RenameRequest,
  type RootKind,
  type SourceSelectionRequest,
  type StartDragAccepted,
  type UndoOutcome,
  type UndoState,
  type UpdateAvailability,
  type UpdateCheckResult,
  type UpdateDownloadEvent,
  type UpdateDownloadEventKind,
  type UpdateFailure,
  type UpdateFailureStage,
  type ViewModePreference,
} from "./contract";

const sampleRequest: DirListingRequest = {
  target: {
    rootId: "drive-local",
    segments: ["Users", "示例 用户", "Documents"],
  },
  page: { offset: 0, limit: DEFAULT_PAGE_SIZE },
  sort: { key: "name", direction: "asc" },
  filter: "报告 😀",
  showHidden: false,
};

const sampleAppPreferences: AppPreferences = {
  density: "compact",
  defaultSort: { key: "modified", direction: "desc" },
  language: "en-US",
  sidebarVisible: false,
  defaultView: "columns",
  parallelCopy: true,
  showHidden: true,
};

const sampleDirectoryChange: DirectoryChange = {
  changed: [
    {
      rootId: "drive-c",
      segments: ["Users", "示例 用户", "Documents"],
    },
  ],
  degraded: [{ rootId: "drive-z", segments: ["备份"] }],
};

const sampleDragInSummary: DragInSummary = {
  handles: ["d0:1a2b3c4d", "d1:e5f60718"],
  count: 2,
  names: ["项目资料", "report 😀 2026.pdf"],
  containsDirectory: true,
  crossVolume: false,
  position: { x: 512.0, y: 384.0 } satisfies DragDropPosition,
  suggestedEffect: "copy" satisfies DragEffect,
};

const sampleDropPathsRequest: DropPathsRequest = {
  operationId: "op-drop-1",
  destination: { rootId: "drive-c", segments: ["Users", "示例 用户", "Documents"] },
  handles: ["d0:1a2b3c4d"],
  effect: "move" satisfies DragEffect,
};

// 票 #205：对外拖出 / OS 剪贴板共用同一份源选择描述。
const sampleSourceSelection: SourceSelectionRequest = {
  source: { rootId: "drive-c", segments: ["Users", "示例 用户", "Documents"] },
  entries: [
    { id: "a1b2c3d4e5f60718", name: "项目资料" },
    { id: "f0e1d2c3b4a59687", name: "report 😀 2026.pdf" },
  ],
};

const sampleSourceSelectionRange: SourceSelectionRequest = {
  source: { rootId: "drive-c", segments: ["Users", "示例 用户", "Documents"] },
  entries: [],
  range: {
    start: 40,
    end: 40,
    expectedTotal: 137,
    expectedRevision: "9f2c1a7b4e6d8035",
    sort: { key: "name", direction: "asc" },
    filter: null,
    showHidden: false,
  },
};

const sampleStartDragAccepted: StartDragAccepted = { total: 2 };

const sampleClipboardCopyOutcome: ClipboardCopyOutcome = { total: 2, osClipboard: true };

// 票 #336：粘贴请求只带 Transaction 标识与逻辑目标，路径不出 Rust。
const sampleClipboardPasteRequest: ClipboardPasteRequest = {
  operationId: "op-paste-1",
  destination: { rootId: "drive-c", segments: ["Users", "示例 用户", "Documents"] },
};

const sampleClipboardPasteOutcome: ClipboardPasteOutcome = {
  operationId: "op-paste-1",
  total: 2,
  effect: "move" satisfies DragEffect,
};

// 票 #188：文件打开的两跳请求——首跳未确认，确认后带 allowExternal 重发。
const sampleOpenEntryRequest: OpenEntryRequest = {
  target: { rootId: "drive-c", segments: ["Users", "示例 用户", "Documents"] },
  entry: { id: "a1b2c3d4e5f60718", name: "季度汇报.docx" },
  allowExternal: false,
};

const sampleOpenEntryRequestExternal: OpenEntryRequest = {
  target: { rootId: "drive-c", segments: ["Users", "示例 用户", "Documents"] },
  entry: { id: "f0e1d2c3b4a59687", name: "收藏导航.url" },
  allowExternal: true,
};

const sampleOpenOutcome: OpenOutcome = {
  result: "needsExternalConfirm",
  url: "https://example.com/handbook",
};

// 票 #200：属性单条目请求——形状同打开请求但无确认标志。
const sampleEntryPropertiesRequest: EntryPropertiesRequest = {
  target: { rootId: "drive-c", segments: ["Users", "示例 用户", "Documents"] },
  entry: { id: "a1b2c3d4e5f60718", name: "季度汇报.docx" },
};

const samplePropertiesAccepted: PropertiesAccepted = {};

// 复制路径回执：只有条目名清单，路径不上线（§7）。
const sampleEntryPathsOutcome: EntryPathsOutcome = {
  total: 2,
  osClipboard: true,
  names: ["季度汇报.docx", "收藏导航.url"],
};

const sampleUpdateCheckResult: UpdateCheckResult = {
  status: "available",
  version: "0.2.0",
  date: "2026-12-08T09:30:00Z",
  notes: "新增更新器与设置入口。",
};

const sampleUpdateDownloadEvent: UpdateDownloadEvent = {
  kind: "progress",
  downloaded: 1024,
  total: 4096,
};

const sampleUpdateFailure: UpdateFailure = {
  stage: "download",
};

const samplePage: DirListingPage = {
  entries: [
    {
      id: "e-01",
      name: "Documents",
      label: "文档",
      kind: "directory",
      sizeBytes: null,
      modifiedAtMs: 1_796_112_000_000,
      isPlaceholder: false,
      isSymlink: false,
    },
    {
      id: "e-02",
      name: "report 2026-Q4.pdf",
      label: null,
      kind: "file",
      sizeBytes: 2_483_921,
      modifiedAtMs: 1_796_025_600_000,
      isPlaceholder: true,
      isSymlink: false,
    },
  ],
  total: 137,
  nextOffset: 2,
  revision: "9f2c1a7b4e6d8035",
};

const sampleIconRequest: EntryIconRequest = {
  entryId: "a1b2c3d4e5f60718",
};

const sampleIcon: EntryIcon = {
  entryId: "a1b2c3d4e5f60718",
  width: 2,
  height: 2,
  rgba: [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255],
  isFallback: false,
};

const samplePreviewRequest: EntryPreviewRequest = {
  entryId: "a1b2c3d4e5f60718",
};

const samplePreview: EntryPreview = {
  entryId: "a1b2c3d4e5f60718",
  name: "示例.png",
  kind: "image",
  mime: "image/png",
  payloadBase64:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  sizeBytes: 70,
  truncated: false,
};

/** 票 #120：外部工具视图只有不透明引用，没有路径字段。 */
const sampleExternalToolView: ExternalToolView = {
  programRef: "prog-19ab3c4d5e6f0123",
  displayName: "代码编辑器.exe",
  argTemplate: "--folder {dir} {file}",
};

const samplePickProgramOutcome: PickProgramOutcome = {
  programRef: "prog-19ab3c4d5e6f0124",
  displayName: "终端.exe",
};

const sampleLaunchExternalToolRequest: LaunchExternalToolRequest = {
  programRef: "prog-19ab3c4d5e6f0123",
  target: { rootId: "drive-c", segments: ["Users", "示例 用户", "Documents"] },
  entries: [{ id: "a1b2c3d4e5f60718", name: "季度汇报.docx" }],
};

const sampleHome: BrowserHome = {
  roots: [
    { id: "drive-c", label: "C:", kind: "drive" },
    { id: "drive-d", label: "D:", kind: "drive" },
    { id: "unc-6e61735c7368617265", label: "\\\\nas\\share", kind: "unc" },
  ],
  initialTarget: { rootId: "drive-c", segments: ["Users", "示例 用户"] },
  quickAccess: [
    {
      id: "quick-home",
      labelKey: "browser.sidebar.home",
      target: { rootId: "drive-c", segments: ["Users", "示例 用户"] },
    },
    {
      id: "quick-desktop",
      labelKey: "browser.sidebar.desktop",
      target: { rootId: "drive-c", segments: ["Users", "示例 用户", "Desktop"] },
    },
  ],
};

const sampleView: NavigationTargetView = {
  target: { rootId: "drive-c", segments: ["Users", "示例 用户"] },
  root: { id: "drive-c", label: "C:", kind: "drive" },
  displayPath: "C:\\Users\\示例 用户",
};

const sampleOperationRequest: FileOperationRequest = {
  operationId: "op-1",
  kind: "copy",
  source: { rootId: "drive-c", segments: ["Users", "示例 用户"] },
  destination: { rootId: "drive-c", segments: ["Users", "示例 用户", "归档"] },
  entries: [
    { id: "a1b2c3d4e5f60718", name: "项目资料" },
    { id: "f0e1d2c3b4a59687", name: "report 😀 2026.pdf" },
  ],
  conflictPolicy: { default: "skip", overrides: {} },
  allowPermanentOverwrite: false,
};

const sampleConflictProbe: ConflictProbe = {
  conflicts: [{ entryId: "a1b2c3d4e5f60718", name: "项目资料" }],
  medium: "fixed",
};

const sampleDeleteProbe: DeleteProbe = {
  medium: "removable",
  permanent: true,
};

const sampleOperationProgress: OperationProgress = {
  operationId: "op-1",
  kind: "move",
  state: "partiallyCompleted",
  completed: 1,
  failed: 1,
  total: 2,
  currentName: "",
  failures: [
    {
      entryId: "a1b2c3d4e5f60718",
      name: "项目资料",
      kind: "FILE_LOCKED",
      messageKey: "ipc.error.operation.fileLocked",
      holder: "explorer.exe",
    },
  ],
  undoDegraded: false,
};

const sampleAccepted: OperationAccepted = {
  operationId: "op-1",
  total: 2,
};

const sampleMutationOutcome: MutationOutcome = {
  kind: "delete",
  completed: 1,
  skipped: 1,
  failures: [
    {
      entryId: "a1b2c3d4e5f60718",
      name: "项目资料",
      kind: "FILE_LOCKED",
      messageKey: "ipc.error.operation.fileLocked",
      holder: "explorer.exe",
    },
  ],
  createdName: null,
};

const sampleUndoState: UndoState = {
  canUndo: true,
  depth: 3,
  capacity: 20,
};

const sampleUndoOutcome: UndoOutcome = {
  kind: "delete",
  completed: 1,
  skipped: 0,
  failures: [],
  renames: [{ from: "报告.txt", to: "报告 (冲突恢复).txt" }],
  state: {
    canUndo: false,
    depth: 0,
    capacity: 20,
  },
};

const sampleDeleteRequest: DeleteRequest = {
  operationId: "op-delete",
  target: {
    rootId: "drive-c",
    segments: ["Users", "示例 用户", "Documents"],
  },
  entries: [
    { id: "a1b2c3d4e5f60718", name: "项目资料" },
    { id: "f0e1d2c3b4a59687", name: "report 😀 2026.pdf" },
  ],
  allowPermanent: false,
};

// 票 #33：跨未加载页的选区只发视图行号，条目清单为空。
const sampleOperationRequestRange: FileOperationRequest = {
  operationId: "op-range",
  kind: "move",
  source: { rootId: "drive-c", segments: ["Users", "示例 用户"] },
  destination: { rootId: "drive-c", segments: ["Users", "示例 用户", "归档"] },
  entries: [],
  range: {
    start: 0,
    end: 99999,
    expectedTotal: 100000,
    expectedRevision: "9f2c1a7b4e6d8035",
    sort: { key: "name", direction: "asc" },
    filter: "报告 😀",
    showHidden: false,
  },
  conflictPolicy: { default: "skip", overrides: {} },
  allowPermanentOverwrite: false,
};

const sampleDeleteRequestRange: DeleteRequest = {
  operationId: "op-delete-range",
  target: {
    rootId: "drive-c",
    segments: ["Users", "示例 用户", "Documents"],
  },
  entries: [],
  range: {
    start: 40,
    end: 40,
    expectedTotal: 137,
    expectedRevision: "9f2c1a7b4e6d8035",
    sort: { key: "name", direction: "asc" },
    filter: null,
    showHidden: false,
  },
  allowPermanent: false,
};

const sampleRenameRequest: RenameRequest = {
  target: {
    rootId: "drive-c",
    segments: ["Users", "示例 用户", "Documents"],
  },
  entry: { id: "a1b2c3d4e5f60718", name: "draft.txt" },
  newName: "final.txt",
};

const sampleCreateFolderRequest: CreateFolderRequest = {
  target: {
    rootId: "drive-c",
    segments: ["Users", "示例 用户", "Documents"],
  },
  name: "新建文件夹",
};

const sampleIpcError: IpcError = {
  code: "CONTRACT_VIOLATION",
  messageKey: "ipc.error.operationEmpty",
  params: { index: "1" },
};

describe("IPC 契约镜像", () => {
  it("应用级偏好形状与 Rust 快照一致", () => {
    expect(sampleAppPreferences).toEqual(preferencesFixture);
  });

  it("请求形状与 Rust 快照一致", () => {
    expect(sampleRequest).toEqual(requestFixture);
  });

  it("结果页形状与 Rust 快照一致", () => {
    expect(samplePage).toEqual(pageFixture);
  });

  it("取图请求形状与 Rust 快照一致", () => {
    expect(sampleIconRequest).toEqual(iconRequestFixture);
  });

  it("取图结果形状与 Rust 快照一致", () => {
    expect(sampleIcon).toEqual(iconFixture);
  });

  it("预览请求形状与 Rust 快照一致", () => {
    expect(samplePreviewRequest).toEqual(previewRequestFixture);
  });

  it("预览结果形状与 Rust 快照一致", () => {
    expect(samplePreview).toEqual(previewFixture);
  });

  it("启动信息形状与 Rust 快照一致", () => {
    expect(sampleHome).toEqual(homeFixture);
  });

  it("地址栏结果形状与 Rust 快照一致", () => {
    expect(sampleView).toEqual(viewFixture);
  });

  it("目录变化事件形状与 Rust 快照一致", () => {
    expect(sampleDirectoryChange).toEqual(directoryChangeFixture);
  });

  it("拖入摘要形状与 Rust 快照一致", () => {
    expect(sampleDragInSummary).toEqual(dragInSummaryFixture);
  });

  it("拖入落盘请求形状与 Rust 快照一致", () => {
    expect(sampleDropPathsRequest).toEqual(dropPathsRequestFixture);
  });

  it("拖出源选择的清单形态与 Rust 快照一致", () => {
    expect(sampleSourceSelection).toEqual(sourceSelectionRequestFixture);
  });

  it("拖出源选择的区间形态与 Rust 快照一致", () => {
    expect(sampleSourceSelectionRange).toEqual(sourceSelectionRequestRangeFixture);
  });

  it("拖出回执形状与 Rust 快照一致", () => {
    expect(sampleStartDragAccepted).toEqual(startDragAcceptedFixture);
  });

  it("剪贴板复制回执形状与 Rust 快照一致", () => {
    expect(sampleClipboardCopyOutcome).toEqual(clipboardCopyOutcomeFixture);
  });

  it("剪贴板粘贴请求形状与 Rust 快照一致，且不含路径字段", () => {
    expect(sampleClipboardPasteRequest).toEqual(clipboardPasteRequestFixture);
    expect(JSON.stringify(sampleClipboardPasteRequest)).not.toContain("path");
  });

  it("剪贴板粘贴回执形状与 Rust 快照一致", () => {
    expect(sampleClipboardPasteOutcome).toEqual(clipboardPasteOutcomeFixture);
  });

  it("打开请求的默认形态与 Rust 快照一致", () => {
    expect(sampleOpenEntryRequest).toEqual(openEntryRequestFixture);
  });

  it("打开请求的确认形态与 Rust 快照一致", () => {
    expect(sampleOpenEntryRequestExternal).toEqual(openEntryRequestExternalFixture);
  });

  it("打开回执形状与 Rust 快照一致", () => {
    expect(sampleOpenOutcome).toEqual(openOutcomeFixture);
  });

  it("外部工具视图形状与 Rust 快照一致，且不含路径字段", () => {
    expect(sampleExternalToolView).toEqual(externalToolViewFixture);
    expect(Object.keys(sampleExternalToolView)).not.toContain("programPath");
  });

  it("选程序回执形状与 Rust 快照一致，且不含路径字段", () => {
    expect(samplePickProgramOutcome).toEqual(pickProgramOutcomeFixture);
    expect(Object.keys(samplePickProgramOutcome)).not.toContain("path");
  });

  it("启动外部工具请求形状与 Rust 快照一致", () => {
    expect(sampleLaunchExternalToolRequest).toEqual(launchExternalToolRequestFixture);
  });

  it("属性请求形状与 Rust 快照一致（票 #200）", () => {
    expect(sampleEntryPropertiesRequest).toEqual(entryPropertiesRequestFixture);
  });

  it("属性回执形状与 Rust 快照一致（票 #200）", () => {
    expect(samplePropertiesAccepted).toEqual(propertiesAcceptedFixture);
  });

  it("复制路径回执形状与 Rust 快照一致（票 #200）", () => {
    expect(sampleEntryPathsOutcome).toEqual(entryPathsOutcomeFixture);
  });

  it("更新检查结果形状与 Rust 快照一致", () => {
    expect(sampleUpdateCheckResult).toEqual(updateCheckResultFixture);
  });

  it("更新下载事件形状与 Rust 快照一致", () => {
    expect(sampleUpdateDownloadEvent).toEqual(updateDownloadEventFixture);
  });

  it("更新失败留痕形状与 Rust 快照一致", () => {
    expect(sampleUpdateFailure).toEqual(updateFailureFixture);
  });

  it("文件操作请求形状与 Rust 快照一致", () => {
    expect(sampleOperationRequest).toEqual(operationRequestFixture);
  });

  it("冲突探测形状与 Rust 快照一致", () => {
    expect(sampleConflictProbe).toEqual(conflictProbeFixture);
  });

  it("删除介质探测形状与 Rust 快照一致", () => {
    expect(sampleDeleteProbe).toEqual(deleteProbeFixture);
  });

  it("操作进度形状与 Rust 快照一致", () => {
    expect(sampleOperationProgress).toEqual(progressFixture);
  });

  it("提交回执形状与 Rust 快照一致", () => {
    expect(sampleAccepted).toEqual(acceptedFixture);
  });

  it("变更结果形状与 Rust 快照一致", () => {
    expect(sampleMutationOutcome).toEqual(mutationFixture);
  });

  it("撤销栈状态形状与 Rust 快照一致", () => {
    expect(sampleUndoState).toEqual(undoStateFixture);
  });

  it("撤销结果形状与 Rust 快照一致", () => {
    expect(sampleUndoOutcome).toEqual(undoOutcomeFixture);
  });

  it("删除请求形状与 Rust 快照一致", () => {
    expect(sampleDeleteRequest).toEqual(deleteRequestFixture);
  });

  it("文件操作请求的区间形态与 Rust 快照一致", () => {
    expect(sampleOperationRequestRange).toEqual(operationRequestRangeFixture);
  });

  it("删除请求的区间形态与 Rust 快照一致", () => {
    expect(sampleDeleteRequestRange).toEqual(deleteRequestRangeFixture);
  });

  it("重命名请求形状与 Rust 快照一致", () => {
    expect(sampleRenameRequest).toEqual(renameRequestFixture);
  });

  it("新建文件夹请求形状与 Rust 快照一致", () => {
    expect(sampleCreateFolderRequest).toEqual(createFolderRequestFixture);
  });

  it("IPC 错误形状与 Rust 快照一致", () => {
    expect(sampleIpcError).toEqual(ipcErrorFixture);
  });

  it("分页与暂存区上限常量与 Rust 快照一致", () => {
    expect({
      maxPageSize: MAX_PAGE_SIZE,
      defaultPageSize: DEFAULT_PAGE_SIZE,
      dragRegistryCapacity: DRAG_REGISTRY_CAPACITY,
      dragSummaryNameLimit: DRAG_SUMMARY_NAME_LIMIT,
      maxSegmentDepth: MAX_SEGMENT_DEPTH,
      maxFilterLen: MAX_FILTER_LEN,
      stagingMaxAgeDays: STAGING_MAX_AGE_DAYS,
      stagingMaxBytes: STAGING_MAX_BYTES,
      stagingMaxItems: STAGING_MAX_ITEMS,
      undoStepMaxBytes: UNDO_STEP_MAX_BYTES,
      undoStepMaxItems: UNDO_STEP_MAX_ITEMS,
    }).toEqual(limitsFixture);
  });
});

// ── 票 #71：命令表面与枚举全变体锁 ──────────────────────────────
// 上面的用例只测 DTO 形状；下面把传输层字面量与每个枚举的全部变体钉在
// Rust/TS 共用的 fixture 上。手改一侧必红，新增变体还会触发类型/编译错误。

import commandsFixture from "../../src-tauri/tests/fixtures/ipc_commands.json";
import enumTagsFixture from "../../src-tauri/tests/fixtures/enum_tags.json";
import { IPC_ARGS, IPC_COMMANDS, IPC_EVENTS } from "./surface";

import type {
  ConflictResolution,
  EntryKind,
  FailureKind,
  IpcErrorCode,
  MutationKind,
  OperationKind,
  SortDirection,
  SortKey,
  StorageMedium,
  TransactionState,
  UndoKind,
} from "./contract";

/**
 * 穷尽映射：联合类型新增变体时，`Record<Union, true>` 少一项 → 类型检查红。
 * fixture 的键是 Rust 变体名、值是序列化 tag；TS 侧只持有 tag 字面量，
 * 因此比的是两侧 tag 集合，改任一边的 tag 都会红。
 */
function expectEnumTags<U extends string>(
  values: Record<U, true>,
  fixture: Record<string, unknown>,
): void {
  const tsTags = Object.keys(values).sort();
  const rustTags = Object.values(fixture)
    .map((tag) => {
      expect(typeof tag).toBe("string");
      return String(tag);
    })
    .sort();
  expect(tsTags).toEqual(rustTags);
}

describe("IPC 传输表面（票 #71）", () => {
  it("命令名与参数键与 Rust fixture 一致", () => {
    const actual: Record<string, string[]> = {};
    for (const { name, args } of Object.values(IPC_COMMANDS)) {
      actual[name] = [...args];
    }
    expect(actual).toEqual(commandsFixture.commands);
  });

  it("事件名与 Rust fixture 一致", () => {
    expect(IPC_EVENTS.operationProgress).toBe(commandsFixture.events.OPERATION_PROGRESS_EVENT);
    expect(IPC_EVENTS.directoryChanged).toBe(commandsFixture.events.DIRECTORY_CHANGED_EVENT);
    expect(IPC_EVENTS.dragInSummary).toBe(commandsFixture.events.DRAG_IN_SUMMARY_EVENT);
    expect(IPC_EVENTS.singleInstanceNavigate).toBe(
      commandsFixture.events.SINGLE_INSTANCE_NAVIGATE_EVENT,
    );
  });

  it("参数键常量表与命令表面一致", () => {
    const declared = new Set<string>(Object.values(IPC_ARGS));
    for (const { args } of Object.values(IPC_COMMANDS)) {
      for (const arg of args) {
        expect(declared.has(arg)).toBe(true);
      }
    }
  });

  it("每个枚举的全部 TS 字面量与 Rust fixture 一致", () => {
    const tags: Record<string, Record<string, true>> = {
      SortKey: { name: true, modified: true, kind: true, size: true } satisfies Record<
        SortKey,
        true
      >,
      SortDirection: { asc: true, desc: true } satisfies Record<SortDirection, true>,
      DensityPreference: {
        compact: true,
        comfortable: true,
        spacious: true,
      } satisfies Record<DensityPreference, true>,
      AppLanguage: { "zh-CN": true, "en-US": true } satisfies Record<AppLanguage, true>,
      ViewModePreference: {
        list: true,
        grid: true,
        columns: true,
      } satisfies Record<ViewModePreference, true>,
      EntryKind: { directory: true, file: true } satisfies Record<EntryKind, true>,
      PreviewKind: {
        image: true,
        audio: true,
        video: true,
        text: true,
        tooLarge: true,
        unsupported: true,
      } satisfies Record<PreviewKind, true>,
      IpcErrorCode: {
        CONTRACT_VIOLATION: true,
        NOT_IMPLEMENTED: true,
        NOT_FOUND: true,
        ACCESS_DENIED: true,
        IO_ERROR: true,
        NOT_READY: true,
        SERVER_SILENT: true,
      } satisfies Record<IpcErrorCode, true>,
      OperationKind: { copy: true, move: true, delete: true } satisfies Record<OperationKind, true>,
      DragEffect: { copy: true, move: true } satisfies Record<DragEffect, true>,
      OpenOutcomeKind: {
        opened: true,
        noAssociation: true,
        needsDownload: true,
        needsExternalConfirm: true,
      } satisfies Record<OpenOutcomeKind, true>,
      ConflictResolution: {
        skip: true,
        overwrite: true,
        keepBoth: true,
      } satisfies Record<ConflictResolution, true>,
      RootKind: { drive: true, unc: true } satisfies Record<RootKind, true>,
      StorageMedium: {
        fixed: true,
        removable: true,
        network: true,
        unknown: true,
      } satisfies Record<StorageMedium, true>,
      MutationKind: {
        delete: true,
        rename: true,
        createFolder: true,
      } satisfies Record<MutationKind, true>,
      UndoKind: {
        delete: true,
        move: true,
        rename: true,
        createFolder: true,
        overwrite: true,
      } satisfies Record<UndoKind, true>,
      TransactionState: {
        queued: true,
        running: true,
        partiallyCompleted: true,
        completed: true,
        cancelled: true,
        failed: true,
      } satisfies Record<TransactionState, true>,
      FailureKind: {
        PATH_TOO_LONG: true,
        FILE_LOCKED: true,
        ACCESS_DENIED: true,
        NAME_CONFLICT: true,
        IO_ERROR: true,
        DIRECTORY_NOT_EMPTY: true,
        NOT_IN_TRASH: true,
        NOT_IN_STAGING: true,
        NEEDS_PERMANENT_CONFIRMATION: true,
        SHELL_UNAVAILABLE: true,
        ENGINE_NOT_STARTED: true,
      } satisfies Record<FailureKind, true>,
      UpdateAvailability: {
        upToDate: true,
        available: true,
      } satisfies Record<UpdateAvailability, true>,
      UpdateDownloadEventKind: {
        started: true,
        progress: true,
        finished: true,
      } satisfies Record<UpdateDownloadEventKind, true>,
      UpdateFailureStage: {
        check: true,
        download: true,
        install: true,
        operationActive: true,
      } satisfies Record<UpdateFailureStage, true>,
    };

    for (const [name, values] of Object.entries(tags)) {
      const fixture = (enumTagsFixture as Record<string, unknown>)[name];
      expect(fixture, `fixture 缺少枚举 ${name} 的全变体清单`).toBeDefined();
      expectEnumTags(values, fixture as Record<string, unknown>);
    }
  });
});

// ── 票 #38：TS 镜像不得夹带 Rust 端不存在的本地类型 ─────────────────
// 形状/fixture 锁只管已镜像的类型；本地类型混进来时它们全都照样绿。
// 这里直接比对两侧源码的顶层声明名，contract.ts 多出一个名字就红。

/** 取源码顶层声明的名字；只认行首关键字，注释里的示例代码不算。 */
function declaredNames(source: string, pattern: RegExp): string[] {
  return source
    .split(/\r?\n/)
    .map((line) => pattern.exec(line)?.[1])
    .filter((name): name is string => name !== undefined);
}

describe("IPC 契约镜像的边界（票 #38）", () => {
  it("contract.ts 的每个导出声明都能在 Rust 权威定义里找到对应物", () => {
    const tsNames = declaredNames(tsContractSource, /^export (?:const|interface|type) (\w+)/);
    const rustNames = new Set(
      declaredNames(rustContractSource, /^pub (?:const|struct|enum|type) (\w+)/),
    );
    const orphans = tsNames.filter((name) => !rustNames.has(name));

    expect(
      orphans,
      "contract.ts 只镜像 Rust 契约；前端本地类型放 src/features/** 或 src/lib/**",
    ).toEqual([]);
  });
});

// ── 票 #245：架构红线形状断言（ADR-0005 / ADR-0008 §9.3）────────────
// 10 万项硬门禁从验收线摘除后，架构红线（禁一次性返回整目录、前端只持
// 可见窗口）失去自动兜底。这里把红线的「接口形状」锁进测试：整目录 API
// 想回来，必须先改掉这些断言——评审时想藏都藏不住。

describe("架构红线形状（票 #245 / ADR-0008 §9.3）", () => {
  it("目录枚举只有 list_directory_page 一条命令，且它必须以分页形态出现", () => {
    // 任何「一次拿全目录」的新命令（list / scan / enumerate / read_dir 家族）
    // 都会在这里现形；分页形态的 list_directory_page 是唯一白名单。
    const listingNames = Object.values(IPC_COMMANDS)
      .map(({ name }) => name)
      .filter((name) => /list|scan|enumerate|read_dir/i.test(name));
    expect(listingNames).toEqual(["list_directory_page"]);
  });

  it("目录请求的 page 窗口必填且有界——窗口不是摆设", () => {
    // 编译期锁：page 不是可选字段。谁把 page 改成可选，这条 @ts-expect-error
    // 会因为「没有错误却标注了错误」而变红。
    // @ts-expect-error 分页窗口必填：缺 page 的目录请求在类型层不存在
    const malformed: DirListingRequest = {
      target: { rootId: "drive-c", segments: [] },
      sort: { key: "name", direction: "asc" },
      filter: null,
    };
    expect(malformed.target).toBeDefined();

    // 运行期锁：前端发出的窗口有界——limit 是契约常量且不超过后端上限。
    const request: DirListingRequest = {
      target: { rootId: "drive-c", segments: [] },
      page: { offset: 0, limit: DEFAULT_PAGE_SIZE },
      sort: { key: "name", direction: "asc" },
      filter: null,
    };
    expect(request.page.limit).toBeGreaterThanOrEqual(1);
    expect(DEFAULT_PAGE_SIZE).toBeLessThanOrEqual(MAX_PAGE_SIZE);
  });

  it("目录响应保留 nextOffset 续读字段——整目录返回不需要它", () => {
    // DirListingPage 的 nextOffset 是「还有下一页」的契约载体；一次返回
    // 整目录的形态没有「下一页」概念，加回整目录 API 时这个字段必然形同
    // 虚设或被删——两者都会让 fixture 镜像断言与这条一起红。
    const page: DirListingPage = {
      entries: [],
      total: 0,
      nextOffset: null,
      revision: "0000000000000000",
    };
    expect("nextOffset" in page).toBe(true);
    expect("entries" in page).toBe(true);
  });
});
