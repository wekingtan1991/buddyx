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
});
