// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import "../i18n";
import type { EntrySummary, SortKey } from "../ipc/contract";
import { initialBrowserState, type BrowserState } from "../features/browser/browserState";
import type { PaneController } from "../features/browser/useDirectoryBrowser";
import { FileList, tierForWidth } from "./FileList";

// jsdom 没有布局：虚拟列表量不到视口高度就不渲染行。与 App.split.test 同一策略，
// 只绕过测量替身，不改被测行为（票 #93 的行级可见性断言需要真实行节点）。
vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("../test/virtualizerStub");
  return {
    useVirtualizer: ({ count }: { count: number }) => ({
      // jsdom 无布局：只挂首行，与真实虚拟器在无尺寸时的可见窗口一致；
      // 既有失败页用例据此判定「第 5 页不可见」，不被替身放大成全量。
      getVirtualItems: () => (count > 0 ? [virtualItem(0)] : []),
      getTotalSize: () => virtualTotal(count),
      scrollToIndex: () => undefined,
      scrollToOffset: () => undefined,
    }),
  };
});

// 捕获 ResizeObserver 回调：用例里手动投递容器宽度，驱动档位切换。
let roCallback: ((entries: { contentRect: { width: number } }[]) => void) | null = null;
class MockResizeObserver {
  observe: () => void = () => undefined;
  disconnect: () => void = () => undefined;
  unobserve: () => void = () => undefined;
  constructor(callback: typeof roCallback) {
    roCallback = callback;
  }
}
vi.stubGlobal("ResizeObserver", MockResizeObserver);

// 没有全局 afterEach 的自动清理：每个用例自己收尾，避免 DOM 串场。
afterEach(() => {
  cleanup();
  roCallback = null;
});

const USERS = { rootId: "drive-c", segments: ["Users"] };

function paneWith(state: BrowserState, retryPages: () => void): PaneController {
  return {
    tabId: "tab-1",
    active: true,
    state,
    target: USERS,
    addressText: "C:\\Users",
    selected: 0,
    renaming: null,
    retryNonce: 0,
    readScroll: () => 0,
    trackScroll: () => undefined,
    ensurePages: () => undefined,
    retryPages,
    selectIndex: () => undefined,
    openIndex: () => undefined,
    sortBy: () => undefined,
    commitRename: () => Promise.resolve(),
    cancelRename: () => undefined,
    activate: () => undefined,
  };
}

/** 大目录 + 指定失败页：可见窗口落在第 0 页。 */
function stateWithFailedPages(failedPages: number[]): BrowserState {
  return {
    ...initialBrowserState,
    boot: "ready",
    history: [USERS],
    historyIndex: 0,
    addressText: "C:\\Users",
    generation: 1,
    total: 100_000,
    phase: "ready",
    pages: new Map(),
    failedPages: new Set(failedPages),
  };
}

describe("失败页的行内错误（票 #34 第 9 项）", () => {
  it("可见页拉取失败时给出错误与重试入口，重试回调按栏触发", () => {
    const retryPages = vi.fn();
    render(<FileList pane={paneWith(stateWithFailedPages([0]), retryPages)} />);

    expect(screen.getByRole("alert").textContent).toContain("这一页读取失败");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(retryPages).toHaveBeenCalledTimes(1);
  });

  it("失败页不在可见窗口时不打扰用户", () => {
    render(<FileList pane={paneWith(stateWithFailedPages([5]), () => undefined)} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("没有失败页时列表顶部保持干净", () => {
    render(<FileList pane={paneWith(stateWithFailedPages([]), () => undefined)} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

const SINGLE_ENTRY: EntrySummary = {
  id: "file-a",
  name: "a.txt",
  kind: "file",
  sizeBytes: 1024,
  modifiedAtMs: 1_796_025_600_000,
  isPlaceholder: false,
};

function stateWithEntry(): BrowserState {
  return {
    ...initialBrowserState,
    boot: "ready",
    history: [USERS],
    historyIndex: 0,
    addressText: "C:\\Users",
    generation: 1,
    total: 1,
    phase: "ready",
    pages: new Map([[0, { entries: [SINGLE_ENTRY], generation: 1 }]]),
    failedPages: new Set(),
  };
}

function setContainerWidth(width: number): void {
  act(() => {
    roCallback?.([{ contentRect: { width } }]);
  });
}

function headerCell(key: SortKey): HTMLElement | undefined {
  return [...document.querySelectorAll(`section > div > [data-column="${key}"]`)][0] as
    HTMLElement | undefined;
}

function row(): HTMLElement {
  const rowEl = document.querySelector('[role="option"]');
  if (!rowEl) {
    throw new Error("找不到数据行");
  }
  return rowEl as HTMLElement;
}

function rowCell(key: SortKey): HTMLElement | undefined {
  return [...row().querySelectorAll(`[data-column="${key}"]`)][0] as HTMLElement | undefined;
}

function isVisible(el?: Element): boolean {
  return !!el && !el.classList.contains("hidden");
}

/** 表头与行共享的栅格模板类（grid-cols-[...]），两者必须一致才不错列。 */
function gridTemplateClass(el: Element): string {
  return [...el.classList].find((cls) => cls.startsWith("grid-cols-")) ?? "";
}

describe("窄栏列降级（票 #93）", () => {
  it.each([
    [560, "full"],
    [559, "hide-kind"],
    [420, "hide-kind"],
    [419, "hide-kind-size"],
    [360, "hide-kind-size"],
    [359, "name-only"],
  ])("宽度 %ipx 落到档位 %s", (width, tier) => {
    expect(tierForWidth(width)).toBe(tier);
  });

  const CASES: { width: number; expected: Record<SortKey, boolean>; floor: boolean }[] = [
    { width: 600, expected: { name: true, modified: true, kind: true, size: true }, floor: true },
    { width: 500, expected: { name: true, modified: true, kind: false, size: true }, floor: true },
    { width: 390, expected: { name: true, modified: true, kind: false, size: false }, floor: true },
    {
      width: 300,
      expected: { name: true, modified: false, kind: false, size: false },
      floor: true,
    },
    // 拍板③极窄档：<168px 放开名称 9rem 下限，名称仍可见、以 truncate 缩略，不隐藏。
    {
      width: 168,
      expected: { name: true, modified: false, kind: false, size: false },
      floor: true,
    },
    {
      width: 167,
      expected: { name: true, modified: false, kind: false, size: false },
      floor: false,
    },
    {
      width: 120,
      expected: { name: true, modified: false, kind: false, size: false },
      floor: false,
    },
  ];

  it.each(CASES)("容器 $width px：表头与行同源收列，名称始终可见", ({ width, expected, floor }) => {
    render(<FileList pane={paneWith(stateWithEntry(), () => undefined)} />);
    setContainerWidth(width);

    (Object.keys(expected) as SortKey[]).forEach((key) => {
      const header = headerCell(key);
      const body = rowCell(key);
      expect(isVisible(header), `表头 ${key} 可见性`).toBe(expected[key]);
      expect(isVisible(body), `行 ${key} 可见性`).toBe(expected[key]);
    });

    // 名称列在任何档位都不隐藏。
    expect(isVisible(headerCell("name"))).toBe(true);
    expect(isVisible(rowCell("name"))).toBe(true);

    // 表头与首行共用同一栅格模板，轨道左边界一致。
    const headerRoot = document.querySelector("section > div");
    expect(headerRoot).not.toBeNull();
    const template = gridTemplateClass(headerRoot!);
    expect(gridTemplateClass(row())).toBe(template);
    // ≥168px 名称保 9rem 下限；极窄档放开到 minmax(0,1fr) 供 truncate 缩略。
    expect(template).toContain(floor ? "minmax(9rem,1fr)" : "minmax(0,1fr)");
  });

  it("极窄档：名称文字仍渲染、不隐藏，轨道可被压缩到 0 下限", () => {
    render(<FileList pane={paneWith(stateWithEntry(), () => undefined)} />);
    setContainerWidth(120);

    const nameRow = rowCell("name");
    expect(isVisible(nameRow)).toBe(true);
    // 名称文字 span 与图标都在（省略号由 truncate 在真实布局下产出，jsdom 量不到宽度）。
    expect(nameRow?.querySelector("span.truncate")?.textContent).toBe(SINGLE_ENTRY.name);
    const headerRoot = document.querySelector("section > div");
    expect(gridTemplateClass(headerRoot!)).toContain("minmax(0,1fr)");
  });

  it("收列顺序固定：先类型、再大小、最后修改日期", () => {
    render(<FileList pane={paneWith(stateWithEntry(), () => undefined)} />);

    setContainerWidth(500);
    expect(isVisible(headerCell("kind"))).toBe(false);
    expect(isVisible(headerCell("size"))).toBe(true);
    expect(isVisible(headerCell("modified"))).toBe(true);

    setContainerWidth(390);
    expect(isVisible(headerCell("kind"))).toBe(false);
    expect(isVisible(headerCell("size"))).toBe(false);
    expect(isVisible(headerCell("modified"))).toBe(true);

    setContainerWidth(300);
    expect(isVisible(headerCell("modified"))).toBe(false);
  });
});
