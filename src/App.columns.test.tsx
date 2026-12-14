// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { DEFAULT_PREFERENCES } from "./features/settings/preferences";
import { createBrowserStub } from "./test/browserStub";

// 虚拟器替身：列视图每列只挂首行，行为与 FileList.test 同策略。
vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("./test/virtualizerStub");
  return {
    useVirtualizer: ({ count }: { count: number }) => ({
      getVirtualItems: () => Array.from({ length: count }, (_, index) => virtualItem(index)),
      getTotalSize: () => virtualTotal(count),
      scrollToIndex: () => undefined,
      scrollToOffset: () => undefined,
    }),
  };
});

// jsdom 没有 ResizeObserver / IntersectionObserver：列视图按“全部可见”回落。
vi.stubGlobal("ResizeObserver", undefined);
vi.stubGlobal("IntersectionObserver", undefined);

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

afterEach(async () => {
  cleanup();
  delete window.__BUDDYX_NO_ENTRY_ICONS__;
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

async function mountColumns() {
  const client = createBrowserStub();
  render(<App client={client} />);
  await screen.findByText("共 3 项");
  await userEvent.click(screen.getByRole("button", { name: "列视图" }));
  await screen.findByRole("listbox");
  return client;
}

function columnCount(): number {
  return document.querySelectorAll("[data-column-index]").length;
}

function activeListbox(): HTMLElement {
  const listboxes = [...document.querySelectorAll<HTMLElement>('[role="listbox"]')];
  const active = listboxes.find((node) => node.dataset.paneTabId === "tab-1");
  if (!active) {
    throw new Error("找不到活动列 listbox");
  }
  return active;
}

function rowByName(name: string): HTMLElement {
  const label = screen.getAllByText(name).find((node) => node.closest("[data-entry-index]"));
  const row = label?.closest<HTMLElement>("[data-entry-index]");
  if (!row) {
    throw new Error(`找不到行 ${name}`);
  }
  return row;
}

describe("列视图（票 #126）", () => {
  it("三态切换：列视图渲染单列，列头是目录名", async () => {
    await mountColumns();
    expect(document.querySelector('[data-view="columns"]')).not.toBeNull();
    expect(columnCount()).toBe(1);
    expect(document.querySelector('[data-column-active="true"]')?.textContent).toContain("Users");
  });

  it("单击文件夹展开下一列；展开源低高亮、非活动列不强选中", async () => {
    await mountColumns();
    await userEvent.click(rowByName("docs"));
    await waitFor(() => expect(columnCount()).toBe(2));
    await screen.findByText("inside.txt");

    const sourceRow = rowByName("docs");
    expect(sourceRow.dataset.expandSource).toBe("true");
    expect(sourceRow.getAttribute("aria-selected")).toBe("false");

    // 第二列是活动列：没有初始选中项，listbox 可接焦。
    expect(activeListbox().dataset.paneTabId).toBe("tab-1");
    expect(activeListbox().getAttribute("tabindex")).toBe("0");
  });

  it("←/→ 切列、Enter 展开、Backspace 退列，焦点跟活动列走", async () => {
    await mountColumns();
    await userEvent.click(rowByName("docs"));
    await screen.findByText("inside.txt");

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    await waitFor(() => expect(rowByName("docs").getAttribute("aria-selected")).toBe("true"));
    expect(document.activeElement).toBe(activeListbox());

    fireEvent.keyDown(window, { key: "ArrowRight" });
    await screen.findByText("inside.txt");
    expect(document.activeElement).toBe(activeListbox());

    fireEvent.keyDown(window, { key: "Backspace" });
    await waitFor(() => expect(columnCount()).toBe(1));
    expect(document.activeElement).toBe(activeListbox());
  });

  it("键盘 Enter 展开文件夹（不再替换当前目录）", async () => {
    await mountColumns();
    fireEvent.keyDown(window, { key: "ArrowDown" });
    await waitFor(() => expect(rowByName("docs").getAttribute("aria-selected")).toBe("true"));
    fireEvent.keyDown(window, { key: "Enter" });
    await waitFor(() => expect(columnCount()).toBe(2));
    await screen.findByText("inside.txt");
    expect(document.querySelector('[data-column-active="true"]')?.textContent).toContain("docs");
  });

  it("双击文件走 openEntry，不展开列", async () => {
    const client = await mountColumns();
    fireEvent.doubleClick(rowByName("a.txt"));
    await waitFor(() => expect(client.openRequests).toHaveLength(1));
    expect(client.openRequests[0]).toEqual({
      target: { rootId: "drive-c", segments: ["Users"] },
      entry: { id: "file-a", name: "a.txt" },
    });
    expect(columnCount()).toBe(1);
  });

  it("双击文件夹与单击同一条展开路径", async () => {
    await mountColumns();
    fireEvent.doubleClick(rowByName("docs"));
    await waitFor(() => expect(columnCount()).toBe(2));
    await screen.findByText("inside.txt");
  });

  it("视口外非活动列只留骨架，不挂虚拟列表", async () => {
    class HiddenIntersectionObserver {
      constructor(
        private readonly callback: (
          entries: { isIntersecting: boolean; target: Element }[],
        ) => void,
      ) {}
      observe(node: Element) {
        this.callback([{ isIntersecting: false, target: node }]);
      }
      disconnect() {
        return;
      }
    }
    vi.stubGlobal("IntersectionObserver", HiddenIntersectionObserver);
    try {
      await mountColumns();
      await userEvent.click(rowByName("docs"));
      await waitFor(() => expect(columnCount()).toBe(2));
      await screen.findByText("inside.txt");
      // 父列被 IO 判为视口外：listbox 卸载，只剩列头 + 骨架；活动子列仍在。
      expect(document.querySelectorAll('[role="listbox"]')).toHaveLength(1);
    } finally {
      vi.stubGlobal("IntersectionObserver", undefined);
    }
  });

  it("右键非活动列：先激活并选中该列，再开菜单", async () => {
    await mountColumns();
    await userEvent.click(rowByName("docs"));
    await screen.findByText("inside.txt");
    expect(columnCount()).toBe(2);

    fireEvent.contextMenu(rowByName("a.txt"));
    await screen.findByRole("menu");
    await waitFor(() =>
      expect(document.querySelector('[data-column-active="true"]')?.textContent).toContain("Users"),
    );
    expect(rowByName("a.txt").getAttribute("aria-selected")).toBe("true");
    expect(columnCount()).toBe(2);
  });

  it("与 pane 状态机共存：F5 用活动列的选区与目标跨栏复制", async () => {
    const client = await mountColumns();
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitFor(() => expect(document.querySelectorAll('[role="tabpanel"]')).toHaveLength(2));
    await waitFor(() => expect(screen.getAllByText("a.txt")).toHaveLength(2));

    const paneAt = (index: number): HTMLElement => {
      const pane = document.querySelectorAll<HTMLElement>('[role="tabpanel"]')[index];
      if (!pane) {
        throw new Error(`pane ${index} 不存在`);
      }
      return pane;
    };
    const rowInPane = (paneIndex: number, name: string): HTMLElement => {
      const label = [...paneAt(paneIndex).querySelectorAll("*")].find(
        (node) => node.textContent === name && node.closest("[data-entry-index]"),
      );
      const row = label?.closest<HTMLElement>("[data-entry-index]");
      if (!row) {
        throw new Error(`pane ${paneIndex} 找不到行 ${name}`);
      }
      return row;
    };

    await userEvent.click(rowInPane(0, "docs"));
    await waitFor(() => expect(paneAt(0).textContent).toContain("inside.txt"));
    await userEvent.click(rowInPane(0, "inside.txt"));
    fireEvent.keyDown(window, { key: "F5" });

    await waitFor(() => expect(client.operations).toHaveLength(1));
    const copy = client.operations[0];
    expect(copy?.kind).toBe("copy");
    expect(copy?.source).toEqual({ rootId: "drive-c", segments: ["Users", "docs"] });
    expect(copy?.destination).toEqual({ rootId: "drive-c", segments: ["Users"] });
    expect(copy?.entries).toEqual([{ id: "file-inside", name: "inside.txt" }]);
  });

  it("Alt+← 仍走历史导航，列链回到单列", async () => {
    await mountColumns();
    await userEvent.click(rowByName("docs"));
    await screen.findByText("inside.txt");
    expect(columnCount()).toBe(2);

    fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
    await waitFor(() => expect(columnCount()).toBe(1));
    expect(document.querySelector('[data-column-active="true"]')?.textContent).toContain("Users");
  });

  it("defaultView=columns 启动即列视图", async () => {
    const client = createBrowserStub();
    render(
      <App
        client={client}
        initialPreferences={{ ...DEFAULT_PREFERENCES, defaultView: "columns" }}
      />,
    );
    await screen.findByText("共 3 项");
    await waitFor(() => expect(document.querySelector('[data-view="columns"]')).not.toBeNull());
    expect(columnCount()).toBe(1);
  });
});
