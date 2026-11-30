import { describe, expect, it } from "vitest";

import type { BrowserHome, DirListingPage, DirTarget } from "../../ipc/contract";
import { currentTarget } from "./browserState";
import { activeTab, createTabsState, tabTitle, tabsReducer } from "./tabState";

const HOME: BrowserHome = {
  roots: [{ id: "drive-c", label: "C:" }],
  initialTarget: { rootId: "drive-c", segments: ["Users"] },
  quickAccess: [],
};

const USERS_PAGE: DirListingPage = {
  entries: [],
  total: 2,
  nextOffset: null,
};

const DOCS_PAGE: DirListingPage = {
  entries: [],
  total: 1,
  nextOffset: null,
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
  it("新标签从当前目录起步，但历史、选区、分页窗口与滚动位置都是全新的", () => {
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

    const opened = tabsReducer(state, { type: "tabOpened", scrollTop: 120 });
    const original = opened.tabs[0];
    const fresh = activeTab(opened);

    expect(opened.tabs).toHaveLength(2);
    expect(fresh.id).not.toBe(original.id);
    expect(currentTarget(fresh.browser)).toEqual(target("Users", "docs"));
    expect(fresh.browser.history).toHaveLength(1);
    expect(fresh.browser.cursor).toBeNull();
    expect(fresh.browser.pages.size).toBe(0);
    expect(fresh.scrollTop).toBe(0);
    expect(original.scrollTop).toBe(120);
    expect(original.browser.cursor).toBe(0);
  });

  it("切换标签会保存离开时的滚动位置并还原回来的目录、历史与选区", () => {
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
    state = tabsReducer(state, { type: "tabOpened", scrollTop: 0 });
    const firstId = state.tabs[0].id;
    const secondId = state.activeId;

    state = tabsReducer(state, {
      type: "browser",
      action: { type: "pageLoaded", generation: 1, offset: 0, page: DOCS_PAGE },
    });

    const back = tabsReducer(state, { type: "tabActivated", id: firstId, scrollTop: 64 });
    expect(back.activeId).toBe(firstId);
    expect(currentTarget(activeTab(back).browser)).toEqual(target("Users", "docs"));
    expect(activeTab(back).browser.cursor).toBe(0);
    expect(back.tabs.find((tab) => tab.id === secondId)?.scrollTop).toBe(64);

    const forward = tabsReducer(back, { type: "tabActivated", id: secondId, scrollTop: 0 });
    expect(currentTarget(activeTab(forward).browser)).toEqual(target("Users", "docs"));
    expect(activeTab(forward).browser.cursor).toBeNull();
    expect(activeTab(forward).scrollTop).toBe(64);
  });

  it("关闭标签后邻居接管，关闭最后一个标签会重建初始标签", () => {
    let state = booted();
    state = tabsReducer(state, { type: "tabOpened", scrollTop: 0 });
    const firstId = state.tabs[0].id;
    state = tabsReducer(state, {
      type: "browser",
      action: { type: "navigate", target: target("Users", "docs") },
    });

    const closed = tabsReducer(state, { type: "tabClosed", id: state.activeId, scrollTop: 0 });
    expect(closed.tabs).toHaveLength(1);
    expect(closed.activeId).toBe(firstId);
    expect(currentTarget(activeTab(closed).browser)).toEqual(target("Users"));

    const restarted = tabsReducer(closed, { type: "tabClosed", id: firstId, scrollTop: 0 });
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
