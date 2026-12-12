import type { DirTarget, QuickAccessEntry, RootDescriptor, SortSpec } from "../../ipc/contract";
import {
  browserReducer,
  currentTarget,
  DEFAULT_SORT,
  initialBrowserState,
  type BrowserAction,
  type BrowserState,
} from "./browserState";

/**
 * 一个标签持有完整浏览状态；关闭即丢弃，会话内不持久化。
 *
 * 滚动位置的真相源只有 `scrollTopMapRef`（useDirectoryBrowser）：列表的
 * readScroll / trackScroll 直接读写它，分屏时每栏各一条记录。标签状态不再
 * 存一份副本，避免切栏 / 换标签时两套值互相覆盖。
 */
export interface TabRecord {
  id: string;
  browser: BrowserState;
}

export interface TabsState {
  tabs: TabRecord[];
  activeId: string;
  nextTabNumber: number;
  /**
   * 分屏 = 标签的排列状态：全部标签按 `tabs` 顺序平铺成栏。
   *
   * 栏不单独记 id 清单——`paneTabIds` 从 `tabs` 推导，两者不可能不一致。
   * 不变量：`splitMode ⇒ tabs.length ≥ 2`（只剩一个标签即自动退出分屏）。
   */
  splitMode: boolean;
  /** 应用级默认排序；新标签从这里起步，会话内表头排序仍可临时覆盖。 */
  defaultSort: SortSpec;
  /** 应用级可见性口径（票 #232）；新标签从这里起步，口径变化落到全部标签。 */
  showHidden: boolean;
}

export type TabsAction =
  | { type: "applyDefaultSort"; sort: SortSpec }
  /** 应用级「显示隐藏文件」变化：全部标签口径换代重拉（票 #232）。 */
  | { type: "applyShowHidden"; showHidden: boolean }
  | { type: "browser"; action: BrowserAction }
  | { type: "browserAt"; tabId: string; action: BrowserAction }
  /**
   * 根清单刷新落到全部标签（票 #143）。
   *
   * 侧栏只读活动栏，但切到后台标签时不能看到刷新前的旧根，所以根与快速访问
   * 是应用级的：一次刷新写进每个标签各自的浏览状态。
   */
  | { type: "rootsLoaded"; roots: RootDescriptor[]; quickAccess: QuickAccessEntry[] }
  | { type: "tabOpened" }
  | { type: "tabClosed"; id: string }
  | { type: "tabActivated"; id: string }
  /** 进入分屏：全部标签平铺；只有一个标签时克隆一个同起点新标签作第二栏。 */
  | { type: "splitEntered" }
  /** 退出分屏：标签集合与活动标签不变，栏按顺序回到标签条。 */
  | { type: "splitExited" };

/** 会话从单一标签起步；启动信息随后由 `browser` action 落进这个标签。 */
export function createTabsState(
  defaultSort: SortSpec = DEFAULT_SORT,
  showHidden = false,
): TabsState {
  return {
    tabs: [
      {
        id: "tab-1",
        browser: { ...initialBrowserState, sort: defaultSort, showHidden },
      },
    ],
    activeId: "tab-1",
    nextTabNumber: 2,
    splitMode: false,
    defaultSort,
    showHidden,
  };
}

/** 是否处于分屏形态（全部标签平铺为栏）。 */
export function isSplit(state: TabsState): boolean {
  return state.splitMode;
}

/**
 * 可见栏的标签 id，顺序即显示顺序。
 *
 * 分屏态下全部标签平铺（与 `tabs` 等长且同序），不存在「只活在标签条里的
 * 标签」；未分屏时唯一的可见栏是活动标签。
 */
export function paneTabIds(state: TabsState): readonly string[] {
  return state.splitMode ? state.tabs.map((tab) => tab.id) : [state.activeId];
}

/** 活动栏的下标；未分屏时为 -1。 */
export function activePaneIndex(state: TabsState): number {
  return state.splitMode ? state.tabs.findIndex((tab) => tab.id === state.activeId) : -1;
}

/** 跨栏搬运的目的地：下一栏（末栏回到首栏），未分屏时为 null。 */
export function transferDestinationId(state: TabsState): string | null {
  const index = activePaneIndex(state);
  if (index < 0) {
    return null;
  }
  const panes = paneTabIds(state);
  return panes[(index + 1) % panes.length] ?? null;
}

/** 当前活动标签；reducer 保证至少有一个标签。 */
export function activeTab(state: TabsState): TabRecord {
  return state.tabs.find((tab) => tab.id === state.activeId) ?? state.tabs[0];
}

/** reducer 与调用方共用的下一个标签 id，避免两边各拼一次字符串。 */
export function nextTabId(state: TabsState): string {
  return `tab-${state.nextTabNumber}`;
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

    case "applyShowHidden":
      return {
        ...state,
        showHidden: action.showHidden,
        tabs: state.tabs.map((tab) => ({
          ...tab,
          browser: browserReducer(tab.browser, {
            type: "setShowHidden",
            showHidden: action.showHidden,
          }),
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

    case "rootsLoaded":
      return {
        ...state,
        tabs: state.tabs.map((tab) => ({
          ...tab,
          browser: browserReducer(tab.browser, {
            type: "rootsLoaded",
            roots: action.roots,
            quickAccess: action.quickAccess,
          }),
        })),
      };

    case "tabOpened": {
      const source = activeTab(state);
      const id = nextTabId(state);
      // 新标签从当前目录起步，但历史、选区、分页窗口各自独立。
      const tab: TabRecord = {
        id,
        browser: freshBrowser(
          source.browser,
          currentTarget(source.browser),
          state.defaultSort,
          state.showHidden,
        ),
      };
      // 追加在末尾并激活：未分屏时追加到标签条尾部，分屏时末尾即最右栏。
      return {
        tabs: [...state.tabs, tab],
        activeId: id,
        nextTabNumber: state.nextTabNumber + 1,
        splitMode: state.splitMode,
        defaultSort: state.defaultSort,
        showHidden: state.showHidden,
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
                state.showHidden,
              ),
            },
          ],
          activeId: id,
          nextTabNumber: state.nextTabNumber + 1,
          splitMode: false,
          defaultSort: state.defaultSort,
          showHidden: state.showHidden,
        };
      }

      const tabs = state.tabs.filter((tab) => tab.id !== action.id);
      // 栏与标签一一对应：删掉标签即删掉那一栏，关到只剩一个标签自动退出分屏。
      const splitMode = state.splitMode && tabs.length >= 2;
      // 关闭活动标签时由邻居接管：同下标的下一项，末项则前移一项。
      const neighbour = tabs[Math.min(index, tabs.length - 1)];
      const activeId =
        state.activeId === action.id ? (neighbour?.id ?? state.activeId) : state.activeId;
      return { ...state, tabs, activeId, splitMode };
    }

    case "tabActivated": {
      if (!state.tabs.some((tab) => tab.id === action.id)) {
        return state;
      }
      // 只换活动标签：分屏下即切换活动栏，栏的顺序与集合都不变。
      return { ...state, activeId: action.id };
    }

    case "splitEntered": {
      // 已分屏时开关由 splitExited 接管，这里只负责从单栏进入。
      if (state.splitMode) {
        return state;
      }
      if (state.tabs.length >= 2) {
        // 标签集合与活动标签都不变，只把堆叠排列换成平铺。
        return { ...state, splitMode: true };
      }
      // 只剩一个标签：克隆当前标签作第二栏，活动标签仍是原来那个。
      const source = activeTab(state);
      const id = nextTabId(state);
      const companion: TabRecord = {
        id,
        browser: freshBrowser(
          source.browser,
          currentTarget(source.browser),
          state.defaultSort,
          state.showHidden,
        ),
      };
      return {
        tabs: [...state.tabs, companion],
        activeId: source.id,
        nextTabNumber: state.nextTabNumber + 1,
        splitMode: true,
        defaultSort: state.defaultSort,
        showHidden: state.showHidden,
      };
    }

    case "splitExited": {
      if (!state.splitMode) {
        return state;
      }
      return { ...state, splitMode: false };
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
  showHidden: boolean,
) {
  return browserReducer(
    { ...initialBrowserState, sort: defaultSort, showHidden },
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
