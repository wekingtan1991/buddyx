// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import { DEFAULT_GRID_COLUMNS } from "./components/FileGrid";
import type { DirListingPage } from "./ipc/contract";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub } from "./test/browserStub";

// 虚拟器替身：只挂首行（jsdom 无布局时的可见窗口等价物，与 FileList.test 同策略），
// 并记录网格行数，验证第二套虚拟化确实按「行」切窗。
const probe = vi.hoisted(() => ({ count: 0 }));
vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("./test/virtualizerStub");
  return {
    useVirtualizer: ({ count }: { count: number }) => {
      probe.count = count;
      return {
        getVirtualItems: () => (count > 0 ? [virtualItem(0)] : []),
        getTotalSize: () => virtualTotal(count),
        scrollToIndex: () => undefined,
        scrollToOffset: () => undefined,
      };
    },
  };
});

// jsdom 没有 ResizeObserver：useContainerWidth 返回 null → 网格列数走回落值
// DEFAULT_GRID_COLUMNS，行列导航的断言因此有确定步长（4）。不要替身 ResizeObserver：
// 替身会让 useContainerWidth 走「已测量」路径，jsdom 的 clientWidth=0 会把列数压成 1。
// 票 #240 的全局 polyfill 补了 ResizeObserver，这里显式恢复本文件的原有前提；
// 断言与列数步长不变，只隔离测试环境，不放宽任何断言。
vi.stubGlobal("ResizeObserver", undefined);

beforeEach(() => {
  // 缩略图管线经 canvas 转 data URL（与 App.thumbnails.test 同一替身）。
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

afterEach(async () => {
  cleanup();
  delete window.__BUDDYX_NO_ENTRY_ICONS__;
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

/** 让 promise 链跑完，再断言「什么都没发生」。 */
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * 9 个文件的夹具：4 列回落下有 3 行（末行 1 格），行列导航的步长可断言。
 * 名称有序，索引即行优先序。
 */
function nineFilePage(): DirListingPage {
  return {
    entries: Array.from({ length: 9 }, (_, index) => ({
      id: `file-q${index}`,
      name: `q${index}.txt`,
      kind: "file" as const,
      sizeBytes: 1,
      modifiedAtMs: 0,
      label: null,
      isPlaceholder: false,
      isSymlink: false,
    })),
    total: 9,
    nextOffset: null,
    revision: "4444444444444444",
  };
}

/** 挂载并切到网格态；可注入替身与页面内容。返回测试替身。 */
async function mountGrid(page?: DirListingPage, givenClient = createBrowserStub()) {
  const client = givenClient;
  if (page) {
    client.setDirectoryPage({ rootId: "drive-c", segments: ["Users"] }, page);
  }
  render(<App client={client} />);
  await screen.findByText(page ? `共 ${page.total} 项` : "共 3 项");
  await userEvent.click(screen.getByRole("button", { name: "网格视图" }));
  expect(document.querySelector('[data-view="grid"]')).not.toBeNull();
  return client;
}

function listbox() {
  return screen.getByRole("listbox");
}

/**
 * 焦点稳定后再派发 Space：jsdom 重负载下相邻 effect 可能晚一拍抢焦点，
 * 先断言 activeElement 再按键，避免「按在了别的元素上」的负载竞态。
 */
async function pressSpaceOn(element: HTMLElement) {
  await waitFor(() => expect(document.activeElement).toBe(element));
  await userEvent.keyboard(" ");
}

function gridCells(): HTMLElement[] {
  const grid = document.querySelector<HTMLElement>("[data-view='grid']");
  if (!grid) {
    throw new Error("网格未挂载");
  }
  return within(grid).getAllByRole("option");
}

function cellOf(name: string): HTMLElement {
  const cell = screen.getByText(name).closest<HTMLElement>("[data-entry-index]");
  if (!cell) {
    throw new Error(`找不到 ${name} 所在的网格格`);
  }
  return cell;
}

describe("视图模式切换（票 #128）", () => {
  it("默认列表态；工具栏按钮全程键盘可切到网格并切回", async () => {
    render(<App client={createBrowserStub()} />);
    await screen.findByText("共 3 项");

    expect(document.querySelector('[data-view="list"]')).not.toBeNull();
    expect(document.querySelector('[data-view="grid"]')).toBeNull();
    const gridButton = screen.getByRole("button", { name: "网格视图" });
    expect(gridButton.getAttribute("aria-pressed")).toBe("false");

    // 键盘开启：Tab 到开关后用 Space 激活。
    gridButton.focus();
    await pressSpaceOn(gridButton);
    expect(gridButton.getAttribute("aria-pressed")).toBe("true");
    const grid = document.querySelector<HTMLElement>("[data-view='grid']");
    expect(grid).not.toBeNull();
    // 网格态没有列表表头，格子按 option 语义呈现（限定在网格内查询，
    // 语言切换器的原生 select 选项不参与计数）。
    expect(document.querySelector("[data-list-header]")).toBeNull();
    expect(gridCells()).toHaveLength(3);
    // 列数上抛：键盘命令按它做行列导航；替身测不到宽度时为回落值。
    expect(grid?.getAttribute("data-grid-columns")).toBe(String(DEFAULT_GRID_COLUMNS));

    // 键盘切回列表：网格挂载会接管焦点，先交还给列表开关再按 Space。
    const listButton = screen.getByRole("button", { name: "列表视图" });
    listButton.focus();
    await pressSpaceOn(listButton);
    expect(listButton.getAttribute("aria-pressed")).toBe("true");
    expect(gridButton.getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector('[data-view="list"]')).not.toBeNull();
    expect(document.querySelector("[data-list-header]")).not.toBeNull();
  });

  it("网格虚拟化按行切窗：3 项 × 4 列 = 1 行", async () => {
    await mountGrid();
    expect(probe.count).toBe(1);
  });
});

describe("网格键盘模型（票 #128）", () => {
  it("方向键按行列移动：上下 ±列数格、左右 ±1 格", async () => {
    await mountGrid(nineFilePage());

    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-3");
    fireEvent.keyDown(listbox(), { key: "ArrowRight" });
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-4");
    fireEvent.keyDown(listbox(), { key: "ArrowLeft" });
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-3");
    fireEvent.keyDown(listbox(), { key: "ArrowUp" });
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-0");
  });

  it("Shift 组合扩展选区，Home/End/Ctrl+A 与列表一致", async () => {
    await mountGrid(nineFilePage());

    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    fireEvent.keyDown(listbox(), { key: "ArrowRight", shiftKey: true });
    expect(screen.getByText("已选中 2 项")).toBeDefined();

    fireEvent.keyDown(listbox(), { key: "End" });
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-8");
    expect(screen.getByText("已选中 1 项")).toBeDefined();

    fireEvent.keyDown(listbox(), { key: "Home" });
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-0");

    fireEvent.keyDown(listbox(), { key: "a", ctrlKey: true });
    expect(screen.getByText("已选中 9 项")).toBeDefined();
  });

  it("Enter 打开目录、Backspace 返回，视图模式保持网格", async () => {
    await mountGrid();

    fireEvent.keyDown(listbox(), { key: "ArrowRight" });
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-0");
    fireEvent.keyDown(listbox(), { key: "Enter" });
    await screen.findByText("inside.txt");
    expect(document.querySelector('[data-view="grid"]')).not.toBeNull();

    fireEvent.keyDown(listbox(), { key: "Backspace" });
    await screen.findByText("共 3 项");
    expect(document.querySelector('[data-view="grid"]')).not.toBeNull();
  });

  it("F2 内联重命名提交（语义与列表一致）", async () => {
    const client = await mountGrid(nineFilePage());

    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-3");
    fireEvent.keyDown(listbox(), { key: "F2" });

    const input = await screen.findByLabelText("重命名");
    await userEvent.clear(input);
    await userEvent.type(input, "z.txt{Enter}");
    await waitFor(() => expect(client.renames).toHaveLength(1));
    expect(client.renames[0]?.newName).toBe("z.txt");
  });

  it("Del 删除到回收站（语义与列表一致）", async () => {
    const client = await mountGrid(nineFilePage());

    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    fireEvent.keyDown(listbox(), { key: "Delete" });
    await waitFor(() => expect(client.deletions).toHaveLength(1));
    expect(client.deletions[0]?.allowPermanent).toBe(false);
    expect(client.deletions[0]?.entries.map((entry) => entry.id)).toEqual(["file-q3"]);
  });

  it("点击选中、Esc 清除选区（语义与列表一致）", async () => {
    await mountGrid();

    fireEvent.click(cellOf("a.txt"));
    expect(cellOf("a.txt").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("已选中 1 项")).toBeDefined();

    fireEvent.keyDown(listbox(), { key: "Escape" });
    expect(cellOf("a.txt").getAttribute("aria-selected")).toBe("false");
  });
});

describe("网格缩略图（票 #128）", () => {
  it("只请求可见窗口；有缩略图时出图，无缩略图回类型字形", async () => {
    const client = createBrowserStub();
    client.thumbnailResult = {
      entryId: "file-a",
      width: 1,
      height: 1,
      rgba: [12, 34, 56, 255],
      isFallback: false,
    };
    render(<App client={client} />);
    await screen.findByText("共 3 项");

    // 列表态缩略图列未开启：不发请求。
    expect(client.thumbnailRequests).toEqual([]);

    await userEvent.click(screen.getByRole("button", { name: "网格视图" }));
    await waitFor(() => expect(client.thumbnailRequests).toHaveLength(3));
    // 可见窗口 3 个条目各请求一次，无重复。
    expect(new Set(client.thumbnailRequests).size).toBe(3);
    expect(document.querySelectorAll("[data-shell-thumbnail]")).toHaveLength(3);
  });

  it("负结果（isFallback）不再重试，渲染类型字形不闪空块", async () => {
    const client = createBrowserStub();
    client.thumbnailResult = {
      entryId: "file-a",
      width: 0,
      height: 0,
      rgba: [],
      isFallback: true,
    };
    await mountGrid(undefined, client);

    await waitFor(() => expect(client.thumbnailRequests).toHaveLength(3));
    expect(document.querySelector("[data-shell-thumbnail]")).toBeNull();

    // 回前台事件重新取图：已知负结果不进请求队列。
    const after = client.thumbnailRequests.length;
    client.emitThumbnailsInvalidated("restored");
    await flush();
    expect(client.thumbnailRequests).toHaveLength(after);
  });

  it("核心分页口径（--no-entry-icons）下网格同样不请求取图", async () => {
    window.__BUDDYX_NO_ENTRY_ICONS__ = true;
    const client = await mountGrid();

    await flush();
    expect(client.thumbnailRequests).toEqual([]);
    expect(client.iconRequests).toEqual([]);
    expect(document.querySelector("[data-shell-thumbnail]")).toBeNull();
  });
});

describe("网格与分页红线（ADR-0005 / 票 #128）", () => {
  it("10 万项目录仍分页：网格只拉可见窗口覆盖的页", async () => {
    const client = createBrowserStub();
    client.setLargeDirectory({ rootId: "drive-c", segments: ["Users"] }, 100_000);
    render(<App client={client} />);
    await screen.findByText("共 100,000 项");
    const listModeCalls = client.calls.length;

    await userEvent.click(screen.getByRole("button", { name: "网格视图" }));
    await flush();

    // 切到网格没有放大取数：可见窗口仍是第 0 页，且虚拟器按网格行数切窗。
    expect(client.calls.length).toBeLessThanOrEqual(listModeCalls + 1);
    expect(client.calls.every((request) => request.page.offset === 0)).toBe(true);
    expect(probe.count).toBe(Math.ceil(100_000 / DEFAULT_GRID_COLUMNS));
    const cells = gridCells();
    expect(cells).toHaveLength(DEFAULT_GRID_COLUMNS);
    expect(cells[0]?.getAttribute("aria-setsize")).toBe("100000");
    expect(cells[0]?.getAttribute("aria-posinset")).toBe("1");
  });

  it("占位文件与链接徽标在网格格内保留标识", async () => {
    await mountGrid({
      entries: [
        {
          id: "dir-docs",
          name: "docs",
          kind: "directory",
          sizeBytes: null,
          modifiedAtMs: 0,
          label: null,
          isPlaceholder: false,
          isSymlink: false,
        },
        {
          id: "file-cloud",
          name: "cloud.txt",
          kind: "file",
          sizeBytes: 1,
          modifiedAtMs: 0,
          label: null,
          isPlaceholder: true,
          isSymlink: false,
        },
        {
          id: "file-link",
          name: "link.txt",
          kind: "file",
          sizeBytes: 1,
          modifiedAtMs: 0,
          label: null,
          isPlaceholder: false,
          isSymlink: true,
        },
      ],
      total: 3,
      nextOffset: null,
      revision: "9999999999999999",
    });

    expect(screen.getByText("联机可用")).toBeDefined();
    expect(screen.getByText("链接")).toBeDefined();
  });
});
