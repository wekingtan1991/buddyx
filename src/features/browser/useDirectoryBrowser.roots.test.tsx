// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import "../../i18n";
import { createBrowserStub } from "../../test/browserStub";
import { useDirectoryBrowser } from "./useDirectoryBrowser";

const USERS = { rootId: "drive-c", segments: ["Users"] };

const WITH_NEW_DRIVE = [
  { id: "drive-c", label: "C:", kind: "drive" },
  { id: "drive-d", label: "D:", kind: "drive" },
] as const;

async function mount() {
  const client = createBrowserStub();
  const view = renderHook(() => useDirectoryBrowser(client));
  await waitFor(() => {
    expect(view.result.current.state.total).toBe(3);
  });
  act(() => {
    view.result.current.panes[0]?.ensurePages(0, 0);
  });
  await waitFor(() => {
    expect(view.result.current.state.pages.get(0)).toBeDefined();
  });
  return { client, ...view };
}

describe("刷新根清单（票 #143）", () => {
  it("重拉后根清单更新，当前目录、历史与分页窗口都不动", async () => {
    const { client, result } = await mount();
    const before = result.current.state;
    const listingCallsBefore = client.calls.length;
    const homeCallsBefore = client.browserHomeCalls;
    client.home = { ...client.home, roots: [...WITH_NEW_DRIVE] };

    act(() => {
      result.current.refreshRoots();
    });

    await waitFor(() => {
      expect(result.current.state.roots.map((root) => root.id)).toEqual(["drive-c", "drive-d"]);
    });
    expect(client.browserHomeCalls).toBe(homeCallsBefore + 1);
    expect(result.current.target).toEqual(USERS);
    expect(result.current.state.history).toBe(before.history);
    expect(result.current.state.generation).toBe(before.generation);
    expect(result.current.state.pages).toBe(before.pages);
    // 刷新根不重新列目录：分页请求一条都不该多发。
    expect(client.calls.length).toBe(listingCallsBefore);
  });

  it("刷新落到全部标签：切回后台标签不会看到旧根", async () => {
    const { client, result } = await mount();
    const background = result.current.activeTabId;
    act(() => {
      result.current.newTab();
    });
    await waitFor(() => {
      expect(result.current.tabs).toHaveLength(2);
    });
    client.home = { ...client.home, roots: [...WITH_NEW_DRIVE] };

    act(() => {
      result.current.refreshRoots();
    });
    act(() => {
      result.current.activateTab(background);
    });

    await waitFor(() => {
      expect(result.current.state.roots.map((root) => root.id)).toEqual(["drive-c", "drive-d"]);
    });
  });

  it("重拉失败时保留旧根清单，并把错误交给统一错误出口", async () => {
    const { client, result } = await mount();
    client.failBrowserHome = { code: "IO_ERROR", messageKey: "ipc.error.ioError", params: {} };

    act(() => {
      result.current.refreshRoots();
    });

    await waitFor(() => {
      expect(result.current.operationError?.messageKey).toBe("ipc.error.ioError");
    });
    expect(result.current.state.roots.map((root) => root.id)).toEqual(["drive-c"]);
  });
});
