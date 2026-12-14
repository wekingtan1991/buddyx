import type {
  ConflictEntry,
  ConflictProbe,
  ConflictPolicy,
  DeleteProbe,
  DeleteRequest,
  DirTarget,
  FileOperationRequest,
  IpcError,
  MutationKind,
  NavigationTargetView,
  OperationEntry,
  OperationFailure,
  OperationKind,
  OperationProgress,
  RestoreRename,
  SortKey,
  SortSpec,
  ViewRange,
} from "../../ipc/contract";
import type { AddressFocusRequest, BrowserState } from "./browserState";
import type { ClipboardPayload } from "./clipboardState";
import type { FilterState } from "./filterState";
import type { PaneDragEffect } from "./paneDrag";
import type { ShelfState } from "./shelfState";
import type { KeyboardViewContext } from "./viewMode";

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
export interface ListViewPane {
  /** 该栏渲染的标签 id；分屏内容交换时组件用它识别「内容换了」。 */
  tabId: string;
  /** 是否为活动栏（高亮与焦点归属）。 */
  active: boolean;
  state: BrowserState;
  target: DirTarget | null;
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
  /** 框选落笔（票 #237）：矩形命中行号写入离散集合；`additive` = Ctrl 追加。 */
  pickIndices: (indices: readonly number[], additive: boolean) => void;
  openIndex: (index: number) => void;
  sortBy: (key: SortKey) => void;
  commitRename: (name: string) => Promise<void>;
  cancelRename: () => void;
  /** 点击该栏任意处时激活该栏（活动栏驱动顶栏与工具栏）。 */
  activate: () => void;
  /** 外部拖入悬停命中本栏（票 225）：列表/网格据此做落点高亮。 */
  dragOver: boolean;
}

/** 列视图的一列（票 #126）：链索引 + 展示身份 + 可交给 FileList 的适配器。 */
export interface ColumnView {
  index: number;
  /** targetKey；React key 与滚动位置映射身份。 */
  key: string;
  target: DirTarget;
  /** 列头目录名：逻辑目标尾段或根标签，不拼路径。 */
  title: string;
  active: boolean;
  /** 本列展开成下一列的行号；活动列没有右侧列时为 null。 */
  expandedIndex: number | null;
  pane: ListViewPane;
}

export interface ColumnChainView {
  items: ColumnView[];
  activeIndex: number;
}

export interface PaneController extends ListViewPane {
  /** 后端生成的当前位置文本；前端不自行拼路径。 */
  addressText: string;
  selected: number;
  /** 列链读取视图；列表 / 网格态也保持（空链或单列）。 */
  columns: ColumnChainView;
  /** 视口可见性上报：影响 P1/P2 缓存优先级（按 targetKey，列链索引变化不串列）。 */
  setColumnVisible: (key: string, visible: boolean) => void;
  /**
   * 右键非活动列：原子地激活该列并选中该行（不展开文件夹），
   * 让随后打开的菜单命令作用于用户真正点的那一列。
   */
  prepareColumnContextMenu: (index: number, row: number | undefined) => void;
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
  /** 留下列视图时清空非活动列页缓存（活动列 listing 原样保留，票 #126）。 */
  clearColumns: () => void;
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
  /** 暂存架（shelf）状态：窗口级共享、会话内有效（票 #119）。 */
  shelf: ShelfState;
  /** 把活动栏当前选区加入暂存架（显式条目；跨未加载页的选区拿不到 id，不支持）。 */
  addSelectionToShelf: () => void;
  /** 从暂存架移除一个收集项。 */
  removeFromShelf: (index: number) => void;
  /** 清空暂存架。 */
  clearShelf: () => void;
  /** 把暂存架全部收集项投递（复制/移动）到当前目录。 */
  deliverShelfToCurrent: (kind: OperationKind) => Promise<void>;
}
