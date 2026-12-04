// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub } from "./test/browserStub";

const { scrollToIndex } = vi.hoisted(() => ({ scrollToIndex: vi.fn() }));

/**
 * jsdom 没有布局：用「只渲染前 20 行」的替身绕过测量，并把 scrollToIndex
 * 换成可计数 spy，断言滚动来自键盘意图而非选区变化（票 #73）。
 */
vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("./test/virtualizerStub");
  return {
    useVirtualizer: ({ count }: { count: number }) => ({
      getVirtualItems: () =>
        Array.from({ length: Math.min(count, 20) }, (_, index) => virtualItem(index)),
      getTotalSize: () => virtualTotal(count),
      scrollToIndex,
      scrollToOffset: () => undefined,
    }),
  };
});

beforeEach(() => {
  scrollToIndex.mockClear();
});

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

async function mount(total?: number) {
  const client = createBrowserStub();
  if (total !== undefined) {
    client.setLargeDirectory({ rootId: "drive-c", segments: ["Users"] }, total);
  }
  render(<App client={client} />);
  await screen.findByRole("listbox");
  return client;
}

function listbox() {
  return screen.getByRole("listbox");
}

describe("光标滚动意图（票 #73）", () => {
  it("10 万项按 Ctrl+A：不滚动、不拉末页、选中数正确", async () => {
    const client = await mount(100_000);
    await waitFor(() => expect(screen.getByText(/共 100.{0,2}000 项/)).toBeDefined());

    const callsBefore = client.calls.length;
    scrollToIndex.mockClear();

    fireEvent.keyDown(window, { key: "a", ctrlKey: true });

    expect(scrollToIndex).not.toHaveBeenCalled();
    expect(client.calls).toHaveLength(callsBefore);
    expect(screen.getByText(/已选中 100.{0,2}000 项/)).toBeDefined();
  });

  it("方向键 / End / Home 仍把光标滚进视口", async () => {
    await mount();
    scrollToIndex.mockClear();

    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    expect(scrollToIndex).toHaveBeenLastCalledWith(0, { align: "auto" });

    fireEvent.keyDown(listbox(), { key: "End" });
    expect(scrollToIndex).toHaveBeenLastCalledWith(2, { align: "auto" });

    fireEvent.keyDown(listbox(), { key: "Home" });
    expect(scrollToIndex).toHaveBeenLastCalledWith(0, { align: "auto" });
    expect(scrollToIndex).toHaveBeenCalledTimes(3);
  });

  it("鼠标点击选中不滚动（右键选中走同一条机制）", async () => {
    await mount();
    scrollToIndex.mockClear();

    fireEvent.click(screen.getByText("a.txt"));

    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-1");
    expect(scrollToIndex).not.toHaveBeenCalled();
  });

  it("切回另一个标签不会重放该标签的滚动请求", async () => {
    await mount();

    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(2));

    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    scrollToIndex.mockClear();

    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      expect(screen.getAllByRole("tab")[0]?.getAttribute("aria-selected")).toBe("true");
    });
    expect(scrollToIndex).not.toHaveBeenCalled();
  });
});
