import { describe, expect, it } from "vitest";

import type { BrowserHome, DirListingPage, DirTarget } from "../../ipc/contract";
import {
  browserReducer,
  canGoForward,
  currentTarget,
  initialBrowserState,
  isIndexSelected,
  MAX_CACHED_PAGES,
  PAGE_SIZE,
  selectedCount,
  selectionRange,
  type BrowserState,
} from "./browserState";

const HOME: BrowserHome = {
  roots: [{ id: "drive-c", label: "C:" }],
  initialTarget: { rootId: "drive-c", segments: ["Users"] },
  quickAccess: [
    {
      id: "quick-home",
      labelKey: "browser.sidebar.home",
      target: { rootId: "drive-c", segments: ["Users"] },
    },
  ],
};

const PAGE: DirListingPage = {
  entries: [
    {
      id: "dir-docs",
      name: "docs",
      kind: "directory",
      sizeBytes: null,
      modifiedAtMs: null,
      isPlaceholder: false,
    },
    {
      id: "file-a",
      name: "a.txt",
      kind: "file",
      sizeBytes: 10,
      modifiedAtMs: null,
      isPlaceholder: false,
    },
  ],
  total: 2,
  nextOffset: null,
};

function target(...segments: string[]): DirTarget {
  return { rootId: "drive-c", segments };
}

function loaded(): BrowserState {
  return browserReducer(browserReducer(initialBrowserState, { type: "homeLoaded", home: HOME }), {
    type: "pageLoaded",
    generation: 1,
    offset: 0,
    page: PAGE,
  });
}

describe("浏览状态机", () => {
  it("启动信息落地后打开默认目录并进入加载态", () => {
    const state = browserReducer(initialBrowserState, {
      type: "homeLoaded",
      home: HOME,
    });

    expect(state.boot).toBe("ready");
    expect(currentTarget(state)).toEqual(target("Users"));
    expect(state.phase).toBe("loading");
    expect(state.generation).toBe(1);
  });

  it("丢弃上一代导航的过期分页结果", () => {
    const state = loaded();

    const stale = browserReducer(state, {
      type: "pageLoaded",
      generation: 0,
      offset: 0,
      page: PAGE,
    });

    expect(stale).toBe(state);
  });

  it("导航会截断前进历史", () => {
    let state = loaded();
    state = browserReducer(state, { type: "navigate", target: target("Users", "docs") });
    state = browserReducer(state, {
      type: "navigate",
      target: target("Users", "docs", "deep"),
    });
    state = browserReducer(state, { type: "goBack" });
    state = browserReducer(state, { type: "navigate", target: target("Other") });

    expect(state.history.map((item) => item.segments.join("/"))).toEqual([
      "Users",
      "Users/docs",
      "Other",
    ]);
    expect(canGoForward(state)).toBe(false);
  });

  it("根目录再上一级是空操作", () => {
    const atRoot = browserReducer(initialBrowserState, {
      type: "homeLoaded",
      home: { ...HOME, initialTarget: target() },
    });

    expect(browserReducer(atRoot, { type: "goUp" })).toBe(atRoot);
  });

  it("同目录重复导航不新增历史", () => {
    const state = loaded();
    expect(browserReducer(state, { type: "navigate", target: target("Users") })).toBe(state);
  });

  it("总数缩小时把选区夹回有效范围", () => {
    let state = loaded();
    state = browserReducer(state, { type: "setCursor", index: 1, extend: false });

    const shrunk = browserReducer(state, {
      type: "pageLoaded",
      generation: state.generation,
      offset: 0,
      page: { entries: [], total: 0, nextOffset: null },
    });

    expect(shrunk.cursor).toBeNull();
    expect(shrunk.anchor).toBeNull();
  });

  it("排序键切换默认升序，同键再点切换方向", () => {
    const bySize = browserReducer(loaded(), { type: "setSort", key: "size" });
    expect(bySize.sort).toEqual({ key: "size", direction: "asc" });

    const bySizeDesc = browserReducer(bySize, { type: "setSort", key: "size" });
    expect(bySizeDesc.sort).toEqual({ key: "size", direction: "desc" });

    const byName = browserReducer(bySizeDesc, { type: "setSort", key: "name" });
    expect(byName.sort).toEqual({ key: "name", direction: "asc" });
  });

  it("连续选区覆盖锚点到焦点", () => {
    let state = loaded();
    state = browserReducer(state, { type: "setCursor", index: 0, extend: false });
    state = browserReducer(state, { type: "setCursor", index: 1, extend: true });

    expect(selectionRange(state)).toEqual({ start: 0, end: 1 });
    expect(selectedCount(state)).toBe(2);
    expect(isIndexSelected(state, 1)).toBe(true);
    expect(isIndexSelected(state, 2)).toBe(false);
  });

  it("全选与清空", () => {
    const all = browserReducer(loaded(), { type: "selectAll" });
    expect(selectedCount(all)).toBe(2);

    const cleared = browserReducer(all, { type: "clearSelection" });
    expect(selectedCount(cleared)).toBe(0);
  });

  it("前端只保留最近若干页，不把整目录搬进内存", () => {
    let state = browserReducer(initialBrowserState, {
      type: "homeLoaded",
      home: HOME,
    });

    for (let page = 0; page < MAX_CACHED_PAGES + 3; page += 1) {
      state = browserReducer(state, {
        type: "pageLoaded",
        generation: state.generation,
        offset: page * PAGE_SIZE,
        page: { entries: [], total: 100_000, nextOffset: null },
      });
    }

    expect(state.total).toBe(100_000);
    expect(state.pages.size).toBe(MAX_CACHED_PAGES);
    expect(state.pages.has(0)).toBe(false);
    expect(state.pages.has(MAX_CACHED_PAGES + 2)).toBe(true);
  });
});
