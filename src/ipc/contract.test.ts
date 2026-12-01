import { describe, expect, it } from "vitest";

import limitsFixture from "../../src-tauri/tests/fixtures/contract_limits.json";
import homeFixture from "../../src-tauri/tests/fixtures/browser_home.json";
import conflictProbeFixture from "../../src-tauri/tests/fixtures/conflict_probe.json";
import createFolderRequestFixture from "../../src-tauri/tests/fixtures/create_folder_request.json";
import deleteProbeFixture from "../../src-tauri/tests/fixtures/delete_probe.json";
import deleteRequestFixture from "../../src-tauri/tests/fixtures/delete_request.json";
import deleteRequestRangeFixture from "../../src-tauri/tests/fixtures/delete_request_range.json";
import directoryChangeFixture from "../../src-tauri/tests/fixtures/directory_change.json";
import pageFixture from "../../src-tauri/tests/fixtures/dir_listing_page.json";
import requestFixture from "../../src-tauri/tests/fixtures/dir_listing_request.json";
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

import {
  DEFAULT_PAGE_SIZE,
  MAX_FILTER_LEN,
  MAX_PAGE_SIZE,
  MAX_SEGMENT_DEPTH,
  STAGING_MAX_AGE_DAYS,
  STAGING_MAX_BYTES,
  STAGING_MAX_ITEMS,
  UNDO_STEP_MAX_BYTES,
  UNDO_STEP_MAX_ITEMS,
  type BrowserHome,
  type ConflictProbe,
  type CreateFolderRequest,
  type DeleteProbe,
  type DeleteRequest,
  type DirectoryChange,
  type DirListingPage,
  type DirListingRequest,
  type FileOperationRequest,
  type IpcError,
  type MutationOutcome,
  type NavigationTargetView,
  type OperationAccepted,
  type OperationProgress,
  type RenameRequest,
  type UndoOutcome,
  type UndoState,
} from "./contract";

const sampleRequest: DirListingRequest = {
  target: {
    rootId: "drive-local",
    segments: ["Users", "示例 用户", "Documents"],
  },
  page: { offset: 0, limit: DEFAULT_PAGE_SIZE },
  sort: { key: "name", direction: "asc" },
  filter: "报告 😀",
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

const samplePage: DirListingPage = {
  entries: [
    {
      id: "e-01",
      name: "项目资料",
      kind: "directory",
      sizeBytes: null,
      modifiedAtMs: 1_796_112_000_000,
      isPlaceholder: false,
    },
    {
      id: "e-02",
      name: "report 2026-Q4.pdf",
      kind: "file",
      sizeBytes: 2_483_921,
      modifiedAtMs: 1_796_025_600_000,
      isPlaceholder: true,
    },
  ],
  total: 137,
  nextOffset: 2,
};

const sampleHome: BrowserHome = {
  roots: [
    { id: "drive-c", label: "C:" },
    { id: "drive-d", label: "D:" },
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
    sort: { key: "name", direction: "asc" },
    filter: "报告 😀",
  },
  conflictPolicy: { default: "skip", overrides: {} },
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
    sort: { key: "name", direction: "asc" },
    filter: null,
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
  it("请求形状与 Rust 快照一致", () => {
    expect(sampleRequest).toEqual(requestFixture);
  });

  it("结果页形状与 Rust 快照一致", () => {
    expect(samplePage).toEqual(pageFixture);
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
