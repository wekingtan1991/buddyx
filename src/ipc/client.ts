import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import type {
  BrowserHome,
  ConflictProbe,
  CreateFolderRequest,
  DeleteProbe,
  DeleteRequest,
  DirectoryChange,
  DirListingPage,
  DirListingRequest,
  DirTarget,
  FileOperationRequest,
  MutationOutcome,
  NavigationTargetView,
  OperationAccepted,
  OperationProgress,
  RenameRequest,
  UndoOutcome,
  UndoState,
} from "./contract";

/** 与 Rust `commands::operations::OPERATION_PROGRESS_EVENT` 对应。 */
export const OPERATION_PROGRESS_EVENT = "buddyx://operation-progress";

/** 与 Rust `DIRECTORY_CHANGED_EVENT` 对应（票 #14）。 */
export const DIRECTORY_CHANGED_EVENT = "buddyx://directory-changed";

/**
 * 前端依赖的 IPC 端口。
 *
 * 组件只依赖这个接口而不是直接调用 `invoke`：测试可以注入内存实现，
 * 生产走 Tauri。端口边界之外没有第二套语义。
 */
export interface IpcClient {
  getBrowserHome(): Promise<BrowserHome>;
  listDirectoryPage(request: DirListingRequest): Promise<DirListingPage>;
  /** 解析用户原样输入的地址栏文本；路径解析由 Rust 完成。 */
  resolveNavigationTarget(input: string): Promise<NavigationTargetView>;
  /** 把逻辑目标格式化为地址栏显示文本；不访问磁盘。 */
  describeNavigationTarget(target: DirTarget): Promise<NavigationTargetView>;
  /** 提交前探测同名冲突（只读）；结果含目标介质。 */
  probeConflicts(request: FileOperationRequest): Promise<ConflictProbe>;
  /** 提交复制/移动 Transaction；立即返回回执，进度走事件。 */
  startOperation(request: FileOperationRequest): Promise<OperationAccepted>;
  /** 取消指定 Transaction；下一个条目边界生效。 */
  cancelOperation(operationId: string): Promise<void>;
  /** 查询最近一次进度快照；已结束的 id 返回 null。 */
  getOperationProgress(operationId: string): Promise<OperationProgress | null>;
  /** 订阅进度事件；返回退订函数。 */
  onOperationProgress(listener: (progress: OperationProgress) => void): Promise<UnlistenFn>;
  /** 删除前探测介质；不可回收时前端必须强确认。 */
  probeDeleteTarget(target: DirTarget): Promise<DeleteProbe>;
  /**
   * 提交删除 Transaction：立即回执，进度走 `buddyx://operation-progress`（票 #44）。
   * 不可回收介质需 `allowPermanent`；未确认会被后端拒绝。
   */
  deleteEntries(request: DeleteRequest): Promise<OperationAccepted>;
  /** 重命名单个条目。 */
  renameEntry(request: RenameRequest): Promise<MutationOutcome>;
  /** 新建文件夹；实际名称（含冲突序号）由后端回传。 */
  createFolder(request: CreateFolderRequest): Promise<MutationOutcome>;
  /** 撤销当前窗口最近一步。 */
  undoLast(): Promise<UndoOutcome>;
  /** 查询当前窗口撤销栈状态。 */
  getUndoState(): Promise<UndoState>;
  /**
   * 声明当前关心的目录清单（替换语义，空数组表示停止监听）。
   *
   * 只传逻辑目标；订阅、去抖与断连降级都在 Rust（票 #14）。
   */
  setWatchedDirectories(targets: DirTarget[]): Promise<void>;
  /** 订阅目录变化事件；返回退订函数。 */
  onDirectoryChanged(listener: (change: DirectoryChange) => void): Promise<UnlistenFn>;
}

/** 生产实现：经 Tauri 调用 Rust 命令。 */
export const ipcClient: IpcClient = {
  getBrowserHome(): Promise<BrowserHome> {
    return invoke<BrowserHome>("get_browser_home");
  },

  /**
   * 按页枚举目录条目。
   *
   * 只传根标识与相对片段，永不传拼接好的路径——路径由 Rust 后端拼装与校验
   * （coding-standards §7）。
   */
  listDirectoryPage(request: DirListingRequest): Promise<DirListingPage> {
    return invoke<DirListingPage>("list_directory_page", { request });
  },

  resolveNavigationTarget(input: string): Promise<NavigationTargetView> {
    // `input` 是用户输入，不是前端拼接的路径；后端负责解析与校验。
    return invoke<NavigationTargetView>("resolve_navigation_target", { input });
  },

  describeNavigationTarget(target: DirTarget): Promise<NavigationTargetView> {
    return invoke<NavigationTargetView>("describe_navigation_target", { target });
  },

  probeConflicts(request: FileOperationRequest): Promise<ConflictProbe> {
    return invoke<ConflictProbe>("probe_conflicts", { request });
  },

  startOperation(request: FileOperationRequest): Promise<OperationAccepted> {
    // 只传逻辑目标与条目 id；后端查句柄表拼路径（coding-standards §7）。
    return invoke<OperationAccepted>("start_file_operation", { request });
  },

  cancelOperation(operationId: string): Promise<void> {
    return invoke<void>("cancel_file_operation", { operationId });
  },

  getOperationProgress(operationId: string): Promise<OperationProgress | null> {
    return invoke<OperationProgress | null>("get_operation_progress", { operationId });
  },

  onOperationProgress(listener: (progress: OperationProgress) => void): Promise<UnlistenFn> {
    return listen<OperationProgress>(OPERATION_PROGRESS_EVENT, (event) => {
      listener(event.payload);
    });
  },

  probeDeleteTarget(target: DirTarget): Promise<DeleteProbe> {
    return invoke<DeleteProbe>("probe_delete_target", { target });
  },

  deleteEntries(request: DeleteRequest): Promise<OperationAccepted> {
    return invoke<OperationAccepted>("delete_entries", { request });
  },

  renameEntry(request: RenameRequest): Promise<MutationOutcome> {
    return invoke<MutationOutcome>("rename_entry", { request });
  },

  createFolder(request: CreateFolderRequest): Promise<MutationOutcome> {
    return invoke<MutationOutcome>("create_folder", { request });
  },

  undoLast(): Promise<UndoOutcome> {
    return invoke<UndoOutcome>("undo_last");
  },

  getUndoState(): Promise<UndoState> {
    return invoke<UndoState>("get_undo_state");
  },

  setWatchedDirectories(targets: DirTarget[]): Promise<void> {
    return invoke<void>("set_watched_directories", { targets });
  },

  onDirectoryChanged(listener: (change: DirectoryChange) => void): Promise<UnlistenFn> {
    return listen<DirectoryChange>(DIRECTORY_CHANGED_EVENT, (event) => {
      listener(event.payload);
    });
  },
};
