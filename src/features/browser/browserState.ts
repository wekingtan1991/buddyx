import type {
  BrowserHome,
  DirListingPage,
  DirTarget,
  EntrySummary,
  IpcError,
  OperationEntry,
  QuickAccessEntry,
  RootDescriptor,
  SortKey,
  SortSpec,
  TransactionState,
  ViewRange,
} from "../../ipc/contract";
import { DEFAULT_PAGE_SIZE } from "../../ipc/contract";
import {
  type FilterAction,
  type FilterState,
  filterReducer,
  initialFilterState,
} from "./filterState";
import { trimColumnPages } from "./columnCache";
import {
  EMPTY_COLUMN_CHAIN,
  activateColumn,
  columnCount,
  backColumn,
  clearColumns,
  expandColumn,
  reconcileActiveAnchor,
  resetActiveColumn,
  setVisibleKey,
  touchSnapshot,
  type ColumnChain,
  type ColumnSnapshot,
} from "./columnsState";
import { sameTarget, targetKey } from "./target";

export { sameTarget, targetKey };

/** 每页条目数，与 Rust 契约的缺省页大小一致。 */
export const PAGE_SIZE = DEFAULT_PAGE_SIZE;

/**
 * 前端最多缓存的页数。
 *
 * ADR-0005 红线是「前端只持可见窗口」：哪怕用户一路滚到 10 万项底部，
 * 保留的也只是最近若干页（8 × 200 = 1600 条），而不是整目录。
 */
export const MAX_CACHED_PAGES = 8;

export type BootPhase = "loading" | "ready" | "failed";
export type ListingPhase = "loading" | "ready" | "error";

/**
 * 一页缓存及其所属 generation（票 #74）。
 *
 * 同目录刷新只换代不清页：旧页先留在原位显示，滚到时再按新代重取。
 */
export interface CachedPage {
  entries: EntrySummary[];
  generation: number;
}

/** Ctrl+L 聚焦请求：nonce 变化触发地址栏进入编辑态，text 是当时的显示文本。 */
export interface AddressFocusRequest {
  nonce: number;
  text: string;
}

/**
 * 选区的提交形态（票 #33）。
 *
 * `entries` 与 `range` 严格二选一：前者是已加载条目的显式清单，后者是视图
 * 行号区间（由后端解析）。两者同时为空表示没有选区。
 */
export interface SelectionIntent {
  entries: OperationEntry[];
  range: ViewRange | null;
}

/**
 * 主窗口浏览状态。
 *
 * 列表按页保存已加载的窗口：没有被缓存的页就是空位，虚拟列表滚到那里
 * 再向后端要。这里没有全量条目、也没有全量排序的输入。
 */
export interface BrowserState {
  boot: BootPhase;
  bootError: IpcError | null;
  roots: RootDescriptor[];
  /** 侧栏快速访问项，由后端在启动时下发。 */
  quickAccess: QuickAccessEntry[];
  /** 前进/后退历史：始终是已经打开过的目录意图。 */
  history: DirTarget[];
  historyIndex: number;
  /** 地址栏显示文本，由后端从当前目标格式化；前端不拼路径。 */
  addressText: string;
  /** Ctrl+L 请求：nonce 变化触发地址栏进入编辑态并聚焦。 */
  addressFocusRequest: AddressFocusRequest | null;
  sort: SortSpec;
  /** 每次导航/改排序自增，用来丢弃过期的在途分页结果。 */
  generation: number;
  total: number;
  /**
   * 本 generation 已采纳的排序快照指纹（票 #70）。
   *
   * 首个到达的页决定它；此后不同源的页一律丢弃，保证列表是「同一份快照的
   * 若干页」而不是两份快照拼起来的。`selectionIntent` 用它组 `expectedRevision`。
   */
  revision: string | null;
  /**
   * 采纳 `revision` 的 generation（票 #74）。
   *
   * 刷新会保留旧 `revision` 供「新页指纹是否变化」比对，但只有本代的第一页
   * 才树立新基准；`revisionGeneration !== generation` 就是「本代还没定基准」。
   */
  revisionGeneration: number | null;
  /** 页序号 → 该页条目与拉取时的 generation（LRU 上限见 `MAX_CACHED_PAGES`）。 */
  pages: ReadonlyMap<number, CachedPage>;
  /**
   * 本代拉取失败的页序号（票 #34）。
   *
   * 失败页过去只有 `bucket.failed` 里的一个标记：单页失败时 `phase` 仍是
   * ready，可见窗口里就留下一个既没有解释也没有重试入口的永久骨架屏。
   * 记进状态后，可见窗口一旦命中失败页，这一栏就在列表上方给出错误与重试。
   */
  failedPages: ReadonlySet<number>;

  phase: ListingPhase;
  error: IpcError | null;
  /** 键盘焦点所在行；null 表示未选中。 */
  cursor: number | null;
  /** 多选锚点：与 cursor 组成连续选区。 */
  anchor: number | null;
  /**
   * 离散多选集合（票 #229）：Ctrl+点击 / Ctrl+Space 逐项增删的行号。
   *
   * toggle 是「冻结 + 翻转」：把当前选区（区段或已有离散）整体收进集合再翻转
   * 目标行，然后 anchor 退场。不变式：离散与区段从不同时活跃——toggle 清
   * anchor，extend 与无修饰导航清 picked，选区解析永远是「二选一」。集合里
   * 可能带未加载页的行号（区段冻结所致），意图层逐条校验兜底。
   */
  picked: ReadonlySet<number>;
  /** 键盘导航把光标滚进视口的一次性意图；选区变化不递增。 */
  scrollToCursorNonce: number;
  /**
   * 「打开文件所在位置」的待定位条目名（票 #200）：导航完成后第一页命中
   * 即定位选中；任何换代（navigate / 刷新收口）都清空，防止陈旧意图迟到。
   */
  revealName: string | null;
  /** 当前目录的实时过滤状态（票 #14）；随标签独立。 */
  filter: FilterState;
  /**
   * 视图可见性口径（票 #232）：是否列出 hidden 条目。
   *
   * 应用级偏好落到每个标签；变化等同口径换代（同 `sort`），分页窗口、
   * 选区与指纹一起作废后按新口径重拉。受保护的系统文件不受它影响。
   */
  showHidden: boolean;
  /**
   * 列视图的导航结构（票 #126）：活动列 = 上面的 listing 字段；这里只存
   * 左右非活动列的快照与展开锚点。列表 / 网格态保持空链。
   */
  columns: ColumnChain;
}

export type BrowserAction =
  | { type: "homeLoaded"; home: BrowserHome }
  | { type: "homeFailed"; error: IpcError }
  /**
   * 运行期重拉根清单（票 #143）：只换根与快速访问。
   *
   * 刷新根不是导航——当前目录、历史、分页窗口与选区一律不动，所以不能复用
   * `homeLoaded`（它会重置列表并把历史压回启动目录）。
   */
  | { type: "rootsLoaded"; roots: RootDescriptor[]; quickAccess: QuickAccessEntry[] }
  | { type: "navigate"; target: DirTarget }
  | { type: "addressTextLoaded"; target: DirTarget; text: string }
  | { type: "focusAddress" }
  | { type: "goBack" }
  | { type: "goForward" }
  | { type: "goUp" }
  | { type: "setSort"; key: SortKey }
  /** 应用级默认排序：显式带上方向，启动时一次落到每个标签。 */
  | { type: "setSortSpec"; sort: SortSpec }
  /**
   * 视图可见性口径（票 #232）：「显示隐藏文件」开关落到全部标签。
   * 与 `sort` 一样属于口径换代，不是同目录刷新。
   */
  | { type: "setShowHidden"; showHidden: boolean }
  | {
      type: "pageLoaded";
      generation: number;
      offset: number;
      page: DirListingPage;
      targetKey?: string;
    }
  | {
      type: "pageFailed";
      generation: number;
      pageIndex: number;
      error: IpcError;
      targetKey?: string;
    }
  | { type: "retry" }
  /** 同一目录重新拉取（删除/重命名/新建/撤销后刷新）。 */
  | { type: "refresh" }
  /** 后端判定选区过期：整表重拉，选区与位置都不再可信。 */
  | { type: "refreshExpired" }
  /**
   * 列视图动作（票 #126）。活动列始终是顶层 listing；这些动作只移动
   * 列链、切换快照或把页写回对应列。
   */
  | { type: "columnMoveFocus"; delta: -1 | 1 }
  | { type: "columnBack" }
  | { type: "columnActivate"; index: number }
  | { type: "columnOpenFolder"; index: number; row: number; entryId: string; entryName: string }
  | { type: "columnSelect"; index: number; row: number; extend: boolean; toggle: boolean }
  | { type: "columnPick"; index: number; indices: readonly number[]; additive: boolean }
  | { type: "columnSort"; index: number; key: SortKey }
  | { type: "columnRetry"; targetKey: string }
  | {
      type: "columnPageLoaded";
      targetKey: string;
      generation: number;
      offset: number;
      page: DirListingPage;
    }
  | {
      type: "columnPageFailed";
      targetKey: string;
      generation: number;
      pageIndex: number;
      error: IpcError;
    }
  | { type: "columnVisibility"; targetKey: string; visible: boolean }
  | { type: "columnsClear" }
  /** `reveal` 只由键盘导航置位：请求列表把移动后的光标滚进视口（票 #73）。 */
  | { type: "moveCursor"; delta: number; extend: boolean; reveal?: boolean }
  | { type: "setCursor"; index: number; extend: boolean; reveal?: boolean }
  /**
   * 离散多选逐项增删（票 #229）：Ctrl+点击 / Ctrl+Space 共用。只对已加载
   * 条目生效（占位行没有身份）；同时清 anchor——离散与区段从不同时活跃。
   */
  | { type: "togglePicked"; index: number }
  /**
   * 框选落笔（票 #237）：矩形命中的行号写入离散集合。`additive`（Ctrl 按住）
   * = 冻结现选区后纯并集追加（票面「追加离散选区」的字面语义，不做翻转）；
   * 普通框选 = 替换（空白小框清空选区，与 Explorer 口径一致）。anchor 退场
   * ——离散与区段互斥不变式（票 #229）。
   */
  | { type: "setPicked"; indices: readonly number[]; additive: boolean }
  /** 「打开文件所在位置」进入父目录后按名定位（票 #200）；换代即清。 */
  | { type: "beginReveal"; name: string }
  | { type: "selectAll" }
  | { type: "clearSelection" }
  /** 过滤状态迁移（草稿 / 提交 / 清空 / 换目录重置）。 */
  | { type: "filter"; action: FilterAction };

/** 没有持久化偏好时的排序；与 Rust `AppPreferences::default()` 一致。 */
export const DEFAULT_SORT: SortSpec = { key: "name", direction: "asc" };

/** 共享空集合：清离散选区时不新建对象，reducer 引用比较能吃住幂等路径。 */
const EMPTY_PICKED = new Set<number>();

export const initialBrowserState: BrowserState = {
  boot: "loading",
  bootError: null,
  roots: [],
  quickAccess: [],
  history: [],
  historyIndex: -1,
  addressText: "",
  addressFocusRequest: null,
  sort: DEFAULT_SORT,
  generation: 0,
  total: 0,
  revision: null,
  revisionGeneration: null,
  pages: new Map(),
  failedPages: new Set(),
  phase: "loading",
  error: null,
  cursor: null,
  anchor: null,
  picked: EMPTY_PICKED,
  scrollToCursorNonce: 0,
  revealName: null,
  filter: initialFilterState,
  showHidden: false,
  columns: EMPTY_COLUMN_CHAIN,
};

function activeTargetKey(state: BrowserState): string | null {
  const target = currentTarget(state);
  return target ? targetKey(target) : null;
}

interface PageAdmission {
  pageIndex: number;
  pages: ReadonlyMap<number, CachedPage>;
  failedPages: ReadonlySet<number>;
  revision: string;
  revisionGeneration: number;
  total: number;
  cursor: number | null;
  anchor: number | null;
  picked: ReadonlySet<number>;
}

/**
 * 分页响应准入（票 #70 / #74 / #126）：代际、快照来源与选区失效判定只此一份，
 * 活动列与列快照共用，避免两套口径漂移。
 */
function admitPage(
  listing: Pick<
    BrowserState,
    | "generation"
    | "revision"
    | "revisionGeneration"
    | "pages"
    | "failedPages"
    | "cursor"
    | "anchor"
    | "picked"
  >,
  action: { generation: number; offset: number; page: DirListingPage },
): PageAdmission | null {
  if (action.generation !== listing.generation) {
    return null;
  }
  if (!pageBelongsToSnapshot(listing, action.page)) {
    return null;
  }
  const startsNewGeneration = listing.revisionGeneration !== listing.generation;
  const selectionInvalidated =
    startsNewGeneration && listing.revision !== null && listing.revision !== action.page.revision;
  const pages = new Map(listing.pages);
  const pageIndex = Math.floor(action.offset / PAGE_SIZE);
  pages.delete(pageIndex);
  pages.set(pageIndex, { entries: action.page.entries, generation: action.generation });
  while (pages.size > MAX_CACHED_PAGES) {
    const oldest = pages.keys().next();
    if (oldest.done) {
      break;
    }
    pages.delete(oldest.value);
  }
  return {
    pageIndex,
    pages,
    failedPages: listing.failedPages.has(pageIndex)
      ? withoutPage(listing.failedPages, pageIndex)
      : listing.failedPages,
    revision: action.page.revision,
    revisionGeneration: listing.generation,
    total: action.page.total,
    cursor: selectionInvalidated ? null : clampToTotal(listing.cursor, action.page.total),
    anchor: selectionInvalidated ? null : clampToTotal(listing.anchor, action.page.total),
    picked: selectionInvalidated ? EMPTY_PICKED : listing.picked,
  };
}

function goUpState(state: BrowserState): BrowserState {
  const target = currentTarget(state);
  if (!target || target.segments.length === 0) {
    return state;
  }
  return navigateTo(state, {
    rootId: target.rootId,
    segments: target.segments.slice(0, -1),
  });
}

interface SnapshotLocation {
  array: "before" | "after";
  index: number;
  snapshot: ColumnSnapshot;
}

function locateSnapshot(state: BrowserState, key: string): SnapshotLocation | null {
  const beforeIndex = state.columns.before.findIndex(
    (snapshot) => targetKey(snapshot.target) === key,
  );
  if (beforeIndex >= 0) {
    return { array: "before", index: beforeIndex, snapshot: state.columns.before[beforeIndex] };
  }
  const afterIndex = state.columns.after.findIndex(
    (snapshot) => targetKey(snapshot.target) === key,
  );
  if (afterIndex >= 0) {
    return { array: "after", index: afterIndex, snapshot: state.columns.after[afterIndex] };
  }
  return null;
}

function replaceSnapshot(
  state: BrowserState,
  location: SnapshotLocation,
  snapshot: ColumnSnapshot,
): BrowserState {
  const list = [...state.columns[location.array]];
  list[location.index] = snapshot;
  return {
    ...state,
    columns: {
      ...state.columns,
      [location.array]: list,
    },
  };
}

export function browserReducer(state: BrowserState, action: BrowserAction): BrowserState {
  switch (action.type) {
    case "homeLoaded": {
      const target = action.home.initialTarget;
      return {
        ...resetListing(withFilterReset(state)),
        boot: "ready",
        bootError: null,
        roots: action.home.roots,
        quickAccess: action.home.quickAccess,
        history: target ? [target] : [],
        historyIndex: target ? 0 : -1,
        phase: target ? "loading" : "ready",
      };
    }

    case "homeFailed":
      return { ...state, boot: "failed", bootError: action.error };

    case "rootsLoaded":
      return { ...state, roots: action.roots, quickAccess: action.quickAccess };

    case "navigate":
      return navigateTo(state, action.target);

    case "addressTextLoaded":
      // 过期请求不许把上一目录的文本写进当前地址栏。
      return sameTarget(currentTarget(state), action.target)
        ? { ...state, addressText: action.text }
        : state;

    case "focusAddress":
      return {
        ...state,
        // 从 reducer 当前状态取文本，避免键盘回调闭包拿到尚未格式化的旧值。
        addressFocusRequest: {
          nonce: (state.addressFocusRequest?.nonce ?? 0) + 1,
          text: state.addressText,
        },
      };

    case "goBack":
      return state.historyIndex > 0
        ? resetListing(
            withFilterReset({
              ...state,
              historyIndex: state.historyIndex - 1,
              // 地址文本必须由后端重新描述：留着上一处的文本，Ctrl+L 会
              // 显示一个已经不是当前目录的路径（票 #55）。
              addressText: "",
            }),
          )
        : state;

    case "goForward":
      return state.historyIndex < state.history.length - 1
        ? resetListing(
            withFilterReset({
              ...state,
              historyIndex: state.historyIndex + 1,
              addressText: "",
            }),
          )
        : state;

    case "goUp":
      return goUpState(state);

    case "setSort": {
      const direction =
        action.key === state.sort.key ? (state.sort.direction === "asc" ? "desc" : "asc") : "asc";
      return resetActiveColumn({
        ...state,
        sort: { key: action.key, direction },
      });
    }

    case "setSortSpec":
      return resetActiveColumn({ ...state, sort: action.sort });

    case "setShowHidden":
      // 幂等：偏好异步读回时可能带着同一个值到达，不能白换代。
      return state.showHidden === action.showHidden
        ? state
        : resetActiveColumn({ ...state, showHidden: action.showHidden });

    case "pageLoaded": {
      if (action.targetKey && action.targetKey !== activeTargetKey(state)) {
        return state;
      }
      if (action.generation !== state.generation) {
        return state;
      }
      // 页来自另一份快照：采纳它就会得到「两份快照拼起来的列表」，total 也会
      // 跟着跳（#34 第 5 项）。丢弃并留诊断，由监听事件触发的刷新收口。
      if (!pageBelongsToSnapshot(state, action.page)) {
        console.warn("[buddyx] 丢弃不同源的页：目录在分页请求期间变过", {
          offset: action.offset,
          adopted: state.revision,
          received: action.page.revision,
        });
        return state;
      }
      const admitted = admitPage(state, action);
      if (!admitted) {
        return state;
      }

      // 「打开文件所在位置」（票 #200）：本页命中待定位名 → 定位选中并
      // 滚进视口；没命中就保留意图等下一页。选区意图以定位为准（显式
      // 单选），优先于「刷新换代是否失效」的判定。
      let revealCursor: number | null = null;
      let revealName = state.revealName;
      if (state.revealName !== null) {
        const position = action.page.entries.findIndex((entry) => entry.name === state.revealName);
        if (position >= 0) {
          revealCursor = action.offset + position;
          revealName = null;
        }
      }

      const next: BrowserState = {
        ...state,
        pages: admitted.pages,
        // 重试成功：这一页不再算失败，行内错误随之消失（票 #34）。
        failedPages: admitted.failedPages,
        revision: admitted.revision,
        revisionGeneration: admitted.revisionGeneration,
        total: admitted.total,
        phase: "ready",
        cursor: revealCursor ?? admitted.cursor,
        anchor: revealCursor ?? admitted.anchor,
        picked: revealCursor !== null ? EMPTY_PICKED : admitted.picked,
        scrollToCursorNonce:
          revealCursor !== null ? state.scrollToCursorNonce + 1 : state.scrollToCursorNonce,
        revealName,
      };
      return trimColumnPages(reconcileActiveAnchor(next, action.offset, action.page));
    }

    case "pageFailed": {
      if (action.targetKey && action.targetKey !== activeTargetKey(state)) {
        return state;
      }
      if (action.generation !== state.generation) {
        return state;
      }
      return {
        ...state,
        failedPages: new Set(state.failedPages).add(action.pageIndex),
        error: action.error,
        phase: state.pages.size === 0 ? "error" : "ready",
      };
    }

    case "columnMoveFocus": {
      return activateColumn(state, state.columns.before.length + action.delta);
    }

    case "columnBack":
      // 最左列没有可退的列：回落列表态的 goUp（换父目录并清空列链）。
      return state.columns.before.length > 0 ? backColumn(state) : goUpState(state);

    case "columnActivate":
      return activateColumn(state, action.index);

    case "columnOpenFolder":
      return expandColumn(state, action.index, action.row, action.entryId, action.entryName);

    case "columnSelect": {
      if (action.index < 0 || action.index >= columnCount(state.columns)) {
        return state;
      }
      const next = activateColumn(state, action.index);
      if (action.toggle) {
        return browserReducer(next, { type: "togglePicked", index: action.row });
      }
      return browserReducer(next, {
        type: "setCursor",
        index: action.row,
        extend: action.extend,
      });
    }

    case "columnPick": {
      if (action.index < 0 || action.index >= columnCount(state.columns)) {
        return state;
      }
      const next = activateColumn(state, action.index);
      return browserReducer(next, {
        type: "setPicked",
        indices: action.indices,
        additive: action.additive,
      });
    }

    case "columnSort": {
      if (action.index < 0 || action.index >= columnCount(state.columns)) {
        return state;
      }
      const next = activateColumn(state, action.index);
      return browserReducer(next, { type: "setSort", key: action.key });
    }

    case "columnRetry": {
      if (action.targetKey === activeTargetKey(state)) {
        return {
          ...state,
          failedPages: new Set(),
          error: null,
          phase: state.pages.size === 0 ? "loading" : "ready",
        };
      }
      const location = locateSnapshot(state, action.targetKey);
      if (!location) {
        return state;
      }
      return replaceSnapshot(state, location, {
        ...location.snapshot,
        failedPages: new Set(),
        error: null,
        phase: location.snapshot.pages.size === 0 ? "loading" : "ready",
      });
    }

    case "columnPageLoaded": {
      if (action.targetKey === activeTargetKey(state)) {
        return browserReducer(state, {
          type: "pageLoaded",
          generation: action.generation,
          offset: action.offset,
          page: action.page,
          targetKey: action.targetKey,
        });
      }
      const location = locateSnapshot(state, action.targetKey);
      if (!location) {
        return state;
      }
      const admitted = admitPage(location.snapshot, action);
      if (!admitted) {
        return state;
      }
      const updated: ColumnSnapshot = {
        ...location.snapshot,
        pages: admitted.pages,
        failedPages: admitted.failedPages,
        revision: admitted.revision,
        revisionGeneration: admitted.revisionGeneration,
        total: admitted.total,
        cursor: admitted.cursor,
        anchor: admitted.anchor,
        picked: admitted.picked,
        phase: "ready",
        error: null,
        lastUsedTick: state.columns.tick + 1,
      };
      const replaced = replaceSnapshot(state, location, updated);
      return trimColumnPages({
        ...replaced,
        columns: { ...replaced.columns, tick: replaced.columns.tick + 1 },
      });
    }

    case "columnPageFailed": {
      if (action.targetKey === activeTargetKey(state)) {
        return browserReducer(state, {
          type: "pageFailed",
          generation: action.generation,
          pageIndex: action.pageIndex,
          error: action.error,
          targetKey: action.targetKey,
        });
      }
      const location = locateSnapshot(state, action.targetKey);
      if (location?.snapshot.generation !== action.generation) {
        return state;
      }
      return replaceSnapshot(state, location, {
        ...location.snapshot,
        failedPages: new Set(location.snapshot.failedPages).add(action.pageIndex),
        error: action.error,
        phase: location.snapshot.pages.size === 0 ? "error" : "ready",
      });
    }

    case "columnVisibility": {
      const chain = setVisibleKey(state.columns, action.targetKey, action.visible);
      let next: BrowserState = { ...state, columns: chain };
      if (action.visible) {
        const touched = touchSnapshot(chain, action.targetKey);
        next = { ...next, columns: touched.chain };
      }
      return trimColumnPages(next);
    }

    case "columnsClear":
      return clearColumns(state);

    case "retry":
      return {
        ...state,
        failedPages: new Set(),
        error: null,
        phase: state.pages.size === 0 ? "loading" : "ready",
      };

    case "refresh":
      // 同目录刷新（票 #74）：换代让可见窗口重拉，但不清页、不清 total、
      // 不动滚动位置——加载态一出现，虚拟列表就会卸载并把用户弹回顶部。
      // 旧页带着旧 generation 留在原位，滚到时由 ensurePages 取新页；
      // revision 暂时保留旧值，等本代第一页到达再决定选区是否还成立。
      // 失败页标记随换代清掉：新一代会重取，行内错误不该跨代残留（票 #34）。
      return state.historyIndex < 0
        ? state
        : {
            ...state,
            generation: state.generation + 1,
            failedPages: new Set(),
            error: null,
          };

    case "refreshExpired":
      // 后端已判定行号过期：活动列整表重拉；祖先列仍有效，保留。
      return resetActiveColumn(state);

    case "moveCursor": {
      if (state.total === 0) {
        return state;
      }
      const base = state.cursor ?? (action.delta > 0 ? -1 : state.total);
      const cursor = clamp(base + action.delta, 0, state.total - 1);
      const anchor = action.extend ? (state.anchor ?? state.cursor ?? cursor) : cursor;
      // 区段语义接管：无论扩展与否，离散集合都退场（票 #229）。
      return {
        ...state,
        cursor,
        anchor,
        picked: EMPTY_PICKED,
        scrollToCursorNonce: revealNonce(state, action, cursor),
      };
    }

    case "setCursor": {
      if (state.total === 0) {
        return state;
      }
      const cursor = clamp(action.index, 0, state.total - 1);
      const anchor = action.extend ? (state.anchor ?? state.cursor ?? cursor) : cursor;
      return {
        ...state,
        cursor,
        anchor,
        picked: EMPTY_PICKED,
        scrollToCursorNonce: revealNonce(state, action, cursor),
      };
    }

    case "togglePicked": {
      if (state.total === 0) {
        return state;
      }
      const index = clamp(action.index, 0, state.total - 1);
      // 占位行没有身份：拿不到条目就不能作为 toggle 目标（票 #33 口径）。
      if (!entryAt(state.pages, index)) {
        return state;
      }
      // 追加语义（票 #229）：把当前选区整体冻结成离散集合，再只翻转目标行。
      // 区段里其余行保留为离散项；冻结可能带上未加载页的行号，意图层逐条
      // 校验兜底——宁可动作暂时不可用，也不静默缩水选区。
      const picked = new Set<number>(
        state.anchor === null ? state.picked : selectionIndices(state),
      );
      if (picked.has(index)) {
        picked.delete(index);
      } else {
        picked.add(index);
      }
      return {
        ...state,
        cursor: index,
        anchor: null,
        picked,
        scrollToCursorNonce:
          index !== state.cursor ? state.scrollToCursorNonce + 1 : state.scrollToCursorNonce,
      };
    }

    case "setPicked": {
      if (state.total === 0) {
        return state;
      }
      // 占位行没有身份（票 #33 口径）：矩形可能盖到骨架行，先过滤再写入。
      const hit: number[] = [];
      for (const index of action.indices) {
        if (index >= 0 && index < state.total && entryAt(state.pages, index)) {
          hit.push(index);
        }
      }
      // Ctrl 框选 = 追加：基线与 togglePicked 同一套冻结规则（区段收进离散集
      // 合再并上命中）；普通框选 = 替换。命中都在视口内，不滚光标进视口。
      // EMPTY_PICKED 是模块级共享只读空集合，命中非空必须新建（往里 add 会
      // 污染所有后续清空路径）。
      let picked: ReadonlySet<number>;
      if (action.additive) {
        const base = new Set<number>(
          state.anchor === null ? state.picked : selectionIndices(state),
        );
        for (const index of hit) {
          base.add(index);
        }
        picked = base;
      } else if (hit.length > 0) {
        picked = new Set<number>(hit);
      } else {
        picked = EMPTY_PICKED;
      }
      // 光标落在最后命中的行（Explorer 口径）；普通框选无命中即清空光标。
      const cursor = hit.reduce((max, index) => (index > max ? index : max), -1);
      return {
        ...state,
        cursor: cursor >= 0 ? cursor : action.additive ? state.cursor : null,
        anchor: null,
        picked,
      };
    }

    case "selectAll":
      return state.total === 0
        ? state
        : { ...state, anchor: 0, cursor: state.total - 1, picked: EMPTY_PICKED };

    case "clearSelection":
      return { ...state, cursor: null, anchor: null, picked: EMPTY_PICKED };

    case "beginReveal":
      return { ...state, revealName: action.name };

    case "filter": {
      const filter = filterReducer(state.filter, action.action);
      if (filter === state.filter) {
        return state;
      }
      if (filter.applied === state.filter.applied) {
        // 只有草稿/焦点在变：列表与选区保持不动。
        return { ...state, filter };
      }
      // 过滤词变了：活动列旧页与选区都可能不成立；祖先列不受影响，保留。
      return resetActiveColumn({ ...state, filter });
    }

    default:
      return state;
  }
}

/** 取某一行对应的条目；该页尚未加载时返回 `undefined`（渲染占位行）。 */
export function entryAt(
  pages: ReadonlyMap<number, CachedPage>,
  index: number,
): EntrySummary | undefined {
  const page = pages.get(Math.floor(index / PAGE_SIZE));
  return page?.entries[index % PAGE_SIZE];
}

/** 当前目录意图；`null` 表示还没有可浏览的目录（无盘符或启动失败）。 */
export function currentTarget(state: BrowserState): DirTarget | null {
  if (state.historyIndex < 0) {
    return null;
  }
  return state.history[state.historyIndex] ?? null;
}

export function selectedCount(state: BrowserState): number {
  // 离散与区段从不同时活跃（不变式见 `picked`）：看 anchor 就能分流。
  if (state.anchor === null) {
    return state.picked.size;
  }
  const range = selectionRange(state);
  return range ? range.end - range.start + 1 : 0;
}

/** 连续选区（含端点）；离散多选见 `picked`（票 #229），两种形态不并存。 */
export function selectionRange(state: BrowserState): { start: number; end: number } | null {
  if (state.cursor === null || state.anchor === null) {
    return null;
  }
  return {
    start: Math.min(state.cursor, state.anchor),
    end: Math.max(state.cursor, state.anchor),
  };
}

/** 离散选区的升序行号；区段活跃时返回空（意图走区段路径）。 */
export function pickedIndices(state: BrowserState): number[] {
  return state.anchor === null ? [...state.picked].sort((a, b) => a - b) : [];
}

/** 当前选区全部行号（区段展开为区间，离散给集合）；toggle 冻结选区时用。 */
function selectionIndices(state: BrowserState): number[] {
  if (state.anchor === null) {
    return [...state.picked];
  }
  const range = selectionRange(state);
  if (!range) {
    return [];
  }
  const indices: number[] = [];
  for (let index = range.start; index <= range.end; index += 1) {
    indices.push(index);
  }
  return indices;
}

export function isIndexSelected(state: BrowserState, index: number): boolean {
  if (state.anchor === null) {
    return state.picked.has(index);
  }
  const range = selectionRange(state);
  return range !== null && index >= range.start && index <= range.end;
}

/**
 * 单选判定（票 #229 两种形态共用）：恰好选中一行时返回该行号，否则 `null`。
 *
 * rename / properties / reveal 这类「只对单条目有意义」的动作都用它，离散
 * 单选与区段单选同口径——右键菜单按 `selectedCount === 1` 启用项，这里必须
 * 认账，否则会出现「菜单亮着、按了没反应」的裂缝。
 */
export function singleSelectedIndex(state: BrowserState): number | null {
  if (state.anchor === null) {
    if (state.picked.size !== 1) {
      return null;
    }
    for (const index of state.picked) {
      return index;
    }
    return null;
  }
  const range = selectionRange(state);
  return range !== null && range.start === range.end ? range.start : null;
}

/**
 * 选区提交意图（票 #33）：完全落在已缓存页时逐条给 id，跨未加载页时只给行号。
 *
 * 条目只有两种表达，二选一：`entries` 或 `range`。前者的前提是「区间覆盖的
 * 每一行都在缓存里」——否则逐条回传等于静默丢掉没加载的行（Ctrl+A、Shift+End、
 * 跨页 Shift 点击都会踩到）。这时改发 `range`，让后端按同一份排序缓存与过滤
 * 规则解析行号：整目录清单因此不过 IPC（ADR-0005 红线），路径仍只在后端。
 *
 * 返回 `null` 表示当前没有选区。
 */
export function selectionIntent(state: BrowserState): SelectionIntent | null {
  // 离散选区（票 #229）：`range` 只能表达连续区间，离散集合没有区间兜底，
  // 恒走 entries 形态。集合可能带未加载页的行号（区段冻结所致）——拿不到
  // 条目就整体不发：宁可动作暂时不可用，也不静默缩水选区（票 #33 口径）。
  if (state.anchor === null) {
    const indices = pickedIndices(state);
    if (indices.length === 0 || state.revision === null) {
      return null;
    }
    const entries: OperationEntry[] = [];
    for (const index of indices) {
      const entry = entryAt(state.pages, index);
      if (!entry) {
        return null;
      }
      entries.push({ id: entry.id, name: entry.name });
    }
    return { entries, range: null };
  }

  const range = selectionRange(state);
  if (!range || state.total === 0) {
    return null;
  }

  if (selectionCoveredByCache(state)) {
    const entries: OperationEntry[] = [];
    for (let index = range.start; index <= range.end; index += 1) {
      const entry = entryAt(state.pages, index);
      if (entry) {
        entries.push({ id: entry.id, name: entry.name });
      }
    }
    // 页全在却取不到条目属于自相矛盾的状态：退回区间，让后端兜底。
    if (entries.length > 0) {
      return { entries, range: null };
    }
  }

  // 理论不可达：`total > 0` 的 state 一定采纳过某份快照的页。宁可不发意图，
  // 也不拿空指纹去撞后端的过期判定。
  if (state.revision === null) {
    return null;
  }

  return {
    entries: [],
    range: {
      start: range.start,
      end: range.end,
      // 乐观并发守卫：指纹或视图总数与后端重扫结果不符就整单拒绝。
      expectedTotal: state.total,
      expectedRevision: state.revision,
      sort: state.sort,
      filter: state.filter.applied === "" ? null : state.filter.applied,
      showHidden: state.showHidden,
    },
  };
}

/**
 * 该页是否属于当前 generation 已采纳的那份快照（票 #70 / #74）。
 *
 * 本代还没有基准页时（换目录后，或刚同目录刷新完）第一页无条件采纳；
 * 基准确立后不同源的页一律丢弃。旧 generation 的 `revision` 只用于比对，
 * 不参与同源判断，否则「目录真的变了」的首次刷新会被自己挡回去。
 * reducer 与「监听降级时补刷新」的副作用共用这一个口径。
 */
export function pageBelongsToSnapshot(
  state: Pick<BrowserState, "generation" | "revision" | "revisionGeneration">,
  page: DirListingPage,
): boolean {
  return state.revisionGeneration !== state.generation || state.revision === page.revision;
}

/**
 * 一个操作请求覆盖的条目数（票 #64 / #83）：强确认弹窗、进度分母与测试替身
 * 的唯一口径。
 *
 * `entries` 与 `range` 严格二选一（票 #33）：选区跨未加载页时前端只拿得到
 * 视图行号，数 `entries.length` 会得到 0。在不可逆操作前给出错误计数比不给
 * 还危险——用户会以为没选中而随手确认——所以所有调用方共用一个函数，不许
 * 各自再写一遍三元表达式。参数只取这两个字段的交集，`DeleteRequest` 与
 * `FileOperationRequest` 都能直接传入。
 *
 * 不并入 `selectedCount`：那个从 `BrowserState` 算选区、没有 `entries` 分支，
 * 硬合并只会造出永远走不到的分支。
 */
export function requestEntryCount(request: {
  entries: readonly OperationEntry[];
  range?: ViewRange | null;
}): number {
  const { range } = request;
  if (range) {
    return range.end - range.start + 1;
  }
  return request.entries.length;
}

/**
 * 选区覆盖的每一行是否都已在缓存里。
 *
 * 只看页级命中：缓存按页存，`[start, end]` 覆盖的页全在就说明每一行都拿得到。
 * 目录末尾那页可能不满，但行号受 `total` 夹紧，不会指到不存在的行。
 */
export function selectionCoveredByCache(state: BrowserState): boolean {
  const range = selectionRange(state);
  if (!range) {
    return false;
  }
  const firstPage = Math.floor(range.start / PAGE_SIZE);
  const lastPage = Math.floor(range.end / PAGE_SIZE);
  for (let page = firstPage; page <= lastPage; page += 1) {
    if (!state.pages.has(page)) {
      return false;
    }
  }
  return true;
}

export function canGoBack(state: BrowserState): boolean {
  return state.historyIndex > 0;
}

export function canGoForward(state: BrowserState): boolean {
  return state.historyIndex < state.history.length - 1;
}

export function canGoUp(state: BrowserState): boolean {
  return (currentTarget(state)?.segments.length ?? 0) > 0;
}

/** 目录/排序变更：清空已加载窗口并让在途请求作废。 */
function resetListing(state: BrowserState): BrowserState {
  return {
    ...state,
    generation: state.generation + 1,
    total: 0,
    revision: null,
    revisionGeneration: null,
    pages: new Map(),
    failedPages: new Set(),
    phase: "loading",
    error: null,
    cursor: null,
    anchor: null,
    picked: EMPTY_PICKED,
    // 换代作废待定位意图：用户已经去了别处，迟到命中只会跳错行（票 #200）。
    revealName: null,
    // 显式导航 / 换目录：整条列链作废，回到单列。
    columns: EMPTY_COLUMN_CHAIN,
  };
}

/**
 * 换目录时清空过滤：搜索框的语义是「在这个文件夹里找」，跟着跨目录漂移
 * 会让用户到了新目录却只看到一堆空结果。
 */
function withFilterReset(state: BrowserState): BrowserState {
  const filter = filterReducer(state.filter, { type: "reset" });
  return filter === state.filter ? state : { ...state, filter };
}

/**
 * Transaction 是否已终结（票 #34）。
 *
 * 与 Rust `TransactionState::is_terminal` 同义：进度事件乱序、轮询对账与
 * 「终态只收口一次」都依赖它，前端不许在别处再列一遍状态清单。
 */
export function isTerminalTransactionState(state: TransactionState): boolean {
  return (
    state === "completed" ||
    state === "partiallyCompleted" ||
    state === "cancelled" ||
    state === "failed"
  );
}

/** 去掉一个失败页标记；本来就没有时返回原集合，避免无谓换引用。 */
function withoutPage(pages: ReadonlySet<number>, page: number): ReadonlySet<number> {
  const next = new Set(pages);
  next.delete(page);
  return next;
}

function navigateTo(state: BrowserState, target: DirTarget): BrowserState {
  if (sameTarget(currentTarget(state), target)) {
    return state;
  }

  const history = [...state.history.slice(0, state.historyIndex + 1), target];
  return resetListing(
    withFilterReset({
      ...state,
      history,
      historyIndex: history.length - 1,
      // 换目录先清空地址文本：上一条路径的文本留在框里会误导下一次编辑。
      addressText: "",
    }),
  );
}

function clampToTotal(index: number | null, total: number): number | null {
  if (index === null) {
    return null;
  }
  return total === 0 ? null : Math.min(index, total - 1);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** 边界按键不改变光标时不发意图，免得按住方向键在首尾反复滚动。 */
function revealNonce(state: BrowserState, action: { reveal?: boolean }, cursor: number): number {
  return action.reveal && cursor !== state.cursor
    ? state.scrollToCursorNonce + 1
    : state.scrollToCursorNonce;
}
