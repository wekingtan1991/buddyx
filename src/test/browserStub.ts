import type { UnlistenFn } from "@tauri-apps/api/event";

import type {
  AppPreferences,
  BrowserHome,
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
  EntrySummary,
  EntryThumbnail,
  EntryThumbnailRequest,
  ExternalToolView,
  FileOperationRequest,
  IpcError,
  LaunchExternalToolRequest,
  MutationOutcome,
  NavigationTargetView,
  OpenEntryRequest,
  OpenOutcome,
  PickProgramOutcome,
  PropertiesAccepted,
  OperationAccepted,
  OperationProgress,
  PageRequest,
  RenameRequest,
  RootDescriptor,
  SourceSelectionRequest,
  StartDragAccepted,
  ClipboardCopyOutcome,
  ClipboardPasteOutcome,
  ClipboardPasteRequest,
  UndoOutcome,
  UndoState,
  UpdateCheckResult,
  UpdateDownloadEvent,
  UpdateFailure,
} from "../ipc/contract";
import type { IpcClient } from "../ipc/client";
import { isTerminalTransactionState, requestEntryCount } from "../features/browser/browserState";

/** 测试用键：把「根 + 片段」拼成查表键，仅存在于测试替身里。 */
export function targetKey(rootId: string, segments: string[]): string {
  return JSON.stringify([rootId, ...segments]);
}

/** 测试夹具里的 UNC 共享（票 #55）。 */
export const UNC_SHARE = "\\\\nas\\share";
export const UNC_ROOT_ID = "unc-fixture";

/** 测试替身里的根描述符：只区分盘符根，够用即可（真实映射在 Rust 侧）。 */
export function rootDescriptorOf(rootId: string): RootDescriptor {
  if (rootId === UNC_ROOT_ID) {
    return { id: rootId, label: UNC_SHARE, kind: "unc" };
  }
  const letter = rootId.replace(/^drive-/, "").toUpperCase();
  return { id: rootId, label: `${letter}:`, kind: "drive" };
}

/**
 * 内存版 IPC 端口实现。
 *
 * 它替代的是传输层（Tauri invoke），不是后端语义：枚举与排序的真实行为由
 * `src-tauri/tests/directory_listing.rs` 覆盖。
 */
export class StubIpcClient implements IpcClient {
  readonly calls: DirListingRequest[] = [];
  /** 取图请求过的条目 id，供断言「只为可见窗口取图」。 */
  readonly iconRequests: string[] = [];
  /** 测试注入的取图结果；缺省一律降级（类型映射字形继续显示）。 */
  iconResult: EntryIcon | null = null;
  /** 缩略图请求过的条目 id（票 #59：只服务可见窗口，负结果不重复请求）。 */
  readonly thumbnailRequests: string[] = [];
  /** 测试注入的缩略图结果；缺省一律降级。 */
  thumbnailResult: EntryThumbnail | null = null;
  /** 测试注入的缩略图缓存失效监听器。 */
  thumbnailsInvalidatedListener: ((reason: "cleared" | "restored") => void) | null = null;
  /** 测试注入的进度监听器；调用它模拟后端事件推送。 */
  progressListener: ((progress: OperationProgress) => void) | null = null;
  /** 设为 true 时进度订阅失败，用于验证轮询兜底（票 #34 第 4 项）。 */
  failProgressSubscription = false;
  /** 订阅次数：断言进度 effect 不随 dispatch 拆装（票 #34 第 6 项）。 */
  progressSubscriptions = 0;
  /** 轮询 `getOperationProgress` 会回的快照；不在表里即「后端已忘记该 id」。 */
  readonly progressSnapshots = new Map<string, OperationProgress>();
  /** 未登记的 id 也回这份快照（模拟后端已有进度，免去测试猜 operationId）。 */
  progressSnapshotFallback: OperationProgress | null = null;
  /** 被查询过的 operationId，供断言轮询确实发生。 */
  readonly progressQueries: string[] = [];
  /** 指定「目录键#页序号」拉取失败，用于验证失败页的行内错误与按栏重试（票 #34）。 */
  readonly failingPages = new Set<string>();
  /** 设为 true 时 startOperation 失败，用于验证错误可见性。 */
  failOperations = false;
  /** 测试注入的冲突探测结果；默认无冲突、固定盘。 */
  conflictProbe: ConflictProbe = { conflicts: [], medium: "fixed" };
  /** 测试注入的删除介质探测；默认固定盘（走回收站）。 */
  deleteProbe: DeleteProbe = { medium: "fixed", permanent: false };
  /** 测试注入的目录变化监听器；调用它模拟后端推送（票 #14）。 */
  directoryListener: ((change: DirectoryChange) => void) | null = null;
  /** 每次 `setWatchedDirectories` 的目标清单，供断言「只监听可见目录」。 */
  readonly watchRequests: DirTarget[][] = [];
  /** 票 #225：测试注入的拖入悬停监听器；emitDragOver 模拟后端推送。 */
  dragOverListener: ((notice: DragOverNotice) => void) | null = null;
  /** 票 #225：测试注入的拖入摘要监听器；emitDragInSummary 模拟后端推送。 */
  dragInSummaryListener: ((summary: DragInSummary) => void) | null = null;
  /** 票 #225：记录 dropPaths 请求，供断言目的地 / 句柄 / 效果。 */
  readonly dropPathsRequests: DropPathsRequest[] = [];
  /** 合成大目录：逻辑目标键 → 总条目数。 */
  private readonly largeDirectories = new Map<string, number>();
  /** 票 #60：启动读回的偏好；测试可直接预置来模拟「重启后保留」。 */
  appPreferences: AppPreferences = {
    density: "comfortable",
    defaultSort: { key: "name", direction: "asc" },
    language: "zh-CN",
    sidebarVisible: true,
    defaultView: "list",
    parallelCopy: false,
    showHidden: false,
  };
  /** 每次控件变化写回的整份偏好，供断言「改动即存」。 */
  readonly preferenceUpdates: AppPreferences[] = [];
  /** 票 #120：外部工具清单测试替身（只有视图，无路径）。 */
  externalTools: ExternalToolView[] = [];
  /** 票 #120：记录启动请求，供断言只传逻辑标识。 */
  readonly launchExternalToolRequests: LaunchExternalToolRequest[] = [];
  /** 票 #120：pickExternalProgram 的模拟返回；缺省 null 表示用户取消。 */
  pickProgramOutcome: PickProgramOutcome | null = null;

  constructor(
    /** 启动信息；测试可改写它来模拟「运行期插拔盘符后后端给出新根」（票 #143）。 */
    public home: BrowserHome,
    private readonly pages: Map<string, DirListingPage>,
  ) {}

  /** `getBrowserHome` 的调用次数：启动一次，刷新根每次再加一。 */
  browserHomeCalls = 0;
  /** 设为非空时 `getBrowserHome` 一律失败（票 #143：刷新根失败必须可见）。 */
  failBrowserHome: IpcError | null = null;

  getBrowserHome(): Promise<BrowserHome> {
    this.browserHomeCalls += 1;
    if (this.failBrowserHome) {
      return Promise.reject(
        Object.assign(new Error(this.failBrowserHome.messageKey), this.failBrowserHome),
      );
    }
    return Promise.resolve(this.home);
  }

  getAppPreferences(): Promise<AppPreferences> {
    return Promise.resolve(this.appPreferences);
  }

  updateAppPreferences(preferences: AppPreferences): Promise<void> {
    this.preferenceUpdates.push(preferences);
    this.appPreferences = preferences;
    return Promise.resolve();
  }

  getExternalTools(): Promise<ExternalToolView[]> {
    return Promise.resolve(this.externalTools);
  }

  updateExternalTools(tools: ExternalToolView[]): Promise<void> {
    this.externalTools = tools;
    return Promise.resolve();
  }

  pickExternalProgram(): Promise<PickProgramOutcome | null> {
    // 测试替身不弹真对话框；用例预置 pickProgramOutcome 来模拟选中结果。
    return Promise.resolve(this.pickProgramOutcome);
  }

  launchExternalTool(request: LaunchExternalToolRequest): Promise<void> {
    this.launchExternalToolRequests.push(request);
    return Promise.resolve();
  }

  listDirectoryPage(request: DirListingRequest): Promise<DirListingPage> {
    this.calls.push(request);
    const key = targetKey(request.target.rootId, request.target.segments);
    // 失败页按页序号登记（offset / limit），与调用方拿到的页号同一口径。
    const pageIndex = Math.floor(request.page.offset / request.page.limit);
    if (this.failingPages.has(`${key}#${pageIndex}`)) {
      return Promise.reject(pageError());
    }
    const largeTotal = this.largeDirectories.get(key);
    if (largeTotal !== undefined) {
      // 大目录按请求页合成，不把 10 万条塞进内存（ADR-0005 的测试等价物）。
      return Promise.resolve(syntheticPage(request.page, largeTotal));
    }
    const page = this.pages.get(key);
    if (!page) {
      return Promise.reject(new Error("测试夹具缺少该目录的页面"));
    }
    // 过滤在替身里同样生效：UI 断言要能看到「筛掉」的效果。真实匹配语义
    // （大小写、多词、分页窗口）由 `src-tauri/tests/directory_listing.rs` 覆盖。
    const entries = page.entries.filter((entry) => matchesFilter(entry.name, request.filter));
    return Promise.resolve({
      entries,
      total: entries.length,
      nextOffset: null,
      // 过滤不改快照本身：同一目录的任何一页共享同一个指纹（票 #70）。
      revision: page.revision,
    });
  }

  getEntryIcon(request: EntryIconRequest): Promise<EntryIcon> {
    this.iconRequests.push(request.entryId);
    return Promise.resolve(
      this.iconResult ?? {
        entryId: request.entryId,
        width: 0,
        height: 0,
        rgba: [],
        isFallback: true,
      },
    );
  }

  getEntryThumbnail(request: EntryThumbnailRequest): Promise<EntryThumbnail> {
    this.thumbnailRequests.push(request.entryId);
    return Promise.resolve(
      this.thumbnailResult ?? {
        entryId: request.entryId,
        width: 0,
        height: 0,
        rgba: [],
        isFallback: true,
      },
    );
  }

  onThumbnailsInvalidated(listener: (reason: "cleared" | "restored") => void): Promise<UnlistenFn> {
    this.thumbnailsInvalidatedListener = listener;
    return Promise.resolve(noopUnlisten);
  }

  /** 模拟后端推送一次缩略图缓存失效（最小化 / 持续失焦 / 回前台）。 */
  emitThumbnailsInvalidated(reason: "cleared" | "restored" = "restored"): void {
    this.thumbnailsInvalidatedListener?.(reason);
  }

  /**
   * 把某个目录换成「合成的大目录」：只有行号，没有真实条目清单。
   *
   * 用于验证选区跨未加载页时的行为（票 #33）。该模式不模拟过滤词——过滤
   * 语义由 Rust 侧单测与集成测试覆盖。
   */
  setLargeDirectory(target: DirTarget, total: number): void {
    this.largeDirectories.set(targetKey(target.rootId, target.segments), total);
  }

  /** 改夹具页：模拟外部进程增删文件后后端给出新一页。 */
  setDirectoryPage(target: DirTarget, page: DirListingPage): void {
    this.pages.set(targetKey(target.rootId, target.segments), page);
  }

  setWatchedDirectories(targets: DirTarget[]): Promise<void> {
    this.watchRequests.push(targets);
    return Promise.resolve();
  }

  onDirectoryChanged(listener: (change: DirectoryChange) => void): Promise<UnlistenFn> {
    this.directoryListener = listener;
    return Promise.resolve(noopUnlisten);
  }

  /** 模拟后端推送一次目录变化。 */
  emitDirectoryChange(change: DirectoryChange): void {
    this.directoryListener?.(change);
  }

  onDragOver(listener: (notice: DragOverNotice) => void): Promise<UnlistenFn> {
    this.dragOverListener = listener;
    return Promise.resolve(noopUnlisten);
  }

  /** 模拟后端推送一次拖入悬停（票 225）；position=null 表示离开。 */
  emitDragOver(notice: DragOverNotice): void {
    this.dragOverListener?.(notice);
  }

  onDragInSummary(listener: (summary: DragInSummary) => void): Promise<UnlistenFn> {
    this.dragInSummaryListener = listener;
    return Promise.resolve(noopUnlisten);
  }

  /** 模拟后端推送一次拖入摘要（票 206/225：真实路径已句柄化）。 */
  emitDragInSummary(summary: DragInSummary): void {
    this.dragInSummaryListener?.(summary);
  }

  /** 票 #163：单实例 --open 导航监听器；测试注入后模拟后端推送。 */
  private singleInstanceNavigateListener: ((target: DirTarget) => void) | null = null;

  onSingleInstanceNavigate(listener: (target: DirTarget) => void): Promise<UnlistenFn> {
    this.singleInstanceNavigateListener = listener;
    return Promise.resolve(noopUnlisten);
  }

  /** 模拟第二次启动 --open 转发（票 #163）。 */
  emitSingleInstanceNavigate(target: DirTarget): void {
    this.singleInstanceNavigateListener?.(target);
  }

  dropPaths(request: DropPathsRequest): Promise<OperationAccepted> {
    this.dropPathsRequests.push(request);
    return Promise.resolve({ operationId: request.operationId, total: request.handles.length });
  }

  /** 票 #336：粘贴请求记录，供断言只带 Transaction 标识与逻辑目标、无路径。 */
  readonly pasteRequests: ClipboardPasteRequest[] = [];
  /** 票 #336：预置粘贴回执；null 表示 OS 剪贴板没有文件内容（回 total=0）。 */
  clipboardPasteOutcome: ClipboardPasteOutcome | null = null;
  /** 票 #336：模拟「OS 剪贴板挂着文件载荷」的快查结果。 */
  osClipboardHasFiles = false;
  /** 设为非空时 paste_entries_from_clipboard 一律失败。 */
  failClipboardPaste: IpcError | null = null;

  pasteEntriesFromClipboard(request: ClipboardPasteRequest): Promise<ClipboardPasteOutcome> {
    this.pasteRequests.push(request);
    if (this.failClipboardPaste) {
      return Promise.reject(
        Object.assign(new Error(this.failClipboardPaste.messageKey), this.failClipboardPaste),
      );
    }
    if (!this.clipboardPasteOutcome) {
      return Promise.resolve({ operationId: request.operationId, total: 0, effect: "copy" });
    }
    return Promise.resolve(this.clipboardPasteOutcome);
  }

  clipboardHasFiles(): Promise<boolean> {
    return Promise.resolve(this.osClipboardHasFiles);
  }

  /** 模拟后端推送一次操作进度（票 #44：删除也走同一条事件通道）。 */
  emitOperationProgress(progress: OperationProgress): void {
    // 终态意味着后端可能登记了一步撤销：桩先更新撤销栈再推事件，否则
    // 「终态 → 刷新撤销栈」的查询会读到旧值，这条接线删掉也不会红（票 #34）。
    // 复制本来就不产生撤销步骤（ADR-0003），所以只有移动/删除会翻。
    if (isTerminalTransactionState(progress.state) && progress.kind !== "copy") {
      this.undoState = {
        canUndo: true,
        depth: this.undoState.depth + 1,
        capacity: this.undoState.capacity,
      };
    }
    this.progressListener?.(progress);
  }

  /**
   * 测试替身里的地址解析：只识别夹具中的盘符路径。
   * 真实的路径语义（UNC / 相对路径 / 中文片段 / 目录存在性）由
   * `src-tauri/src/fs/roots.rs` 的 Rust 测试覆盖，这里模拟的是传输层往返。
   */
  resolveNavigationTarget(input: string): Promise<NavigationTargetView> {
    const trimmed = input.trim();
    // UNC 只认夹具里那一个共享：真实的 UNC 判定与编码在 Rust 侧测。
    if (trimmed.toLowerCase().startsWith(UNC_SHARE.toLowerCase())) {
      const rest = trimmed.slice(UNC_SHARE.length).split(/[\\/]/).filter(Boolean);
      const uncTarget: DirTarget = { rootId: UNC_ROOT_ID, segments: rest };
      if (!this.pages.has(targetKey(UNC_ROOT_ID, rest))) {
        return Promise.reject(addressError("ipc.error.addressNotDirectory"));
      }
      return Promise.resolve({
        target: uncTarget,
        root: rootDescriptorOf(UNC_ROOT_ID),
        displayPath: [UNC_SHARE, ...rest].join("\\"),
      });
    }

    const match = /^([A-Za-z]):[\\/](.*)$/.exec(trimmed);
    if (!match) {
      return Promise.reject(addressError("ipc.error.addressInvalid"));
    }
    const segments = match[2].split(/[\\/]/).filter(Boolean);
    const target: DirTarget = {
      rootId: `drive-${match[1].toLowerCase()}`,
      segments,
    };
    if (!this.pages.has(targetKey(target.rootId, segments))) {
      return Promise.reject(addressError("ipc.error.addressNotDirectory"));
    }
    return Promise.resolve({
      target,
      root: rootDescriptorOf(target.rootId),
      displayPath: `${match[1].toUpperCase()}:\\${segments.join("\\")}`,
    });
  }

  describeNavigationTarget(target: DirTarget): Promise<NavigationTargetView> {
    if (target.rootId === UNC_ROOT_ID) {
      return Promise.resolve({
        target,
        root: rootDescriptorOf(target.rootId),
        displayPath: [UNC_SHARE, ...target.segments].join("\\"),
      });
    }
    const letter = target.rootId.replace(/^drive-/, "").toUpperCase();
    return Promise.resolve({
      target,
      root: rootDescriptorOf(target.rootId),
      displayPath: `${letter}:\\${target.segments.join("\\")}`,
    });
  }

  /** 测试替身：记录提交的操作，不执行真实 IO（真实行为由 Rust 集成测试覆盖）。 */
  readonly operations: FileOperationRequest[] = [];

  probeConflicts(request: FileOperationRequest): Promise<ConflictProbe> {
    void request;
    return Promise.resolve(this.conflictProbe);
  }

  startOperation(request: FileOperationRequest): Promise<OperationAccepted> {
    this.operations.push(request);
    if (this.failOperations) {
      return Promise.reject(
        Object.assign(new Error("stub failure"), {
          code: "IO_ERROR" as const,
          messageKey: "ipc.error.ioError",
          params: {},
        }),
      );
    }
    return Promise.resolve({ operationId: request.operationId, total: requestEntryCount(request) });
  }

  readonly cancelledOperations: string[] = [];

  cancelOperation(operationId: string): Promise<void> {
    this.cancelledOperations.push(operationId);
    return Promise.resolve();
  }

  getOperationProgress(operationId: string): Promise<OperationProgress | null> {
    this.progressQueries.push(operationId);
    const snapshot =
      this.progressSnapshots.get(operationId) ??
      (this.progressSnapshotFallback
        ? { ...this.progressSnapshotFallback, operationId }
        : undefined);
    return Promise.resolve(snapshot ?? null);
  }

  onOperationProgress(listener: (progress: OperationProgress) => void): Promise<UnlistenFn> {
    this.progressSubscriptions += 1;
    if (this.failProgressSubscription) {
      // 与真实 Tauri listen 失败同形：一个带 code / messageKey 的拒绝。
      return Promise.reject(
        Object.assign(new Error("listen failed"), {
          code: "IO_ERROR" as const,
          messageKey: "ipc.error.ioError",
          params: {},
        }),
      );
    }
    this.progressListener = listener;
    return Promise.resolve(noopUnlisten);
  }

  /** 变更类调用的记录，供断言「前端只传了意图」。 */
  readonly deletions: DeleteRequest[] = [];
  readonly renames: RenameRequest[] = [];
  readonly createdFolders: CreateFolderRequest[] = [];
  undoCalls = 0;
  /** 测试注入的撤销栈状态；`getUndoState` 原样返回。 */
  undoState: UndoState = { canUndo: false, depth: 0, capacity: 20 };
  /** 测试注入的下一次撤销结果；为空时 `undoLast` 按「没有可撤销项」失败。 */
  nextUndoOutcome: UndoOutcome | null = null;
  /** 设为非空时变更类调用一律失败，用于验证错误可见性。 */
  failMutation: IpcError | null = null;
  /** 设为一律返回该结果，用于验证「部分跳过」提示。 */
  nextMutationOutcome: MutationOutcome | null = null;

  probeDeleteTarget(target: DirTarget): Promise<DeleteProbe> {
    void target;
    return Promise.resolve(this.deleteProbe);
  }

  deleteEntries(request: DeleteRequest): Promise<OperationAccepted> {
    this.deletions.push(request);
    if (this.failMutation) {
      return Promise.reject(
        Object.assign(new Error(this.failMutation.messageKey), this.failMutation),
      );
    }
    return Promise.resolve({
      operationId: request.operationId,
      total: requestEntryCount(request),
    });
  }

  renameEntry(request: RenameRequest): Promise<MutationOutcome> {
    this.renames.push(request);
    return this.mutationResult("rename", 1);
  }

  createFolder(request: CreateFolderRequest): Promise<MutationOutcome> {
    this.createdFolders.push(request);
    return this.mutationResult("createFolder", 1, request.name);
  }

  undoLast(): Promise<UndoOutcome> {
    this.undoCalls += 1;
    if (this.nextUndoOutcome) {
      const outcome = this.nextUndoOutcome;
      this.undoState = outcome.state;
      return Promise.resolve(outcome);
    }
    return Promise.reject(
      Object.assign(new Error("undo empty"), {
        code: "NOT_FOUND" as const,
        messageKey: "ipc.error.undoEmpty",
        params: {},
      }),
    );
  }

  getUndoState(): Promise<UndoState> {
    return Promise.resolve(this.undoState);
  }

  /** 票 205：对外拖出与 OS 剪贴板请求记录，供断言只传逻辑标识、条目表达与契约一致。 */
  readonly dragRequests: SourceSelectionRequest[] = [];
  readonly clipboardRequests: SourceSelectionRequest[] = [];
  /** 设为非空时 start_drag 一律失败，用于验证错误可见性。 */
  failDragStart: IpcError | null = null;
  /** 设为非空时 copy_entries_to_clipboard 一律失败。 */
  failClipboard: IpcError | null = null;
  /** 设为 false 时模拟系统剪贴板写入失败（回执 osClipboard=false，不抛错）。 */
  osClipboardSucceeds = true;

  startDrag(request: SourceSelectionRequest): Promise<StartDragAccepted> {
    this.dragRequests.push(request);
    if (this.failDragStart) {
      return Promise.reject(
        Object.assign(new Error(this.failDragStart.messageKey), this.failDragStart),
      );
    }
    return Promise.resolve({ total: selectionSize(request) });
  }

  copyEntriesToClipboard(request: SourceSelectionRequest): Promise<ClipboardCopyOutcome> {
    this.clipboardRequests.push(request);
    if (this.failClipboard) {
      return Promise.reject(
        Object.assign(new Error(this.failClipboard.messageKey), this.failClipboard),
      );
    }
    return Promise.resolve({
      total: selectionSize(request),
      osClipboard: this.osClipboardSucceeds,
    });
  }

  /** 票 #336：剪切请求记录；与复制分开记，供断言两个入口互不串线。 */
  readonly cutRequests: SourceSelectionRequest[] = [];

  cutEntriesToClipboard(request: SourceSelectionRequest): Promise<ClipboardCopyOutcome> {
    this.cutRequests.push(request);
    if (this.failClipboard) {
      return Promise.reject(
        Object.assign(new Error(this.failClipboard.messageKey), this.failClipboard),
      );
    }
    return Promise.resolve({
      total: selectionSize(request),
      osClipboard: this.osClipboardSucceeds,
    });
  }

  /** 票 #200：复制路径请求记录，供断言请求体不带路径、回执只有条目名。 */
  readonly pathRequests: SourceSelectionRequest[] = [];
  /** 票 #200：属性请求记录，供断言只传单条目 + 逻辑目标。 */
  readonly propertiesRequests: EntryPropertiesRequest[] = [];
  /** 设为非空时 show_entry_properties 一律失败。 */
  failProperties: IpcError | null = null;

  copyEntryPaths(request: SourceSelectionRequest): Promise<EntryPathsOutcome> {
    this.pathRequests.push(request);
    if (this.failClipboard) {
      return Promise.reject(
        Object.assign(new Error(this.failClipboard.messageKey), this.failClipboard),
      );
    }
    const names = request.entries.map((entry) => entry.name);
    return Promise.resolve({
      total: names.length,
      osClipboard: this.osClipboardSucceeds,
      names,
    });
  }

  showEntryProperties(request: EntryPropertiesRequest): Promise<PropertiesAccepted> {
    this.propertiesRequests.push(request);
    if (this.failProperties) {
      return Promise.reject(
        Object.assign(new Error(this.failProperties.messageKey), this.failProperties),
      );
    }
    return Promise.resolve({});
  }

  /** 票 188：文件打开请求记录，供断言只传逻辑目标 + 条目标识。 */
  readonly openRequests: OpenEntryRequest[] = [];
  /** 打开回执队列：测试按顺序出队；空队默认 opened。 */
  openOutcomes: OpenOutcome[] = [];
  /** 设为非空时 open_entry 一律失败，用于验证错误可见性。 */
  failOpen: IpcError | null = null;

  openEntry(request: OpenEntryRequest): Promise<OpenOutcome> {
    this.openRequests.push(request);
    if (this.failOpen) {
      return Promise.reject(Object.assign(new Error(this.failOpen.messageKey), this.failOpen));
    }
    return Promise.resolve(this.openOutcomes.shift() ?? { result: "opened" });
  }

  // ── 票 #198：更新三段命令的测试替身 ─────────────────────────────

  /** 检查结果队列：空队默认无更新。 */
  updateCheckOutcome: UpdateCheckResult = { status: "upToDate" };
  failUpdateCheck: IpcError | null = null;
  readonly updateCheckCalls: number[] = [];
  /** 下载命令收到的 Channel 回调；测试通过 `emitUpdateDownload` 推事件。 */
  updateDownloadListener: ((event: UpdateDownloadEvent) => void) | null = null;
  readonly updateDownloadCalls: number[] = [];
  failUpdateDownload: IpcError | null = null;
  readonly updateCancelCalls: number[] = [];
  readonly updateInstallCalls: number[] = [];
  failUpdateInstall: IpcError | null = null;
  /** 启动期读回的失败留痕；缺省无。 */
  updateFailure: UpdateFailure | null = null;

  checkUpdate(): Promise<UpdateCheckResult> {
    this.updateCheckCalls.push(Date.now());
    if (this.failUpdateCheck) {
      return Promise.reject(
        Object.assign(new Error(this.failUpdateCheck.messageKey), this.failUpdateCheck),
      );
    }
    return Promise.resolve(this.updateCheckOutcome);
  }

  downloadUpdate(onEvent: (event: UpdateDownloadEvent) => void): Promise<void> {
    this.updateDownloadCalls.push(Date.now());
    this.updateDownloadListener = onEvent;
    if (this.failUpdateDownload) {
      return Promise.reject(
        Object.assign(new Error(this.failUpdateDownload.messageKey), this.failUpdateDownload),
      );
    }
    return Promise.resolve();
  }

  emitUpdateDownload(event: UpdateDownloadEvent): void {
    this.updateDownloadListener?.(event);
  }

  cancelUpdateDownload(): Promise<void> {
    this.updateCancelCalls.push(Date.now());
    return Promise.resolve();
  }

  installUpdate(): Promise<void> {
    this.updateInstallCalls.push(Date.now());
    if (this.failUpdateInstall) {
      return Promise.reject(
        Object.assign(new Error(this.failUpdateInstall.messageKey), this.failUpdateInstall),
      );
    }
    return Promise.resolve();
  }

  takeUpdateFailure(): Promise<UpdateFailure | null> {
    const failure = this.updateFailure;
    this.updateFailure = null;
    return Promise.resolve(failure);
  }

  private mutationResult(
    kind: MutationOutcome["kind"],
    completed: number,
    createdName: string | null = null,
  ): Promise<MutationOutcome> {
    if (this.failMutation) {
      return Promise.reject(
        Object.assign(new Error(this.failMutation.messageKey), this.failMutation),
      );
    }
    if (this.nextMutationOutcome) {
      return Promise.resolve(this.nextMutationOutcome);
    }
    return Promise.resolve({
      kind,
      completed,
      skipped: 0,
      failures: [],
      createdName,
    });
  }
}

function noopUnlisten(): void {
  // 测试替身没有真实事件源，退订是空操作。
}

/** 选区条数（票 205）：显式清单按条数，区间按行数（与后端解析口径一致）。 */
function selectionSize(request: SourceSelectionRequest): number {
  return request.range !== null && request.range !== undefined
    ? request.range.end - request.range.start + 1
    : request.entries.length;
}

/** 与后端同语义的过滤：空白分词、全部命中、大小写不敏感。 */
function matchesFilter(name: string, filter: string | null | undefined): boolean {
  const tokens = (filter ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return true;
  }
  const lowered = name.toLowerCase();
  return tokens.every((token) => lowered.includes(token));
}

/** 合成大目录的一页：名称与 id 都由行号决定，断言可直接推算。 */
function syntheticPage(page: PageRequest, total: number): DirListingPage {
  const entries: EntrySummary[] = [];
  const end = Math.min(page.offset + page.limit, total);
  for (let index = page.offset; index < end; index += 1) {
    entries.push({
      id: `bulk-${index}`,
      name: `条目-${index}.txt`,
      kind: "file",
      sizeBytes: 1,
      modifiedAtMs: 0,
      label: null,
      isPlaceholder: false,
      isSymlink: false,
    });
  }
  return {
    entries,
    total,
    nextOffset: end < total ? end : null,
    revision: SYNTHETIC_REVISION,
  };
}

/** 合成大目录的固定指纹：行号不随内容变，测试里可预期。 */
const SYNTHETIC_REVISION = "a1a1a1a1a1a1a1a1";

function addressError(messageKey: string): Error & IpcError {
  return Object.assign(new Error(messageKey), {
    code: "CONTRACT_VIOLATION" as const,
    messageKey,
    params: {},
  });
}

/** 分页拉取失败：形状与真实 IPC 错误一致（票 #34 的失败页重试）。 */
function pageError(): Error & IpcError {
  return Object.assign(new Error("page failed"), {
    code: "IO_ERROR" as const,
    messageKey: "ipc.error.ioError",
    params: {},
  });
}

const USERS_PAGE: DirListingPage = {
  entries: [
    {
      id: "dir-docs",
      name: "docs",
      kind: "directory",
      sizeBytes: null,
      modifiedAtMs: 1_796_112_000_000,
      label: null,
      isPlaceholder: false,
      isSymlink: false,
    },
    {
      id: "file-a",
      name: "a.txt",
      kind: "file",
      sizeBytes: 1_024,
      modifiedAtMs: 1_796_025_600_000,
      label: null,
      isPlaceholder: false,
      isSymlink: false,
    },
    {
      id: "file-b",
      name: "b.txt",
      kind: "file",
      sizeBytes: 2_048,
      modifiedAtMs: 1_796_000_000_000,
      label: null,
      isPlaceholder: false,
      isSymlink: false,
    },
  ],
  total: 3,
  nextOffset: null,
  revision: "1111111111111111",
};

const DOCS_PAGE: DirListingPage = {
  entries: [
    {
      id: "file-inside",
      name: "inside.txt",
      kind: "file",
      sizeBytes: 12,
      modifiedAtMs: 1_796_112_000_000,
      label: null,
      isPlaceholder: false,
      isSymlink: false,
    },
  ],
  total: 1,
  nextOffset: null,
  revision: "2222222222222222",
};

const UNC_SHARE_PAGE: DirListingPage = {
  entries: [
    {
      id: "dir-archive",
      name: "archive",
      kind: "directory",
      sizeBytes: null,
      modifiedAtMs: 1_796_112_000_000,
      label: null,
      isPlaceholder: false,
      isSymlink: false,
    },
  ],
  total: 1,
  nextOffset: null,
  revision: "3333333333333333",
};

/** 固定夹具：`C:\Users` 有 3 项，`C:\Users\docs` 有 1 项。 */
export function createBrowserStub(): StubIpcClient {
  return new StubIpcClient(
    {
      roots: [{ id: "drive-c", label: "C:", kind: "drive" }],
      initialTarget: { rootId: "drive-c", segments: ["Users"] },
      quickAccess: [
        {
          id: "quick-home",
          labelKey: "browser.sidebar.home",
          target: { rootId: "drive-c", segments: ["Users"] },
        },
        {
          id: "quick-docs",
          labelKey: "browser.sidebar.downloads",
          target: { rootId: "drive-c", segments: ["Users", "docs"] },
        },
      ],
    },
    new Map([
      [targetKey("drive-c", ["Users"]), USERS_PAGE],
      [targetKey("drive-c", ["Users", "docs"]), DOCS_PAGE],
      [targetKey(UNC_ROOT_ID, []), UNC_SHARE_PAGE],
    ]),
  );
}
