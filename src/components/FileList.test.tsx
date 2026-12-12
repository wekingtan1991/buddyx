// @vitest-environment jsdom
/// <reference types="node" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "../i18n";
import type { EntryIcon, EntrySummary, EntryThumbnail, SortKey } from "../ipc/contract";
import { initialBrowserState, type BrowserState } from "../features/browser/browserState";
import type { PaneController } from "../features/browser/useDirectoryBrowser";
import { FileList, gridTracks, tierForWidth } from "./FileList";

// 替身探测：验证虚拟器确实拿到 CSS 令牌行高，并记录视窗换算后的落点（票 #66）。
const probe = vi.hoisted(() => ({ estimateSize: null as null | (() => number), scrollOffset: 0 }));

// jsdom 没有布局：虚拟列表量不到视口高度就不渲染行。与 App.split.test 同一策略，
// 只绕过测量替身，不改被测行为（票 #93 的行级可见性断言需要真实行节点）。
vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("../test/virtualizerStub");
  return {
    useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: () => number }) => {
      probe.estimateSize = estimateSize;
      return {
        // jsdom 无布局：只挂首行，与真实虚拟器在无尺寸时的可见窗口一致；
        // 既有失败页用例据此判定「第 5 页不可见」，不被替身放大成全量。
        getVirtualItems: () => (count > 0 ? [virtualItem(0)] : []),
        getTotalSize: () => virtualTotal(count),
        scrollToIndex: () => undefined,
        scrollToOffset: (offset: number) => {
          probe.scrollOffset = offset;
        },
      };
    },
  };
});

// jsdom 不解析自定义属性：代理真实 getComputedStyle，只覆盖 --row-height。
let stubbedRowHeight: number | null = null;
const nativeGetComputedStyle = window.getComputedStyle.bind(window);
vi.stubGlobal("getComputedStyle", (element: Element, pseudo?: string | null) => {
  const base = nativeGetComputedStyle(element, pseudo ?? undefined);
  return new Proxy(base, {
    get(target, property) {
      if (property === "getPropertyValue") {
        return (name: string) =>
          name === "--row-height" && stubbedRowHeight !== null
            ? `${stubbedRowHeight}px`
            : target.getPropertyValue(name);
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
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
    toggleIndex: () => undefined,
    pickIndices: () => undefined,
    openIndex: () => undefined,
    sortBy: () => undefined,
    commitRename: () => Promise.resolve(),
    cancelRename: () => undefined,
    activate: () => undefined,
    dragOver: false,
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
  label: null,
  isPlaceholder: false,
  isSymlink: false,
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

function paneBackedByRows(state: BrowserState, rows: Map<string, number>): PaneController {
  return {
    ...paneWith(state, () => undefined),
    readScroll: () => rows.get("tab-1") ?? 0,
    trackScroll: (offset: number) => {
      rows.set("tab-1", offset);
    },
  };
}

describe("密度换算的滚动位置（票 #66）", () => {
  it("存行单位、按当前行高换算：切密度后切回标签仍落在同一行", async () => {
    stubbedRowHeight = 38;
    const rows = new Map<string, number>();
    const { unmount } = render(<FileList pane={paneBackedByRows(stateWithEntry(), rows)} />);
    await waitFor(() => expect(probe.estimateSize?.()).toBe(38));

    const list = screen.getByRole("listbox");
    list.scrollTop = 3800; // 第 100 行 × 38px
    fireEvent.scroll(list);
    expect(rows.get("tab-1")).toBe(100); // 写端换算成行单位

    stubbedRowHeight = 36;
    act(() => {
      const section = document.querySelector("section");
      if (!section) {
        throw new Error("找不到列表容器");
      }
      section.className = "density-compact flex min-h-0 flex-1 flex-col";
    });
    await waitFor(() => expect(probe.estimateSize?.()).toBe(36));
    await waitFor(() => expect(list.scrollTop).toBe(3600)); // 读端换算回像素
    expect(probe.scrollOffset).toBe(3600);

    unmount();
    render(<FileList pane={paneBackedByRows(stateWithEntry(), rows)} />);
    await waitFor(() => expect(screen.getByRole("listbox").scrollTop).toBe(3600));
    stubbedRowHeight = null;
  });
});

const STATUS_CASES = [
  {
    code: "loading",
    state: { ...initialBrowserState, boot: "loading" as const },
    text: "正在读取目录",
    panel: "bg-surface-2 text-text-muted",
  },
  {
    code: "bootFailed",
    state: { ...initialBrowserState, boot: "failed" as const },
    text: "无法读取驱动器列表",
    panel: "bg-danger-soft text-danger",
  },
  {
    code: "noRoots",
    state: { ...initialBrowserState, boot: "ready" as const, history: [], historyIndex: -1 },
    text: "当前没有可浏览的驱动器",
    panel: "bg-surface-2 text-text-muted",
  },
  {
    code: "loadFailed",
    state: {
      ...initialBrowserState,
      boot: "ready" as const,
      history: [USERS],
      historyIndex: 0,
      phase: "error" as const,
      total: 0,
    },
    text: "无法读取此文件夹",
    panel: "bg-danger-soft text-danger",
  },
  {
    code: "empty",
    state: {
      ...initialBrowserState,
      boot: "ready" as const,
      history: [USERS],
      historyIndex: 0,
      phase: "ready" as const,
      total: 0,
    },
    text: "此文件夹为空",
    panel: "bg-surface-2 text-text-muted",
  },
  {
    code: "noMatches",
    state: {
      ...initialBrowserState,
      boot: "ready" as const,
      history: [USERS],
      historyIndex: 0,
      phase: "ready" as const,
      total: 0,
      filter: { ...initialBrowserState.filter, applied: "txt" },
    },
    text: "没有匹配的项目",
    panel: "bg-warning-soft text-warning",
  },
];

describe("列表状态的逐码视觉（票 #66）", () => {
  it.each(STATUS_CASES)("$code 有独立语义面板", ({ code, state, text, panel }) => {
    render(<FileList pane={paneWith(state, () => undefined)} />);
    const el = document.querySelector(`[data-status="${code}"]`);
    expect(el).not.toBeNull();
    expect(el?.textContent).toContain(text);
    for (const cls of panel.split(" ")) {
      expect(el?.classList.contains(cls), `${code} 缺 ${cls}`).toBe(true);
    }
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("列表容器有键盘焦点环，焦点态不靠 outline-none 隐身", () => {
    render(<FileList pane={paneWith(stateWithEntry(), () => undefined)} />);
    const list = screen.getByRole("listbox");
    expect(list.classList.contains("focus-visible:ring-accent-strong")).toBe(true);
    expect(list.classList.contains("focus-visible:ring-2")).toBe(true);
  });

  it("未加载页骨架行占满令牌行高", () => {
    render(<FileList pane={paneWith(stateWithFailedPages([]), () => undefined)} />);
    const skeleton = document.querySelector('[data-skeleton="true"]');
    expect(skeleton).not.toBeNull();
    expect(skeleton?.classList.contains("row-height-token")).toBe(true);
  });

  it("占位徽标与选中行强调色走 accent-strong，字号收口到 text-meta", () => {
    const placeholder: EntrySummary = { ...SINGLE_ENTRY, isPlaceholder: true };
    const state: BrowserState = {
      ...stateWithEntry(),
      pages: new Map([[0, { entries: [placeholder], generation: 1 }]]),
      cursor: 0,
      anchor: 0,
    };
    render(<FileList pane={paneWith(state, () => undefined)} />);
    const selected = row();
    expect(selected.getAttribute("aria-selected")).toBe("true");
    expect(selected.classList.contains("aria-selected:bg-selection")).toBe(true);
    expect(selected.classList.contains("aria-selected:text-accent-strong")).toBe(true);

    const badge = screen.getByText("联机可用");
    expect(badge.className).toContain("text-accent-strong");
    expect(badge.className).toContain("text-meta");
  });

  it("链接条目带独立标记，与占位文件标记互不替代", () => {
    const link: EntrySummary = { ...SINGLE_ENTRY, isSymlink: true, isPlaceholder: true };
    const state: BrowserState = {
      ...stateWithEntry(),
      pages: new Map([[0, { entries: [link], generation: 1 }]]),
    };
    render(<FileList pane={paneWith(state, () => undefined)} />);

    expect(screen.getByText("链接")).not.toBeNull();
    expect(screen.getByText("联机可用")).not.toBeNull();
  });

  it("本地化目录显示 label，无本地化名时回退 name（票 #162）", () => {
    const localized: EntrySummary = { ...SINGLE_ENTRY, name: "Documents", label: "文档" };
    const state: BrowserState = {
      ...stateWithEntry(),
      pages: new Map([[0, { entries: [localized], generation: 1 }]]),
    };
    render(<FileList pane={paneWith(state, () => undefined)} />);

    const cell = rowCell("name");
    expect(cell?.textContent).toBe("文档");
    expect(cell?.querySelector("span")?.getAttribute("title")).toBe("文档");
  });

  it("无本地化名的条目仍显示真实名称（票 #162）", () => {
    render(<FileList pane={paneWith(stateWithEntry(), () => undefined)} />);
    expect(rowCell("name")?.textContent).toBe("a.txt");
  });
});

/** 票 #103：表头 / 行 / 骨架的真实轨道来自内联 style，不再依赖 JIT 抓不到的拼接类名。 */
function listHeader(): HTMLElement {
  const el = document.querySelector('[data-list-header="true"]');
  if (!el) {
    throw new Error("找不到表头");
  }
  return el as HTMLElement;
}

// jsdom 会把 minmax(0,1fr) 序列化成 minmax(0px, 1fr)；归一后再比对轨道值。
function normalizedTracks(el: HTMLElement): string {
  return el.style.gridTemplateColumns.replace(/\s*,\s*/g, ",").replace(/0px/g, "0");
}

function trackCount(value: string): number {
  let depth = 0;
  let count = value.trim() ? 1 : 0;
  for (const ch of value) {
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    } else if (ch === " " && depth === 0) {
      count += 1;
    }
  }
  return count;
}

const appCss = readFileSync(resolve(process.cwd(), "src/App.css"), "utf8");

describe("栅格轨道内联化（票 #103）", () => {
  it("工厂产出多轨道值，不把 Tailwind 类名当布局来源", () => {
    const grid = gridTracks("full", true);
    expect(grid.style.gridTemplateColumns).toBe("minmax(9rem,1fr) 9.5rem 6.5rem 5.5rem");
    expect(grid.style.gridTemplateColumns).not.toContain("grid-cols-");
    expect(grid.className).toContain("grid-cols-[minmax(9rem,1fr)_9.5rem_6.5rem_5.5rem]");
  });

  it.each([
    [600, "minmax(9rem,1fr) 9.5rem 6.5rem 5.5rem", 4],
    [500, "minmax(9rem,1fr) 9.5rem 5.5rem", 3],
    [390, "minmax(9rem,1fr) 9.5rem", 2],
    [300, "minmax(9rem,1fr)", 1],
    [120, "minmax(0,1fr)", 1],
  ])(
    "容器 %ipx：表头与首行内联轨道同为 %s（四档 + 极窄档不塌陷）",
    (width, expected, expectedCount) => {
      render(<FileList pane={paneWith(stateWithEntry(), () => undefined)} />);
      setContainerWidth(width);

      expect(normalizedTracks(listHeader())).toBe(expected);
      expect(normalizedTracks(row())).toBe(expected);
      expect(trackCount(listHeader().style.gridTemplateColumns)).toBe(expectedCount);
    },
  );

  it("骨架行与表头共用同一份内联轨道", () => {
    const { container } = render(
      <FileList pane={paneWith(stateWithFailedPages([]), () => undefined)} />,
    );
    setContainerWidth(600);
    const skeleton = container.querySelector<HTMLElement>('[data-skeleton="true"]');
    expect(skeleton).not.toBeNull();
    expect(skeleton?.style.gridTemplateColumns).toBe(listHeader().style.gridTemplateColumns);
    expect(trackCount(skeleton?.style.gridTemplateColumns ?? "")).toBe(4);
  });
});

describe("滚动条占位补偿（票 #103）", () => {
  it("表头与 listbox 同父且只有列表滚动，表头补同宽 gutter", () => {
    render(<FileList pane={paneWith(stateWithEntry(), () => undefined)} />);
    const list = screen.getByRole("listbox");
    const header = listHeader();

    expect(header.parentElement).toBe(list.parentElement);
    expect(list.classList.contains("list-scroll")).toBe(true);
    expect(list.className).not.toContain("overflow-x");
    expect(header.style.paddingRight).toBe("calc(0.75rem + var(--list-gutter))");
  });

  it("CSS 用同一令牌定义常驻 gutter 与经典滚动条宽度", () => {
    expect(appCss).toMatch(/--list-gutter:\s*12px/);
    expect(appCss).toMatch(/\.list-scroll\s*\{[^}]*scrollbar-gutter:\s*stable/);
    expect(appCss).toMatch(/\.list-scroll\s*\{[^}]*scrollbar-width:\s*auto/);
    expect(appCss).toMatch(/\.list-scroll\s*\{[^}]*scrollbar-color:\s*auto/);
    expect(appCss).toMatch(
      /\.list-scroll::-webkit-scrollbar\s*\{[^}]*width:\s*var\(--list-gutter\)/,
    );
  });
});

describe("真实 Shell 图标（票 #14）", () => {
  const shellIcon = (entryId: string): EntryIcon => ({
    entryId,
    width: 1,
    height: 1,
    rgba: [1, 2, 3, 255],
    isFallback: false,
  });

  beforeEach(() => {
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: () => ({
        createImageData: (width: number, height: number) => ({
          data: new Uint8ClampedArray(width * height * 4),
        }),
        putImageData: vi.fn(),
      }),
    });
    Object.defineProperty(HTMLCanvasElement.prototype, "toDataURL", {
      configurable: true,
      value: () => "data:image/png;base64,AAAA",
    });
  });

  it("可见行的图标以 data URL 渲染，请求只带条目 id", async () => {
    const getEntryIcon = vi.fn((entryId: string) => Promise.resolve(shellIcon(entryId)));
    render(
      <FileList pane={paneWith(stateWithEntry(), () => undefined)} getEntryIcon={getEntryIcon} />,
    );

    await waitFor(() => expect(document.querySelector("[data-shell-icon]")).not.toBeNull());
    expect(getEntryIcon).toHaveBeenCalledWith("file-a");
    expect(getEntryIcon.mock.calls[0]).toHaveLength(1);
    expect(document.querySelector("[data-shell-icon]")?.getAttribute("src")).toBe(
      "data:image/png;base64,AAAA",
    );
  });

  it("取图失败降级为类型映射字形，不出现空块", async () => {
    const getEntryIcon = vi.fn((entryId: string): Promise<EntryIcon> =>
      Promise.resolve({
        entryId,
        width: 0,
        height: 0,
        rgba: [],
        isFallback: true,
      }),
    );
    render(
      <FileList pane={paneWith(stateWithEntry(), () => undefined)} getEntryIcon={getEntryIcon} />,
    );

    await waitFor(() => expect(getEntryIcon).toHaveBeenCalledOnce());
    expect(document.querySelector("[data-shell-icon]")).toBeNull();
    expect(screen.getByText("a.txt")).not.toBeNull();
  });
});

describe("列表可选缩略图列（票 #59）", () => {
  const shellThumbnail = (entryId: string): EntryThumbnail => ({
    entryId,
    width: 1,
    height: 1,
    rgba: [12, 34, 56, 255],
    isFallback: false,
  });

  beforeEach(() => {
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: () => ({
        createImageData: (width: number, height: number) => ({
          data: new Uint8ClampedArray(width * height * 4),
        }),
        putImageData: vi.fn(),
      }),
    });
    Object.defineProperty(HTMLCanvasElement.prototype, "toDataURL", {
      configurable: true,
      value: () => "data:image/png;base64,THUMB",
    });
  });

  it("默认关闭时不渲染该列，也不加轨道", () => {
    const grid = gridTracks("full", true);
    expect(grid.style.gridTemplateColumns).toBe("minmax(9rem,1fr) 9.5rem 6.5rem 5.5rem");
    render(<FileList pane={paneWith(stateWithEntry(), () => undefined)} />);
    expect(document.querySelector('[data-column="thumbnail"]')).toBeNull();
  });

  it("开启后表头与行共用同一份轨道，可见行以 data URL 出图", async () => {
    const get = vi.fn((entryId: string) => Promise.resolve(shellThumbnail(entryId)));
    const grid = gridTracks("full", true, true);
    expect(grid.style.gridTemplateColumns).toBe("2.5rem minmax(9rem,1fr) 9.5rem 6.5rem 5.5rem");

    render(
      <FileList
        pane={paneWith(stateWithEntry(), () => undefined)}
        getEntryThumbnail={get}
        thumbnailsEnabled
      />,
    );
    await waitFor(() => expect(document.querySelector("[data-shell-thumbnail]")).not.toBeNull());
    expect(get).toHaveBeenCalledWith("file-a");
    expect(get.mock.calls[0]).toHaveLength(1);
    expect(document.querySelector("[data-shell-thumbnail]")?.getAttribute("src")).toBe(
      "data:image/png;base64,THUMB",
    );
    expect(normalizedTracks(listHeader())).toBe(normalizedTracks(row()));
  });

  it("无缩略图时显示类型字形，不闪空块", async () => {
    const get = vi.fn((entryId: string): Promise<EntryThumbnail> =>
      Promise.resolve({ entryId, width: 0, height: 0, rgba: [], isFallback: true }),
    );
    render(
      <FileList
        pane={paneWith(stateWithEntry(), () => undefined)}
        getEntryThumbnail={get}
        thumbnailsEnabled
      />,
    );
    await waitFor(() => expect(get).toHaveBeenCalledOnce());
    expect(document.querySelector("[data-shell-thumbnail]")).toBeNull();
    expect(document.querySelector('[data-column="thumbnail"] svg')).not.toBeNull();
    expect(screen.getByText("a.txt")).not.toBeNull();
  });
});

describe("同目录刷新的视口锚点（票 #158）", () => {
  it("视口上方插行后按条目 id 重新落位，同一像素位置不漂移", async () => {
    stubbedRowHeight = 38;
    const makeEntry = (id: string): EntrySummary => ({
      id,
      name: id,
      kind: "file",
      sizeBytes: 1,
      modifiedAtMs: null,
      label: null,
      isPlaceholder: false,
      isSymlink: false,
    });
    const entries = ["a.txt", "b.txt", "c.txt", "d.txt"].map(makeEntry);
    const state: BrowserState = {
      ...initialBrowserState,
      boot: "ready",
      history: [USERS],
      historyIndex: 0,
      generation: 1,
      total: entries.length,
      phase: "ready",
      pages: new Map([[0, { entries, generation: 1 }]]),
      failedPages: new Set(),
    };
    const trackScroll = vi.fn();
    const paneFor = (next: BrowserState): PaneController => ({
      ...paneWith(next, () => undefined),
      trackScroll,
    });
    const view = render(<FileList pane={paneFor(state)} />);
    await waitFor(() => expect(probe.estimateSize?.()).toBe(38));

    const list = screen.getByRole("listbox");
    list.scrollTop = 2 * 38 + 6; // 视口顶部是 c.txt，行内偏移 6px
    // 换代与新页分两拍到达：先只换代（旧页仍在原位），再交付新页。
    act(() => {
      view.rerender(<FileList pane={paneFor({ ...state, generation: 2 })} />);
    });
    const inserted = makeEntry("inserted.txt");
    const refreshed: BrowserState = {
      ...state,
      generation: 2,
      total: entries.length + 1,
      pages: new Map([[0, { entries: [inserted, ...entries], generation: 2 }]]),
    };
    act(() => {
      view.rerender(<FileList pane={paneFor(refreshed)} />);
    });

    await waitFor(() => expect(list.scrollTop).toBe(3 * 38 + 6));
    expect(probe.scrollOffset).toBe(3 * 38 + 6);
    expect(trackScroll).toHaveBeenCalledWith((3 * 38 + 6) / 38);
    stubbedRowHeight = null;
  });
});
