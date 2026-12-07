import { describe, expect, it } from "vitest";

import type { BrowserHome, DirListingPage, DirTarget } from "../../ipc/contract";
import { currentTarget } from "./browserState";
import {
  activePaneIndex,
  activeTab,
  createTabsState,
  isSplit,
  tabTitle,
  tabsReducer,
  transferDestinationId,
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

describe("分屏布局状态机", () => {
  function splitWith(count: number) {
    let state = booted();
    state = tabsReducer(state, { type: "panePinned" });
    for (let added = 1; added < count - 1; added += 1) {
      state = tabsReducer(state, { type: "paneAdded" });
    }
    return state;
  }

  it("钉住活动标签进入分屏：两栏同起点，克隆栏的历史、选区、分页窗口全新", () => {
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

    const pinned = tabsReducer(state, { type: "panePinned" });

    expect(pinned.panes).toHaveLength(2);
    expect(pinned.panes[0]).toBe(state.activeId);
    expect(isSplit(pinned)).toBe(true);
    expect(pinned.activeId).toBe(state.activeId);
    const clone = pinned.tabs.find((tab) => tab.id === pinned.panes[1]);
    expect(clone?.browser.history).toHaveLength(1);
    expect(currentTarget(clone?.browser ?? pinned.tabs[0].browser)).toEqual(
      target("Users", "docs"),
    );
    expect(clone?.browser.cursor).toBeNull();
    expect(clone?.browser.pages.size).toBe(0);
  });

  it("已分屏时 panePinned 不重复钉栏，退出分屏走 splitExited", () => {
    const state = splitWith(2);
    const guarded = tabsReducer(state, { type: "panePinned" });
    expect(guarded.panes).toHaveLength(2);

    const exited = tabsReducer(state, { type: "splitExited" });
    expect(exited.panes).toHaveLength(0);
    expect(exited.activeId).toBe(state.activeId);
  });

  it("两栏加到三栏、逐栏隐藏回两栏 / 一栏：状态机全程可逆", () => {
    let state = splitWith(2);
    expect(isSplit(state)).toBe(true);

    state = tabsReducer(state, { type: "paneAdded" });
    expect(state.panes).toHaveLength(3);
    expect(activePaneIndex(state)).toBe(2);

    // 活动栏（第三栏）换目录：另外两栏的浏览状态不受影响。
    state = tabsReducer(state, {
      type: "browser",
      action: { type: "navigate", target: target("Users", "docs") },
    });
    expect(currentTarget(activeTab(state).browser)).toEqual(target("Users", "docs"));
    const firstPaneTab = state.tabs.find((tab) => tab.id === state.panes[0]);
    expect(currentTarget(firstPaneTab?.browser ?? state.tabs[0].browser)).toEqual(target("Users"));

    // 隐藏活动栏：最后一栏接管，仍是三栏减一。
    state = tabsReducer(state, { type: "paneHidden", id: state.activeId });
    expect(state.panes).toHaveLength(2);
    expect(state.activeId).toBe(state.panes[1]);

    // 再隐藏一栏：只剩一栏，退出分屏并保持活动。
    const survivor = state.panes[0];
    const activeBefore = state.activeId;
    state = tabsReducer(state, { type: "paneHidden", id: activeBefore });
    expect(state.panes).toHaveLength(0);
    expect(isSplit(state)).toBe(false);
    expect(state.activeId).toBe(survivor);
  });

  it("paneAdded 追加一栏并把它设为活动栏，N 栏按顺序排列", () => {
    let state = splitWith(2);
    const firstActive = state.activeId;
    state = tabsReducer(state, { type: "paneAdded" });
    expect(state.panes).toHaveLength(3);
    expect(state.panes[2]).toBe(state.activeId);
    expect(state.activeId).not.toBe(firstActive);
    expect(currentTarget(activeTab(state).browser)).toEqual(target("Users"));

    state = tabsReducer(state, { type: "paneAdded" });
    expect(state.panes).toHaveLength(4);
    expect(activePaneIndex(state)).toBe(3);
  });

  it("隐藏非活动栏：该栏标签回到标签条，其余栏不变", () => {
    const state = splitWith(3);
    const hiddenId = state.panes[1];
    const hidden = tabsReducer(state, { type: "paneHidden", id: hiddenId });

    expect(hidden.panes).toHaveLength(2);
    expect(hidden.panes).not.toContain(hiddenId);
    expect(hidden.tabs.some((tab) => tab.id === hiddenId)).toBe(true);
    expect(hidden.activeId).toBe(state.activeId);
  });

  it("隐藏活动栏：最后一栏接管；只剩一栏即退出分屏且该栏保持活动", () => {
    let state = splitWith(3);
    const firstPane = state.panes[0];
    state = tabsReducer(state, { type: "paneHidden", id: state.activeId });
    expect(state.activeId).toBe(state.panes[state.panes.length - 1]);

    // 从 3 栏隐藏到 2 栏，再隐藏一栏 → 只剩 1 栏，退出分屏。
    const twoLeft = state;
    const exited = tabsReducer(twoLeft, {
      type: "paneHidden",
      id: twoLeft.activeId,
    });
    expect(exited.panes).toHaveLength(0);
    expect(exited.activeId).toBe(twoLeft.panes.find((id) => id !== twoLeft.activeId));
    expect(exited.tabs.some((tab) => tab.id === firstPane)).toBe(true);

    // 两栏时直接隐藏活动栏同样退出分屏。
    const pair = splitWith(2);
    const pairOther = pair.panes[1];
    const pairExited = tabsReducer(pair, { type: "paneHidden", id: pair.activeId });
    expect(pairExited.panes).toHaveLength(0);
    expect(pairExited.activeId).toBe(pairOther);
  });

  it("激活栏内标签只切换活动栏，激活标签条标签则顶进活动栏", () => {
    const state = splitWith(2);
    const otherPane = state.panes[1];
    const paneSwitch = tabsReducer(state, { type: "tabActivated", id: otherPane });
    expect(paneSwitch.activeId).toBe(otherPane);
    expect(activePaneIndex(paneSwitch)).toBe(1);

    // 新建一个标签（分屏下顶进活动栏）再激活标签条上的旧标签：同样顶进活动栏。
    const opened = tabsReducer(paneSwitch, { type: "tabOpened" });
    expect(opened.activeId).toBe(opened.panes[activePaneIndex(paneSwitch)]);
    expect(opened.panes).toHaveLength(2);
    expect(opened.tabs.some((tab) => tab.id === paneSwitch.activeId)).toBe(true);

    const stripTab = opened.tabs.find((tab) => !opened.panes.includes(tab.id));
    expect(stripTab).toBeDefined();
    const swapped = tabsReducer(opened, {
      type: "tabActivated",
      id: stripTab?.id ?? "",
    });
    expect(swapped.activeId).toBe(stripTab?.id);
    expect(swapped.panes).toContain(stripTab?.id);
    expect(swapped.tabs.some((tab) => tab.id === opened.activeId)).toBe(true);
  });

  it("关闭栏标签：该栏消失；关闭到只剩一栏时退出分屏", () => {
    const state = splitWith(2);
    const survivor = state.panes[1];
    const closed = tabsReducer(state, { type: "tabClosed", id: state.activeId });
    expect(closed.panes).toHaveLength(0);
    expect(closed.activeId).toBe(survivor);
    expect(closed.tabs.some((tab) => tab.id === state.activeId)).toBe(false);
  });

  it("关闭标签条标签不影响分屏", () => {
    let state = splitWith(2);
    state = tabsReducer(state, { type: "tabOpened" });
    const stripTab = state.tabs.find((tab) => !state.panes.includes(tab.id));
    expect(stripTab).toBeDefined();
    const closed = tabsReducer(state, {
      type: "tabClosed",
      id: stripTab?.id ?? "",
    });
    expect(closed.panes).toHaveLength(2);
    expect(closed.panes).toEqual(state.panes);
  });

  it("跨栏搬运目的地：两栏取对栏，三栏取下一栏，未分屏为 null", () => {
    expect(transferDestinationId(booted())).toBeNull();

    const pair = splitWith(2);
    expect(transferDestinationId(pair)).toBe(pair.panes[1]);

    const switched = tabsReducer(pair, { type: "tabActivated", id: pair.panes[1] });
    expect(transferDestinationId(switched)).toBe(pair.panes[0]);

    const triple = splitWith(3);
    expect(transferDestinationId(triple)).toBe(triple.panes[(activePaneIndex(triple) + 1) % 3]);
  });

  it("分屏下的所有动作都维持「活动标签必在某一栏」的不变量", () => {
    function expectInvariant(current: ReturnType<typeof createTabsState>) {
      if (isSplit(current)) {
        expect(current.panes).toContain(current.activeId);
      }
      return current;
    }

    let state = splitWith(3);
    state = expectInvariant(tabsReducer(state, { type: "paneAdded" }));
    state = expectInvariant(tabsReducer(state, { type: "tabOpened" }));
    state = expectInvariant(
      tabsReducer(state, {
        type: "browser",
        action: { type: "navigate", target: target("Users", "docs") },
      }),
    );
    state = expectInvariant(tabsReducer(state, { type: "paneHidden", id: state.panes[0] }));
    state = expectInvariant(tabsReducer(state, { type: "paneHidden", id: state.activeId }));
    state = expectInvariant(tabsReducer(state, { type: "paneHidden", id: state.activeId }));
    // 只剩一栏的隐藏已退出分屏；重新钉栏后再关掉非活动栏，同样回到单栏。
    expect(state.panes).toHaveLength(0);

    state = expectInvariant(tabsReducer(state, { type: "panePinned" }));
    const activeBefore = state.activeId;
    const otherPane = state.panes.find((id) => id !== activeBefore);
    state = expectInvariant(tabsReducer(state, { type: "tabClosed", id: otherPane ?? "" }));
    expect(state.panes).toHaveLength(0);
    expect(state.activeId).toBe(activeBefore);
  });
});
