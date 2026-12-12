import { describe, expect, it } from "vitest";

import type { BrowserHome, DirListingPage, DirTarget } from "../../ipc/contract";
import {
  browserReducer,
  canGoForward,
  currentTarget,
  entryAt,
  initialBrowserState,
  isIndexSelected,
  MAX_CACHED_PAGES,
  PAGE_SIZE,
  requestEntryCount,
  selectedCount,
  selectionIntent,
  selectionRange,
  singleSelectedIndex,
  type BrowserState,
} from "./browserState";

const HOME: BrowserHome = {
  roots: [{ id: "drive-c", label: "C:", kind: "drive" }],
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
      label: null,
      isPlaceholder: false,
      isSymlink: false,
    },
    {
      id: "file-a",
      name: "a.txt",
      kind: "file",
      sizeBytes: 10,
      modifiedAtMs: null,
      label: null,
      isPlaceholder: false,
      isSymlink: false,
    },
  ],
  total: 2,
  nextOffset: null,
  revision: "1111111111111111",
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

  it("同一 generation 内不同源的页被丢弃，已缓存页与 total 不变（票 #70）", () => {
    const state = loaded();
    const drifted: DirListingPage = {
      entries: [],
      total: 999,
      nextOffset: null,
      revision: "4444444444444444",
    };

    const next = browserReducer(state, {
      type: "pageLoaded",
      generation: state.generation,
      offset: PAGE_SIZE,
      page: drifted,
    });

    expect(next).toBe(state);
    expect(next.total).toBe(2);
    expect(next.pages.size).toBe(1);
    expect(next.revision).toBe(PAGE.revision);
  });

  it("首个到达的页决定本 generation 的指纹，同源后续页照常采纳", () => {
    const state = loaded();
    expect(state.revision).toBe(PAGE.revision);

    const second = browserReducer(state, {
      type: "pageLoaded",
      generation: state.generation,
      offset: PAGE_SIZE,
      page: {
        entries: [],
        total: 400,
        nextOffset: null,
        revision: PAGE.revision,
      },
    });

    expect(second.revision).toBe(PAGE.revision);
    expect(second.total).toBe(400);
    expect(second.pages.size).toBe(2);
  });

  it("换目录/改排序仍然整体重置，不沿用上一处列表", () => {
    const reset = browserReducer(loaded(), { type: "setSort", key: "size" });

    expect(reset.total).toBe(0);
    expect(reset.pages.size).toBe(0);
    expect(reset.revision).toBeNull();
    expect(reset.phase).toBe("loading");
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
      page: { entries: [], total: 0, nextOffset: null, revision: PAGE.revision },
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
        page: { entries: [], total: 100_000, nextOffset: null, revision: PAGE.revision },
      });
    }

    expect(state.total).toBe(100_000);
    expect(state.pages.size).toBe(MAX_CACHED_PAGES);
    expect(state.pages.has(0)).toBe(false);
    expect(state.pages.has(MAX_CACHED_PAGES + 2)).toBe(true);
  });

  it("选区提交意图：页全在缓存里才逐条给条目（票 #33）", () => {
    // 两行都在第 0 页：走显式条目，行为与旧版完全一致。
    const cached = browserReducer(loaded(), { type: "selectAll" });
    expect(selectionIntent(cached)).toEqual({
      entries: [
        { id: "dir-docs", name: "docs" },
        { id: "file-a", name: "a.txt" },
      ],
      range: null,
    });

    // 500 行的目录只加载了第 0 页：跨页选区给不出条目，只能给视图行号。
    const partial = browserReducer(
      browserReducer(initialBrowserState, { type: "homeLoaded", home: HOME }),
      {
        type: "pageLoaded",
        generation: 1,
        offset: 0,
        page: {
          entries: PAGE.entries,
          total: 500,
          nextOffset: PAGE_SIZE,
          revision: PAGE.revision,
        },
      },
    );
    let spanning = browserReducer(partial, { type: "setCursor", index: 0, extend: false });
    spanning = browserReducer(spanning, { type: "setCursor", index: 250, extend: true });

    const intent = selectionIntent(spanning);
    expect(intent?.entries).toEqual([]);
    expect(intent?.range).toEqual({
      start: 0,
      end: 250,
      expectedTotal: 500,
      expectedRevision: PAGE.revision,
      sort: { key: "name", direction: "asc" },
      filter: null,
      showHidden: false,
    });

    // 没有选区时不产生意图：调用方据此直接返回，不发空请求。
    expect(selectionIntent(browserReducer(cached, { type: "clearSelection" }))).toBeNull();
  });
});

describe("同目录刷新（票 #74）", () => {
  function selectedState(): BrowserState {
    return browserReducer(loaded(), { type: "setCursor", index: 1, extend: false });
  }

  it("保留页、总数、选区与指纹，只换代；旧页继续可显示", () => {
    const state = selectedState();
    const refreshed = browserReducer(state, { type: "refresh" });

    expect(refreshed.generation).toBe(state.generation + 1);
    expect(refreshed.total).toBe(state.total);
    expect(refreshed.phase).toBe("ready");
    expect(refreshed.cursor).toBe(1);
    expect(refreshed.revision).toBe(PAGE.revision);
    expect(refreshed.revisionGeneration).toBe(state.generation);
    expect(refreshed.pages.size).toBe(1);
    expect(refreshed.pages.get(0)?.generation).toBe(state.generation);
    expect(entryAt(refreshed.pages, 0)).toEqual(PAGE.entries[0]);
  });

  it("本代第一页与原指纹相同则保留选区，不同则清空", () => {
    const state = selectedState();
    const refreshed = browserReducer(state, { type: "refresh" });

    const unchanged = browserReducer(refreshed, {
      type: "pageLoaded",
      generation: refreshed.generation,
      offset: 0,
      page: PAGE,
    });
    expect(unchanged.cursor).toBe(1);
    expect(unchanged.revisionGeneration).toBe(refreshed.generation);
    expect(unchanged.pages.get(0)?.generation).toBe(refreshed.generation);

    const changed = browserReducer(refreshed, {
      type: "pageLoaded",
      generation: refreshed.generation,
      offset: 0,
      page: { ...PAGE, revision: "2222222222222222" },
    });
    expect(changed.cursor).toBeNull();
    expect(changed.anchor).toBeNull();
    expect(changed.revision).toBe("2222222222222222");
    expect(changed.total).toBe(PAGE.total);
  });

  it("刷新后本代不同源的页仍被丢弃，旧代页不参与比对", () => {
    const state = selectedState();
    const refreshed = browserReducer(state, { type: "refresh" });
    const adopted = browserReducer(refreshed, {
      type: "pageLoaded",
      generation: refreshed.generation,
      offset: 0,
      page: { ...PAGE, revision: "2222222222222222" },
    });

    const drifted = browserReducer(adopted, {
      type: "pageLoaded",
      generation: adopted.generation,
      offset: PAGE_SIZE,
      page: { ...PAGE, total: 999, revision: "3333333333333333" },
    });
    expect(drifted).toBe(adopted);
    expect(drifted.total).toBe(PAGE.total);
  });

  it("刷新失败保留旧页与错误态，retry 可继续", () => {
    const state = selectedState();
    const refreshed = browserReducer(state, { type: "refresh" });
    const failed = browserReducer(refreshed, {
      type: "pageFailed",
      generation: refreshed.generation,
      pageIndex: 1,
      error: {
        code: "IO_ERROR",
        messageKey: "ipc.error.ioError",
        params: {},
      },
    });

    expect(failed.phase).toBe("ready");
    expect(failed.error?.code).toBe("IO_ERROR");
    expect(failed.pages.size).toBe(1);
    expect(browserReducer(failed, { type: "retry" }).error).toBeNull();
  });
});

describe("滚动意图 nonce（票 #73）", () => {
  it("全选把光标放到末行但不发滚动意图", () => {
    let state = browserReducer(initialBrowserState, {
      type: "homeLoaded",
      home: HOME,
    });
    state = browserReducer(state, {
      type: "pageLoaded",
      generation: state.generation,
      offset: 0,
      page: {
        entries: PAGE.entries,
        total: 100_000,
        nextOffset: PAGE_SIZE,
        revision: PAGE.revision,
      },
    });

    const all = browserReducer(state, { type: "selectAll" });

    expect(all.cursor).toBe(99_999);
    expect(selectedCount(all)).toBe(100_000);
    expect(all.scrollToCursorNonce).toBe(state.scrollToCursorNonce);
  });

  it("键盘导航发意图，鼠标选中与边界空操作不发", () => {
    const state = loaded();
    expect(state.scrollToCursorNonce).toBe(0);

    const down = browserReducer(state, {
      type: "moveCursor",
      delta: 1,
      extend: false,
      reveal: true,
    });
    expect(down.cursor).toBe(0);
    expect(down.scrollToCursorNonce).toBe(1);

    // 鼠标点击/右键选中只改选区：走不带 reveal 的 setCursor。
    const clicked = browserReducer(down, { type: "setCursor", index: 1, extend: false });
    expect(clicked.cursor).toBe(1);
    expect(clicked.scrollToCursorNonce).toBe(1);

    const noop = browserReducer(clicked, {
      type: "setCursor",
      index: 1,
      extend: false,
      reveal: true,
    });
    expect(noop.scrollToCursorNonce).toBe(1);

    const home = browserReducer(clicked, {
      type: "setCursor",
      index: 0,
      extend: false,
      reveal: true,
    });
    expect(home.cursor).toBe(0);
    expect(home.scrollToCursorNonce).toBe(2);

    const boundary = browserReducer(home, {
      type: "moveCursor",
      delta: -1,
      extend: false,
      reveal: true,
    });
    expect(boundary.cursor).toBe(0);
    expect(boundary.scrollToCursorNonce).toBe(2);
  });
});

describe("requestEntryCount（票 #64 / #83）", () => {
  const range = {
    start: 0,
    end: 499,
    expectedTotal: 500,
    expectedRevision: "1111111111111111",
    sort: { key: "name", direction: "asc" },
    filter: null,
  } as const;

  it("只给区间时按行号计，不因 entries 为空返回 0", () => {
    expect(requestEntryCount({ entries: [], range })).toBe(500);
  });

  it("显式条目清单按条目数计（单行/已缓存页选区）", () => {
    expect(
      requestEntryCount({
        entries: [
          { id: "file-a", name: "a.txt" },
          { id: "file-b", name: "b.txt" },
        ],
        range: null,
      }),
    ).toBe(2);
  });

  it("两者同时存在时以区间为准（与后端解析优先级一致）", () => {
    expect(requestEntryCount({ entries: [{ id: "file-a", name: "a.txt" }], range })).toBe(500);
  });

  it("单行区间计为 1", () => {
    expect(requestEntryCount({ entries: [], range: { ...range, start: 40, end: 40 } })).toBe(1);
  });
});

describe("打开文件所在位置（票 #200）", () => {
  it("beginReveal 登记定位意图，页内命中即选中定位并滚入视口", () => {
    const state = loaded();
    const withIntent = browserReducer(state, { type: "beginReveal", name: "a.txt" });
    expect(withIntent.revealName).toBe("a.txt");

    const next = browserReducer(withIntent, {
      type: "pageLoaded",
      generation: withIntent.generation,
      offset: 0,
      page: PAGE,
    });

    // PAGE 里 a.txt 在第 1 行：光标与锚点都落在这里，reveal 意图消费完毕。
    expect(next.cursor).toBe(1);
    expect(next.anchor).toBe(1);
    expect(next.revealName).toBe(null);
    expect(next.scrollToCursorNonce).toBe(withIntent.scrollToCursorNonce + 1);
  });

  it("页内未命中保留意图等下一页，光标走常规回退、不滚动", () => {
    const state = loaded();
    const withIntent = browserReducer(state, { type: "beginReveal", name: "missing.txt" });

    const next = browserReducer(withIntent, {
      type: "pageLoaded",
      generation: withIntent.generation,
      offset: 0,
      page: PAGE,
    });

    expect(next.revealName).toBe("missing.txt");
    expect(next.cursor).toBe(withIntent.cursor);
    expect(next.scrollToCursorNonce).toBe(withIntent.scrollToCursorNonce);
  });

  it("导航换代即作废迟到的定位意图（resetListing）", () => {
    const withIntent = browserReducer(loaded(), { type: "beginReveal", name: "a.txt" });
    const navigated = browserReducer(withIntent, {
      type: "navigate",
      target: { rootId: "drive-c", segments: ["Users", "docs"] },
    });
    expect(navigated.revealName).toBe(null);
  });
});

describe("离散多选（票 #229）", () => {
  /** 只加载第 0 页、总数 500 的目录：第 0 页外全是占位行。 */
  function partial(): BrowserState {
    return browserReducer(browserReducer(initialBrowserState, { type: "homeLoaded", home: HOME }), {
      type: "pageLoaded",
      generation: 1,
      offset: 0,
      page: { entries: PAGE.entries, total: 500, nextOffset: PAGE_SIZE, revision: PAGE.revision },
    });
  }

  it("togglePicked 冻结当前选区再翻转目标（追加语义）", () => {
    let state = browserReducer(loaded(), { type: "setCursor", index: 0, extend: false });
    state = browserReducer(state, { type: "setCursor", index: 1, extend: true });
    expect(state.anchor).not.toBeNull();

    // 区段 0..1 上 Ctrl+点击 1：1 退场，0 冻结为离散项。
    state = browserReducer(state, { type: "togglePicked", index: 1 });
    expect(state.anchor).toBeNull();
    expect(selectedCount(state)).toBe(1);
    expect(isIndexSelected(state, 0)).toBe(true);
    expect(isIndexSelected(state, 1)).toBe(false);

    // 再 Ctrl+点击 1：追加回来。
    state = browserReducer(state, { type: "togglePicked", index: 1 });
    expect(selectedCount(state)).toBe(2);
    expect(isIndexSelected(state, 1)).toBe(true);

    // 普通单击后 Ctrl+点击另一行：原选中行保留，目标行追加。
    state = browserReducer(state, { type: "setCursor", index: 0, extend: false });
    state = browserReducer(state, { type: "togglePicked", index: 1 });
    expect(selectedCount(state)).toBe(2);
    expect(state.cursor).toBe(1);
  });

  it("占位行不进集合：拿不到条目就整个动作不起（票 #33 丢行口径）", () => {
    const state = partial();
    expect(browserReducer(state, { type: "togglePicked", index: 250 })).toBe(state);
  });

  it("Shift 扩展替换离散集合，无修饰导航同样清场", () => {
    let state = browserReducer(loaded(), { type: "togglePicked", index: 0 });
    state = browserReducer(state, { type: "togglePicked", index: 1 });
    expect(selectedCount(state)).toBe(2);

    // Shift+点击从最后交互行扩展：离散集合退场，回到纯区段。
    state = browserReducer(state, { type: "setCursor", index: 0, extend: true });
    expect(state.anchor).toBe(1);
    expect(state.cursor).toBe(0);
    expect(selectionRange(state)).toEqual({ start: 0, end: 1 });

    state = browserReducer(state, { type: "moveCursor", delta: 1, extend: false });
    expect(selectedCount(state)).toBe(1);
  });

  it("全选与清空都收走离散集合", () => {
    let state = browserReducer(loaded(), { type: "togglePicked", index: 1 });
    state = browserReducer(state, { type: "selectAll" });
    expect(selectedCount(state)).toBe(2);
    expect(state.picked.size).toBe(0);

    state = browserReducer(state, { type: "togglePicked", index: 1 });
    state = browserReducer(state, { type: "clearSelection" });
    expect(selectedCount(state)).toBe(0);
    expect(state.cursor).toBeNull();
    expect(state.picked.size).toBe(0);
  });

  it("离散选区意图恒走 entries：跨页目录也不退化成区间", () => {
    // 关键判别：500 行只加载第 0 页，离散选中第 0 行——区间形态表达不了
    // 「只要这一行」，entries 形态天然覆盖（picked 只收已加载行）。
    let state = browserReducer(partial(), { type: "togglePicked", index: 0 });
    state = browserReducer(state, { type: "togglePicked", index: 1 });

    expect(selectionIntent(state)).toEqual({
      entries: [
        { id: "dir-docs", name: "docs" },
        { id: "file-a", name: "a.txt" },
      ],
      range: null,
    });

    // 无离散选区不发意图；指纹缺失同样不发（宁可不发也不拿空指纹撞后端）。
    const emptied = browserReducer(state, { type: "togglePicked", index: 0 });
    expect(selectionIntent(emptied)).toEqual({
      entries: [{ id: "file-a", name: "a.txt" }],
      range: null,
    });
    const cleared = browserReducer(state, { type: "clearSelection" });
    expect(selectionIntent(cleared)).toBeNull();
    expect(selectionIntent({ ...cleared, picked: new Set([1]), revision: null })).toBeNull();
  });

  it("单选判定两种形态同口径（rename/properties/reveal 共用）", () => {
    const ranged = browserReducer(loaded(), { type: "setCursor", index: 1, extend: false });
    expect(singleSelectedIndex(ranged)).toBe(1);

    const rangedMulti = browserReducer(ranged, { type: "setCursor", index: 0, extend: true });
    expect(singleSelectedIndex(rangedMulti)).toBeNull();

    const discrete = browserReducer(loaded(), { type: "togglePicked", index: 1 });
    expect(singleSelectedIndex(discrete)).toBe(1);

    const discreteMulti = browserReducer(discrete, { type: "togglePicked", index: 0 });
    expect(singleSelectedIndex(discreteMulti)).toBeNull();
  });

  it("同指纹刷新保留离散集合，换代失效一起清空", () => {
    let state = browserReducer(loaded(), { type: "togglePicked", index: 1 });
    state = browserReducer(state, { type: "refresh" });

    const kept = browserReducer(state, {
      type: "pageLoaded",
      generation: state.generation,
      offset: 0,
      page: PAGE,
    });
    expect(kept.picked.size).toBe(1);
    expect(kept.anchor).toBeNull();

    const invalidated = browserReducer(state, {
      type: "pageLoaded",
      generation: state.generation,
      offset: 0,
      page: { ...PAGE, revision: "2222222222222222" },
    });
    expect(invalidated.picked.size).toBe(0);
    expect(invalidated.cursor).toBeNull();
  });
});

describe("运行期刷新根清单（票 #143）", () => {
  it("只换根与快速访问，当前目录、历史、分页窗口与选区都不动", () => {
    const before = browserReducer(loaded(), { type: "selectAll" });

    const next = browserReducer(before, {
      type: "rootsLoaded",
      roots: [
        { id: "drive-c", label: "C:", kind: "drive" },
        { id: "drive-d", label: "D:", kind: "drive" },
      ],
      quickAccess: [],
    });

    expect(next.roots.map((root) => root.id)).toEqual(["drive-c", "drive-d"]);
    expect(next.quickAccess).toEqual([]);
    expect(currentTarget(next)).toEqual(target("Users"));
    expect(next.history).toBe(before.history);
    expect(next.historyIndex).toBe(before.historyIndex);
    expect(next.generation).toBe(before.generation);
    expect(next.pages).toBe(before.pages);
    expect(next.phase).toBe(before.phase);
    expect(next.total).toBe(before.total);
    expect(next.revision).toBe(before.revision);
    expect(next.cursor).toBe(before.cursor);
    expect(next.anchor).toBe(before.anchor);
  });
});
