import type { DirTarget } from "../../ipc/contract";
import {
  browserReducer,
  currentTarget,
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
}

export type TabsAction =
  | { type: "browser"; action: BrowserAction }
  | { type: "tabOpened"; scrollTop: number }
  | { type: "tabClosed"; id: string; scrollTop: number }
  | { type: "tabActivated"; id: string; scrollTop: number };

/** 会话从单一标签起步；启动信息随后由 `browser` action 落进这个标签。 */
export function createTabsState(): TabsState {
  return {
    tabs: [{ id: "tab-1", browser: initialBrowserState, scrollTop: 0 }],
    activeId: "tab-1",
    nextTabNumber: 2,
  };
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
    case "browser":
      return {
        ...state,
        tabs: state.tabs.map((tab) =>
          tab.id === state.activeId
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
        browser: freshBrowser(source.browser, currentTarget(source.browser)),
        scrollTop: 0,
      };
      return {
        tabs: [
          ...state.tabs.map((candidate) =>
            candidate.id === source.id ? { ...candidate, scrollTop: action.scrollTop } : candidate,
          ),
          tab,
        ],
        activeId: id,
        nextTabNumber: state.nextTabNumber + 1,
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
              browser: freshBrowser(source.browser, source.browser.history[0] ?? null),
              scrollTop: 0,
            },
          ],
          activeId: id,
          nextTabNumber: state.nextTabNumber + 1,
        };
      }

      const tabs = state.tabs
        .filter((tab) => tab.id !== action.id)
        .map((tab) => (tab.id === state.activeId ? { ...tab, scrollTop: action.scrollTop } : tab));
      const neighbour = closingTabNeighbour(state, action.id);
      return {
        ...state,
        tabs,
        activeId: state.activeId === action.id ? (neighbour?.id ?? state.activeId) : state.activeId,
      };
    }

    case "tabActivated": {
      if (!state.tabs.some((tab) => tab.id === action.id)) {
        return state;
      }
      return {
        ...state,
        activeId: action.id,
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
function freshBrowser(source: BrowserState, initialTarget: DirTarget | null) {
  return browserReducer(initialBrowserState, {
    type: "homeLoaded",
    home: {
      roots: source.roots,
      quickAccess: source.quickAccess,
      initialTarget,
    },
  });
}
