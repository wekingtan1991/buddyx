import type {
  BrowserHome,
  DirListingPage,
  DirTarget,
  EntrySummary,
  IpcError,
  QuickAccessEntry,
  RootDescriptor,
  SortKey,
  SortSpec,
} from "../../ipc/contract";
import { DEFAULT_PAGE_SIZE } from "../../ipc/contract";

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

/** Ctrl+L 聚焦请求：nonce 变化触发地址栏进入编辑态，text 是当时的显示文本。 */
export interface AddressFocusRequest {
  nonce: number;
  text: string;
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
  /** 页序号 → 该页条目（LRU 上限见 `MAX_CACHED_PAGES`）。 */
  pages: ReadonlyMap<number, EntrySummary[]>;
  phase: ListingPhase;
  error: IpcError | null;
  /** 键盘焦点所在行；null 表示未选中。 */
  cursor: number | null;
  /** 多选锚点：与 cursor 组成连续选区。 */
  anchor: number | null;
}

export type BrowserAction =
  | { type: "homeLoaded"; home: BrowserHome }
  | { type: "homeFailed"; error: IpcError }
  | { type: "navigate"; target: DirTarget }
  | { type: "addressTextLoaded"; target: DirTarget; text: string }
  | { type: "focusAddress" }
  | { type: "goBack" }
  | { type: "goForward" }
  | { type: "goUp" }
  | { type: "setSort"; key: SortKey }
  | { type: "pageLoaded"; generation: number; offset: number; page: DirListingPage }
  | { type: "pageFailed"; generation: number; error: IpcError }
  | { type: "retry" }
  /** 同一目录重新拉取（删除/重命名/新建/撤销后刷新）。 */
  | { type: "refresh" }
  | { type: "moveCursor"; delta: number; extend: boolean }
  | { type: "setCursor"; index: number; extend: boolean }
  | { type: "selectAll" }
  | { type: "clearSelection" };

export const initialBrowserState: BrowserState = {
  boot: "loading",
  bootError: null,
  roots: [],
  quickAccess: [],
  history: [],
  historyIndex: -1,
  addressText: "",
  addressFocusRequest: null,
  sort: { key: "name", direction: "asc" },
  generation: 0,
  total: 0,
  pages: new Map(),
  phase: "loading",
  error: null,
  cursor: null,
  anchor: null,
};

export function browserReducer(state: BrowserState, action: BrowserAction): BrowserState {
  switch (action.type) {
    case "homeLoaded": {
      const target = action.home.initialTarget;
      return {
        ...resetListing(state),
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
        ? resetListing({ ...state, historyIndex: state.historyIndex - 1 })
        : state;

    case "goForward":
      return state.historyIndex < state.history.length - 1
        ? resetListing({ ...state, historyIndex: state.historyIndex + 1 })
        : state;

    case "goUp": {
      const target = currentTarget(state);
      if (!target || target.segments.length === 0) {
        return state;
      }
      return navigateTo(state, {
        rootId: target.rootId,
        segments: target.segments.slice(0, -1),
      });
    }

    case "setSort": {
      const direction =
        action.key === state.sort.key ? (state.sort.direction === "asc" ? "desc" : "asc") : "asc";
      return resetListing({
        ...state,
        sort: { key: action.key, direction },
      });
    }

    case "pageLoaded": {
      if (action.generation !== state.generation) {
        return state;
      }

      // Map 的插入顺序就是 LRU 顺序：重设已存在的页会把它挪到队尾。
      const pages = new Map(state.pages);
      const pageIndex = Math.floor(action.offset / PAGE_SIZE);
      pages.delete(pageIndex);
      pages.set(pageIndex, action.page.entries);
      while (pages.size > MAX_CACHED_PAGES) {
        const oldest = pages.keys().next();
        if (oldest.done) {
          break;
        }
        pages.delete(oldest.value);
      }

      return {
        ...state,
        pages,
        total: action.page.total,
        phase: "ready",
        cursor: clampToTotal(state.cursor, action.page.total),
        anchor: clampToTotal(state.anchor, action.page.total),
      };
    }

    case "pageFailed": {
      if (action.generation !== state.generation) {
        return state;
      }
      return {
        ...state,
        error: action.error,
        phase: state.pages.size === 0 ? "error" : "ready",
      };
    }

    case "retry":
      return {
        ...state,
        error: null,
        phase: state.pages.size === 0 ? "loading" : "ready",
      };

    case "refresh":
      // 文件系统已经变了：缓存与选区都可能指向已不存在的条目，整体重拉。
      return resetListing(state);

    case "moveCursor": {
      if (state.total === 0) {
        return state;
      }
      const base = state.cursor ?? (action.delta > 0 ? -1 : state.total);
      const cursor = clamp(base + action.delta, 0, state.total - 1);
      const anchor = action.extend ? (state.anchor ?? state.cursor ?? cursor) : cursor;
      return { ...state, cursor, anchor };
    }

    case "setCursor": {
      if (state.total === 0) {
        return state;
      }
      const cursor = clamp(action.index, 0, state.total - 1);
      const anchor = action.extend ? (state.anchor ?? state.cursor ?? cursor) : cursor;
      return { ...state, cursor, anchor };
    }

    case "selectAll":
      return state.total === 0 ? state : { ...state, anchor: 0, cursor: state.total - 1 };

    case "clearSelection":
      return { ...state, cursor: null, anchor: null };

    default:
      return state;
  }
}

/** 取某一行对应的条目；该页尚未加载时返回 `undefined`（渲染占位行）。 */
export function entryAt(
  pages: ReadonlyMap<number, EntrySummary[]>,
  index: number,
): EntrySummary | undefined {
  const page = pages.get(Math.floor(index / PAGE_SIZE));
  return page?.[index % PAGE_SIZE];
}

/** 当前目录意图；`null` 表示还没有可浏览的目录（无盘符或启动失败）。 */
export function currentTarget(state: BrowserState): DirTarget | null {
  if (state.historyIndex < 0) {
    return null;
  }
  return state.history[state.historyIndex] ?? null;
}

export function selectedCount(state: BrowserState): number {
  const range = selectionRange(state);
  return range ? range.end - range.start + 1 : 0;
}

/** 连续选区（含端点）；多选在 M0 是「锚点 + 焦点」的区段，不做离散多选。 */
export function selectionRange(state: BrowserState): { start: number; end: number } | null {
  if (state.cursor === null || state.anchor === null) {
    return null;
  }
  return {
    start: Math.min(state.cursor, state.anchor),
    end: Math.max(state.cursor, state.anchor),
  };
}

export function isIndexSelected(state: BrowserState, index: number): boolean {
  const range = selectionRange(state);
  return range !== null && index >= range.start && index <= range.end;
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

export function sameTarget(left: DirTarget | null, right: DirTarget | null): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return (
    left.rootId === right.rootId &&
    left.segments.length === right.segments.length &&
    left.segments.every((segment, index) => segment === right.segments[index])
  );
}

/** 目录/排序变更：清空已加载窗口并让在途请求作废。 */
function resetListing(state: BrowserState): BrowserState {
  return {
    ...state,
    generation: state.generation + 1,
    total: 0,
    pages: new Map(),
    phase: "loading",
    error: null,
    cursor: null,
    anchor: null,
  };
}

function navigateTo(state: BrowserState, target: DirTarget): BrowserState {
  if (sameTarget(currentTarget(state), target)) {
    return state;
  }

  const history = [...state.history.slice(0, state.historyIndex + 1), target];
  return resetListing({
    ...state,
    history,
    historyIndex: history.length - 1,
  });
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
