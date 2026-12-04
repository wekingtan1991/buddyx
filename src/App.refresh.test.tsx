// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import { createBrowserStub } from "./test/browserStub";

const { scrollToOffset } = vi.hoisted(() => ({ scrollToOffset: vi.fn() }));

/** jsdom 没有布局：只渲染前 20 行，让滚动容器始终挂载可断言。 */
vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("./test/virtualizerStub");
  return {
    useVirtualizer: ({ count }: { count: number }) => ({
      getVirtualItems: () =>
        Array.from({ length: Math.min(count, 20) }, (_, index) => virtualItem(index)),
      getTotalSize: () => virtualTotal(count),
      scrollToIndex: () => undefined,
      scrollToOffset,
    }),
  };
});

afterEach(() => {
  cleanup();
  scrollToOffset.mockClear();
});

const USERS = { rootId: "drive-c", segments: ["Users"] };

describe("10 万项目录的同目录刷新（票 #74）", () => {
  it("外部变更时列表不卸载、不弹回顶部，内容更新", async () => {
    const client = createBrowserStub();
    client.setLargeDirectory(USERS, 100_000);
    render(<App client={client} />);

    const listbox = await screen.findByRole("listbox");
    // jsdom 没有布局，scrollTop 会被当成 0：用可写属性模拟用户滚到 3000px。
    Object.defineProperty(listbox, "scrollTop", { writable: true, value: 3_000 });
    fireEvent.scroll(listbox);
    expect(listbox.scrollTop).toBe(3_000);
    scrollToOffset.mockClear();

    const callsBefore = client.calls.length;
    client.emitDirectoryChange({ changed: [USERS], degraded: [] });

    // 刷新不进加载态：同一个滚动容器从头到尾都在，位置也没被改成 0。
    expect(screen.getByRole("listbox")).toBe(listbox);
    expect(listbox.scrollTop).toBe(3_000);

    await waitFor(() => {
      expect(client.calls.length).toBeGreaterThan(callsBefore);
      // 虚拟列表只认 scrollToOffset：刷新后的落位必须是原位置，不是 0。
      expect(scrollToOffset).toHaveBeenCalledWith(3_000);
    });
    expect(screen.getByRole("listbox")).toBe(listbox);
    expect(scrollToOffset).not.toHaveBeenCalledWith(0);
    expect(screen.getByText(/共 100.{0,2}000 项/)).toBeDefined();
  });
});
