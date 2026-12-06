import type { DirTarget, SortSpec } from "../../ipc/contract";
import {
  browserReducer,
  currentTarget,
  DEFAULT_SORT,
  initialBrowserState,
  type BrowserAction,
  type BrowserState,
} from "./browserState";

/** 一个标签持有完整浏览状态；关闭即丢弃，会话内不持久化。 */
export interface TabRecord {
  id: string;
  browser: BrowserState;
  /** 离开标签时记住的列表滚动位置，由列表在切回时还原。 */
  scrollTop: number;
}

export interface TabsState {
  tabs: TabRecord[];
  activeId: string;
  nextTabNumber: number;
  /**
   * 分屏 = 标签的排列状态：按显示顺序被钉成栏的标签 id。
   * 空数组表示未分屏；长度 ≥2 时 `activeId` 必须是某一栏的标签
   * （活动栏驱动顶栏与工具栏），这是 reducer 维护的不变量。
   */
  panes: string[];
  /** 应用级默认排序；新标签从这里起步，会话内表头排序仍可临时覆盖。 */
  defaultSort: SortSpec;
}

export type TabsAction =
  | { type: "applyDefaultSort"; sort: SortSpec }
  | { type: "browser"; action: BrowserAction }
  | { type: "browserAt"; tabId: string; action: BrowserAction }
  | { type: "tabOpened"; scrollTop: number }
  | { type: "tabClosed"; id: string; scrollTop: number }
  | { type: "tabActivated"; id: string; scrollTop: number }
  /** 钉住活动标签进入分屏：克隆一个同起点新标签作第二栏。 */
  | { type: "panePinned"; scrollTop: number }
  /** 已分屏时追加一栏（新标签），并把它设为活动栏。 */
  | { type: "paneAdded"; scrollTop: number }
  /** 隐藏一栏：其标签回到标签条；只剩一栏即退出分屏。 */
  | { type: "paneHidden"; id: string; scrollTop: number }
  /** 退出分屏：全部栏标签回到标签条，活动标签不变。 */
  | { type: "splitExited"; scrollTop: number };

/** 会话从单一标签起步；启动信息随后由 `browser` action 落进这个标签。 */
export function createTabsState(defaultSort: SortSpec = DEFAULT_SORT): TabsState {
  return {
    tabs: [
      {
        id: "tab-1",
        browser: { ...initialBrowserState, sort: defaultSort },
        scrollTop: 0,
      },
    ],
    activeId: "tab-1",
    nextTabNumber: 2,
    panes: [],
    defaultSort,
  };
}

/** 是否处于分屏形态（≥2 栏）。 */
export function isSplit(state: TabsState): boolean {
  return state.panes.length >= 2;
}

/** 活动栏的下标；未分屏时为 -1。 */
export function activePaneIndex(state: TabsState): number {
  return state.panes.indexOf(state.activeId);
}

/** 跨栏搬运的目的地：下一栏（2 栏时即「对栏」），未分屏或找不到时为 null。 */
export function transferDestinationId(state: TabsState): string | null {
  const index = activePaneIndex(state);
  if (index < 0) {
    return null;
  }
  return state.panes[(index + 1) % state.panes.length] ?? null;
}

/** 已被钉成栏的标签 id 集合；顶部标签条只显示其余标签。 */
export function pinnedTabIds(state: TabsState): ReadonlySet<string> {
  return new Set(state.panes);
}

/** 当前活动标签；reducer 保证至少有一个标签。 */
export function activeTab(state: TabsState): TabRecord {
  return state.tabs.find((tab) => tab.id === state.activeId) ?? state.tabs[0];
}

/** reducer 与调用方共用的下一个标签 id，避免两边各拼一次字符串。 */
export function nextTabId(state: TabsState): string {
  return `tab-${state.nextTabNumber}`;
}

/** 关闭指定标签后接管的标签；关闭最后一个时返回 undefined。 */
export function closingTabNeighbour(state: TabsState, id: string): TabRecord | undefined {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) {
    return undefined;
  }
  const remaining = state.tabs.filter((tab) => tab.id !== id);
  return remaining[Math.min(index, remaining.length - 1)];
}

/** 标签名取当前目录名；根目录用后端的盘符标签，前端不拼路径。 */
export function tabTitle(state: TabsState, id: string): string {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (!tab) {
    return "";
  }
  const target = currentTarget(tab.browser);
  if (!target) {
    return "";
  }
  const leaf = target.segments[target.segments.length - 1];
  if (leaf !== undefined) {
    return leaf;
  }
  return tab.browser.roots.find((root) => root.id === target.rootId)?.label ?? target.rootId;
}

export function tabsReducer(state: TabsState, action: TabsAction): TabsState {
  switch (action.type) {
    case "applyDefaultSort":
      return {
        ...state,
        defaultSort: action.sort,
        tabs: state.tabs.map((tab) => ({
          ...tab,
          browser: browserReducer(tab.browser, { type: "setSortSpec", sort: action.sort }),
        })),
      };

    case "browser":
      return {
        ...state,
        tabs: state.tabs.map((tab) =>
          tab.id === state.activeId
            ? { ...tab, browser: browserReducer(tab.browser, action.action) }
            : tab,
        ),
      };

    case "browserAt":
      // 分屏下多栏同时在拉分页：结果按标签身份写回，标签已被关闭时直接丢弃。
      if (!state.tabs.some((tab) => tab.id === action.tabId)) {
        return state;
      }
      return {
        ...state,
        tabs: state.tabs.map((tab) =>
          tab.id === action.tabId
            ? { ...tab, browser: browserReducer(tab.browser, action.action) }
            : tab,
        ),
      };

    case "tabOpened": {
      const source = activeTab(state);
      const id = nextTabId(state);
      // 新标签从当前目录起步，但历史、选区、分页窗口各自独立。
      const tab: TabRecord = {
        id,
        browser: freshBrowser(source.browser, currentTarget(source.browser), state.defaultSort),
        scrollTop: 0,
      };
      // 分屏下每个可见标签都必须在某一栏里：新标签顶进活动栏，
      // 原活动栏标签带着完整状态回到顶部标签条。
      const panes = isSplit(state)
        ? state.panes.map((paneTabId) => (paneTabId === source.id ? id : paneTabId))
        : state.panes;
      return {
        tabs: [
          ...state.tabs.map((candidate) =>
            candidate.id === source.id ? { ...candidate, scrollTop: action.scrollTop } : candidate,
          ),
          tab,
        ],
        activeId: id,
        nextTabNumber: state.nextTabNumber + 1,
        panes,
        defaultSort: state.defaultSort,
      };
    }

    case "tabClosed": {
      const index = state.tabs.findIndex((tab) => tab.id === action.id);
      if (index < 0) {
        return state;
      }
      if (state.tabs.length === 1) {
        // 单窗口形态不允许零标签：关闭最后一个就回到初始目录。
        const source = state.tabs[0];
        const id = nextTabId(state);
        return {
          tabs: [
            {
              id,
              browser: freshBrowser(
                source.browser,
                source.browser.history[0] ?? null,
                state.defaultSort,
              ),
              scrollTop: 0,
            },
          ],
          activeId: id,
          nextTabNumber: state.nextTabNumber + 1,
          panes: [],
          defaultSort: state.defaultSort,
        };
      }

      const tabs = state.tabs
        .filter((tab) => tab.id !== action.id)
        .map((tab) => (tab.id === state.activeId ? { ...tab, scrollTop: action.scrollTop } : tab));
      // 被关闭的是栏标签：先摘掉这一栏，只剩一栏即退出分屏。
      const remainingPanes = state.panes.filter((paneTabId) => paneTabId !== action.id);
      const exitsSplit = remainingPanes.length === 1;
      const panes = exitsSplit ? [] : remainingPanes;
      let activeId = state.activeId;
      if (state.activeId === action.id) {
        // 关闭的是活动标签：退出分屏时由留下的那栏接管；
        // 分屏继续时让最后一栏接管；否则交给邻居标签。
        if (exitsSplit) {
          activeId = remainingPanes[0] ?? activeId;
        } else if (panes.length > 0) {
          activeId = panes[panes.length - 1];
        } else {
          const neighbour = tabs[Math.min(index, tabs.length - 1)];
          activeId = neighbour?.id ?? activeId;
        }
      }
      return { ...state, tabs, activeId, panes };
    }

    case "tabActivated": {
      if (!state.tabs.some((tab) => tab.id === action.id)) {
        return state;
      }
      // 分屏下激活标签条上的标签：它顶进活动栏，原栏标签回到标签条。
      const panes =
        isSplit(state) && !state.panes.includes(action.id)
          ? state.panes.map((paneTabId) => (paneTabId === state.activeId ? action.id : paneTabId))
          : state.panes;
      return {
        ...state,
        activeId: action.id,
        panes,
        tabs: state.tabs.map((tab) =>
          tab.id === state.activeId ? { ...tab, scrollTop: action.scrollTop } : tab,
        ),
      };
    }

    case "panePinned": {
      // 已分屏时 Ctrl+\ 是退出开关（splitExited），这里只负责从单栏进入。
      if (isSplit(state)) {
        return state;
      }
      const source = activeTab(state);
      const id = nextTabId(state);
      const companion: TabRecord = {
        id,
        browser: freshBrowser(source.browser, currentTarget(source.browser), state.defaultSort),
        scrollTop: 0,
      };
      return {
        tabs: [
          ...state.tabs.map((candidate) =>
            candidate.id === source.id ? { ...candidate, scrollTop: action.scrollTop } : candidate,
          ),
          companion,
        ],
        activeId: source.id,
        nextTabNumber: state.nextTabNumber + 1,
        panes: [source.id, id],
        defaultSort: state.defaultSort,
      };
    }

    case "paneAdded": {
      if (!isSplit(state)) {
        return state;
      }
      const source = activeTab(state);
      const id = nextTabId(state);
      const pane: TabRecord = {
        id,
        browser: freshBrowser(source.browser, currentTarget(source.browser), state.defaultSort),
        scrollTop: 0,
      };
      return {
        tabs: [...state.tabs, pane],
        activeId: id,
        nextTabNumber: state.nextTabNumber + 1,
        panes: [...state.panes, id],
        defaultSort: state.defaultSort,
      };
    }

    case "paneHidden": {
      if (!state.panes.includes(action.id)) {
        return state;
      }
      const remaining = state.panes.filter((paneTabId) => paneTabId !== action.id);
      if (remaining.length <= 1) {
        // 只剩一栏即退出分屏：那一栏的标签回到标签条并保持活动。
        return {
          ...state,
          panes: [],
          activeId: remaining[0] ?? state.activeId,
          tabs: state.tabs.map((tab) =>
            tab.id === state.activeId && !remaining.includes(tab.id)
              ? { ...tab, scrollTop: action.scrollTop }
              : tab,
          ),
        };
      }
      const panes = remaining;
      const activeId =
        state.activeId === action.id ? (panes[panes.length - 1] ?? state.activeId) : state.activeId;
      return {
        ...state,
        panes,
        activeId,
        tabs: state.tabs.map((tab) =>
          tab.id === state.activeId && tab.id !== activeId
            ? { ...tab, scrollTop: action.scrollTop }
            : tab,
        ),
      };
    }

    case "splitExited": {
      if (!isSplit(state)) {
        return state;
      }
      return {
        ...state,
        panes: [],
        tabs: state.tabs.map((tab) =>
          tab.id === state.activeId ? { ...tab, scrollTop: action.scrollTop } : tab,
        ),
      };
    }

    default:
      return state;
  }
}

/**
 * 新标签只继承根目录清单与起始目录意图，不继承历史、选区、分页窗口。
 * 通过 `homeLoaded` 走既有 reducer，保证 generation 等派生字段不重复实现。
 */
function freshBrowser(
  source: BrowserState,
  initialTarget: DirTarget | null,
  defaultSort: SortSpec,
) {
  return browserReducer(
    { ...initialBrowserState, sort: defaultSort },
    {
      type: "homeLoaded",
      home: {
        roots: source.roots,
        quickAccess: source.quickAccess,
        initialTarget,
      },
    },
  );
}
