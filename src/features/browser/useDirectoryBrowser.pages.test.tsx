// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import "../../i18n";
import { createBrowserStub, targetKey } from "../../test/browserStub";
import { useDirectoryBrowser } from "./useDirectoryBrowser";

const USERS = { rootId: "drive-c", segments: ["Users"] };
const PAGE_ONE = `${targetKey(USERS.rootId, USERS.segments)}#1`;

async function mountLarge() {
  const client = createBrowserStub();
  client.setLargeDirectory(USERS, 100_000);
  const view = renderHook(() => useDirectoryBrowser(client));
  await waitFor(() => {
    expect(view.result.current.state.total).toBe(100_000);
  });
  act(() => {
    view.result.current.panes[0]?.ensurePages(0, 0);
  });
  await waitFor(() => {
    expect(view.result.current.state.pages.get(0)).toBeDefined();
  });
  return { client, ...view };
}

describe("失败页状态与按栏重试（票 #34 第 9 项）", () => {
  it("分页失败记进 failedPages，按栏重试清掉标记并重新拉取", async () => {
    const { client, result } = await mountLarge();
    expect(result.current.state.failedPages.size).toBe(0);

    client.failingPages.add(PAGE_ONE);
    act(() => {
      result.current.panes[0]?.ensurePages(200, 200);
    });
    await waitFor(() => {
      expect(result.current.state.failedPages.has(1)).toBe(true);
    });
    // 首屏已经有页：仍是 ready，只是可见窗口里有一页拉不回来。
    expect(result.current.state.phase).toBe("ready");

    const callsBefore = client.calls.length;
    client.failingPages.delete(PAGE_ONE);
    act(() => {
      result.current.panes[0]?.retryPages();
    });
    expect(result.current.state.failedPages.size).toBe(0);

    act(() => {
      result.current.panes[0]?.ensurePages(200, 200);
    });
    await waitFor(() => {
      expect(result.current.state.pages.get(1)).toBeDefined();
    });
    expect(client.calls.length).toBeGreaterThan(callsBefore);
  });

  it("重试只作用于本栏：另一栏的失败标记不受影响", async () => {
    const { client, result } = await mountLarge();
    act(() => {
      result.current.toggleSplit();
    });
    expect(result.current.panes).toHaveLength(2);
    const [leftTab, rightTab] = result.current.panes.map((pane) => pane.tabId);

    client.failingPages.add(PAGE_ONE);
    act(() => {
      result.current.panes[0]?.ensurePages(200, 200);
    });
    await waitFor(() => {
      const left = result.current.panes.find((pane) => pane.tabId === leftTab);
      expect(left?.state.failedPages.has(1)).toBe(true);
    });

    act(() => {
      const right = result.current.panes.find((pane) => pane.tabId === rightTab);
      right?.retryPages();
    });

    const left = result.current.panes.find((pane) => pane.tabId === leftTab);
    expect(left?.state.failedPages.has(1)).toBe(true);
  });

  it("顶层重试按 tabId 清桶：不会替非活动栏解封失败页（票 #61 收口 #34 遗留）", async () => {
    const { client, result } = await mountLarge();
    act(() => {
      result.current.toggleSplit();
    });
    const [leftTab, rightTab] = result.current.panes.map((pane) => pane.tabId);

    client.failingPages.add(PAGE_ONE);
    act(() => {
      result.current.panes[0]?.ensurePages(200, 200);
    });
    await waitFor(() => {
      const left = result.current.panes.find((pane) => pane.tabId === leftTab);
      expect(left?.state.failedPages.has(1)).toBe(true);
    });

    // 活动栏切到右栏；顶层重试只该清右栏的桶。
    act(() => {
      result.current.panes.find((pane) => pane.tabId === rightTab)?.activate();
    });
    act(() => {
      result.current.retry();
    });
    const callsAfterRetry = client.calls.length;

    // 左栏的失败桶还在：可见窗口再要这一页也不会重新发请求。
    act(() => {
      result.current.panes.find((pane) => pane.tabId === leftTab)?.ensurePages(200, 200);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.calls.length).toBe(callsAfterRetry);

    // 切回左栏再重试：桶被清掉，页面重新拉取成功。
    client.failingPages.delete(PAGE_ONE);
    act(() => {
      result.current.panes.find((pane) => pane.tabId === leftTab)?.activate();
    });
    act(() => {
      result.current.retry();
    });
    act(() => {
      result.current.panes.find((pane) => pane.tabId === leftTab)?.ensurePages(200, 200);
    });
    await waitFor(() => {
      const left = result.current.panes.find((pane) => pane.tabId === leftTab);
      expect(left?.state.pages.get(1)).toBeDefined();
    });
  });

  it("三栏各自持独立分页窗口与滚动位置（10 万项只进本栏的可见窗口）", async () => {
    const { result } = await mountLarge();
    act(() => {
      result.current.toggleSplit();
    });
    act(() => {
      result.current.addPane();
    });
    expect(result.current.panes).toHaveLength(3);
    const [firstTab, secondTab, thirdTab] = result.current.panes.map((pane) => pane.tabId);

    act(() => {
      result.current.panes[0]?.ensurePages(200, 200);
      result.current.panes[1]?.ensurePages(400, 400);
      result.current.panes[2]?.ensurePages(600, 600);
    });

    await waitFor(() => {
      const byId = new Map(result.current.panes.map((pane) => [pane.tabId, pane]));
      expect(byId.get(firstTab)?.state.pages.get(1)).toBeDefined();
      expect(byId.get(secondTab)?.state.pages.get(2)).toBeDefined();
      expect(byId.get(thirdTab)?.state.pages.get(3)).toBeDefined();
    });

    // 各栏只持自己请求的页：克隆栏没有继承活动栏的分页窗口。
    const byId = new Map(result.current.panes.map((pane) => [pane.tabId, pane]));
    expect(byId.get(secondTab)?.state.pages.has(1)).toBe(false);
    expect(byId.get(thirdTab)?.state.pages.has(2)).toBe(false);

    // 滚动位置按栏隔离：一栏滚动不改变另一栏的还原点。
    act(() => {
      result.current.panes[0]?.trackScroll(12);
    });
    expect(result.current.panes[0]?.readScroll()).toBe(12);
    expect(result.current.panes[1]?.readScroll()).toBe(0);
    expect(result.current.panes[2]?.readScroll()).toBe(0);
  });
});
