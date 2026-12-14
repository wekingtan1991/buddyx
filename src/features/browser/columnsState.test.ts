import { describe, expect, it } from "vitest";

import type { DirListingPage, EntrySummary } from "../../ipc/contract";
import {
  browserReducer,
  currentTarget,
  initialBrowserState,
  isIndexSelected,
  selectionIntent,
  type BrowserState,
} from "./browserState";

const USERS = { rootId: "drive-c", segments: ["Users"] };
const DOCS = { rootId: "drive-c", segments: ["Users", "docs"] };
const SUB = { rootId: "drive-c", segments: ["Users", "docs", "sub"] };

function entry(id: string, name: string, kind: EntrySummary["kind"]): EntrySummary {
  return {
    id,
    name,
    kind,
    sizeBytes: kind === "file" ? 1 : null,
    modifiedAtMs: 1_796_000_000_000,
    label: null,
    isPlaceholder: false,
    isSymlink: false,
  };
}

const USERS_ENTRIES = [entry("dir-docs", "docs", "directory"), entry("file-a", "a.txt", "file")];
const DOCS_ENTRIES = [
  entry("dir-sub", "sub", "directory"),
  entry("file-inside", "inside.txt", "file"),
];
const SUB_ENTRIES = [entry("file-deep", "deep.txt", "file")];

function page(entries: EntrySummary[], revision: string): DirListingPage {
  return { entries, total: entries.length, nextOffset: null, revision };
}

function bootState(): BrowserState {
  return browserReducer(initialBrowserState, {
    type: "homeLoaded",
    home: {
      roots: [{ id: "drive-c", label: "C:", kind: "drive" }],
      initialTarget: USERS,
      quickAccess: [],
    },
  });
}

function loadUsers(
  state: BrowserState,
  entries = USERS_ENTRIES,
  revision = "users-1",
): BrowserState {
  return browserReducer(state, {
    type: "pageLoaded",
    generation: state.generation,
    offset: 0,
    page: page(entries, revision),
  });
}

function loadedState(): BrowserState {
  return loadUsers(bootState());
}

/** 展开 docs，再把 docs 页装进新的活动列。 */
function expandDocs(state: BrowserState): BrowserState {
  const expanded = browserReducer(state, {
    type: "columnOpenFolder",
    index: 0,
    row: 0,
    entryId: "dir-docs",
    entryName: "docs",
  });
  return browserReducer(expanded, {
    type: "pageLoaded",
    generation: expanded.generation,
    offset: 0,
    page: page(DOCS_ENTRIES, "docs-1"),
    targetKey: "drive-c\u0000Users\u0000docs",
  });
}

/** 在 docs 列展开 sub，并装页。 */
function expandSub(state: BrowserState): BrowserState {
  const expanded = browserReducer(state, {
    type: "columnOpenFolder",
    index: 1,
    row: 0,
    entryId: "dir-sub",
    entryName: "sub",
  });
  return browserReducer(expanded, {
    type: "pageLoaded",
    generation: expanded.generation,
    offset: 0,
    page: page(SUB_ENTRIES, "sub-1"),
    targetKey: "drive-c\u0000Users\u0000docs\u0000sub",
  });
}

describe("列链状态机（票 #126）", () => {
  it("展开文件夹：压历史、父列固化展开源、子列 loading", () => {
    const state = expandDocs(loadedState());
    expect(state.columns.before).toHaveLength(1);
    expect(state.columns.before[0].target).toEqual(USERS);
    expect(state.columns.before[0].childAnchor).toEqual({
      index: 0,
      entryId: "dir-docs",
      entryName: "docs",
    });
    expect(state.columns.before[0].cursor).toBe(0);
    expect(currentTarget(state)).toEqual(DOCS);
    expect(state.history).toEqual([USERS, DOCS]);
    expect(state.historyIndex).toBe(1);
    expect(state.generation).toBeGreaterThan(state.columns.before[0].generation);
    expect(state.filter.applied).toBe("");
  });

  it("切列：恢复快照的选区与目标，不新增历史项", () => {
    const expanded = expandDocs(loadedState());
    const back = browserReducer(expanded, { type: "columnMoveFocus", delta: -1 });
    expect(currentTarget(back)).toEqual(USERS);
    expect(back.columns.before).toHaveLength(0);
    expect(back.columns.after).toHaveLength(1);
    expect(back.columns.after[0].target).toEqual(DOCS);
    expect(back.cursor).toBe(0);
    expect(isIndexSelected(back, 0)).toBe(true);
    // 焦点移动不新增历史项：在既有历史里定位左邻列目标。
    expect(back.history).toEqual([USERS, DOCS]);
    expect(back.historyIndex).toBe(0);
    expect(back.history[back.historyIndex]).toEqual(USERS);

    const forward = browserReducer(back, { type: "columnMoveFocus", delta: 1 });
    expect(currentTarget(forward)).toEqual(DOCS);
    expect(forward.columns.before).toHaveLength(1);
    expect(forward.columns.after).toHaveLength(0);
  });

  it("点祖先列：截断右侧并重新展开，不保留旧后代", () => {
    const deep = expandSub(expandDocs(loadedState()));
    expect(deep.columns.before.map((column) => column.target)).toEqual([USERS, DOCS]);

    const reopened = browserReducer(deep, {
      type: "columnOpenFolder",
      index: 0,
      row: 0,
      entryId: "dir-docs",
      entryName: "docs",
    });
    expect(reopened.columns.before).toHaveLength(1);
    expect(reopened.columns.after).toHaveLength(0);
    expect(currentTarget(reopened)).toEqual(DOCS);
    // 祖先列在历史里的既有位置被复用；DOCS 的下一项正好是原路径上的 docs，
    // 因此只前进一步，不压重复项。
    expect(reopened.history).toEqual([USERS, DOCS, SUB]);
    expect(reopened.historyIndex).toBe(1);
  });

  it("切列保留原活动列的多选；只有展开才固化为展开源单选", () => {
    const deep = expandDocs(loadedState());
    const first = browserReducer(deep, { type: "togglePicked", index: 0 });
    const both = browserReducer(first, { type: "togglePicked", index: 1 });
    expect(isIndexSelected(both, 0)).toBe(true);
    expect(isIndexSelected(both, 1)).toBe(true);

    const left = browserReducer(both, { type: "columnMoveFocus", delta: -1 });
    const back = browserReducer(left, { type: "columnMoveFocus", delta: 1 });
    expect(isIndexSelected(back, 0)).toBe(true);
    expect(isIndexSelected(back, 1)).toBe(true);
  });

  it("点当前展开源：聚焦下一列，不重建", () => {
    const expanded = expandDocs(loadedState());
    const again = browserReducer(expanded, {
      type: "columnOpenFolder",
      index: 0,
      row: 0,
      entryId: "dir-docs",
      entryName: "docs",
    });
    // 已经在 docs 列；再点父列的同一展开源 → 焦点回到 docs（无变化）。
    expect(currentTarget(again)).toEqual(DOCS);
    expect(again.columns.before).toHaveLength(1);
    expect(again.columns.before[0].childAnchor?.entryId).toBe("dir-docs");
  });

  it("Backspace 退列：关掉活动列及右侧，焦点回左邻；最左列回落 goUp", () => {
    const back = browserReducer(expandDocs(loadedState()), { type: "columnBack" });
    expect(currentTarget(back)).toEqual(USERS);
    expect(back.columns.before).toHaveLength(0);
    expect(back.columns.after).toHaveLength(0);
    expect(back.cursor).toBe(0);

    const up = browserReducer(back, { type: "columnBack" });
    expect(currentTarget(up)).toEqual({ rootId: "drive-c", segments: [] });
    expect(up.columns.before).toHaveLength(0);
    expect(up.columns.after).toHaveLength(0);
  });

  it("排序保留祖先、丢掉后代（活动列整表重置）", () => {
    const deep = expandSub(expandDocs(loadedState()));
    // 切到 docs（中间列），改排序。
    const middle = browserReducer(deep, { type: "columnMoveFocus", delta: -1 });
    const sorted = browserReducer(middle, { type: "setSort", key: "size" });
    expect(currentTarget(sorted)).toEqual(DOCS);
    expect(sorted.columns.before.map((column) => column.target)).toEqual([USERS]);
    expect(sorted.columns.after).toHaveLength(0);
    expect(sorted.sort.key).toBe("size");
  });

  it("过滤只重置活动列，祖先列保留", () => {
    const deep = expandSub(expandDocs(loadedState()));
    const middle = browserReducer(deep, { type: "columnMoveFocus", delta: -1 });
    const drafted = browserReducer(middle, {
      type: "filter",
      action: { type: "draft", text: "in" },
    });
    const filtered = browserReducer(drafted, { type: "filter", action: { type: "commit" } });
    expect(filtered.filter.applied).toBe("in");
    expect(filtered.columns.before.map((column) => column.target)).toEqual([USERS]);
    expect(filtered.columns.after).toHaveLength(0);
  });

  it("展开源失效：刷新后锚点行不再是同一条目 → 截断右侧", () => {
    const expanded = expandDocs(loadedState());
    // 焦点回父列，模拟同目录刷新（换代），新页第 0 行换成了别的目录。
    const parent = browserReducer(expanded, { type: "columnMoveFocus", delta: -1 });
    const refreshed = browserReducer(parent, { type: "refresh" });
    const changed = browserReducer(refreshed, {
      type: "pageLoaded",
      generation: refreshed.generation,
      offset: 0,
      page: page([entry("dir-other", "other", "directory")], "users-2"),
      targetKey: "drive-c\u0000Users",
    });
    expect(changed.columns.after).toHaveLength(0);
    expect(changed.columns.activeAnchor).toBeNull();
  });

  it("重新展开同一目录会分配新 generation，旧响应不会串列", () => {
    const first = expandDocs(loadedState());
    const firstGeneration = first.generation;
    // 先真正关掉 docs 列（不是聚焦既有子列），再重新展开同一目录。
    const closed = browserReducer(first, { type: "columnBack" });
    const second = expandDocs(closed);
    expect(second.generation).not.toBe(firstGeneration);
  });

  it("显式导航清空整条列链", () => {
    const deep = expandSub(expandDocs(loadedState()));
    const navigated = browserReducer(deep, {
      type: "navigate",
      target: { rootId: "drive-c", segments: ["Users"] },
    });
    expect(navigated.columns.before).toHaveLength(0);
    expect(navigated.columns.after).toHaveLength(0);
    expect(navigated.columns.activeAnchor).toBeNull();
  });

  it("选区意图跟随活动列：切到祖先列后按该列行号与缓存提交", () => {
    const expanded = expandDocs(loadedState());
    const parent = browserReducer(expanded, { type: "columnMoveFocus", delta: -1 });
    const selected = browserReducer(parent, { type: "setCursor", index: 0, extend: false });
    expect(selectionIntent(selected)).toEqual({
      entries: [{ id: "dir-docs", name: "docs" }],
      range: null,
    });
    expect(selected.revision).toBe("users-1");
  });

  it("列页响应按 targetKey 路由到快照，不写进活动列", () => {
    const expanded = expandDocs(loadedState());
    const parent = browserReducer(expanded, { type: "columnMoveFocus", delta: -1 });
    // parent 活动列是 Users；docs 在 after。给 docs 送一页。
    const loaded = browserReducer(parent, {
      type: "columnPageLoaded",
      targetKey: "drive-c\u0000Users\u0000docs",
      generation: parent.columns.after[0].generation,
      offset: 0,
      page: page(DOCS_ENTRIES, "docs-1"),
    });
    expect(currentTarget(loaded)).toEqual(USERS);
    expect(loaded.columns.after[0].pages.get(0)?.entries.map((item) => item.name)).toEqual([
      "sub",
      "inside.txt",
    ]);
    expect(loaded.pages.get(0)?.entries.map((item) => item.name)).toEqual(["docs", "a.txt"]);
  });
});
