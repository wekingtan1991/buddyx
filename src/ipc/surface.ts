/**
 * IPC 传输表面：命令名、参数键与事件名（票 #71）。
 *
 * 权威定义在 Rust `src-tauri/src/lib.rs` 的 `define_ipc_surface!` 宏，
 * 两侧共用 `src-tauri/tests/fixtures/ipc_commands.json` 作为对照物。
 * `client.ts` 的 `invoke` / `listen` 只引用这里的常量，不再裸写传输层字面量。
 */

/** 前端传给 Tauri 的参数键；调用处用计算属性引用，不在 client.ts 裸写。 */
export const IPC_ARGS = {
  request: "request",
  input: "input",
  target: "target",
  operationId: "operationId",
  targets: "targets",
  preferences: "preferences",
  /** 票 #120：外部工具清单的参数键。 */
  tools: "tools",
  /** 票 #198：Rust `Channel<UpdateDownloadEvent>` 的 IPC 参数键。 */
  onEvent: "onEvent",
} as const;

/** 命令名 → 前端必须传的参数键（Tauri 注入的 State / Window / AppHandle 不计）。 */
export const IPC_COMMANDS = {
  getBrowserHome: { name: "get_browser_home", args: [] },
  resolveNavigationTarget: { name: "resolve_navigation_target", args: [IPC_ARGS.input] },
  describeNavigationTarget: { name: "describe_navigation_target", args: [IPC_ARGS.target] },
  listDirectoryPage: { name: "list_directory_page", args: [IPC_ARGS.request] },
  getEntryIcon: { name: "get_entry_icon", args: [IPC_ARGS.request] },
  getEntryThumbnail: { name: "get_entry_thumbnail", args: [IPC_ARGS.request] },
  setWatchedDirectories: { name: "set_watched_directories", args: [IPC_ARGS.targets] },
  probeConflicts: { name: "probe_conflicts", args: [IPC_ARGS.request] },
  startOperation: { name: "start_file_operation", args: [IPC_ARGS.request] },
  cancelOperation: { name: "cancel_file_operation", args: [IPC_ARGS.operationId] },
  getOperationProgress: { name: "get_operation_progress", args: [IPC_ARGS.operationId] },
  dropPaths: { name: "drop_paths", args: [IPC_ARGS.request] },
  /** 票 #205：对外拖出——源选择交给 Rust 的 OLE 拖出，独立 STA 线程立即回执。 */
  startDrag: { name: "start_drag", args: [IPC_ARGS.request] },
  /** 票 #205：源选择写 OS 剪贴板（Ctrl+C 的键盘等价拖出入口）。 */
  copyEntriesToClipboard: { name: "copy_entries_to_clipboard", args: [IPC_ARGS.request] },
  /** 票 #336：剪切写 OS 剪贴板（CF_HDROP + Preferred DropEffect=MOVE），与 Explorer 互通。 */
  cutEntriesToClipboard: { name: "cut_entries_to_clipboard", args: [IPC_ARGS.request] },
  /** 票 #336：粘贴自读 OS 剪贴板（CF_HDROP）落既有 copy/move 管线。 */
  pasteEntriesFromClipboard: { name: "paste_entries_from_clipboard", args: [IPC_ARGS.request] },
  /** 票 #336：OS 剪贴板是否挂着文件载荷（右键「粘贴」可用性快查）。 */
  clipboardHasFiles: { name: "clipboard_has_files", args: [] },
  /** 票 #188：文件打开——双击 / Enter / 右键「打开」共用，目录不走本命令。 */
  openEntry: { name: "open_entry", args: [IPC_ARGS.request] },
  /** 票 #200：复制路径——后端解析真实路径写 OS 剪贴板文本，回执只有条目名。 */
  copyEntryPaths: { name: "copy_entry_paths", args: [IPC_ARGS.request] },
  /** 票 #200：属性——SHObjectProperties 独立线程打开，单条目。 */
  showEntryProperties: { name: "show_entry_properties", args: [IPC_ARGS.request] },
  probeDeleteTarget: { name: "probe_delete_target", args: [IPC_ARGS.target] },
  deleteEntries: { name: "delete_entries", args: [IPC_ARGS.request] },
  renameEntry: { name: "rename_entry", args: [IPC_ARGS.request] },
  createFolder: { name: "create_folder", args: [IPC_ARGS.request] },
  undoLast: { name: "undo_last", args: [] },
  getUndoState: { name: "get_undo_state", args: [] },
  getAppPreferences: { name: "get_app_preferences", args: [] },
  updateAppPreferences: { name: "update_app_preferences", args: [IPC_ARGS.preferences] },
  /** 票 #120：外部工具清单；选程序只在 Rust 侧弹窗，启动只传逻辑标识。 */
  getExternalTools: { name: "get_external_tools", args: [] },
  updateExternalTools: { name: "update_external_tools", args: [IPC_ARGS.tools] },
  pickExternalProgram: { name: "pick_external_program", args: [] },
  launchExternalTool: { name: "launch_external_tool", args: [IPC_ARGS.request] },
  /** 票 #198：更新三段命令；download 只推进度，install 由用户显式触发。 */
  checkUpdate: { name: "check_update", args: [] },
  downloadUpdate: { name: "download_update", args: [IPC_ARGS.onEvent] },
  installUpdate: { name: "install_update", args: [] },
  cancelUpdateDownload: { name: "cancel_update_download", args: [] },
  takeUpdateFailure: { name: "take_update_failure", args: [] },
} as const satisfies Record<string, { name: string; args: readonly string[] }>;

export type IpcCommandKey = keyof typeof IPC_COMMANDS;
export type IpcCommandName = (typeof IPC_COMMANDS)[IpcCommandKey]["name"];
export type IpcArgs<K extends IpcCommandKey> = (typeof IPC_COMMANDS)[K]["args"][number];

/** 推送事件名；与 Rust `OPERATION_PROGRESS_EVENT` / `DIRECTORY_CHANGED_EVENT` 对应。 */
export const IPC_EVENTS = {
  operationProgress: "buddyx://operation-progress",
  directoryChanged: "buddyx://directory-changed",
  /** 票 #59：缩略图像素缓存被清空 / 窗口回到前台，前端按可见窗口重新取图。 */
  thumbnailsInvalidated: "buddyx://thumbnails-invalidated",
  /** 票 #206：外部拖入摘要——句柄清单 + 汇总要素，真实路径不出 Rust。 */
  dragInSummary: "buddyx://drag-in-summary",
  /** 票 #225：拖入悬停坐标（物理像素）；position=null 表示拖拽已离开。 */
  dragOver: "buddyx://drag-over",
  /** 票 #163：单实例第二次启动的 --open 目录转发；前端在当前活动标签页导航。 */
  singleInstanceNavigate: "buddyx://single-instance-navigate",
} as const;
