// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub } from "./test/browserStub";
import type { DragInSummary } from "./ipc/contract";

/** jsdom 量不到视口：与分屏测试同款替身，把已渲染行全部给出来。 */
vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("./test/virtualizerStub");
  return {
    useVirtualizer: ({ count }: { count: number }) => ({
      getVirtualItems: () =>
        Array.from({ length: Math.min(count, 20) }, (_, index) => virtualItem(index)),
      getTotalSize: () => virtualTotal(count),
      scrollToIndex: () => undefined,
      scrollToOffset: () => undefined,
    }),
  };
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

const USERS = { rootId: "drive-c", segments: ["Users"] };

function summaryAt(x: number, y: number, handles: string[] = ["h-1", "h-2"]): DragInSummary {
  return {
    handles,
    count: handles.length,
    names: handles.map((_, index) => `拖入-${index}.txt`),
    containsDirectory: false,
    crossVolume: false,
    position: { x, y },
    suggestedEffect: "copy",
  };
}

/**
 * jsdom 无布局：把列表容器的矩形按测试需要给出（spy 落在 HTMLElement
 * prototype，与 #177 的宽度注入同口径）。用 data-pane-tab-id 区分多栏。
 */
function stubPaneRects(rects: { tabId: string; left: number; width: number }[]): void {
  const byTab = new Map(rects.map((rect) => [rect.tabId, rect]));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const tabId = this.dataset.paneTabId ?? "";
    const rect = byTab.get(tabId);
    if (rect) {
      return {
        left: rect.left,
        top: 0,
        right: rect.left + rect.width,
        bottom: 600,
        width: rect.width,
        height: 600,
        x: rect.left,
        y: 0,
        toJSON: () => undefined,
      };
    }
    return {
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => undefined,
    };
  });
}

async function mount() {
  const client = createBrowserStub();
  render(<App client={client} />);
  await screen.findByText("共 3 项");
  return client;
}

function paneTabId(): string {
  const listbox = screen.getAllByRole("listbox")[0];
  const tabId = listbox.getAttribute("data-pane-tab-id") ?? "";
  if (!tabId) {
    throw new Error("找不到栏标识");
  }
  return tabId;
}

describe("外部拖入接线（票 #225）", () => {
  it("悬停命中栏高亮，离开 / 落点出界清高亮", async () => {
    const client = await mount();
    stubPaneRects([{ tabId: paneTabId(), left: 0, width: 800 }]);
    const listbox = screen.getAllByRole("listbox")[0];

    // 物理像素（devicePixelRatio=1 时等于逻辑像素）：栏内 → 高亮。
    client.emitDragOver({ position: { x: 400, y: 300 } });
    await waitFor(() => expect(listbox.getAttribute("data-drag-over")).toBe("true"));
    expect(listbox.className).toContain("ring-accent-strong");

    // 拖出栏外（侧栏 / 标题栏落点）不高亮。
    client.emitDragOver({ position: { x: 5000, y: 300 } });
    await waitFor(() => expect(listbox.getAttribute("data-drag-over")).toBeNull());

    // 离开窗口（Leave 转发 null）同样清高亮。
    client.emitDragOver({ position: { x: 400, y: 300 } });
    await waitFor(() => expect(listbox.getAttribute("data-drag-over")).toBe("true"));
    client.emitDragOver({ position: null });
    await waitFor(() => expect(listbox.getAttribute("data-drag-over")).toBeNull());
  });

  it("摘要命中栏 → dropPaths 带该栏当前目录 + 句柄 + copy 效果；未命中不调", async () => {
    const client = await mount();
    stubPaneRects([{ tabId: paneTabId(), left: 0, width: 800 }]);

    // 落点在栏内：目的地是该栏正在浏览的 USERS，句柄原样回传；jsdom 无
    // Ctrl 键按下 → 效果按默认复制（票 #207）。
    client.emitDragInSummary(summaryAt(400, 300));
    await waitFor(() => expect(client.dropPathsRequests).toHaveLength(1));
    const request = client.dropPathsRequests[0];
    expect(request.destination).toEqual(USERS);
    expect(request.handles).toEqual(["h-1", "h-2"]);
    expect(request.effect).toBe("copy");
    expect(request.operationId).toMatch(/^drop-/);
    // 路径零过前端：请求体只有句柄与逻辑目标（coding-standards §7）。
    expect(JSON.stringify(request)).not.toContain("C:");
    expect(JSON.stringify(request)).not.toContain("\\");

    // 落点未命中任何栏（空白 / 侧栏）：忽略，不发请求。
    client.emitDragInSummary(summaryAt(5000, 300));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.dropPathsRequests).toHaveLength(1);
  });

  it("drop 时刻 Ctrl 按下 → effect=move；失焦清零后回落 copy", async () => {
    const client = await mount();
    stubPaneRects([{ tabId: paneTabId(), left: 0, width: 800 }]);

    fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
    client.emitDragInSummary(summaryAt(400, 300));
    await waitFor(() => expect(client.dropPathsRequests).toHaveLength(1));
    expect(client.dropPathsRequests[0].effect).toBe("move");

    // 拖入期间失焦（键位态被清零）再落 → 回落为复制，不误移文件。
    fireEvent.blur(window);
    client.emitDragInSummary(summaryAt(400, 300));
    await waitFor(() => expect(client.dropPathsRequests).toHaveLength(2));
    expect(client.dropPathsRequests[1].effect).toBe("copy");
  });
});
