import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { ipcClient, type IpcClient } from "../../ipc/client";
import type {
  ConflictEntry,
  ConflictProbe,
  ConflictPolicy,
  DeleteProbe,
  DeleteRequest,
  DirListingPage,
  DirListingRequest,
  DirTarget,
  DragInSummary,
  FileOperationRequest,
  IpcError,
  MutationKind,
  MutationOutcome,
  NavigationTargetView,
  OperationEntry,
  OperationFailure,
  OperationKind,
  OperationProgress,
  RestoreRename,
  RootDescriptor,
  SortKey,
  SortSpec,
  UndoState,
  ViewRange,
} from "../../ipc/contract";
import { toIpcError } from "../../ipc/errors";
import { collectPaneRects, hitTestPanes, resolveDropEffect, toLogicalPoint } from "./dragIn";
import {
  type ClipboardPayload,
  clipboardMatchesTarget,
  clipboardReducer,
  initialClipboardState,
} from "./clipboardState";
import {
  type AddressFocusRequest,
  type BrowserAction,
  type BrowserState,
  type SelectionIntent,
  canGoBack,
  canGoForward,
  canGoUp,
  currentTarget,
  DEFAULT_SORT,
  entryAt,
  isTerminalTransactionState,
  PAGE_SIZE,
  pageBelongsToSnapshot,
  requestEntryCount,
  selectedCount,
  selectionIntent,
  singleSelectedIndex,
  sameTarget,
  targetKey,
} from "./browserState";
import { type FilterState, normalizeFilter } from "./filterState";
import { destinationInsideDraggedEntries, type PaneDragEffect } from "./paneDrag";
import {
  activeTab,
  createTabsState,
  isSplit,
  paneTabIds,
  tabTitle,
  tabsReducer,
  transferDestinationId,
} from "./tabState";
import type { KeyboardViewContext } from "./viewMode";

/** PageUp/PageDown 的默认跳行数（M0 不按视口高度算）。 */
const PAGE_JUMP = 10;

/**
 * 键盘事件的最小结构。
 *
 * React 合成事件与原生 `KeyboardEvent` 都满足它，这样同一套键盘逻辑
 * 既能挂 window 监听，也能在组件里复用。
 */
export interface KeyboardCommandEvent {
  key: string;
  /**
   * 物理键位（`KeyboardEvent.code`）。`key` 随键盘布局和修饰键变化
   * （Shift+\ 在多数布局上就是 `|`），判断反斜杠组合键时用它兜底。
   */
  code?: string;
  altKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  /** 长按产生的自动重复；粘贴与跨栏搬运不重复提交（票 #34）。 */
  repeat: boolean;
  target: EventTarget | null;
  preventDefault(): void;
}

/** 标签条展示用的最小投影，不把内部 reducer 结构漏给组件。 */
export interface TabSummary {
  id: string;
  label: string;
  active: boolean;
}

/**
 * 单个分屏栏的控制器：FileList 只依赖这个切面。
 *
 * 每栏各持一份浏览状态（分页窗口、选区、滚动位置随标签走，ADR-0005
 * 红线在分屏下同样成立），分页请求也按栏各自发起。顶栏组件
 * （地址栏/工具栏/侧栏）仍走 `BrowserController`——它们作用于活动栏。
 */
export interface PaneController {
  /** 该栏渲染的标签 id；分屏内容交换时组件用它识别「内容换了」。 */
  tabId: string;
  /** 是否为活动栏（高亮与焦点归属）。 */
  active: boolean;
  state: BrowserState;
  target: DirTarget | null;
  /** 后端生成的当前位置文本；前端不自行拼路径。 */
  addressText: string;
  selected: number;
  /** 正在内联重命名的条目；重命名只发生在活动栏。 */
  renaming: RenameTarget | null;
  /** 重试计数：变化时让可见窗口重新触发分页请求。 */
  retryNonce: number;
  /** 该栏当前滚动位置（实时值，切走再切回时还原用）。 */
  readScroll: () => number;
  trackScroll: (offset: number) => void;
  /** 保证 `[first, last]` 行覆盖的页都在本栏缓存里；重复调用无副作用。 */
  ensurePages: (first: number, last: number, generation?: number) => void;
  /**
   * 重拉本栏失败的页（票 #34）。
   *
   * 可见窗口里的失败页会在行内给出错误与「重试」；分屏时非活动栏也走这里，
   * 不必先点一下把它变成活动栏。
   */
  retryPages: () => void;
  selectIndex: (index: number, extend: boolean) => void;
  /** 离散多选逐项增删（票 #229）：Ctrl+点击 / Ctrl+Space 共用入口。 */
  toggleIndex: (index: number) => void;
  openIndex: (index: number) => void;
  sortBy: (key: SortKey) => void;
  commitRename: (name: string) => Promise<void>;
  cancelRename: () => void;
  /** 点击该栏任意处时激活该栏（活动栏驱动顶栏与工具栏）。 */
  activate: () => void;
  /** 外部拖入悬停命中本栏（票 225）：列表/网格据此做落点高亮。 */
  dragOver: boolean;
}

/**
 * 跨栏拖拽载荷：只有逻辑标识（根 + 片段 + 条目 id / 视图行号），不夹带路径。
 *
 * 跨未加载页的选区拿不到条目 id，只能带 `range`（票 #33）；两者严格二选一。
 */
export interface PaneDropPayload {
  sourceTabId: string;
  source: DirTarget;
  entries: OperationEntry[];
  range?: ViewRange | null;
}

/** 地址栏提交结果：成功时带后端生成的显示文本，失败时带结构化错误。 */
export type AddressResolution =
  { ok: true; view: NavigationTargetView } | { ok: false; error: IpcError };

/** 文件操作进度面板的展示模型；null 表示当前没有进行中的操作。 */
export interface OperationView {
  operationId: string;
  kind: OperationKind;
  state: OperationProgress["state"];
  completed: number;
  failed: number;
  total: number;
  currentName: string;
  canCancel: boolean;
  /** 本次操作无法撤销（超出撤销上限 / 暂存区不可用）：卡片须常驻到用户关闭。 */
  undoDegraded: boolean;
  /** 跳过项明细：名称 + 分类 + 占用者，用于完成后汇总。 */
  failures: OperationProgress["failures"];
}

/** 变更/撤销后的提示条：改名恢复与跳过项必须让用户看见（ADR-0003）。 */
export interface BrowserNotice {
  /** 递增 id，用于 React key 与关闭按钮定位。 */
  id: number;
  messageKey: string;
  /** 自动改名的条目（原名 → 实际名）。 */
  renames: RestoreRename[];
  /** 被跳过的条目及其分类文案。 */
  failures: OperationFailure[];
}

/** 正在内联重命名的条目；null 表示没有编辑态。 */
export interface RenameTarget {
  id: string;
  name: string;
}

/** 待用户决策的同名冲突：请求原样保留，用户选完后补策略提交。 */
export interface ConflictPrompt {
  request: FileOperationRequest;
  conflicts: ConflictEntry[];
  /** 冲突解决后提交时是否清空剪贴板（粘贴路径为真，跨栏搬运为假）。 */
  clearClipboardOnSubmit: boolean;
  /** 目的地介质；网络盘 / UNC 上的覆盖不可撤销，须在对话框里显式确认（票 #55）。 */
  medium: ConflictProbe["medium"];
}

/** 待强确认的不可回收删除。 */
export interface PermanentDeletePrompt {
  request: DeleteRequest;
  medium: DeleteProbe["medium"];
}

/**
 * 待确认的外链打开（`.url` 快捷方式，票 #234）：自绘确认框替代
 * window.confirm。请求原样保留，确认后带 allowExternal 重发；拒绝停在原地。
 */
export interface ExternalLinkPrompt {
  target: DirTarget;
  entry: { id: string; name: string };
  /** 后端解析出的目标 URL；确认框里完整可见（coding-standards §6）。 */
  url: string;
}

export interface BrowserController {
  state: BrowserState;
  target: DirTarget | null;
  /** 后端生成的当前位置文本；前端不自行拼路径。 */
  addressText: string;
  /** 每次 Ctrl+L 递增，地址栏据此进入编辑态并聚焦。 */
  addressFocusRequest: AddressFocusRequest | null;
  selected: number;
  canGoBack: boolean;
  canGoForward: boolean;
  canGoUp: boolean;
  /** 活动栏排序（表头按钮）。 */
  sortBy: (key: SortKey) => void;
  /** 应用级默认排序变化时，重排全部标签并更新新标签的起点。 */
  applyDefaultSort: (sort: SortSpec) => void;
  tabs: TabSummary[];
  activeTabId: string;
  /** 文件操作剪贴板是否有内容（Ctrl+C / Ctrl+X 后置位）。 */
  hasClipboard: boolean;
  /** 剪贴板里的操作类型；无内容时为 null。 */
  clipboardKind: ClipboardPayload["kind"] | null;
  /** 面板当前展示的操作；无操作时为 null。 */
  operation: OperationView | null;
  /**
   * 已登记的全部操作，按提交顺序（最旧 → 最新）。
   *
   * 并发 Operation 各有自己的进度与取消入口（#54 用户故事 11）；面板只展示
   * 其中一个，这条清单就是切换来源（票 #34）。
   */
  operations: OperationView[];
  /** 面板切到指定操作；传 null 回到「跟随最新」。 */
  selectOperation: (operationId: string | null) => void;
  /** 关闭已结束的操作进度项：从面板与登记表移除。 */
  dismissOperation: (operationId: string) => void;
  /** 提交文件操作的错误；null 表示无错误。 */
  operationError: IpcError | null;
  /** 清除操作错误提示。 */
  dismissOperationError: () => void;
  /** 复制选中项到剪贴板（Ctrl+C）。 */
  copySelection: () => void;
  /** 剪切选中项到剪贴板（Ctrl+X）。 */
  cutSelection: () => void;
  /** 复制选中项的完整路径到 OS 剪贴板（Ctrl+Shift+C，票 200）；路径解析与写入全在后端。 */
  copySelectionPaths: () => void;
  /** 打开单选条目的系统属性对话框（票 200）；SHObjectProperties 跑在后端独立线程。 */
  showEntryProperties: () => void;
  /** 打开单选条目所在位置（票 200）：导航到父目录并定位选中该条目。 */
  revealEntry: () => void;
  /** 把剪贴板内容粘贴到当前目录（Ctrl+V）。 */
  pasteIntoCurrent: () => Promise<void>;
  /** 取消面板当前展示的操作；已终结的项不发请求。 */
  cancelOperation: () => void;
  /** 撤销栈是否可以后退（Ctrl+Z 的可用性）。 */
  canUndo: boolean;
  /** 撤销栈当前深度，状态栏展示用。 */
  undoDepth: number;
  /** 正在进行的变更动作；非 null 时忽略重复的键盘命令。 */
  busy: MutationKind | "undo" | null;
  /** 变更/撤销后的提示；用户可关闭。 */
  notice: BrowserNotice | null;
  /** 关闭提示条。 */
  dismissNotice: () => void;
  /** 正在内联重命名的条目。 */
  renaming: RenameTarget | null;
  /** 待用户决策的同名冲突；非 null 时 Application 应弹 ConflictDialog。 */
  conflictPrompt: ConflictPrompt | null;
  /**
   * 用户选完冲突策略后提交（policy 里 default 用于「应用到全部」）。
   *
   * 第二个参数只在网络目的地（`conflictPrompt.medium === "network"`）且用户
   * 确认了「旧文件不可恢复」时为 true（票 #55）。
   */
  resolveConflicts: (
    policy: ConflictPolicy,
    acknowledgedPermanentOverwrite?: boolean,
  ) => Promise<void>;
  /** 取消冲突对话框：整个粘贴作废。 */
  cancelConflicts: () => void;
  /** 待强确认的不可回收删除；非 null 时 Application 应弹 PermanentDeleteDialog。 */
  permanentDeletePrompt: PermanentDeletePrompt | null;
  /** 用户在强确认里点了确认：带 allowPermanent 提交。 */
  confirmPermanentDelete: () => Promise<void>;
  /** 取消强确认：不删除任何东西。 */
  cancelPermanentDelete: () => void;
  /** 待确认的外链打开（`.url`，票 #234）；非 null 时 Application 应弹确认框。 */
  externalConfirmPrompt: ExternalLinkPrompt | null;
  /** 用户在确认框里点了确认：带 allowExternal 重发。 */
  confirmExternalOpen: () => void;
  /** 拒绝外链：停在原地，不重发。 */
  cancelExternalOpen: () => void;
  /** 删除选中条目到回收站（Del）。 */
  deleteSelection: () => Promise<void>;
  /** 进入内联重命名（F2，仅单选）。 */
  beginRename: () => void;
  /** 提交重命名（Enter）。 */
  commitRename: (name: string) => Promise<void>;
  /** 取消重命名（Esc）。 */
  cancelRename: () => void;
  /** 新建文件夹（Ctrl+Shift+N）。 */
  createFolder: () => Promise<void>;
  /** 撤销当前窗口最近一步（Ctrl+Z）。 */
  undoLast: () => Promise<void>;
  /** 是否处于分屏形态（≥2 栏）。 */
  isSplit: boolean;
  /** 分屏栏控制器，顺序即显示顺序；未分屏时只有活动栏一项。 */
  panes: PaneController[];
  /** Ctrl+R：刷新可见栏并重试降级监听（右键菜单的「刷新」也走这里）。 */
  refresh: () => void;
  /** Ctrl+\ / 工具栏按钮：切换「堆叠 ↔ 平铺」；单标签平铺时克隆一个同起点标签。 */
  toggleSplit: () => void;
  /** 追加一栏（新标签，落在最右），并把它设为活动栏；未分屏时等同进入分屏。 */
  addPane: () => void;
  /** F5：把活动栏选区复制到下一栏。 */
  copySelectionToOtherPane: () => Promise<void>;
  /** F6：把活动栏选区移动到下一栏。 */
  moveSelectionToOtherPane: () => Promise<void>;
  /** 拖放跨栏：copy=true 为复制（Ctrl+拖拽），否则移动。 */
  dropIntoPane: (destTabId: string, payload: PaneDropPayload, effect: PaneDragEffect) => void;
  /**
   * 对外拖出（票 205）：拖拽中指针越出窗口边界即把源选择交给 Rust 的 OLE
   * 拖出（独立 STA 线程、恒声明 COPY）；失败给可见错误，不进撤销栈、不改选中态。
   */
  startExternalDrag: (payload: PaneDropPayload) => void;
  newTab: () => void;
  closeTab: (id?: string) => void;
  activateTab: (id: string) => void;
  /**
   * 全局键盘命令。`view` 描述当前视图形态（票 #128）：网格态下方向键按行列
   * 移动（上下 = ±列数格、左右 = ±1 格），列表态与既有行为完全一致。
   */
  onKeyDown: (event: KeyboardCommandEvent, view?: KeyboardViewContext) => void;
  /**
   * Shift+F10 / Menu 键：焦点在列表里时返回 true，由 App 在光标行唤起右键菜单。
   * 新分支排在 isTextEntry 之后，输入框里的按键保持原生行为（票 #63）。
   */
  onContextMenuKeyDown: (event: KeyboardCommandEvent) => boolean;
  /** 面包屑/侧栏跳转：只传逻辑目标。 */
  navigateTo: (target: DirTarget) => void;
  openRoot: (rootId: string) => void;
  /** 提交地址栏输入：解析、导航并刷新显示文本。 */
  navigateFromAddress: (input: string) => Promise<AddressResolution>;
  focusAddress: () => void;
  goBack: () => void;
  goForward: () => void;
  goUp: () => void;
  retry: () => void;
  /** 重新拉取根列表（启动信息失败时用）。 */
  reload: () => void;
  /** 重拉根清单（票 #143）：插拔 U 盘 / 映射盘后手动刷新侧栏，不动当前目录。 */
  refreshRoots: () => void;
  /** 活动栏的过滤状态（草稿 + 已生效词 + 焦点请求，票 #14）。 */
  filter: FilterState;
  /** 击键：只更新草稿，去抖到期才真正筛选。 */
  setFilterDraft: (text: string) => void;
  /** 提交草稿（去抖到期 / Enter）。 */
  commitFilter: () => void;
  /** Ctrl+F：聚焦过滤框。 */
  focusFilter: () => void;
  /** Esc：清空过滤并恢复全列表，焦点交还列表。 */
  clearFilter: () => void;
  /** Enter：保留过滤，把焦点交给列表。 */
  focusList: () => void;
  /** 活动栏所在目录的自动刷新是否已降级（网络盘断连等，票 #14）。 */
  watchDegraded: boolean;
}

/**
 * 把会话内登记过的根并入当前标签的根清单（票 #55）。
 *
 * 没有新根时原样返回同一个对象：`state` 被大量 effect 依赖，凭空换引用
 * 会让分页与订阅白白重跑一轮。
 */
function withDiscoveredRoots(
  state: BrowserState,
  discovered: readonly RootDescriptor[],
): BrowserState {
  if (discovered.length === 0) {
    return state;
  }
  const missing = discovered.filter((root) => !state.roots.some((known) => known.id === root.id));
  return missing.length === 0 ? state : { ...state, roots: [...state.roots, ...missing] };
}

/** 单个标签的分页请求去重桶：同代同页只发一次请求。 */
interface PageBucket {
  inFlight: Set<number>;
  failed: Set<number>;
}

/**
 * 同目录刷新的在途标记（票 #74）。
 *
 * 刷新换代后，可见窗口的所有页都要重取；期间又来的同目录事件只记 dirty，
 * 等这一轮页请求全部落地再补一次，避免「generation 追赶循环」。
 */
interface PendingRefresh {
  sourceGeneration: number;
  targetGeneration: number;
  dirty: boolean;
}

/** 进度订阅不可用时的对账间隔（票 #34）。 */
const PROGRESS_POLL_INTERVAL_MS = 1_500;

/**
 * 订阅正常时仍保留的低频对账间隔（票 #140）。
 *
 * 终态事件可能丢一条而订阅本身仍是好的：此时 `isInFlight` 指纹永不释放，
 * 用户再按同样载荷会被当成重复提交。10s 远长于正常 emit，又足够在后端
 * 30s 终态保留期内把漏掉的结束信号捞回来。
 */
const PROGRESS_RECONCILE_INTERVAL_MS = 10_000;

/** 面板最多同时保留的进度项；超限只淘汰已结束的项，绝不丢可取消的操作。 */
const MAX_TRACKED_OPERATIONS = 8;

/**
 * 一次提交的载荷指纹（票 #34）。
 *
 * 去重口径是「相同载荷 + 相同目标」：`entries` 与 `range` 二选一，跨未加载
 * 页的选区只有行号，就只能比较行号与视图口径（总数 / 排序 / 过滤词）。
 */
function operationFingerprint(input: {
  kind: OperationKind;
  source: DirTarget;
  destination?: DirTarget | null;
  entries: readonly OperationEntry[];
  range?: ViewRange | null;
}): string {
  const { range } = input;
  const scope = range
    ? `range:${range.start}-${range.end}:${range.expectedTotal}:${range.sort.key}:${range.sort.direction}:${range.filter ?? ""}`
    : `entries:${input.entries.map((entry) => entry.id).join(",")}`;
  return [
    input.kind,
    targetKey(input.source),
    input.destination ? targetKey(input.destination) : "",
    scope,
  ].join("|");
}

/** 复制 / 移动请求的指纹。 */
function transferFingerprint(request: FileOperationRequest): string {
  return operationFingerprint({
    kind: request.kind,
    source: request.source,
    destination: request.destination,
    entries: request.entries,
    range: request.range,
  });
}

/** 删除请求的指纹；与复制/移动共用一套口径。 */
function deleteFingerprint(request: DeleteRequest): string {
  return operationFingerprint({
    kind: "delete",
    source: request.target,
    entries: request.entries,
    range: request.range,
  });
}

/** 进度快照 → 面板展示模型；`canCancel` 只对未终结状态为真。 */
function toOperationView(progress: OperationProgress): OperationView {
  return {
    operationId: progress.operationId,
    kind: progress.kind,
    state: progress.state,
    completed: progress.completed,
    failed: progress.failed,
    total: progress.total,
    currentName: progress.currentName,
    canCancel: !isTerminalTransactionState(progress.state),
    undoDegraded: progress.undoDegraded,
    failures: progress.failures,
  };
}

/** 登记表超限时先淘汰最旧的已结束项；都在跑就宁可超限，也不丢可取消的操作。 */
function pruneOperations(draft: Map<string, OperationProgress>, incomingId: string): void {
  while (draft.size > MAX_TRACKED_OPERATIONS) {
    let removed = false;
    for (const [operationId, progress] of draft) {
      if (operationId !== incomingId && isTerminalTransactionState(progress.state)) {
        draft.delete(operationId);
        removed = true;
        break;
      }
    }
    if (!removed) {
      return;
    }
  }
}

/** 登记表里最新提交的一项（Map 插入顺序即提交顺序）。 */
function lastOperation(
  operations: ReadonlyMap<string, OperationProgress>,
): OperationProgress | undefined {
  let latest: OperationProgress | undefined;
  for (const progress of operations.values()) {
    latest = progress;
  }
  return latest;
}

/** 登记表里最新提交且还没结束的一项；全部终态时返回 undefined。 */
function latestRunningOperation(
  operations: ReadonlyMap<string, OperationProgress>,
): OperationProgress | undefined {
  let latest: OperationProgress | undefined;
  for (const progress of operations.values()) {
    if (!isTerminalTransactionState(progress.state)) {
      latest = progress;
    }
  }
  return latest;
}

/**
 * 主窗口浏览控制器：每个标签各持一份浏览状态，导航历史、分页窗口、
 * 选区与滚动位置随标签切换整体换入换出。
 *
 * 分屏（票 #13）里多栏同时可见：分页请求按标签身份各自发起、结果按
 * 标签身份写回；活动标签始终是活动栏的标签，顶栏组件因此天然作用于
 * 活动栏。分页只按可见栏的可见范围请求，前端不持全量（ADR-0005）。
 */
export function useDirectoryBrowser(
  client: IpcClient = ipcClient,
  defaultSort: SortSpec = DEFAULT_SORT,
): BrowserController {
  const { t } = useTranslation();
  const [tabsState, dispatchTabs] = useReducer(tabsReducer, undefined, () =>
    createTabsState(defaultSort),
  );
  /** 偏好是异步读回来的：第一次变化才需要把默认排序灌进所有标签。 */
  const appliedSortRef = useRef(defaultSort);
  useEffect(() => {
    const applied = appliedSortRef.current;
    if (applied.key === defaultSort.key && applied.direction === defaultSort.direction) {
      return;
    }
    appliedSortRef.current = defaultSort;
    dispatchTabs({ type: "applyDefaultSort", sort: defaultSort });
  }, [defaultSort]);
  const [bootNonce, setBootNonce] = useState(0);
  const [retryNonce, setRetryNonce] = useState(0);
  const [clipboard, setClipboard] = useState(initialClipboardState);
  /**
   * 已登记的 Operation 进度，键为 operationId（票 #34）。
   *
   * 单槽 `progress` 会让后提交的操作覆盖前一个：前一个从面板消失、Esc 也
   * 取消不到它。Map 的插入顺序就是提交顺序，面板据此切换（#54 用户故事 11）。
   */
  const [operations, setOperations] = useState<ReadonlyMap<string, OperationProgress>>(
    () => new Map(),
  );
  /** 登记表的实时镜像：事件回调与轮询都要读最新值，不能依赖闭包里的 state。 */
  const operationsRef = useRef<ReadonlyMap<string, OperationProgress>>(new Map());
  /** 显式选中的操作；null 表示「跟随最新」。 */
  const [selectedOperationId, setSelectedOperationId] = useState<string | null>(null);
  const selectedOperationIdRef = useRef<string | null>(null);
  /** 进度事件订阅失败：之后靠 `getOperationProgress` 定时对账（票 #34）。 */
  const [progressWatchFailed, setProgressWatchFailed] = useState(false);
  /** 提交中的载荷指纹 → operationId；终态或提交失败时释放（票 #34 去重）。 */
  const inFlightOperationsRef = useRef(new Map<string, string>());
  /** 提交文件操作失败时的错误；由 ErrorBanner 展示，用户可见。 */
  const [operationError, setOperationError] = useState<IpcError | null>(null);
  /** 撤销栈状态：后端是权威，前端只在动作后刷新。 */
  const [undoState, setUndoState] = useState<UndoState | null>(null);
  /** 变更动作的进行中标记：防止连按 Del/Ctrl+Z 重复提交。 */
  const [busy, setBusy] = useState<MutationKind | "undo" | null>(null);
  const busyRef = useRef(false);
  const [notice, setNotice] = useState<BrowserNotice | null>(null);
  const noticeSeq = useRef(0);
  /** 已提交到回收站的 Operation id：进度只带 kind，不带是否永久删除，故在此记一笔。 */
  const trashOperationIds = useRef<Set<string>>(new Set());
  const [renaming, setRenaming] = useState<RenameTarget | null>(null);
  const renamingRef = useRef<RenameTarget | null>(null);
  /**
   * 票 #233：「新建文件夹后直接改名」的待兑现意图。新建成功后记下目标名，
   * 等 reveal（定位意图）被 pageLoaded 消费、光标落到新行时进入改名态；
   * 换代、导航等场景 reveal 作废，这里随之留在原地等待被下一次消费或覆盖。
   */
  const pendingRenameRef = useRef<{ tabId: string; name: string } | null>(null);
  /** 上一渲染的 revealName：只在「有 → 无」的边界认定 reveal 被消费（票 #233）。 */
  const prevRevealRef = useRef<string | null>(null);
  const [conflictPrompt, setConflictPrompt] = useState<ConflictPrompt | null>(null);
  const [permanentDeletePrompt, setPermanentDeletePrompt] = useState<PermanentDeletePrompt | null>(
    null,
  );
  const [externalConfirmPrompt, setExternalConfirmPrompt] = useState<ExternalLinkPrompt | null>(
    null,
  );
  const activeId = tabsState.activeId;
  const active = activeTab(tabsState);
  /**
   * 会话内登记过的 UNC 根（票 #55）。
   *
   * 启动根清单只来自盘符位图；UNC 根是用户敲地址栏时才存在的。后端随导航
   * 结果带回根描述符，这里按应用级收集：分屏里另一栏也能立刻在侧栏看到它。
   * 跨重启的「最近 UNC 根」需要持久化，属票 #73；这里只活到进程退出。
   */
  const [discoveredRoots, setDiscoveredRoots] = useState<RootDescriptor[]>([]);
  const activeState = active.browser;
  const state = useMemo(
    () => withDiscoveredRoots(activeState, discoveredRoots),
    [activeState, discoveredRoots],
  );
  const target = currentTarget(state);
  const operationIdRef = useRef(0);
  // 剪贴板与选区用 ref 同步最新值：连续按键在同一渲染批次里发生时，
  // 事件闭包拿到的 state 可能还是上一帧，粘贴必须读到刚写入的剪贴板。
  const clipboardRef = useRef(clipboard);
  const stateRef = useRef(state);
  const targetRef = useRef(target);
  /** 全部标签的实时快照：分页请求按标签身份取目标，不依赖活动栏闭包。 */
  const tabsStateRef = useRef(tabsState);
  // FileList 的 effect 先于本 hook 的 effect 执行：换目录/同目录刷新的那一帧
  // 必须让子组件的 ensurePages 读到新目标与第二代，否则会拿旧目录的页冒充新页。
  // eslint-disable-next-line react-hooks/refs -- 最新值镜像，非渲染输入；仅此一处写入。
  tabsStateRef.current = tabsState;
  /** 每栏滚动位置的实时值；切换栏/标签时 reducer 侧再落一份快照。 */
  const scrollTopMapRef = useRef(new Map<string, number>());
  /** 分页去重桶，键为 `${tabId}:${generation}`。 */
  const bucketsRef = useRef(new Map<string, PageBucket>());
  /** 每个标签当前在途的同目录刷新；键为 tabId。 */
  const pendingRefreshRef = useRef(new Map<string, PendingRefresh>());
  /** 已发起过地址文本解析的 `${tabId}:${generation}`，失败不重试造成风暴。 */
  const describedRef = useRef(new Set<string>());
  /** 自动刷新降级的目录键；只影响提示，不影响浏览本身。 */
  const [watchDegraded, setWatchDegraded] = useState<ReadonlySet<string>>(() => new Set());
  /**
   * 降级集合的实时镜像：分页回调里要判断「这页被丢弃后还会不会有人来收口」。
   * state 在回调闭包里可能是旧值，ref 始终是当前值。
   */
  const watchDegradedRef = useRef<ReadonlySet<string>>(new Set());
  /** 手动重试计数：让「重新订阅」也走同一条声明式通道。 */
  const [watchNonce, setWatchNonce] = useState(0);
  const sentWatchRef = useRef({ key: "", nonce: -1 });

  useEffect(() => {
    watchDegradedRef.current = watchDegraded;
  }, [watchDegraded]);

  const dispatchClipboard = useCallback((action: Parameters<typeof clipboardReducer>[1]) => {
    const next = clipboardReducer(clipboardRef.current, action);
    clipboardRef.current = next;
    setClipboard(next);
  }, []);

  /** 登记后端回来的根描述符；同一个根只留一份。 */
  const rememberRoot = useCallback((root: RootDescriptor) => {
    setDiscoveredRoots((previous) =>
      previous.some((known) => known.id === root.id) ? previous : [...previous, root],
    );
  }, []);

  useEffect(() => {
    stateRef.current = state;
    targetRef.current = target;
  }, [state, target]);

  const dispatch = useCallback((action: BrowserAction) => {
    dispatchTabs({ type: "browser", action });
  }, []);

  /** 把浏览器动作精确派发到某个标签（分屏下多栏同时拉分页时用）。 */
  const dispatchAt = useCallback((tabId: string, action: BrowserAction) => {
    dispatchTabs({ type: "browserAt", tabId, action });
  }, []);

  /**
   * 发起一次「同目录」刷新（票 #74）。
   *
   * 与 `resetListing` 不同，它不清列表也不动滚动位置；在途时只记一次 dirty，
   * 让本轮可见窗口的页请求落地后再补一轮，事件再密也不会叠加 generation。
   */
  const refreshTab = useCallback(
    (tabId: string) => {
      const tab = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
      if (!tab || !currentTarget(tab.browser)) {
        return;
      }
      const pending = pendingRefreshRef.current.get(tabId);
      // 导航/改排序/改过滤也会换代；那之后的旧 in-flight 标记已经失效。
      if (
        pending &&
        tab.browser.generation !== pending.sourceGeneration &&
        tab.browser.generation !== pending.targetGeneration
      ) {
        pendingRefreshRef.current.delete(tabId);
      }
      const current = pendingRefreshRef.current.get(tabId);
      if (current) {
        current.dirty = true;
        return;
      }
      dispatchAt(tabId, { type: "refresh" });
      pendingRefreshRef.current.set(tabId, {
        sourceGeneration: tab.browser.generation,
        targetGeneration: tab.browser.generation + 1,
        dirty: false,
      });
    },
    [dispatchAt],
  );

  /** 本轮刷新的页请求全部落地：有 dirty 就补一次，否则清掉 in-flight 标记。 */
  const settleRefresh = useCallback(
    (tabId: string, generation: number, requestsRemaining: number) => {
      if (requestsRemaining > 0) {
        return;
      }
      const pending = pendingRefreshRef.current.get(tabId);
      if (pending?.targetGeneration !== generation) {
        return;
      }
      if (pending.dirty) {
        dispatchAt(tabId, { type: "refresh" });
        pendingRefreshRef.current.set(tabId, {
          sourceGeneration: generation,
          targetGeneration: generation + 1,
          dirty: false,
        });
      } else {
        pendingRefreshRef.current.delete(tabId);
      }
    },
    [dispatchAt],
  );

  /** 撤销栈状态以后端为准；每次变更/撤销后重新查询。 */
  const refreshUndoState = useCallback(() => {
    void client.getUndoState().then(setUndoState, () => setUndoState(null));
  }, [client]);

  useEffect(() => {
    refreshUndoState();
  }, [refreshUndoState]);

  const showNotice = useCallback(
    (messageKey: string, renames: RestoreRename[], failures: OperationFailure[]) => {
      noticeSeq.current += 1;
      setNotice({ id: noticeSeq.current, messageKey, renames, failures });
    },
    [],
  );

  /** 变更/撤销后的提示：改名恢复与跳过项必须让用户看见（ADR-0003）。 */
  const showMutationNotice = useCallback(
    (progress: OperationProgress) => {
      const wasTrash = trashOperationIds.current.delete(progress.operationId);
      if (progress.undoDegraded) {
        showNotice("browser.notice.undoDegraded", [], progress.failures);
      } else if (progress.failed > 0) {
        showNotice("browser.notice.skipped", [], progress.failures);
      } else if (
        wasTrash &&
        (progress.state === "completed" || progress.state === "partiallyCompleted")
      ) {
        // 回收站删除的成功提示：永久删除走强确认，不进这条分支。
        showNotice("browser.notice.trashed", [], []);
      }
    },
    [showNotice],
  );

  /**
   * 登记表唯一的写入口：同步更新 ref 与 state。
   *
   * 事件回调、轮询与提交路径都从这里改，避免「ref 与 state 各说各话」。
   */
  const updateOperations = useCallback(
    (mutate: (draft: Map<string, OperationProgress>) => void) => {
      const draft = new Map(operationsRef.current);
      mutate(draft);
      operationsRef.current = draft;
      setOperations(draft);
    },
    [],
  );

  /** 切换面板展示的操作；ref 与 state 一起走，Esc / 取消读得到最新值。 */
  const chooseOperation = useCallback((operationId: string | null) => {
    selectedOperationIdRef.current = operationId;
    setSelectedOperationId(operationId);
  }, []);

  /**
   * 刷新所有可见栏：文件操作可能同时影响源栏与目的栏的列表。
   *
   * 读 `tabsStateRef` 而不是闭包里的 `tabsState`：进度事件订阅的 effect 依赖
   * 这个回调，身份稳定后订阅才不会被每一次 dispatch 拆掉重装（票 #34 第 6 项）。
   */
  const refreshVisible = useCallback(() => {
    for (const tabId of paneTabIds(tabsStateRef.current)) {
      refreshTab(tabId);
    }
  }, [refreshTab]);

  /** 清掉所有可见栏的选区：自己的变更落盘后，旧行号不再指向原条目。 */
  const clearVisibleSelection = useCallback(() => {
    for (const tabId of paneTabIds(tabsStateRef.current)) {
      dispatchAt(tabId, { type: "clearSelection" });
    }
  }, [dispatchAt]);

  /**
   * 提交类错误的统一出口（票 #33）。
   *
   * 选区过期（`selectionExpired`）不是普通失败：行号已经对不上用户看到的条目，
   * 必须刷新列表（`refreshExpired` 会连带清空选区）并让用户重选，而不是把
   * 一条看不懂的错误丢进横幅。
   */
  const reportError = useCallback(
    (error: unknown) => {
      const ipcError = toIpcError(error);
      if (ipcError.messageKey === "ipc.error.selectionExpired") {
        setOperationError(null);
        // 后端已明确判行号过期：这里必须整表重拉（连带清选区与回顶），
        // 不能走「同目录刷新」的指纹比对——那会给过期行号第二次机会。
        for (const tabId of paneTabIds(tabsStateRef.current)) {
          dispatchAt(tabId, { type: "refreshExpired" });
        }
        showNotice("browser.notice.selectionExpired", [], []);
        return;
      }
      setOperationError(ipcError);
    },
    [dispatchAt, showNotice],
  );

  /** 记录一次提交的载荷指纹：相同载荷在 queued / running 期间不重复提交（票 #34）。 */
  const reserveInFlight = useCallback((fingerprint: string, operationId: string) => {
    inFlightOperationsRef.current.set(fingerprint, operationId);
  }, []);

  /** 该载荷是否已有操作在跑。 */
  const isInFlight = useCallback(
    (fingerprint: string) => inFlightOperationsRef.current.has(fingerprint),
    [],
  );

  /** 操作结束（终态 / 提交失败 / 弹窗取消）：释放它占的指纹。 */
  const releaseInFlight = useCallback((operationId: string) => {
    for (const [fingerprint, id] of inFlightOperationsRef.current) {
      if (id === operationId) {
        inFlightOperationsRef.current.delete(fingerprint);
      }
    }
  }, []);

  /**
   * 登记一份进度快照（事件与轮询共用，票 #34）。
   *
   * 终态不可被非终态覆盖：轮询与事件可能乱序，晚到的 running 快照不能把
   * 「已完成」改回去。终态只收口一次——刷新列表、刷新撤销栈、提示跳过项。
   */
  const applyProgress = useCallback(
    (next: OperationProgress) => {
      const previous = operationsRef.current.get(next.operationId);
      if (previous && isTerminalTransactionState(previous.state)) {
        return;
      }
      updateOperations((draft) => {
        draft.set(next.operationId, next);
        pruneOperations(draft, next.operationId);
      });
      if (!isTerminalTransactionState(next.state)) {
        return;
      }
      releaseInFlight(next.operationId);
      refreshUndoState();
      // 自己的删除已落盘：旧行号直接清掉，不等指纹比对（票 #44）。
      // 复制/移动保留选区，由新页指纹决定是否清空——复制后源行本来还在。
      if (next.kind === "delete") {
        clearVisibleSelection();
      }
      // 复制/移动同样刷新（票 #34 第 7 项）：监听降级时没有事件兜底，
      // 目的栏会一直显示旧内容，选区还指向已经搬走的行。
      refreshVisible();
      showMutationNotice(next);
    },
    [
      clearVisibleSelection,
      refreshUndoState,
      refreshVisible,
      releaseInFlight,
      showMutationNotice,
      updateOperations,
    ],
  );

  /**
   * 进度事件订阅只装一次（票 #34 第 6 项）。
   *
   * 这个 effect 过去依赖 `refreshVisible`，而它随每次 dispatch 换身份：翻页、
   * 按键都会触发一轮 unsubscribe → subscribe，空窗期里的终态事件永久丢失。
   * 回调现在走稳定的 `applyProgress`，依赖只剩 `client`。
   */
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;

    void client
      .onOperationProgress((next) => {
        if (active) {
          applyProgress(next);
        }
      })
      .then((dispose) => {
        if (active) {
          unlisten = dispose;
          setProgressWatchFailed(false);
        } else {
          dispose();
        }
      })
      .catch((error: unknown) => {
        if (!active) {
          return;
        }
        // 订阅失败不打断浏览：改用 getOperationProgress 定时对账，并给一条
        // 专用文案——归到「磁盘操作失败」会让用户去查盘，方向是错的。
        setProgressWatchFailed(true);
        setOperationError({
          ...toIpcError(error),
          messageKey: "browser.operation.subscribeFailed",
        });
      });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [applyProgress, client]);

  /**
   * 轮询对账一次（票 #34 第 4 项）。
   *
   * 后端已不认识这个 id 说明操作在事件丢失期间结束了；终态快照拿不到，
   * 就不编造「已完成」——把这一项收起来、刷新列表与撤销栈，并如实提示。
   */
  const reconcileOperation = useCallback(
    async (operationId: string) => {
      let snapshot: OperationProgress | null;
      try {
        snapshot = await client.getOperationProgress(operationId);
      } catch {
        // 一次查询失败不打断面板，下一轮再试。
        return;
      }
      if (snapshot) {
        applyProgress(snapshot);
        return;
      }
      if (!operationsRef.current.has(operationId)) {
        return;
      }
      updateOperations((draft) => {
        draft.delete(operationId);
      });
      if (selectedOperationIdRef.current === operationId) {
        chooseOperation(null);
      }
      releaseInFlight(operationId);
      refreshUndoState();
      refreshVisible();
      showNotice("browser.notice.progressLost", [], []);
    },
    [
      applyProgress,
      chooseOperation,
      client,
      refreshUndoState,
      refreshVisible,
      releaseInFlight,
      showNotice,
      updateOperations,
    ],
  );

  /** 还有多少个操作没结束；归零后不必再排轮询。 */
  const pendingOperationCount = useMemo(
    () =>
      [...operations.values()].filter((progress) => !isTerminalTransactionState(progress.state))
        .length,
    [operations],
  );

  /** 对账所有未终结的操作；订阅好/坏都走这里，只是周期不同。 */
  const reconcilePendingOperations = useCallback(() => {
    for (const progress of operationsRef.current.values()) {
      if (!isTerminalTransactionState(progress.state)) {
        void reconcileOperation(progress.operationId);
      }
    }
  }, [reconcileOperation]);

  useEffect(() => {
    if (pendingOperationCount === 0) {
      return;
    }
    // 只有订阅已坏时才立即对账：健康路径下刚提交的操作后端还没快照，
    // 立刻查一次会把它误判成「进度丢失」并抹掉 queued 状态（票 #140）。
    if (progressWatchFailed) {
      reconcilePendingOperations();
    }
    const interval = progressWatchFailed
      ? PROGRESS_POLL_INTERVAL_MS
      : PROGRESS_RECONCILE_INTERVAL_MS;
    const timer = window.setInterval(reconcilePendingOperations, interval);
    return () => window.clearInterval(timer);
  }, [pendingOperationCount, progressWatchFailed, reconcilePendingOperations]);

  useEffect(() => {
    let cancelled = false;

    void client
      .getBrowserHome()
      .then((home) => {
        if (!cancelled) {
          dispatch({ type: "homeLoaded", home });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          dispatch({ type: "homeFailed", error: toIpcError(error) });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [client, bootNonce, dispatch]);

  // 每个标签的地址显示文本都由后端从逻辑目标格式化（分屏栏头也要用）；
  // 过期目标的结果由 reducer 丢弃。
  useEffect(() => {
    for (const tab of tabsState.tabs) {
      const tabTarget = currentTarget(tab.browser);
      if (!tabTarget || tab.browser.addressText !== "") {
        continue;
      }
      const key = `${tab.id}:${tab.browser.generation}`;
      if (describedRef.current.has(key)) {
        continue;
      }
      describedRef.current.add(key);
      void client
        .describeNavigationTarget(tabTarget)
        .then((view) => {
          rememberRoot(view.root);
          dispatchAt(tab.id, {
            type: "addressTextLoaded",
            target: tabTarget,
            text: view.displayPath,
          });
        })
        .catch(() => {
          dispatchAt(tab.id, { type: "addressTextLoaded", target: tabTarget, text: "" });
        });
    }
  }, [client, dispatchAt, rememberRoot, tabsState]);

  // 只监听可见栏所在目录（票 #14）：不在清单里的目录会被后端摘掉订阅，
  // 既不多占句柄，也不会因为看不到的目录在变而反复刷新。
  useEffect(() => {
    const visible = paneTabIds(tabsState);
    const targets: DirTarget[] = [];
    const seen = new Set<string>();
    for (const tabId of visible) {
      const tab = tabsState.tabs.find((candidate) => candidate.id === tabId);
      const next = tab ? currentTarget(tab.browser) : null;
      if (!next) {
        continue;
      }
      const key = targetKey(next);
      if (!seen.has(key)) {
        seen.add(key);
        targets.push(next);
      }
    }

    const key = targets.map(targetKey).join("|");
    const sent = sentWatchRef.current;
    if (key === sent.key && watchNonce === sent.nonce) {
      return;
    }
    const targetsChanged = key !== sent.key;
    sentWatchRef.current = { key, nonce: watchNonce };
    // 只有目标清单真的换了才清空上一轮的降级结论。Ctrl+R 只 bump nonce 重发
    // 同一份清单：提示要留到后端回 changed（订阅恢复）才清，重试失败则继续显示。
    if (targetsChanged) {
      setWatchDegraded((previous) => (previous.size === 0 ? previous : new Set()));
    }

    void client.setWatchedDirectories(targets).catch((error: unknown) => {
      // 订阅失败只丢自动刷新，浏览与手动刷新照旧；留一条诊断线索即可。
      console.warn("[buddyx] 目录监听订阅失败", error);
    });
  }, [client, tabsState, watchNonce]);

  // 外部改动（资源管理器/别的进程）刷新对应标签：事件只带逻辑目标，
  // 由前端按目标匹配标签，后端不需要知道标签结构（票 #14）。
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;

    void client
      .onDirectoryChanged((change) => {
        if (!active) {
          return;
        }
        const changedKeys = new Set(change.changed.map(targetKey));
        const degradedKeys = change.degraded.map(targetKey);
        if (changedKeys.size > 0 || degradedKeys.length > 0) {
          setWatchDegraded((previous) => {
            const next = new Set(previous);
            // 能收到变化说明监听恢复了；降级只在没有变化时保留。
            for (const key of changedKeys) {
              next.delete(key);
            }
            for (const key of degradedKeys) {
              next.add(key);
            }
            return next.size === previous.size && [...next].every((key) => previous.has(key))
              ? previous
              : next;
          });
        }

        for (const tab of tabsStateRef.current.tabs) {
          const tabTarget = currentTarget(tab.browser);
          if (!tabTarget || !changedKeys.has(targetKey(tabTarget))) {
            continue;
          }
          // 正在内联改名的行可能被刷新抹掉：等改名提交/取消后再补刷新。
          if (renamingRef.current && tab.id === tabsStateRef.current.activeId) {
            continue;
          }
          refreshTab(tab.id);
        }
      })
      .then((dispose) => {
        if (active) {
          unlisten = dispose;
        } else {
          dispose();
        }
      })
      .catch((error: unknown) => {
        // 订阅失败不打断浏览，但要让用户知道「自动刷新」不可用（降级而非冻结）。
        console.warn("[buddyx] 目录变化事件订阅失败", error);
        setWatchDegraded((previous) => {
          const next = new Set(previous);
          for (const tab of tabsStateRef.current.tabs) {
            const nextTarget = currentTarget(tab.browser);
            if (nextTarget) {
              next.add(targetKey(nextTarget));
            }
          }
          return next.size === previous.size ? previous : next;
        });
      });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [client, refreshTab]);

  /**
   * 页来自另一份快照时 reducer 会丢弃它（票 #70 / #74）。
   *
   * 正常路径由目录监听事件触发的刷新收口；监听已降级（网络盘断连等）时没有
   * 后续事件，这里补一次刷新，否则列表会永远停在旧页上。判断口径与 reducer
   * 共用 `pageBelongsToSnapshot`，不各写一套。
   */
  const refreshIfSnapshotDrifted = useCallback(
    (tabId: string, generation: number, tabTarget: DirTarget, page: DirListingPage) => {
      const latest = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
      // 已经换代（导航/刷新）的响应由 reducer 的 generation 守卫处理，不该在这里补刷。
      if (latest?.browser.generation !== generation) {
        return;
      }
      if (pageBelongsToSnapshot(latest.browser, page)) {
        return;
      }
      if (watchDegradedRef.current.has(targetKey(tabTarget))) {
        refreshTab(tabId);
      }
    },
    [refreshTab],
  );

  const requestPage = useCallback(
    (tabId: string, pageIndex: number, generationOverride?: number) => {
      const tab = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      const tabTarget = currentTarget(tab.browser);
      const { sort } = tab.browser;
      // 子组件的 effect 先于父组件跑：同目录刷新时传进来的 generation
      // 才是权威值，不能从尚未同步的 ref 里读旧代。
      const generation = generationOverride ?? tab.browser.generation;
      if (!tabTarget) {
        return;
      }
      const filter = tab.browser.filter.applied;
      const key = `${tabId}:${generation}`;
      let bucket = bucketsRef.current.get(key);
      if (!bucket) {
        // 同一标签旧 generation 的桶一并清掉，长会话不积垃圾。
        for (const existing of [...bucketsRef.current.keys()]) {
          if (existing.startsWith(`${tabId}:`)) {
            bucketsRef.current.delete(existing);
          }
        }
        bucket = { inFlight: new Set(), failed: new Set() };
        bucketsRef.current.set(key, bucket);
      }
      if (bucket.inFlight.has(pageIndex) || bucket.failed.has(pageIndex)) {
        return;
      }

      bucket.inFlight.add(pageIndex);
      const offset = pageIndex * PAGE_SIZE;
      const request: DirListingRequest = {
        target: tabTarget,
        page: { offset, limit: PAGE_SIZE },
        sort,
        // 空过滤词发 null：后端按不过滤处理，缓存也照旧命中。
        filter: filter === "" ? null : filter,
      };

      void client
        .listDirectoryPage(request)
        .then((page: DirListingPage) => {
          dispatchAt(tabId, { type: "pageLoaded", generation, offset, page });
          refreshIfSnapshotDrifted(tabId, generation, tabTarget, page);
        })
        .catch((error: unknown) => {
          bucket?.failed.add(pageIndex);
          dispatchAt(tabId, {
            type: "pageFailed",
            generation,
            pageIndex,
            error: toIpcError(error),
          });
        })
        .finally(() => {
          bucket.inFlight.delete(pageIndex);
          // 本轮刷新的页请求都落地了：期间的新事件只需补一次（票 #74）。
          settleRefresh(tabId, generation, bucket.inFlight.size);
        });
    },
    [client, dispatchAt, refreshIfSnapshotDrifted, settleRefresh],
  );

  /** 保证某栏 `[first, last]` 行覆盖的页都在缓存里；重复调用无副作用。 */
  const ensurePagesFor = useCallback(
    (tabId: string, first: number, last: number, generation?: number) => {
      const tab = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
      if (!tab || !currentTarget(tab.browser)) {
        return;
      }
      const expectedGeneration = generation ?? tab.browser.generation;
      const firstPage = Math.max(0, Math.floor(first / PAGE_SIZE));
      const lastPage = Math.max(firstPage, Math.floor(last / PAGE_SIZE));
      for (let page = firstPage; page <= lastPage; page += 1) {
        // 刷新后的旧页先留着显示，但可见窗口必须按新一代重取（票 #74）。
        if (tab.browser.pages.get(page)?.generation !== expectedGeneration) {
          requestPage(tabId, page, expectedGeneration);
        }
      }
    },
    [requestPage],
  );

  // 首屏：虚拟列表还没测量出可见范围时，先把活动栏第一页拉回来。
  // 其余可见栏由各自的 FileList 在挂载时经 ensurePages 触发。
  useEffect(() => {
    if (state.boot === "ready" && target && state.phase === "loading") {
      requestPage(activeId, 0);
    }
  }, [activeId, requestPage, state.boot, state.phase, target]);

  const navigateTo = useCallback(
    (next: DirTarget) => {
      dispatch({ type: "navigate", target: next });
    },
    [dispatch],
  );

  /** 地址栏提交：只把用户输入的文本交给后端解析，成功后再导航。 */
  const navigateFromAddress = useCallback(
    async (input: string): Promise<AddressResolution> => {
      try {
        const view = await client.resolveNavigationTarget(input);
        rememberRoot(view.root);
        dispatch({ type: "navigate", target: view.target });
        dispatch({ type: "addressTextLoaded", target: view.target, text: view.displayPath });
        return { ok: true, view };
      } catch (error: unknown) {
        return { ok: false, error: toIpcError(error) };
      }
    },
    [client, dispatch, rememberRoot],
  );

  const focusAddress = useCallback(() => {
    dispatch({ type: "focusAddress" });
  }, [dispatch]);

  /** Ctrl+F：只请求聚焦，不改过滤词（输入框自己在空态时可直接打字）。 */
  const focusFilter = useCallback(() => {
    dispatch({ type: "filter", action: { type: "focus" } });
  }, [dispatch]);

  // 票 #163：单实例 --open 转发——第二次启动被拦截后，已运行实例收到
  // 解析好的 DirTarget，前端在当前活动标签页导航。无 --open 时不推事件，
  // 只聚焦窗口（Rust 侧已完成）。
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void client
      .onSingleInstanceNavigate((target) => {
        if (!active) {
          return;
        }
        navigateTo(target);
      })
      .then((dispose) => {
        if (active) {
          unlisten = dispose;
        } else {
          dispose();
        }
      })
      .catch(() => {
        // 订阅失败不影响主流程；单实例转发是增益机制。
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [client, navigateTo]);

  const setFilterDraft = useCallback(
    (text: string) => {
      dispatch({ type: "filter", action: { type: "draft", text } });
    },
    [dispatch],
  );

  const clearFilter = useCallback(() => {
    dispatch({ type: "filter", action: { type: "clear" } });
  }, [dispatch]);

  const focusList = useCallback(() => {
    dispatch({ type: "filter", action: { type: "listFocus" } });
  }, [dispatch]);

  /** 在指定栏里打开条目（票 188：目录进导航，文件交给系统默认动作）。 */
  const openIndexAt = useCallback(
    (tabId: string, index: number) => {
      const tab = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      const entry = entryAt(tab.browser.pages, index);
      const tabTarget = currentTarget(tab.browser);
      if (!entry || !tabTarget) {
        return;
      }
      // EntrySummary.name 在 M0 就是磁盘上的名称（无 .lnk 显示名分离），
      // 可以直接作为下一级片段；将来做显示名分离时必须改用独立 segment 字段。
      if (entry.kind === "directory") {
        dispatchAt(tabId, {
          type: "navigate",
          target: { rootId: tabTarget.rootId, segments: [...tabTarget.segments, entry.name] },
        });
        return;
      }
      // 文件（票 188）：双击 / Enter / 右键「打开」三条入口同一条命令。
      // 过期 id、无关联、占位、.url 确认全部有可见反馈，不再静默 return。
      const payload = { target: tabTarget, entry: { id: entry.id, name: entry.name } };
      void client
        .openEntry(payload)
        .then((outcome) => {
          switch (outcome.result) {
            case "opened":
              break;
            case "noAssociation":
              showNotice("ipc.open.noAssociation", [], []);
              break;
            case "needsDownload":
              showNotice("ipc.open.needsDownload", [], []);
              break;
            case "needsExternalConfirm":
              // `.url` 外链两阶段确认（coding-standards §6）：自绘确认框带
              // 目标预览（票 #234）；拒绝停在原地，确认后带 allowExternal
              // 重发（confirmExternalOpen）。控制器只登记意图，不弹系统框。
              setExternalConfirmPrompt({
                target: tabTarget,
                entry: payload.entry,
                url: outcome.url ?? "",
              });
              break;
          }
        })
        .catch(reportError);
    },
    [client, dispatchAt, reportError, showNotice],
  );

  const openIndex = useCallback(
    (index: number) => openIndexAt(activeId, index),
    [activeId, openIndexAt],
  );

  const openRoot = useCallback(
    (rootId: string) => {
      navigateTo({ rootId, segments: [] });
    },
    [navigateTo],
  );

  const goBack = useCallback(() => dispatch({ type: "goBack" }), [dispatch]);
  const goForward = useCallback(() => dispatch({ type: "goForward" }), [dispatch]);
  const goUp = useCallback(() => dispatch({ type: "goUp" }), [dispatch]);

  /**
   * 按标签重试失败页（票 #61 收口票 #34 遗留）。
   *
   * 失败页桶按 `${tabId}:${generation}` 存放；重试入口可能来自任意一栏
   * （行内「重试」）或顶层错误横幅（活动栏）。统一走这里按 tabId 清桶，
   * 避免清错栏导致 requestPage 在 `bucket.failed` 上直接 return。
   */
  const retryTab = useCallback(
    (tabId: string) => {
      const tab = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      const generation = tab.browser.generation;
      bucketsRef.current.get(`${tabId}:${generation}`)?.failed.clear();
      pendingRefreshRef.current.delete(tabId);
      dispatchAt(tabId, { type: "retry" });
      if (tab.browser.pages.get(0)?.generation !== generation) {
        requestPage(tabId, 0);
      }
    },
    [dispatchAt, requestPage],
  );

  const retry = useCallback(() => {
    // 顶层错误横幅绑活动栏的 `browser.state.error`，重试范围就是活动栏。
    retryTab(activeId);
    setRetryNonce((value) => value + 1);
    // 降级过的目录借这次重试重新订阅一次（仍是声明式，不做后台轮询）。
    setWatchNonce((value) => value + 1);
  }, [activeId, retryTab]);

  /**
   * 按栏重试失败页（票 #34 第 9 项）。
   *
   * 分屏里非活动栏过去没有任何重试入口：失败页被 `bucket.failed` 永久挡住，
   * 用户只能看到一个无法解释的骨架屏。行内「重试」按栏调用这里。
   */
  const retryPagesFor = useCallback(
    (tabId: string) => {
      retryTab(tabId);
      // 让所有栏的 ensurePages 重跑一遍：只有失败页会真正发请求，其余命中缓存。
      setRetryNonce((value) => value + 1);
    },
    [retryTab],
  );

  /**
   * Ctrl+R 手动刷新（票 #34 第 2 项）。
   *
   * 刷新可见栏（外部程序增删过后用户唯一能自己恢复的手段），并顺带重试
   * 已 `degraded` 的监听——`docs/ipc-contract.md`「断连降级」里的「重试」
   * 入口就是它。F5 / F6 保持跨栏搬运，不在这里。
   */
  const refreshCurrent = useCallback(() => {
    refreshVisible();
    setWatchNonce((value) => value + 1);
  }, [refreshVisible]);

  const reload = useCallback(() => {
    setBootNonce((value) => value + 1);
  }, []);

  /**
   * 重拉根清单（票 #143）。
   *
   * 只采纳后端下发的根与快速访问，`initialTarget` 一律丢弃——刷新根不是导航，
   * 换掉当前目录与历史就等于把用户踢回启动目录。失败走统一错误出口，侧栏
   * 保留刷新前的清单。
   */
  const refreshRoots = useCallback(() => {
    void client
      .getBrowserHome()
      .then((home) => {
        dispatchTabs({ type: "rootsLoaded", roots: home.roots, quickAccess: home.quickAccess });
      })
      .catch(reportError);
  }, [client, reportError]);

  /** 活动栏排序（表头按钮）；分屏下作用于活动栏。 */
  const sortBy = useCallback(
    (key: SortKey) => {
      dispatch({ type: "setSort", key });
    },
    [dispatch],
  );

  /** 设置面板改默认排序时：所有标签立刻重排，之后的新标签也用它起步。 */
  const applyDefaultSort = useCallback((sort: SortSpec) => {
    dispatchTabs({ type: "applyDefaultSort", sort });
  }, []);

  const copySelection = useCallback(() => {
    // 从 ref 读最新状态：连续按键（如 Ctrl+X 紧跟 Ctrl+V）时闭包可能还是上一帧。
    const currentTarget = targetRef.current;
    const selection = selectionIntent(stateRef.current);
    if (selection === null || !currentTarget) {
      return;
    }
    dispatchClipboard({ type: "copy", source: currentTarget, selection });
    // 票 205 AC8：应用内复制的同时尽力写 OS 剪贴板（CF_HDROP），无鼠标用户
    // Ctrl+C 后也能在 Explorer / 微信等任意落点粘贴。写失败不致命——应用内
    // 复制已生效，提示「系统剪贴板不可用」即可；选区解析失败走统一错误出口。
    void client
      .copyEntriesToClipboard({
        source: currentTarget,
        entries: selection.entries,
        range: selection.range,
      })
      .then((outcome) => {
        if (!outcome.osClipboard) {
          reportError({
            code: "IO_ERROR",
            messageKey: "ipc.error.clipboardCopyFailed",
            params: {},
          });
        }
      })
      .catch(reportError);
  }, [client, dispatchClipboard, reportError]);

  const cutSelection = useCallback(() => {
    const currentTarget = targetRef.current;
    const selection = selectionIntent(stateRef.current);
    if (selection === null || !currentTarget) {
      return;
    }
    dispatchClipboard({ type: "cut", source: currentTarget, selection });
  }, [dispatchClipboard]);

  /**
   * 复制路径（票 200，Ctrl+Shift+C / 右键「复制路径」）：后端按条目 id 解析
   * 真实路径并直接写 OS 剪贴板文本，多选按行拼接、行序=当前列表排序；回执
   * 只带回条目名（coding-standards §7）。与文件操作剪贴板（Ctrl+C）互不相干，
   * 不写 dispatchClipboard。
   */
  const copySelectionPaths = useCallback(() => {
    const currentTarget = targetRef.current;
    const selection = selectionIntent(stateRef.current);
    if (selection === null || !currentTarget) {
      return;
    }
    void client
      .copyEntryPaths({
        source: currentTarget,
        entries: selection.entries,
        range: selection.range,
      })
      .then((outcome) => {
        if (!outcome.osClipboard) {
          reportError({
            code: "IO_ERROR",
            messageKey: "ipc.error.clipboardCopyFailed",
            params: {},
          });
        }
      })
      .catch(reportError);
  }, [client, reportError]);

  /**
   * 属性（票 200，右键菜单）：仅单选；单条目请求交后端，SHObjectProperties
   * 跑在独立 STA 线程、立即回执不冻结 UI。解析/验伪失败回结构化错误
   * （`entryHandleExpired` 会顺带刷新列表）；对话框线程内的失败留在诊断日志。
   */
  const showEntryProperties = useCallback(() => {
    const currentState = stateRef.current;
    const currentTarget = targetRef.current;
    const index = singleSelectedIndex(currentState);
    if (index === null) {
      return;
    }
    const entry = entryAt(currentState.pages, index);
    if (!entry || !currentTarget) {
      return;
    }
    void client
      .showEntryProperties({
        target: currentTarget,
        entry: { id: entry.id, name: entry.name },
      })
      .catch(reportError);
  }, [client, reportError]);

  /**
   * 打开文件所在位置（票 200，右键菜单）：纯前端——导航到父目录并定位选中
   * 该条目，不加 IPC 命令。根级条目没有「所在位置」（菜单项禁用之外这里
   * 再守一道）。定位意图经 `beginReveal` 交给 pageLoaded：页里命中即选中
   * 并滚入视口，未命中保留意图等下一页，换代自动作废。
   */
  const revealEntry = useCallback(() => {
    const currentState = stateRef.current;
    const currentTarget = targetRef.current;
    const index = singleSelectedIndex(currentState);
    if (index === null || !currentTarget) {
      return;
    }
    if (currentTarget.segments.length === 0) {
      return;
    }
    const entry = entryAt(currentState.pages, index);
    if (!entry) {
      return;
    }
    navigateTo({ rootId: currentTarget.rootId, segments: currentTarget.segments.slice(0, -1) });
    dispatch({ type: "beginReveal", name: entry.name });
  }, [dispatch, navigateTo]);

  /** 真正提交一个 Transaction（探测通过 / 用户决策后用）。 */
  const submitOperation = useCallback(
    async (
      request: FileOperationRequest,
      policy: ConflictPolicy,
      clearClipboardOnSubmit: boolean,
      /** 网络目的地上的覆盖已被强确认（票 #55）；固定盘上无意义。 */
      allowPermanentOverwrite = false,
    ) => {
      setOperationError(null);
      try {
        await client.startOperation({
          ...request,
          conflictPolicy: policy,
          ...(allowPermanentOverwrite ? { allowPermanentOverwrite: true } : {}),
        });
        // 后端受理后才登记进面板：受理之前这个 id 在后端还不存在，轮询会查到
        // null 而被误判成「已结束」，把刚提交的操作从面板上抹掉（票 #34）。
        // 进度事件若先到，登记表里已有更准的快照，这里不覆盖。
        updateOperations((draft) => {
          if (!draft.has(request.operationId)) {
            draft.set(request.operationId, {
              operationId: request.operationId,
              kind: request.kind,
              state: "queued",
              completed: 0,
              // 区间形态的条目数就是行数：后端回执会给权威值。
              total: requestEntryCount(request),
              failed: 0,
              currentName: "",
              failures: [],
              undoDegraded: false,
            });
            pruneOperations(draft, request.operationId);
          }
        });
        // 新提交的操作接管面板（「展示最新」）；用户仍可切回并发的另一个。
        chooseOperation(null);
        // 剪切粘贴成功后清空剪贴板：一个 Transaction 只能粘贴一次。
        // 跨栏搬运（F5/F6/拖拽）不经过剪贴板，不动它。
        if (clearClipboardOnSubmit) {
          dispatchClipboard({ type: "clear" });
        }
      } catch (error: unknown) {
        // 提交失败必须让用户看见：静默吞掉等于「按了 Ctrl+V 什么都没发生」。
        releaseInFlight(request.operationId);
        reportError(error);
      }
    },
    [chooseOperation, client, dispatchClipboard, releaseInFlight, reportError, updateOperations],
  );

  /**
   * 跨目录搬运的统一入口：探测同名冲突 → 有冲突先弹决策 UI，
   * 否则按缺省策略提交。source 与 destination 同目录时无事可做。
   *
   * 相同载荷搬往相同目标、且已有相同的 Operation 在 queued / running 时忽略
   * （票 #34 第 8 项）：并发模型允许多个 Operation 并存，但同一件事不该提交
   * 两遍——重复提交会让第二份 Transaction 抢同一批源条目，报一堆跳过。
   */
  const submitTransfer = useCallback(
    async (
      kind: OperationKind,
      source: DirTarget,
      destination: DirTarget,
      selection: SelectionIntent,
      clearClipboardOnSubmit: boolean,
    ): Promise<void> => {
      if (selection.entries.length === 0 && selection.range === null) {
        return;
      }
      if (sameTarget(source, destination)) {
        return;
      }
      operationIdRef.current += 1;
      const operationId = `op-${Date.now()}-${operationIdRef.current}`;
      const request: FileOperationRequest = {
        operationId,
        kind,
        source,
        destination,
        entries: selection.entries,
        range: selection.range,
      };
      const fingerprint = transferFingerprint(request);
      if (isInFlight(fingerprint)) {
        return;
      }
      // 先占位再探测：探测是异步往返，空窗期里连按两下 Ctrl+V 会各提交一份。
      reserveInFlight(fingerprint, operationId);

      try {
        // 提交前先探测同名冲突：后端解析真实路径，前端只展示决策UI（路径红线）。
        const probe = await client.probeConflicts(request);
        if (probe.conflicts.length > 0) {
          // 决策弹窗期间保留占位：弹窗是模态的，重复提交只会互相打架。
          setConflictPrompt({
            request,
            conflicts: probe.conflicts,
            clearClipboardOnSubmit,
            medium: probe.medium,
          });
          return;
        }
        await submitOperation(request, { default: "skip", overrides: {} }, clearClipboardOnSubmit);
      } catch (error: unknown) {
        releaseInFlight(operationId);
        reportError(error);
      }
    },
    [client, isInFlight, releaseInFlight, reportError, reserveInFlight, submitOperation],
  );

  const pasteIntoCurrent = useCallback(async () => {
    const payload = clipboardRef.current.payload;
    const currentTarget = targetRef.current;
    if (!payload || !currentTarget) {
      return;
    }
    if (clipboardMatchesTarget(payload, currentTarget)) {
      return; // 同目录粘贴无意义。
    }
    await submitTransfer(
      payload.kind,
      payload.source,
      currentTarget,
      { entries: payload.entries, range: payload.range ?? null },
      true,
    );
  }, [submitTransfer]);

  const resolveConflicts = useCallback(
    async (policy: ConflictPolicy, acknowledgedPermanentOverwrite = false) => {
      const pending = conflictPrompt;
      setConflictPrompt(null);
      if (pending) {
        const permanent = acknowledgedPermanentOverwrite && pending.medium === "network";
        await submitOperation(pending.request, policy, pending.clearClipboardOnSubmit, permanent);
      }
    },
    [conflictPrompt, submitOperation],
  );

  const cancelConflicts = useCallback(() => {
    // 整个粘贴作废：连占位一起释放，否则同一载荷会被永久当成「在跑」。
    if (conflictPrompt) {
      releaseInFlight(conflictPrompt.request.operationId);
    }
    setConflictPrompt(null);
  }, [conflictPrompt, releaseInFlight]);

  /** 取消面板当前展示的操作（Esc / 面板按钮）；已终结的项不发请求。 */
  const cancelOperation = useCallback(() => {
    const selectedId = selectedOperationIdRef.current;
    const tracked = operationsRef.current;
    const target = (selectedId ? tracked.get(selectedId) : undefined) ?? lastOperation(tracked);
    if (!target || isTerminalTransactionState(target.state)) {
      return;
    }
    void client.cancelOperation(target.operationId).then(
      () => undefined,
      (error: unknown) => setOperationError(toIpcError(error)),
    );
  }, [client]);

  /**
   * 关闭已结束的操作项。
   *
   * 未终结的项不能靠关闭隐藏：那会把唯一的取消入口藏掉（票 #34 第 1 项）。
   */
  const dismissOperation = useCallback(
    (operationId: string) => {
      const tracked = operationsRef.current.get(operationId);
      if (!tracked || !isTerminalTransactionState(tracked.state)) {
        return;
      }
      updateOperations((draft) => {
        draft.delete(operationId);
      });
      if (selectedOperationIdRef.current === operationId) {
        chooseOperation(null);
      }
    },
    [chooseOperation, updateOperations],
  );

  const dismissOperationError = useCallback(() => setOperationError(null), []);

  /** 变更动作统一入口：串行化、错误可见、完成后刷新列表与撤销栈。 */
  const runMutation = useCallback(
    async (kind: MutationKind | "undo", action: () => Promise<void>) => {
      if (busyRef.current) {
        return;
      }
      busyRef.current = true;
      setBusy(kind);
      try {
        await action();
      } catch (error: unknown) {
        reportError(error);
      } finally {
        busyRef.current = false;
        setBusy(null);
      }
    },
    [reportError],
  );

  /** 变更成功后统一收尾：可见栏列表重拉、撤销栈刷新、跳过项提示。 */
  const afterMutation = useCallback(
    (outcome: MutationOutcome) => {
      // 自己提交的变更落盘后，旧行号指向的条目可能已不存在：直接清选区，
      // 不等新页指纹来判（外部临时文件的「先建后删」才走指纹比对）。
      clearVisibleSelection();
      refreshVisible();
      refreshUndoState();
      if (outcome.skipped > 0) {
        showNotice("browser.notice.skipped", [], outcome.failures);
      }
    },
    [clearVisibleSelection, refreshUndoState, refreshVisible, showNotice],
  );

  /**
   * 提交一个删除 Transaction（票 #44）：与复制/移动同构的立即回执，
   * 进度与取消走同一个 OperationPanel；失败直接可见，不静默吞掉。
   */
  const submitDelete = useCallback(
    async (request: DeleteRequest) => {
      if (!request.allowPermanent) {
        trashOperationIds.current.add(request.operationId);
      }
      setOperationError(null);
      try {
        await client.deleteEntries(request);
        // 与复制/移动同一套登记口径（原因见 submitOperation）。
        updateOperations((draft) => {
          if (!draft.has(request.operationId)) {
            draft.set(request.operationId, {
              operationId: request.operationId,
              kind: "delete",
              state: "queued",
              completed: 0,
              total: requestEntryCount(request),
              failed: 0,
              currentName: "",
              failures: [],
              undoDegraded: false,
            });
            pruneOperations(draft, request.operationId);
          }
        });
        chooseOperation(null);
      } catch (error: unknown) {
        trashOperationIds.current.delete(request.operationId);
        releaseInFlight(request.operationId);
        reportError(error);
      }
    },
    [chooseOperation, client, releaseInFlight, reportError, updateOperations],
  );

  const deleteSelection = useCallback(async () => {
    const currentTarget = targetRef.current;
    const selection = selectionIntent(stateRef.current);
    if (!currentTarget || selection === null) {
      return;
    }
    const request: DeleteRequest = {
      operationId: `del-${Date.now()}-${(operationIdRef.current += 1)}`,
      target: currentTarget,
      entries: selection.entries,
      range: selection.range,
      allowPermanent: false,
    };
    // 去重与复制/移动同口径（票 #34 第 8 项）：同一选区在 queued / running
    // 期间再按 Del 直接忽略——按住 Del 的自动重复也由这一层挡住。
    const fingerprint = deleteFingerprint(request);
    if (isInFlight(fingerprint)) {
      return;
    }
    reserveInFlight(fingerprint, request.operationId);
    try {
      const probe = await client.probeDeleteTarget(currentTarget);
      if (probe.permanent) {
        // 不可回收介质：必须先强确认，确认前不碰文件系统。
        setPermanentDeletePrompt({ request, medium: probe.medium });
        return;
      }
      await submitDelete(request);
    } catch (error: unknown) {
      releaseInFlight(request.operationId);
      reportError(error);
    }
  }, [client, isInFlight, releaseInFlight, reportError, reserveInFlight, submitDelete]);

  const confirmPermanentDelete = useCallback(async () => {
    const pending = permanentDeletePrompt;
    setPermanentDeletePrompt(null);
    if (!pending) {
      return;
    }
    await submitDelete({ ...pending.request, allowPermanent: true });
  }, [permanentDeletePrompt, submitDelete]);

  const cancelPermanentDelete = useCallback(() => {
    // 取消强确认：占位跟着作废，同一选区可以重新发起删除。
    if (permanentDeletePrompt) {
      releaseInFlight(permanentDeletePrompt.request.operationId);
    }
    setPermanentDeletePrompt(null);
  }, [permanentDeletePrompt, releaseInFlight]);

  /** 外链确认（票 #234）：按登记的请求原样重发，只多带 allowExternal。 */
  const confirmExternalOpen = useCallback(() => {
    const pending = externalConfirmPrompt;
    setExternalConfirmPrompt(null);
    if (!pending) {
      return;
    }
    void client
      .openEntry({ target: pending.target, entry: pending.entry, allowExternal: true })
      .catch(reportError);
  }, [client, externalConfirmPrompt, reportError]);

  const cancelExternalOpen = useCallback(() => {
    // 拒绝外链：停在原地。登记的意图直接作废，同一文件可再次发起。
    setExternalConfirmPrompt(null);
  }, []);

  const beginRename = useCallback(() => {
    const currentState = stateRef.current;
    const index = singleSelectedIndex(currentState);
    if (index === null) {
      return;
    }
    const entry = entryAt(currentState.pages, index);
    if (!entry) {
      return;
    }
    const next = { id: entry.id, name: entry.name };
    renamingRef.current = next;
    setRenaming(next);
  }, []);

  const cancelRename = useCallback(() => {
    renamingRef.current = null;
    setRenaming(null);
  }, []);

  // 票 #233：reveal 意图被 pageLoaded 消费的瞬间（revealName 有 → 无，光标
  // 已落到命中行），若挂着「新建后改名」的待兑现意图且仍指向本栏，就地进入
  // 改名态。消费判定放在 effect 而不是镜像进 requestPage：reducer 里 reveal
  // 的全部细节（换代作废、跨页等待、指纹丢弃）不用抄第二遍。
  useEffect(() => {
    const consumed = prevRevealRef.current !== null && state.revealName === null;
    prevRevealRef.current = state.revealName;
    if (!consumed) {
      return;
    }
    const pending = pendingRenameRef.current;
    pendingRenameRef.current = null;
    const entry = state.cursor === null ? undefined : entryAt(state.pages, state.cursor);
    if (pending?.tabId === activeId && entry?.name === pending.name) {
      beginRename();
    }
  }, [activeId, beginRename, state]);

  /**
   * 提交过滤词（去抖到期 / Enter）。
   *
   * 过滤一旦生效，正在改名的行可能被筛掉：先结束改名，避免提交到空行。
   */
  const commitFilter = useCallback(() => {
    const current = stateRef.current.filter;
    if (normalizeFilter(current.draft) !== current.applied) {
      cancelRename();
    }
    dispatch({ type: "filter", action: { type: "commit" } });
  }, [cancelRename, dispatch]);

  const commitRename = useCallback(
    async (name: string) => {
      const currentTarget = targetRef.current;
      const current = renamingRef.current;
      const trimmed = name.trim();
      // 名字没变/为空：等同取消，不产生一步撤销。
      if (!currentTarget || !current || trimmed === "" || trimmed === current.name) {
        cancelRename();
        return;
      }
      await runMutation("rename", async () => {
        try {
          const outcome = await client.renameEntry({
            target: currentTarget,
            entry: { id: current.id, name: current.name },
            newName: trimmed,
          });
          afterMutation(outcome);
        } finally {
          // 失败时也要收起编辑态：否则输入框停在「已提交」状态，再按 Enter 没有反应。
          cancelRename();
        }
      });
    },
    [afterMutation, cancelRename, client, runMutation],
  );

  const createFolder = useCallback(async () => {
    const currentTarget = targetRef.current;
    if (!currentTarget) {
      return;
    }
    const suggested = t("browser.actions.newFolderName");
    await runMutation("createFolder", async () => {
      // 过滤生效时新文件夹可能被筛掉，改名目标就看不见了（票 #233）：建前
      // 先清过滤。用 reset 不动焦点——「清掉并还给列表焦点」是 Esc（clear）
      // 的语义。放在 runMutation 里：busy 挡下的连按不该顺带清掉过滤词。
      dispatch({ type: "filter", action: { type: "reset" } });
      const outcome = await client.createFolder({ target: currentTarget, name: suggested });
      afterMutation(outcome);
      if (outcome.createdName) {
        pendingRenameRef.current = { tabId: activeId, name: outcome.createdName };
        // reveal 意图在刷新换代之后登记才有效：refresh 分支不动 revealName，
        // 新一代的页到达时正好消费它（beginReveal 只写意图，不触发换代）。
        dispatch({ type: "beginReveal", name: outcome.createdName });
      }
    });
  }, [activeId, afterMutation, client, dispatch, runMutation, t]);

  const undoLast = useCallback(async () => {
    if (!undoState?.canUndo) {
      return;
    }
    await runMutation("undo", async () => {
      const outcome = await client.undoLast();
      setUndoState(outcome.state);
      refreshVisible();
      if (outcome.renames.length > 0) {
        // 「明显提示」：改名恢复必须让用户知道内容去了哪里。
        showNotice("browser.notice.undoRenamed", outcome.renames, outcome.failures);
      } else if (outcome.skipped > 0) {
        showNotice("browser.notice.undoSkipped", [], outcome.failures);
      } else {
        showNotice("browser.notice.undone", [], []);
      }
    });
  }, [client, refreshVisible, runMutation, showNotice, undoState]);

  const dismissNotice = useCallback(() => setNotice(null), []);

  // 滚动位置只存在于 scrollTopMapRef（见 PaneController.readScroll / trackScroll）。
  // 标签动作不再携带滚动快照：分屏切栏不会经过「离开标签」的路径，另一套
  // 副本会与实时值互相覆盖（票 #61 删掉 TabRecord.scrollTop 死字段）。

  const newTab = useCallback(() => {
    cancelRename();
    dispatchTabs({ type: "tabOpened" });
  }, [cancelRename]);

  const activateTab = useCallback(
    (id: string) => {
      if (id === activeId) {
        return;
      }
      const next = tabsState.tabs.find((tab) => tab.id === id);
      if (!next) {
        return;
      }
      // 编辑态跟着活动标签走：切走就放弃未提交的名字，避免写到错误的目录。
      cancelRename();
      dispatchTabs({ type: "tabActivated", id });
      // 后台标签的列表可能已经落后于磁盘（票 #34 第 3 项）：删除 / 撤销只刷新
      // 当时可见的栏，切回来时已删的文件还挂在列表上，点它才报句柄过期。
      // 走同目录刷新：指纹没变时页、滚动位置与选区都保留（票 #74）。
      refreshTab(id);
    },
    [activeId, cancelRename, refreshTab, tabsState.tabs],
  );

  const closeTab = useCallback(
    (id = activeId) => {
      if (!tabsState.tabs.some((tab) => tab.id === id)) {
        return;
      }
      // 接管者由 reducer 决定（分屏时优先让留下的栏接管）。
      dispatchTabs({ type: "tabClosed", id });
      // 标签已不存在：滚动还原点一并清掉，长会话不积垃圾。
      scrollTopMapRef.current.delete(id);
      if (id === activeId) {
        cancelRename();
      }
    },
    [activeId, cancelRename, tabsState],
  );

  /** 分屏开关：只切换排列方式（堆叠 ↔ 平铺），标签集合与活动标签都不变。 */
  const toggleSplit = useCallback(() => {
    cancelRename();
    dispatchTabs({ type: isSplit(tabsState) ? "splitExited" : "splitEntered" });
  }, [cancelRename, tabsState]);

  /** 追加一栏 = 新建标签（落最右并激活）；未分屏时等同进入分屏。 */
  const addPane = useCallback(() => {
    cancelRename();
    dispatchTabs({ type: isSplit(tabsState) ? "tabOpened" : "splitEntered" });
  }, [cancelRename, tabsState]);

  const cycleTab = useCallback(
    (delta: number) => {
      const index = tabsState.tabs.findIndex((tab) => tab.id === activeId);
      if (index < 0) {
        return;
      }
      const length = tabsState.tabs.length;
      const next = tabsState.tabs[(index + delta + length) % length];
      if (next) {
        activateTab(next.id);
      }
    },
    [activateTab, activeId, tabsState.tabs],
  );

  /** F5/F6：把活动栏选区搬到下一栏（2 栏时即对栏）。 */
  const transferToOtherPane = useCallback(
    async (kind: OperationKind) => {
      if (!isSplit(tabsState)) {
        return;
      }
      const selection = selectionIntent(stateRef.current);
      const currentTargetValue = targetRef.current;
      const destTabId = transferDestinationId(tabsState);
      const destTab = destTabId
        ? tabsState.tabs.find((candidate) => candidate.id === destTabId)
        : undefined;
      const destTarget = destTab ? currentTarget(destTab.browser) : null;
      if (!currentTargetValue || !destTarget || selection === null) {
        return;
      }
      await submitTransfer(kind, currentTargetValue, destTarget, selection, false);
    },
    [submitTransfer, tabsState],
  );

  /**
   * 拖放跨栏：激活目的栏后提交搬运。
   *
   * 两栏的刷新由终态收尾统一兜住（票 #34 第 7 项起复制/移动也会刷新），
   * 不再只有「监听事件到达」这一条路。效果由拖拽层的唯一判定点
   * `resolvePaneDragEffect` 解析后传入（票 207/208），这里不再有第二份判定。
   *
   * 拖进自身子目录：前端用逻辑标识即时预检给可见错误（票 207 条款），物理
   * 防线（junction 规范化）仍由后端 `is_destination_inside_source` 兜底。
   */
  const dropIntoPane = useCallback(
    (destTabId: string, payload: PaneDropPayload, effect: PaneDragEffect) => {
      const destTab = tabsState.tabs.find((candidate) => candidate.id === destTabId);
      const destTarget = destTab ? currentTarget(destTab.browser) : null;
      if (!destTarget || destTabId === payload.sourceTabId) {
        return;
      }
      if (destinationInsideDraggedEntries(destTarget, payload)) {
        reportError({
          code: "CONTRACT_VIOLATION",
          messageKey: "ipc.error.operationDestinationInsideSource",
          params: {},
        });
        return;
      }
      activateTab(destTabId);
      void submitTransfer(
        effect,
        payload.source,
        destTarget,
        { entries: payload.entries, range: payload.range ?? null },
        false,
      );
    },
    [activateTab, reportError, submitTransfer, tabsState],
  );

  /**
   * 对外拖出（票 205）：把源选择交给 Rust 的 OLE 拖出，条目只带逻辑标识
   * （coding-standards §7）。恒声明 COPY（拖到 Explorer 是复制，永不移动源
   * 文件）；失败走统一错误出口（`entryHandleExpired` 会顺带刷新列表），
   * 不进撤销栈、不改选中态。
   */
  const startExternalDrag = useCallback(
    (payload: PaneDropPayload) => {
      void client
        .startDrag({
          source: payload.source,
          entries: payload.entries,
          range: payload.range ?? null,
        })
        .catch(reportError);
    },
    [client, reportError],
  );

  /**
   * 外部拖入（票 225）三件套：Ctrl 按下态跟踪、悬停高亮状态与摘要消费。
   *
   * 效果判定（票 #207）在 drop 时刻做：`Ctrl` 按下即移动，否则复制；拖入
   * 期间失焦再落回落为复制，宁可多复制一份也不误移走文件。命中测试用
   * `[data-pane-tab-id]` 的实时矩形——未命中任何栏（侧栏 / 标题栏 / 空白）
   * 等于放弃拖入，不调 `drop_paths`。落盘请求走既有管线：进度卡片 / 取消 /
   * 撤销入口全部复用，句柄过期 / 子树拒绝等结构化错误走统一错误出口。
   */
  const dragCtrlRef = useRef(false);
  const [dragOverTabId, setDragOverTabId] = useState<string | null>(null);

  useEffect(() => {
    const sync = (event: KeyboardEvent) => {
      dragCtrlRef.current = event.ctrlKey;
    };
    const reset = () => {
      dragCtrlRef.current = false;
    };
    window.addEventListener("keydown", sync);
    window.addEventListener("keyup", sync);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", sync);
      window.removeEventListener("keyup", sync);
      window.removeEventListener("blur", reset);
    };
  }, []);

  const submitDragIn = useCallback(
    (destination: DirTarget, summary: DragInSummary) => {
      const operationId = `drop-${Date.now()}-${(operationIdRef.current += 1)}`;
      void client
        .dropPaths({
          operationId,
          destination,
          handles: summary.handles,
          // 跨卷时 Ctrl+移动按复制处理：归一在 drop_paths 既有管线，前端不做卷判断。
          effect: resolveDropEffect(dragCtrlRef.current),
        })
        .catch(reportError);
    },
    [client, reportError],
  );

  useEffect(() => {
    let active = true;
    const unlisteners: (() => void)[] = [];
    void client
      .onDragOver((notice) => {
        if (!active) {
          return;
        }
        // 拖拽离开（position=null）清高亮；其余按物理→逻辑坐标换算后命中测试。
        if (notice.position === null) {
          setDragOverTabId(null);
          return;
        }
        const point = toLogicalPoint(notice.position, window.devicePixelRatio);
        const tabId = hitTestPanes(collectPaneRects(), point);
        setDragOverTabId((previous) => (previous === tabId ? previous : tabId));
      })
      .then((dispose) => {
        if (active) {
          unlisteners.push(dispose);
        } else {
          dispose();
        }
      })
      .catch((error: unknown) => {
        // 订阅失败只丢悬停高亮，拖入功能不受影响；降级而非冻结。
        console.warn("[buddyx] 拖入悬停事件订阅失败", error);
      });
    void client
      .onDragInSummary((summary) => {
        if (!active) {
          return;
        }
        setDragOverTabId(null);
        const point = toLogicalPoint(summary.position, window.devicePixelRatio);
        const tabId = hitTestPanes(collectPaneRects(), point);
        const pane = tabId === null ? null : tabsStateRef.current.tabs.find((t) => t.id === tabId);
        const destination = pane ? currentTarget(pane.browser) : null;
        // 未命中任何栏：忽略本次拖入（与「拖到来源目录忽略」同口径）。
        if (!destination) {
          return;
        }
        submitDragIn(destination, summary);
      })
      .then((dispose) => {
        if (active) {
          unlisteners.push(dispose);
        } else {
          dispose();
        }
      })
      .catch((error: unknown) => {
        console.warn("[buddyx] 拖入摘要事件订阅失败", error);
      });
    return () => {
      active = false;
      for (const dispose of unlisteners) {
        dispose();
      }
    };
  }, [client, submitDragIn]);

  // 标签条在分屏态不渲染，但这份投影仍是标签条的唯一数据源（顺序 = tabs 顺序）。
  const tabs = useMemo<TabSummary[]>(
    () =>
      tabsState.tabs.map((tab) => ({
        id: tab.id,
        label: tabTitle(tabsState, tab.id),
        active: tab.id === activeId,
      })),
    [activeId, tabsState],
  );

  const panes = useMemo<PaneController[]>(() => {
    return paneTabIds(tabsState).flatMap((tabId) => {
      const tab = tabsState.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return [];
      }
      const isActive = tabId === activeId;
      const pane: PaneController = {
        tabId,
        active: isActive,
        state: tab.browser,
        target: currentTarget(tab.browser),
        addressText: tab.browser.addressText,
        selected: selectedCount(tab.browser),
        renaming: isActive ? renaming : null,
        retryNonce,
        readScroll: () => scrollTopMapRef.current.get(tabId) ?? 0,
        trackScroll: (offset: number) => {
          scrollTopMapRef.current.set(tabId, offset);
        },
        ensurePages: (first: number, last: number, generation?: number) =>
          ensurePagesFor(tabId, first, last, generation),
        retryPages: () => retryPagesFor(tabId),
        selectIndex: (index: number, extend: boolean) => {
          dispatchAt(tabId, { type: "setCursor", index, extend });
        },
        toggleIndex: (index: number) => {
          dispatchAt(tabId, { type: "togglePicked", index });
        },
        openIndex: (index: number) => openIndexAt(tabId, index),
        sortBy: (key: SortKey) => {
          dispatchAt(tabId, { type: "setSort", key });
        },
        commitRename,
        cancelRename,
        activate: () => activateTab(tabId),
        dragOver: dragOverTabId === tabId,
      };
      return [pane];
    });
  }, [
    activeId,
    activateTab,
    cancelRename,
    commitRename,
    dispatchAt,
    dragOverTabId,
    ensurePagesFor,
    openIndexAt,
    renaming,
    retryNonce,
    retryPagesFor,
    tabsState,
  ]);

  const copySelectionToOtherPane = useCallback(
    () => transferToOtherPane("copy"),
    [transferToOtherPane],
  );
  const moveSelectionToOtherPane = useCallback(
    () => transferToOtherPane("move"),
    [transferToOtherPane],
  );

  /**
   * 卡片展示的操作：显式选择优先，否则最新提交且仍在运行的那个。
   *
   * 当前展示项被关闭后回退到最新运行项（票 #178）；没有运行项时再退到最新
   * 剩余项，登记表空了就整体卸载，不留空壳。
   */
  const currentOperation = useMemo(() => {
    const picked = selectedOperationId ? operations.get(selectedOperationId) : undefined;
    const progress = picked ?? latestRunningOperation(operations) ?? lastOperation(operations);
    return progress ? toOperationView(progress) : null;
  }, [operations, selectedOperationId]);

  /** 面板的切换列表，按提交顺序（最旧 → 最新）。 */
  const operationViews = useMemo(() => [...operations.values()].map(toOperationView), [operations]);

  const onKeyDown = useCallback(
    (event: KeyboardCommandEvent, view?: KeyboardViewContext) => {
      // 网格态的方向键按行列移动：列数来自视图上抛的测量结果，至少 1 列兜底。
      // 列表态恒为 1，下面所有 delta 与既有行为逐位一致。
      const gridColumns = view?.mode === "grid" ? Math.max(1, Math.floor(view.gridColumns)) : 1;
      if (event.ctrlKey && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === "t") {
          event.preventDefault();
          newTab();
          return;
        }
        // Ctrl+R = 手动刷新（票 #34）：必须先拦掉 WebView2 的默认重载，
        // 再走「同目录刷新」。长按的自动重复只拦默认行为，不叠加换代。
        if (key === "r") {
          event.preventDefault();
          if (!event.repeat) {
            refreshCurrent();
          }
          return;
        }
        if (event.key === "Tab") {
          event.preventDefault();
          cycleTab(event.shiftKey ? -1 : 1);
          return;
        }
        // 分屏组合键（票 #13 / #61）：输入框里也要能按，因此先于文本控件判断。
        // 用物理键位判断反斜杠：Shift+\ 在多数布局上产出的是「|」。
        if (event.code === "Backslash" || event.key === "\\" || event.key === "|") {
          event.preventDefault();
          // Ctrl+Shift+\ = 追加一栏；Ctrl+\ = 钉栏 / 退出分屏。
          if (event.shiftKey) {
            addPane();
          } else {
            toggleSplit();
          }
          return;
        }
      }

      // Alt+←/→ 必须最先拦：WebView2 自己会把它们当成网页前进后退。
      if (event.altKey && event.key === "ArrowLeft") {
        event.preventDefault();
        dispatch({ type: "goBack" });
        return;
      }
      if (event.altKey && event.key === "ArrowRight") {
        event.preventDefault();
        dispatch({ type: "goForward" });
        return;
      }
      if (event.altKey && event.key === "ArrowUp") {
        event.preventDefault();
        dispatch({ type: "goUp" });
        return;
      }

      // Ctrl+L 在输入框里也要能重新聚焦地址栏，因此先于文本控件判断。
      if (event.ctrlKey && event.key.toLowerCase() === "l") {
        event.preventDefault();
        dispatch({ type: "focusAddress" });
        return;
      }

      // Ctrl+F 同理：在地址栏或过滤框里也要能重新聚焦过滤框（票 #14）。
      if (event.ctrlKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        focusFilter();
        return;
      }

      // F5/F6 跨栏搬运：任何时候都要拦下 WebView2 的刷新默认行为，
      // 未分屏或没有选区时按了等于无事发生。焦点在文本控件里时只拦默认行为，
      // 不搬运动作——地址栏里按 F5 的用户意图是「刷新/重试」（票 #63）。
      // 长按不重复搬运：同一份载荷搬两遍只会撞一堆同名冲突（票 #34 第 8 项）。
      if (event.key === "F5") {
        event.preventDefault();
        if (!isTextEntry(event.target) && !event.repeat) {
          void copySelectionToOtherPane();
        }
        return;
      }
      if (event.key === "F6") {
        event.preventDefault();
        if (!isTextEntry(event.target) && !event.repeat) {
          void moveSelectionToOtherPane();
        }
        return;
      }

      if (isTextEntry(event.target)) {
        return;
      }

      // Ctrl+W 关标签：在地址栏打字时按 Ctrl+W 会连标签带未提交的草稿一起丢，
      // 因此放到文本控件判断之后（Ctrl+T / Ctrl+\ 相反，故意留在前面）。
      if (event.ctrlKey && !event.altKey && event.key.toLowerCase() === "w") {
        event.preventDefault();
        closeTab();
        return;
      }

      // 变更快捷键：撤销优先于输入法/浏览器默认，Del 走回收站（票 #11）。
      if (event.ctrlKey && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === "z") {
          event.preventDefault();
          void undoLast();
          return;
        }
        if (key === "n" && event.shiftKey) {
          event.preventDefault();
          void createFolder();
          return;
        }
      }

      // 文件操作快捷键：复制/剪切只记录逻辑目标 + 条目 id，粘贴时才提交 Transaction。
      if (event.ctrlKey && !event.altKey) {
        const key = event.key.toLowerCase();
        // Ctrl+Shift+C = 复制路径（票 200）：后端解析真实路径写 OS 剪贴板，
        // 与 Ctrl+C 的文件操作剪贴板是两回事；必须先于无 Shift 的复制判断。
        if (key === "c" && event.shiftKey) {
          event.preventDefault();
          copySelectionPaths();
          return;
        }
        if (key === "c") {
          event.preventDefault();
          copySelection();
          return;
        }
        if (key === "x") {
          event.preventDefault();
          cutSelection();
          return;
        }
        if (key === "v") {
          event.preventDefault();
          // 长按 Ctrl+V 不重复提交：粘贴一次就够了（票 #34 第 8 项）。
          if (!event.repeat) {
            void pasteIntoCurrent();
          }
          return;
        }
        if (key === "a") {
          event.preventDefault();
          dispatch({ type: "selectAll" });
          return;
        }
      }

      // 无修饰键的文件命令只属于文件列表；焦点在按钮、标签等控件上时交还原生
      // 行为，否则 Tab 到关闭按钮按 Enter 会变成「打开光标所在条目」，
      // 在工具栏按 Del 会删掉列表选区（票 #63）。上面的 Ctrl / Alt 组合不受影响。
      if (!ownsFileCommands(event.target)) {
        return;
      }

      switch (event.key) {
        case "Delete":
          event.preventDefault();
          void deleteSelection();
          break;
        case "F2":
          event.preventDefault();
          beginRename();
          break;
        case " ":
          // Ctrl+Space 在光标处逐项增删（票 #229）；不带 Ctrl 的空格不拦，
          // 保留原生行为（滚动 / 按钮激活）。
          if (event.ctrlKey && !event.shiftKey && state.cursor !== null) {
            event.preventDefault();
            dispatch({ type: "togglePicked", index: state.cursor });
          }
          break;
        case "ArrowDown":
          event.preventDefault();
          dispatch({
            type: "moveCursor",
            delta: gridColumns,
            extend: event.shiftKey,
            reveal: true,
          });
          break;
        case "ArrowUp":
          event.preventDefault();
          dispatch({
            type: "moveCursor",
            delta: -gridColumns,
            extend: event.shiftKey,
            reveal: true,
          });
          break;
        case "ArrowLeft":
          // 左右键只在网格态按列移动；列表态不拦，保留原生横向滚动（既有行为）。
          if (view?.mode === "grid") {
            event.preventDefault();
            dispatch({ type: "moveCursor", delta: -1, extend: event.shiftKey, reveal: true });
          }
          break;
        case "ArrowRight":
          if (view?.mode === "grid") {
            event.preventDefault();
            dispatch({ type: "moveCursor", delta: 1, extend: event.shiftKey, reveal: true });
          }
          break;
        case "PageDown":
          event.preventDefault();
          dispatch({
            type: "moveCursor",
            // 网格按行翻页：PAGE_JUMP 行 = 列数 × PAGE_JUMP 格；列表态即 10 行。
            delta: PAGE_JUMP * gridColumns,
            extend: event.shiftKey,
            reveal: true,
          });
          break;
        case "PageUp":
          event.preventDefault();
          dispatch({
            type: "moveCursor",
            delta: -PAGE_JUMP * gridColumns,
            extend: event.shiftKey,
            reveal: true,
          });
          break;
        case "Home":
          event.preventDefault();
          dispatch({ type: "setCursor", index: 0, extend: event.shiftKey, reveal: true });
          break;
        case "End":
          event.preventDefault();
          dispatch({
            type: "setCursor",
            index: state.total - 1,
            extend: event.shiftKey,
            reveal: true,
          });
          break;
        case "Enter":
          if (state.cursor !== null) {
            event.preventDefault();
            openIndex(state.cursor);
          }
          break;
        case "Backspace":
          event.preventDefault();
          dispatch({ type: "goUp" });
          break;
        case "Escape":
          // 优先级：取消运行中的操作 → 关闭终态卡片（票 #178）→ 清空过滤 → 清空选区。
          if (currentOperation?.canCancel) {
            event.preventDefault();
            cancelOperation();
          } else if (currentOperation) {
            event.preventDefault();
            dismissOperation(currentOperation.operationId);
          } else if (state.filter.applied !== "" || state.filter.draft !== "") {
            event.preventDefault();
            dispatch({ type: "filter", action: { type: "clear" } });
          } else {
            dispatch({ type: "clearSelection" });
          }
          break;
        default:
          break;
      }
    },
    [
      addPane,
      beginRename,
      closeTab,
      cancelOperation,
      copySelection,
      copySelectionPaths,
      copySelectionToOtherPane,
      createFolder,
      currentOperation,
      cutSelection,
      cycleTab,
      deleteSelection,
      dismissOperation,
      dispatch,
      focusFilter,
      moveSelectionToOtherPane,
      newTab,
      openIndex,
      pasteIntoCurrent,
      refreshCurrent,
      state.cursor,
      state.filter.applied,
      state.filter.draft,
      state.total,
      toggleSplit,
      undoLast,
    ],
  );

  const onContextMenuKeyDown = useCallback((event: KeyboardCommandEvent) => {
    if (isTextEntry(event.target) || !ownsFileCommands(event.target)) {
      return false;
    }
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      event.preventDefault();
      return true;
    }
    return false;
  }, []);

  return {
    state,
    target,
    addressText: state.addressText,
    addressFocusRequest: state.addressFocusRequest,
    selected: selectedCount(state),
    canGoBack: canGoBack(state),
    canGoForward: canGoForward(state),
    canGoUp: canGoUp(state),
    sortBy,
    applyDefaultSort,
    tabs,
    activeTabId: activeId,
    hasClipboard: clipboard.payload !== null,
    clipboardKind: clipboard.payload?.kind ?? null,
    operation: currentOperation,
    operations: operationViews,
    selectOperation: chooseOperation,
    dismissOperation,
    operationError,
    dismissOperationError,
    canUndo: undoState?.canUndo ?? false,
    undoDepth: undoState?.depth ?? 0,
    busy,
    notice,
    dismissNotice,
    renaming,
    conflictPrompt,
    resolveConflicts,
    cancelConflicts,
    permanentDeletePrompt,
    confirmPermanentDelete,
    cancelPermanentDelete,
    externalConfirmPrompt,
    confirmExternalOpen,
    cancelExternalOpen,
    deleteSelection,
    beginRename,
    commitRename,
    cancelRename,
    createFolder,
    undoLast,
    copySelection,
    copySelectionPaths,
    showEntryProperties,
    revealEntry,
    cutSelection,
    pasteIntoCurrent,
    cancelOperation,
    refresh: refreshCurrent,
    isSplit: isSplit(tabsState),
    panes,
    toggleSplit,
    addPane,
    copySelectionToOtherPane,
    moveSelectionToOtherPane,
    dropIntoPane,
    startExternalDrag,
    newTab,
    closeTab,
    activateTab,
    onKeyDown,
    onContextMenuKeyDown,
    navigateTo,
    openRoot,
    navigateFromAddress,
    focusAddress,
    goBack,
    goForward,
    goUp,
    retry,
    reload,
    refreshRoots,
    filter: state.filter,
    setFilterDraft,
    commitFilter,
    focusFilter,
    clearFilter,
    focusList,
    watchDegraded: target !== null && watchDegraded.has(targetKey(target)),
  };
}

function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

/**
 * 无修饰键的文件命令（Del / F2 / Enter / Backspace / 方向键 / Esc …）是否属于列表。
 *
 * 只认两种来源：焦点在列表（`[role="listbox"]`）内，或者没有具体焦点
 * （`window` / `body`，比如刚点过侧栏空白处）。焦点落在别的可交互控件上时
 * 返回 false，把按键交还给该控件的原生行为。
 */
function ownsFileCommands(target: EventTarget | null): boolean {
  // 非 DOM 目标（window、合成事件）与「没有具体焦点」等价。
  if (target === null || !(target instanceof Element)) {
    return true;
  }
  if (target === document.body || target === document.documentElement) {
    return true;
  }
  return target.closest('[role="listbox"]') !== null;
}
