import { describe, expect, it } from "vitest";

import type { BrowserHome, DirListingPage, DirTarget } from "../../ipc/contract";
import { currentTarget } from "./browserState";
import {
  activePaneIndex,
  activeTab,
  createTabsState,
  isSplit,
  paneTabIds,
  tabTitle,
  tabsReducer,
  transferDestinationId,
  type TabsState,
} from "./tabState";

const HOME: BrowserHome = {
  roots: [{ id: "drive-c", label: "C:", kind: "drive" }],
  initialTarget: { rootId: "drive-c", segments: ["Users"] },
  quickAccess: [],
};

const USERS_PAGE: DirListingPage = {
  entries: [],
  total: 2,
  nextOffset: null,
  revision: "1111111111111111",
};

const DOCS_PAGE: DirListingPage = {
  entries: [],
  total: 1,
  nextOffset: null,
  revision: "2222222222222222",
};

function target(...segments: string[]): DirTarget {
  return { rootId: "drive-c", segments };
}

function booted() {
  let state = createTabsState();
  state = tabsReducer(state, { type: "browser", action: { type: "homeLoaded", home: HOME } });
  return tabsReducer(state, {
    type: "browser",
    action: { type: "pageLoaded", generation: 1, offset: 0, page: USERS_PAGE },
  });
}

describe("标签状态机", () => {
  it("新标签从当前目录起步，但历史、选区、分页窗口都是全新的", () => {
    let state = booted();
    state = tabsReducer(state, {
      type: "browser",
      action: { type: "setCursor", index: 1, extend: false },
    });
    state = tabsReducer(state, {
      type: "browser",
      action: { type: "navigate", target: target("Users", "docs") },
    });
    state = tabsReducer(state, {
      type: "browser",
      action: { type: "pageLoaded", generation: 2, offset: 0, page: DOCS_PAGE },
    });
    state = tabsReducer(state, {
      type: "browser",
      action: { type: "setCursor", index: 0, extend: false },
    });

    const opened = tabsReducer(state, { type: "tabOpened" });
    const original = opened.tabs[0];
    const fresh = activeTab(opened);

    expect(opened.tabs).toHaveLength(2);
    expect(fresh.id).not.toBe(original.id);
    expect(currentTarget(fresh.browser)).toEqual(target("Users", "docs"));
    expect(fresh.browser.history).toHaveLength(1);
    expect(fresh.browser.cursor).toBeNull();
    expect(fresh.browser.pages.size).toBe(0);
    expect(original.browser.cursor).toBe(0);
  });

  it("切换标签会换回该标签的目录、历史与选区", () => {
    let state = booted();
    state = tabsReducer(state, {
      type: "browser",
      action: { type: "navigate", target: target("Users", "docs") },
    });
    state = tabsReducer(state, {
      type: "browser",
      action: { type: "pageLoaded", generation: 2, offset: 0, page: DOCS_PAGE },
    });
    state = tabsReducer(state, {
      type: "browser",
      action: { type: "setCursor", index: 0, extend: false },
    });
    state = tabsReducer(state, { type: "tabOpened" });
    const firstId = state.tabs[0].id;
    const secondId = state.activeId;

    state = tabsReducer(state, {
      type: "browser",
      action: { type: "pageLoaded", generation: 1, offset: 0, page: DOCS_PAGE },
    });

    const back = tabsReducer(state, { type: "tabActivated", id: firstId });
    expect(back.activeId).toBe(firstId);
    expect(currentTarget(activeTab(back).browser)).toEqual(target("Users", "docs"));
    expect(activeTab(back).browser.cursor).toBe(0);

    const forward = tabsReducer(back, { type: "tabActivated", id: secondId });
    expect(currentTarget(activeTab(forward).browser)).toEqual(target("Users", "docs"));
    expect(activeTab(forward).browser.cursor).toBeNull();
  });

  it("关闭标签后邻居接管，关闭最后一个标签会重建初始标签", () => {
    let state = booted();
    state = tabsReducer(state, { type: "tabOpened" });
    const firstId = state.tabs[0].id;
    state = tabsReducer(state, {
      type: "browser",
      action: { type: "navigate", target: target("Users", "docs") },
    });

    const closed = tabsReducer(state, { type: "tabClosed", id: state.activeId });
    expect(closed.tabs).toHaveLength(1);
    expect(closed.activeId).toBe(firstId);
    expect(currentTarget(activeTab(closed).browser)).toEqual(target("Users"));

    const restarted = tabsReducer(closed, { type: "tabClosed", id: firstId });
    expect(restarted.tabs).toHaveLength(1);
    expect(currentTarget(activeTab(restarted).browser)).toEqual(target("Users"));
    expect(activeTab(restarted).browser.cursor).toBeNull();
    expect(activeTab(restarted).browser.pages.size).toBe(0);
  });

  it("标签名跟随当前目录的文件名，根目录显示盘符", () => {
    let state = booted();
    expect(tabTitle(state, state.activeId)).toBe("Users");

    state = tabsReducer(state, {
      type: "browser",
      action: { type: "navigate", target: target("Users", "docs") },
    });
    expect(tabTitle(state, state.activeId)).toBe("docs");

    state = tabsReducer(state, {
      type: "browser",
      action: { type: "navigate", target: target() },
    });
    expect(tabTitle(state, state.activeId)).toBe("C:");
  });
});

describe("分屏布局状态机（票 #253：全标签平铺）", () => {
  /** 进入分屏凑够 count 个标签：单标签靠克隆起手，之后每次新建标签落最右栏。 */
  function splitWith(count: number) {
    let state = tabsReducer(booted(), { type: "splitEntered" });
    for (let opened = 2; opened < count; opened += 1) {
      state = tabsReducer(state, { type: "tabOpened" });
    }
    return state;
  }

  it("单标签点分屏：克隆当前标签作第二栏，活动标签不变，克隆栏状态全新", () => {
    let state = booted();
    state = tabsReducer(state, {
      type: "browser",
      action: { type: "navigate", target: target("Users", "docs") },
    });
    state = tabsReducer(state, {
      type: "browser",
      action: { type: "pageLoaded", generation: 2, offset: 0, page: DOCS_PAGE },
    });
    state = tabsReducer(state, {
      type: "browser",
      action: { type: "setCursor", index: 0, extend: false },
    });

    const split = tabsReducer(state, { type: "splitEntered" });

    expect(isSplit(split)).toBe(true);
    expect(paneTabIds(split)).toEqual(split.tabs.map((tab) => tab.id));
    expect(paneTabIds(split)[0]).toBe(state.activeId);
    expect(split.activeId).toBe(state.activeId);
    const clone = split.tabs.find((tab) => tab.id === paneTabIds(split)[1]);
    expect(clone?.browser.history).toHaveLength(1);
    expect(currentTarget(clone?.browser ?? split.tabs[0].browser)).toEqual(target("Users", "docs"));
    expect(clone?.browser.cursor).toBeNull();
    expect(clone?.browser.pages.size).toBe(0);
  });

  it("多个标签时开关只换排列：标签集合、顺序与活动标签都不变", () => {
    let state = booted();
    state = tabsReducer(state, { type: "tabOpened" });
    state = tabsReducer(state, { type: "tabOpened" });
    const ids = state.tabs.map((tab) => tab.id);

    const tiled = tabsReducer(state, { type: "splitEntered" });
    expect(isSplit(tiled)).toBe(true);
    expect(tiled.tabs.map((tab) => tab.id)).toEqual(ids);
    expect(paneTabIds(tiled)).toEqual(ids);
    expect(tiled.activeId).toBe(state.activeId);

    const stacked = tabsReducer(tiled, { type: "splitExited" });
    expect(isSplit(stacked)).toBe(false);
    expect(stacked.tabs.map((tab) => tab.id)).toEqual(ids);
    expect(stacked.activeId).toBe(state.activeId);
  });

  it("5 个标签平铺成 5 栏，顺序即标签顺序，没有看不见的标签", () => {
    const state = splitWith(5);

    expect(state.tabs).toHaveLength(5);
    expect(paneTabIds(state)).toEqual(state.tabs.map((tab) => tab.id));
    expect(new Set(paneTabIds(state)).size).toBe(5);
    expect(isSplit(state)).toBe(true);
    expect(activePaneIndex(state)).toBe(4);
  });

  it("分屏态新建标签追加为最右栏并激活，原栏标签留在原位", () => {
    const state = splitWith(2);
    const opened = tabsReducer(state, { type: "tabOpened" });

    expect(paneTabIds(opened)).toHaveLength(3);
    expect(paneTabIds(opened)[2]).toBe(opened.activeId);
    expect(activePaneIndex(opened)).toBe(2);
    expect(paneTabIds(opened).slice(0, 2)).toEqual(paneTabIds(state));
    expect(currentTarget(activeTab(opened).browser)).toEqual(target("Users"));
  });

  it("切换活动栏只换活动标签，栏的顺序与集合不变", () => {
    const state = splitWith(3);
    const first = paneTabIds(state)[0];

    const switched = tabsReducer(state, { type: "tabActivated", id: first });

    expect(switched.activeId).toBe(first);
    expect(activePaneIndex(switched)).toBe(0);
    expect(paneTabIds(switched)).toEqual(paneTabIds(state));
  });

  it("关闭非活动栏：标签消失、栏随之消失，活动栏不变", () => {
    const state = splitWith(3);
    const closedId = paneTabIds(state)[0];

    const closed = tabsReducer(state, { type: "tabClosed", id: closedId });

    expect(closed.tabs.some((tab) => tab.id === closedId)).toBe(false);
    expect(paneTabIds(closed)).toHaveLength(2);
    expect(closed.activeId).toBe(state.activeId);
    expect(isSplit(closed)).toBe(true);
  });

  it("关闭活动栏：邻居接管；只剩一个标签时自动退出分屏", () => {
    const state = splitWith(2);
    const survivor = paneTabIds(state)[1];

    const closed = tabsReducer(state, { type: "tabClosed", id: state.activeId });

    expect(paneTabIds(closed)).toEqual([survivor]);
    expect(isSplit(closed)).toBe(false);
    expect(closed.activeId).toBe(survivor);
    expect(closed.tabs.some((tab) => tab.id === state.activeId)).toBe(false);
  });

  it("关到只剩一个标签即回单栏；关闭最后一个标签重建初始标签并退出分屏", () => {
    let state = splitWith(3);
    state = tabsReducer(state, { type: "tabClosed", id: paneTabIds(state)[0] });
    expect(paneTabIds(state)).toHaveLength(2);

    const survivor = paneTabIds(state)[0];
    state = tabsReducer(state, { type: "tabClosed", id: state.activeId });
    expect(isSplit(state)).toBe(false);
    expect(state.activeId).toBe(survivor);
    expect(paneTabIds(state)).toEqual([survivor]);

    const restarted = tabsReducer(state, { type: "tabClosed", id: survivor });
    expect(restarted.tabs).toHaveLength(1);
    expect(restarted.splitMode).toBe(false);
    expect(currentTarget(activeTab(restarted).browser)).toEqual(target("Users"));
    expect(activeTab(restarted).browser.pages.size).toBe(0);
  });

  it("跨栏搬运目的地：两栏取对栏，三栏取下一栏，末栏循环回首栏，未分屏为 null", () => {
    expect(transferDestinationId(booted())).toBeNull();

    const pair = splitWith(2);
    expect(transferDestinationId(pair)).toBe(paneTabIds(pair)[1]);

    const switched = tabsReducer(pair, { type: "tabActivated", id: paneTabIds(pair)[1] });
    expect(transferDestinationId(switched)).toBe(paneTabIds(pair)[0]);

    const triple = splitWith(3);
    // 活动栏是最右一栏（下标 2）：目的地按顺序循环回第 1 栏。
    expect(activePaneIndex(triple)).toBe(2);
    expect(transferDestinationId(triple)).toBe(paneTabIds(triple)[0]);
  });

  it("分屏下的所有动作都维持「栏与标签一一对应」的不变量", () => {
    function expectInvariant(current: TabsState) {
      expect(current.tabs.some((tab) => tab.id === current.activeId)).toBe(true);
      if (current.splitMode) {
        expect(current.tabs.length).toBeGreaterThanOrEqual(2);
        expect(paneTabIds(current)).toEqual(current.tabs.map((tab) => tab.id));
      } else {
        expect(paneTabIds(current)).toEqual([current.activeId]);
      }
      return current;
    }

    let state = expectInvariant(splitWith(3));
    state = expectInvariant(tabsReducer(state, { type: "tabOpened" }));
    state = expectInvariant(tabsReducer(state, { type: "tabActivated", id: paneTabIds(state)[0] }));
    state = expectInvariant(
      tabsReducer(state, {
        type: "browser",
        action: { type: "navigate", target: target("Users", "docs") },
      }),
    );
    state = expectInvariant(tabsReducer(state, { type: "tabClosed", id: paneTabIds(state)[1] }));
    state = expectInvariant(tabsReducer(state, { type: "tabClosed", id: paneTabIds(state)[0] }));
    // 2 个标签再关一个：只剩一个标签，自动退出分屏。
    state = expectInvariant(tabsReducer(state, { type: "tabClosed", id: state.activeId }));
    expect(isSplit(state)).toBe(false);

    // 单标签重新进入分屏走克隆路径，退出分屏回到堆叠。
    state = expectInvariant(tabsReducer(state, { type: "splitEntered" }));
    expect(isSplit(state)).toBe(true);
    state = expectInvariant(tabsReducer(state, { type: "splitExited" }));
    expect(isSplit(state)).toBe(false);
  });
});

describe("根清单刷新（票 #143）", () => {
  it("刷新落到全部标签，且各标签的当前目录与历史原样保留", () => {
    let state = booted();
    state = tabsReducer(state, { type: "tabOpened" });
    const targetsBefore = state.tabs.map((tab) => currentTarget(tab.browser));

    const next = tabsReducer(state, {
      type: "rootsLoaded",
      roots: [
        { id: "drive-c", label: "C:", kind: "drive" },
        { id: "drive-d", label: "D:", kind: "drive" },
      ],
      quickAccess: [],
    });

    expect(next.tabs.map((tab) => tab.browser.roots.map((root) => root.id))).toEqual([
      ["drive-c", "drive-d"],
      ["drive-c", "drive-d"],
    ]);
    expect(next.tabs.map((tab) => currentTarget(tab.browser))).toEqual(targetsBefore);
    expect(next.tabs.map((tab) => tab.browser.history)).toEqual(
      state.tabs.map((tab) => tab.browser.history),
    );
  });
});
