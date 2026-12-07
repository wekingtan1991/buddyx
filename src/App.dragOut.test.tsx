// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub, type StubIpcClient } from "./test/browserStub";

/**
 * 对外拖出（票 205）的 jsdom 用例：拖拽中指针越出视口边界即交给
 * `start_drag`（恒 COPY，只传逻辑标识）；窗口内松手仍是内部拖拽语义。
 * Ctrl+C（AC8）在应用内复制的同时尽力写 OS 剪贴板。
 */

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

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

const USERS = { rootId: "drive-c", segments: ["Users"] };

async function mount(): Promise<StubIpcClient> {
  const client = createBrowserStub();
  render(<App client={client} />);
  await screen.findByText("共 3 项");
  return client;
}

function row(name: string): HTMLElement {
  const node = screen.getByText(name).closest('[role="option"]');
  if (!(node instanceof HTMLElement)) {
    throw new Error(`找不到行 ${name}`);
  }
  return node;
}

function copyMenuItem(): HTMLElement {
  const node = screen.getByRole("menu").querySelector('[data-context-action="copy"]');
  if (!(node instanceof HTMLElement)) {
    throw new Error("找不到「复制」菜单项");
  }
  return node;
}

function ghost(): Element | null {
  return document.querySelector('[data-pane-drag-ghost="true"]');
}

/** 让 start_drag / copy_entries_to_clipboard 这类 promise 链跑完再断言。 */
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("对外拖出（票 205）", () => {
  it("单栏拖拽越出视口：源选择交给 start_drag，拖拽态结束且不重复交棒", async () => {
    const client = await mount();

    fireEvent.pointerDown(row("a.txt"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    // 位移 20px > 阈值：进入拖拽态，自绘拖影出现。
    fireEvent.pointerMove(document, { clientX: 30, clientY: 11, pointerId: 1 });
    expect(ghost()).not.toBeNull();
    // jsdom 视口 1024×768：clientX 2000 已越界 = 拖去外部应用。
    fireEvent.pointerMove(document, { clientX: 2000, clientY: 11, pointerId: 1 });
    await flush();

    // 只传逻辑目标与条目 id，永不传路径（coding-standards §7）。
    expect(client.dragRequests).toEqual([
      { source: USERS, entries: [{ id: "file-a", name: "a.txt" }], range: null },
    ]);
    // 内部拖拽态已结束：拖影消失，窗口外的后续移动不再交棒。
    expect(ghost()).toBeNull();
    fireEvent.pointerMove(document, { clientX: 2100, clientY: 12, pointerId: 1 });
    await flush();
    expect(client.dragRequests).toHaveLength(1);
  });

  it("窗口内拖拽松手（无落点栏）：静默取消，不触发对外拖出", async () => {
    const client = await mount();

    fireEvent.pointerDown(row("a.txt"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(document, { clientX: 30, clientY: 11, pointerId: 1 });
    fireEvent.pointerMove(document, { clientX: 500, clientY: 200, pointerId: 1 });
    fireEvent.pointerUp(document, { clientX: 500, clientY: 200, pointerId: 1 });
    await flush();

    expect(client.dragRequests).toHaveLength(0);
    expect(ghost()).toBeNull();
  });

  it("按住未过阈值就出界：那一次移动不交棒，松手仍是普通点击", async () => {
    const client = await mount();

    fireEvent.pointerDown(row("a.txt"), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    // 一步跨出视口：交棒判定读的是事件前的 pressing 态，不触发。
    fireEvent.pointerMove(document, { clientX: 2000, clientY: 10, pointerId: 1 });
    await flush();
    expect(client.dragRequests).toHaveLength(0);
    fireEvent.pointerUp(document, { clientX: 2000, clientY: 10, pointerId: 1 });
    await flush();
    expect(client.dragRequests).toHaveLength(0);
  });

  it("Ctrl+C 等价的复制：应用内剪贴板生效的同时写 OS 剪贴板", async () => {
    const client = await mount();

    // 右键未选中的行会先选中它；菜单「复制」= copySelection()（AC8 键盘等价）。
    fireEvent.contextMenu(row("a.txt"), { clientX: 40, clientY: 60 });
    fireEvent.click(copyMenuItem());
    await flush();

    expect(client.clipboardRequests).toEqual([
      { source: USERS, entries: [{ id: "file-a", name: "a.txt" }], range: null },
    ]);
  });

  it("OS 剪贴板写入失败：应用内复制不受影响，横幅给出可见提示", async () => {
    const client = await mount();
    client.osClipboardSucceeds = false;

    fireEvent.contextMenu(row("a.txt"), { clientX: 40, clientY: 60 });
    fireEvent.click(copyMenuItem());
    await flush();

    expect(await screen.findByText("应用内复制已生效，但写系统剪贴板失败。")).toBeDefined();
  });
});
