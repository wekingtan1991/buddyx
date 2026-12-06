// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import { createBrowserStub } from "./test/browserStub";

const { scrollToOffset } = vi.hoisted(() => ({ scrollToOffset: vi.fn() }));

/**
 * jsdom 没有布局：只渲染前 20 行，让滚动容器始终挂载可断言。
 *
 * 实例必须**跨渲染稳定**（票 #181）：真实 `useVirtualizer` 返回同一个实例，
 * 而每次渲染新建对象会让 `FileList` 里以 `virtualizer` 为依赖的落位 effect
 * 每帧都跑，把「同目录刷新不弹回顶部」测成随机的 0（票 #74 的被测行为被
 * mock 抖动掩盖）。这里用 `useMemo` 还原真实 hook 的稳定性。
 */
vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("./test/virtualizerStub");
  const React = await import("react");
  return {
    useVirtualizer: ({ count }: { count: number }) =>
      React.useMemo(
        () => ({
          getVirtualItems: () =>
            Array.from({ length: Math.min(count, 20) }, (_, index) => virtualItem(index)),
          getTotalSize: () => virtualTotal(count),
          scrollToIndex: () => undefined,
          scrollToOffset,
        }),
        [count],
      ),
  };
});

afterEach(() => {
  cleanup();
  scrollToOffset.mockClear();
});

const USERS = { rootId: "drive-c", segments: ["Users"] };

/** 排空挂载期被动副作用：慢机下布局落位会比 findByRole 晚一拍（181 号票）。 */
async function flushEffects() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("10 万项目录的同目录刷新（票 #74）", () => {
  it("外部变更时列表不卸载、不弹回顶部，内容更新", async () => {
    const client = createBrowserStub();
    client.setLargeDirectory(USERS, 100_000);
    render(<App client={client} />);

    const listbox = await screen.findByRole("listbox");
    // 先让挂载期的落位副作用跑完，再模拟用户滚动：否则那条 effect 可能晚一拍执行，
    // 把测试刚设的 3000 覆写回 0，红的是时序而不是被测行为。
    await waitFor(() => expect(screen.getByText(/共 100.{0,2}000 项/)).toBeDefined());
    await flushEffects();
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
      expect(screen.getByText(/共 100.{0,2}000 项/)).toBeDefined();
      // 刷新结束后滚动容器必须还是同一个：换节点就意味着位置从 DOM 上丢了。
      expect(screen.getByRole("listbox")).toBe(listbox);
    });
    // 落位由同一个滚动容器自己保留：刷新路径上不允许出现「滚回顶部」的落位调用。
    // 原断言要求「必须调用 scrollToOffset(3000)」，那其实是被不稳定 mock 逼出来的
    // 假象——真实 useVirtualizer 实例稳定，effect 不重跑也无需补一次落位（票 #181）。
    expect(screen.getByRole("listbox")).toBe(listbox);
    expect(scrollToOffset).not.toHaveBeenCalledWith(0);
    expect(listbox.scrollTop).toBe(3_000);
  });
});
