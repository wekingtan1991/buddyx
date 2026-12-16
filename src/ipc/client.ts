import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import { IPC_ARGS, IPC_COMMANDS, IPC_EVENTS } from "./surface";

import type {
  AppPreferences,
  BrowserHome,
  ClipboardCopyOutcome,
  ClipboardPasteOutcome,
  ClipboardPasteRequest,
  ConflictProbe,
  CreateFolderRequest,
  DeleteProbe,
  DeleteRequest,
  DirectoryChange,
  DirListingPage,
  DirListingRequest,
  DirTarget,
  DragInSummary,
  DragOverNotice,
  DropPathsRequest,
  EntryIcon,
  EntryIconRequest,
  EntryPathsOutcome,
  EntryPropertiesRequest,
  EntryThumbnail,
  EntryThumbnailRequest,
  ExternalToolView,
  FileOperationRequest,
  LaunchExternalToolRequest,
  MutationOutcome,
  NavigationTargetView,
  OpenEntryRequest,
  OpenOutcome,
  PickProgramOutcome,
  PropertiesAccepted,
  OperationAccepted,
  OperationProgress,
  RenameRequest,
  SourceSelectionRequest,
  StartDragAccepted,
  UndoOutcome,
  UndoState,
  UpdateCheckResult,
  UpdateDownloadEvent,
  UpdateFailure,
} from "./contract";

/** 与 Rust `commands::operations::OPERATION_PROGRESS_EVENT` 对应（票 #71 起由常量表面提供）。 */
export const OPERATION_PROGRESS_EVENT = IPC_EVENTS.operationProgress;

/** 与 Rust `DIRECTORY_CHANGED_EVENT` 对应（票 #14；票 #71 起由常量表面提供）。 */
export const DIRECTORY_CHANGED_EVENT = IPC_EVENTS.directoryChanged;

/** 与 Rust `SINGLE_INSTANCE_NAVIGATE_EVENT` 对应（票 #163：单实例 --open 转发）。 */
export const SINGLE_INSTANCE_NAVIGATE_EVENT = IPC_EVENTS.singleInstanceNavigate;

/**
 * 前端依赖的 IPC 端口。
 *
 * 组件只依赖这个接口而不是直接调用 `invoke`：测试可以注入内存实现，
 * 生产走 Tauri。端口边界之外没有第二套语义。
 */
export interface IpcClient {
  getBrowserHome(): Promise<BrowserHome>;
  listDirectoryPage(request: DirListingRequest): Promise<DirListingPage>;
  /** 按不透明条目 id 取一张 Shell 图标；失败由后端标 `isFallback`。 */
  getEntryIcon(request: EntryIconRequest): Promise<EntryIcon>;
  /** 按不透明条目 id 取一张 Shell 缩略图；无缩略图由后端标 `isFallback`。 */
  getEntryThumbnail(request: EntryThumbnailRequest): Promise<EntryThumbnail>;
  /**
   * 订阅缩略图缓存失效（最小化 / 持续失焦后清空，或窗口回到前台）。
   *
   * 前端收到后只丢展示位图，保留「无缩略图」负结果，按可见窗口重新取图。
   */
  onThumbnailsInvalidated(listener: (reason: "cleared" | "restored") => void): Promise<UnlistenFn>;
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
  /**
   * 订阅外部拖入摘要（票 #206）：真实路径已在 Rust 换成不透明句柄，前端只收
   * 汇总要素，落盘时把句柄原样回传 `drop_paths`。
   */
  onDragInSummary(listener: (summary: DragInSummary) => void): Promise<UnlistenFn>;
  /**
   * 订阅拖入悬停坐标（票 #225）：物理像素，命中测试与高亮全在前端；
   * `position=null` 表示拖拽已离开，前端清高亮。
   */
  onDragOver(listener: (notice: DragOverNotice) => void): Promise<UnlistenFn>;
  /**
   * 订阅单实例 `--open` 导航事件（票 #163）：第二次启动被拦截后，
   * 已运行实例收到解析好的 `DirTarget`，前端在当前活动标签页导航。
   */
  onSingleInstanceNavigate(listener: (target: DirTarget) => void): Promise<UnlistenFn>;
  /** 读取应用级偏好；文件缺失 / 损坏由后端回默认值。 */
  getAppPreferences(): Promise<AppPreferences>;
  /** 整份写盘六项偏好；调用方在控件变化时立即调用。 */
  updateAppPreferences(preferences: AppPreferences): Promise<void>;
  /** 票 #120：读取外部工具清单（只有视图，无路径）。 */
  getExternalTools(): Promise<ExternalToolView[]>;
  /** 票 #120：整份写盘外部工具清单；上限 5 由后端复核。 */
  updateExternalTools(tools: ExternalToolView[]): Promise<void>;
  /** 票 #120：Rust 侧弹系统对话框选程序，只回不透明引用 + 文件名；取消回 null。 */
  pickExternalProgram(): Promise<PickProgramOutcome | null>;
  /** 票 #120：按引用启动工具；只传逻辑标识，路径解析与 spawn 全在 Rust。 */
  launchExternalTool(request: LaunchExternalToolRequest): Promise<void>;
  /**
   * 启动一次对外拖出（票 #205）：源选择交给 Rust 的 OLE 拖出，独立 STA
   * 线程执行、立即回执；恒声明 COPY，不进撤销栈、不改选中态（票 #205 AC7）。
   */
  startDrag(request: SourceSelectionRequest): Promise<StartDragAccepted>;
  /**
   * 把源选择写进 OS 剪贴板（票 #205 AC8）：`Ctrl+C` 的键盘等价拖出入口，
   * 无鼠标用户可在 Explorer / 微信等任意落点粘贴。
   * `osClipboard = false` 表示系统剪贴板写入失败（应用内复制不受影响）。
   */
  copyEntriesToClipboard(request: SourceSelectionRequest): Promise<ClipboardCopyOutcome>;
  /**
   * 把源选择写进 OS 剪贴板并声明剪切（票 #336）：`Preferred DropEffect = MOVE`，
   * 与 Explorer 双向互通剪切。`osClipboard = false` 表示系统剪贴板写入失败
   * （应用内剪切载荷不受影响）。
   */
  cutEntriesToClipboard(request: SourceSelectionRequest): Promise<ClipboardCopyOutcome>;
  /**
   * 从 OS 剪贴板粘贴文件（票 #336）：后端自读 `CF_HDROP` + `Preferred
   * DropEffect`，落既有 copy/move 管线（进度 / 取消 / 撤销与 F5 一致）。
   * `total = 0` 表示 OS 剪贴板没有文件内容、或全部来源就在落点目录本身
   * （前端据此回退应用内载荷）。
   */
  pasteEntriesFromClipboard(request: ClipboardPasteRequest): Promise<ClipboardPasteOutcome>;
  /** OS 剪贴板是否挂着文件载荷（票 #336）：右键「粘贴」可用性快查。 */
  clipboardHasFiles(): Promise<boolean>;
  /**
   * 外部拖入落盘（票 #206/#225）：句柄在 Rust 反查回真实路径后走既有复制/
   * 移动管线，进度 / 取消 / 撤销与 F5 完全一致；同名冲突固定「跳过并汇总」，
   * 拖到来源目录静默 `total = 0`。
   */
  dropPaths(request: DropPathsRequest): Promise<OperationAccepted>;
  /**
   * 打开一个文件条目（票 #188）：双击 / Enter / 右键「打开」共用。目录不走
   * 本命令（前端维持导航分支）；过期 id 报结构化错误；`.url` 外链走两阶段
   * 确认（首跳回 `needsExternalConfirm` + 预览地址，确认后带 `allowExternal`
   * 重发）；占位文件回 `needsDownload`，不静默水合。
   */
  openEntry(request: OpenEntryRequest): Promise<OpenOutcome>;
  /**
   * 复制路径（票 #200）：后端按条目 id 解析真实路径并直接写 OS 剪贴板文本，
   * 前端只收成功/失败与条目名，回执不带路径（§7）。行序与列表当前排序一致。
   */
  copyEntryPaths(request: SourceSelectionRequest): Promise<EntryPathsOutcome>;
  /**
   * 打开单条目的系统属性对话框（票 #200）：SHObjectProperties 跑在 Rust 的
   * 独立 STA 线程，立即回执不冻结 UI；条目过期报结构化错误。
   */
  showEntryProperties(request: EntryPropertiesRequest): Promise<PropertiesAccepted>;
  /** 查询最新发布；无更新也明确回 `upToDate`（票 #198）。 */
  checkUpdate(): Promise<UpdateCheckResult>;
  /** 只下载并验签，进度经 Channel 推送；绝不自动安装（票 #198）。 */
  downloadUpdate(onEvent: (event: UpdateDownloadEvent) => void): Promise<void>;
  /** 用户显式确认后才安装；Windows 安装会退出应用。 */
  installUpdate(): Promise<void>;
  /** 中断进行中的下载；没有下载在跑时后端返回结构化错误。 */
  cancelUpdateDownload(): Promise<void>;
  /** 启动期读回并清除上一次更新失败；没有则 null。 */
  takeUpdateFailure(): Promise<UpdateFailure | null>;
}

/** 生产实现：经 Tauri 调用 Rust 命令。 */
export const ipcClient: IpcClient = {
  getBrowserHome(): Promise<BrowserHome> {
    return invoke<BrowserHome>(IPC_COMMANDS.getBrowserHome.name);
  },

  /**
   * 按页枚举目录条目。
   *
   * 只传根标识与相对片段，永不传拼接好的路径——路径由 Rust 后端拼装与校验
   * （coding-standards §7）。
   */
  listDirectoryPage(request: DirListingRequest): Promise<DirListingPage> {
    return invoke<DirListingPage>(IPC_COMMANDS.listDirectoryPage.name, {
      [IPC_ARGS.request]: request,
    });
  },

  getEntryIcon(request: EntryIconRequest): Promise<EntryIcon> {
    // 只传后端铸造的 id；路径反解与 Shell 调用全在 Rust 专用线程。
    return invoke<EntryIcon>(IPC_COMMANDS.getEntryIcon.name, {
      [IPC_ARGS.request]: request,
    });
  },

  getEntryThumbnail(request: EntryThumbnailRequest): Promise<EntryThumbnail> {
    // 票 #59：请求只有不透明 id，Shell 格式支持面与路径解析都留在 Rust。
    return invoke<EntryThumbnail>(IPC_COMMANDS.getEntryThumbnail.name, {
      [IPC_ARGS.request]: request,
    });
  },

  onThumbnailsInvalidated(listener: (reason: "cleared" | "restored") => void): Promise<UnlistenFn> {
    return listen<"cleared" | "restored">(IPC_EVENTS.thumbnailsInvalidated, (event) => {
      listener(event.payload);
    });
  },

  resolveNavigationTarget(input: string): Promise<NavigationTargetView> {
    // `input` 是用户输入，不是前端拼接的路径；后端负责解析与校验。
    return invoke<NavigationTargetView>(IPC_COMMANDS.resolveNavigationTarget.name, {
      [IPC_ARGS.input]: input,
    });
  },

  describeNavigationTarget(target: DirTarget): Promise<NavigationTargetView> {
    return invoke<NavigationTargetView>(IPC_COMMANDS.describeNavigationTarget.name, {
      [IPC_ARGS.target]: target,
    });
  },

  probeConflicts(request: FileOperationRequest): Promise<ConflictProbe> {
    return invoke<ConflictProbe>(IPC_COMMANDS.probeConflicts.name, {
      [IPC_ARGS.request]: request,
    });
  },

  startOperation(request: FileOperationRequest): Promise<OperationAccepted> {
    // 只传逻辑目标与条目 id；后端查句柄表拼路径（coding-standards §7）。
    return invoke<OperationAccepted>(IPC_COMMANDS.startOperation.name, {
      [IPC_ARGS.request]: request,
    });
  },

  cancelOperation(operationId: string): Promise<void> {
    return invoke<void>(IPC_COMMANDS.cancelOperation.name, {
      [IPC_ARGS.operationId]: operationId,
    });
  },

  getOperationProgress(operationId: string): Promise<OperationProgress | null> {
    return invoke<OperationProgress | null>(IPC_COMMANDS.getOperationProgress.name, {
      [IPC_ARGS.operationId]: operationId,
    });
  },

  onOperationProgress(listener: (progress: OperationProgress) => void): Promise<UnlistenFn> {
    return listen<OperationProgress>(OPERATION_PROGRESS_EVENT, (event) => {
      listener(event.payload);
    });
  },

  probeDeleteTarget(target: DirTarget): Promise<DeleteProbe> {
    return invoke<DeleteProbe>(IPC_COMMANDS.probeDeleteTarget.name, {
      [IPC_ARGS.target]: target,
    });
  },

  deleteEntries(request: DeleteRequest): Promise<OperationAccepted> {
    return invoke<OperationAccepted>(IPC_COMMANDS.deleteEntries.name, {
      [IPC_ARGS.request]: request,
    });
  },

  renameEntry(request: RenameRequest): Promise<MutationOutcome> {
    return invoke<MutationOutcome>(IPC_COMMANDS.renameEntry.name, {
      [IPC_ARGS.request]: request,
    });
  },

  createFolder(request: CreateFolderRequest): Promise<MutationOutcome> {
    return invoke<MutationOutcome>(IPC_COMMANDS.createFolder.name, {
      [IPC_ARGS.request]: request,
    });
  },

  undoLast(): Promise<UndoOutcome> {
    return invoke<UndoOutcome>(IPC_COMMANDS.undoLast.name);
  },

  getUndoState(): Promise<UndoState> {
    return invoke<UndoState>(IPC_COMMANDS.getUndoState.name);
  },

  setWatchedDirectories(targets: DirTarget[]): Promise<void> {
    return invoke<void>(IPC_COMMANDS.setWatchedDirectories.name, {
      [IPC_ARGS.targets]: targets,
    });
  },

  onDirectoryChanged(listener: (change: DirectoryChange) => void): Promise<UnlistenFn> {
    return listen<DirectoryChange>(DIRECTORY_CHANGED_EVENT, (event) => {
      listener(event.payload);
    });
  },

  onDragInSummary(listener: (summary: DragInSummary) => void): Promise<UnlistenFn> {
    // 票 #206：句柄是能力令牌；前端只展示摘要，落盘原样回传。
    return listen<DragInSummary>(IPC_EVENTS.dragInSummary, (event) => {
      listener(event.payload);
    });
  },

  onDragOver(listener: (notice: DragOverNotice) => void): Promise<UnlistenFn> {
    // 票 #225：高频事件；命中测试与高亮全在前端，坐标不落任何状态之外的地方。
    return listen<DragOverNotice>(IPC_EVENTS.dragOver, (event) => {
      listener(event.payload);
    });
  },

  onSingleInstanceNavigate(listener: (target: DirTarget) => void): Promise<UnlistenFn> {
    // 票 #163：单实例 --open 转发；低频事件，导航一次。
    return listen<DirTarget>(SINGLE_INSTANCE_NAVIGATE_EVENT, (event) => {
      listener(event.payload);
    });
  },

  getAppPreferences(): Promise<AppPreferences> {
    return invoke<AppPreferences>(IPC_COMMANDS.getAppPreferences.name);
  },

  updateAppPreferences(preferences: AppPreferences): Promise<void> {
    return invoke<void>(IPC_COMMANDS.updateAppPreferences.name, {
      [IPC_ARGS.preferences]: preferences,
    });
  },

  getExternalTools(): Promise<ExternalToolView[]> {
    return invoke<ExternalToolView[]>(IPC_COMMANDS.getExternalTools.name);
  },

  updateExternalTools(tools: ExternalToolView[]): Promise<void> {
    return invoke<void>(IPC_COMMANDS.updateExternalTools.name, {
      [IPC_ARGS.tools]: tools,
    });
  },

  pickExternalProgram(): Promise<PickProgramOutcome | null> {
    return invoke<PickProgramOutcome | null>(IPC_COMMANDS.pickExternalProgram.name);
  },

  launchExternalTool(request: LaunchExternalToolRequest): Promise<void> {
    // 只传程序引用 + 逻辑标识；路径解析、占位展开与 spawn 全在 Rust（§7）。
    return invoke<void>(IPC_COMMANDS.launchExternalTool.name, {
      [IPC_ARGS.request]: request,
    });
  },

  startDrag(request: SourceSelectionRequest): Promise<StartDragAccepted> {
    // 只传逻辑标识；路径解析与 OLE 全在 Rust（coding-standards §7）。
    return invoke<StartDragAccepted>(IPC_COMMANDS.startDrag.name, {
      [IPC_ARGS.request]: request,
    });
  },

  copyEntriesToClipboard(request: SourceSelectionRequest): Promise<ClipboardCopyOutcome> {
    return invoke<ClipboardCopyOutcome>(IPC_COMMANDS.copyEntriesToClipboard.name, {
      [IPC_ARGS.request]: request,
    });
  },

  cutEntriesToClipboard(request: SourceSelectionRequest): Promise<ClipboardCopyOutcome> {
    // 票 #336：剪切声明在 Rust 侧随 CF_HDROP 一起写；前端只传源选择。
    return invoke<ClipboardCopyOutcome>(IPC_COMMANDS.cutEntriesToClipboard.name, {
      [IPC_ARGS.request]: request,
    });
  },

  pasteEntriesFromClipboard(request: ClipboardPasteRequest): Promise<ClipboardPasteOutcome> {
    // 票 #336：路径反解、效果归一与落盘全在 Rust；前端只给 Transaction 与落点。
    return invoke<ClipboardPasteOutcome>(IPC_COMMANDS.pasteEntriesFromClipboard.name, {
      [IPC_ARGS.request]: request,
    });
  },

  clipboardHasFiles(): Promise<boolean> {
    // 票 #336：无参只读快查；失败由后端按 false 处理。
    return invoke<boolean>(IPC_COMMANDS.clipboardHasFiles.name);
  },

  openEntry(request: OpenEntryRequest): Promise<OpenOutcome> {
    // 只传逻辑目标 + 条目标识；路径解析、占位判定与 Shell 执行全在 Rust（§7）。
    return invoke<OpenOutcome>(IPC_COMMANDS.openEntry.name, {
      [IPC_ARGS.request]: request,
    });
  },

  dropPaths(request: DropPathsRequest): Promise<OperationAccepted> {
    // 票 #225：句柄是能力令牌；路径反查与落盘管线全在 Rust（§7）。
    return invoke<OperationAccepted>(IPC_COMMANDS.dropPaths.name, {
      [IPC_ARGS.request]: request,
    });
  },

  copyEntryPaths(request: SourceSelectionRequest): Promise<EntryPathsOutcome> {
    // 票 #200：复用源选择描述；真实路径与剪贴板写入全在 Rust，回执只有条目名。
    return invoke<EntryPathsOutcome>(IPC_COMMANDS.copyEntryPaths.name, {
      [IPC_ARGS.request]: request,
    });
  },

  showEntryProperties(request: EntryPropertiesRequest): Promise<PropertiesAccepted> {
    // 票 #200：单条目；路径解析与 SHObjectProperties 全在 Rust（§7）。
    return invoke<PropertiesAccepted>(IPC_COMMANDS.showEntryProperties.name, {
      [IPC_ARGS.request]: request,
    });
  },

  checkUpdate(): Promise<UpdateCheckResult> {
    return invoke<UpdateCheckResult>(IPC_COMMANDS.checkUpdate.name);
  },

  downloadUpdate(onEvent: (event: UpdateDownloadEvent) => void): Promise<void> {
    const channel = new Channel<UpdateDownloadEvent>(onEvent);
    return invoke<void>(IPC_COMMANDS.downloadUpdate.name, {
      [IPC_ARGS.onEvent]: channel,
    });
  },

  installUpdate(): Promise<void> {
    return invoke<void>(IPC_COMMANDS.installUpdate.name);
  },

  cancelUpdateDownload(): Promise<void> {
    return invoke<void>(IPC_COMMANDS.cancelUpdateDownload.name);
  },

  takeUpdateFailure(): Promise<UpdateFailure | null> {
    return invoke<UpdateFailure | null>(IPC_COMMANDS.takeUpdateFailure.name);
  },
};
