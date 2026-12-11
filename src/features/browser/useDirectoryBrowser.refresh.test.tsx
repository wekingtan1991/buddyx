// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import "../../i18n";
import type { DirListingPage } from "../../ipc/contract";
import { createBrowserStub } from "../../test/browserStub";
import { useDirectoryBrowser, type KeyboardCommandEvent } from "./useDirectoryBrowser";

const USERS = { rootId: "drive-c", segments: ["Users"] };
const TOTAL = 100_000;

function key(value: string, init: Partial<KeyboardCommandEvent> = {}): KeyboardCommandEvent {
  return {
    key: value,
    altKey: false,
    ctrlKey: false,
    shiftKey: false,
    repeat: false,
    target: null,
    preventDefault: () => undefined,
    ...init,
  };
}

async function mountLarge() {
  const client = createBrowserStub();
  client.setLargeDirectory(USERS, TOTAL);
  const view = renderHook(() => useDirectoryBrowser(client));
  await waitFor(() => {
    expect(view.result.current.state.total).toBe(TOTAL);
  });
  act(() => {
    view.result.current.panes[0]?.ensurePages(0, 0);
  });
  await waitFor(() => {
    expect(view.result.current.state.pages.get(0)).toBeDefined();
  });
  return { client, ...view };
}

function emitChange(client: ReturnType<typeof createBrowserStub>) {
  client.emitDirectoryChange({ changed: [USERS], degraded: [] });
}

describe("同目录刷新不打断浏览（票 #74）", () => {
  it("换代重拉但不清页、不进加载态、不动选区", async () => {
    const { client, result } = await mountLarge();
    act(() => {
      result.current.onKeyDown(key("a", { ctrlKey: true }));
    });
    const before = result.current.state;
    const selectedBefore = result.current.selected;

    act(() => {
      emitChange(client);
    });
    const refreshed = result.current.state;

    expect(refreshed.generation).toBe(before.generation + 1);
    expect(refreshed.total).toBe(before.total);
    expect(refreshed.phase).toBe("ready");
    expect(refreshed.pages.size).toBe(before.pages.size);
    expect(refreshed.pages.get(0)?.generation).toBe(before.generation);
    expect(result.current.selected).toBe(selectedBefore);
    expect(refreshed.revision).toBe(before.revision);

    const callsBefore = client.calls.length;
    act(() => {
      result.current.panes[0]?.ensurePages(0, 0);
    });
    expect(client.calls.length).toBe(callsBefore + 1);
    await waitFor(() => {
      expect(result.current.state.pages.get(0)?.generation).toBe(refreshed.generation);
    });
    // 替身里指纹没变：行号仍然对得上，选区不该被无谓清空。
    expect(result.current.selected).toBe(TOTAL);
  });

  it("刷新在途的多次事件只补一次，不出现 generation 追赶循环", async () => {
    const { client, result } = await mountLarge();
    const generation = result.current.state.generation;
    const callsBefore = client.calls.length;

    act(() => {
      emitChange(client);
      emitChange(client);
      emitChange(client);
    });
    expect(result.current.state.generation).toBe(generation + 1);

    act(() => {
      result.current.panes[0]?.ensurePages(0, 0);
    });
    await waitFor(() => {
      expect(result.current.state.generation).toBe(generation + 2);
    });
    act(() => {
      result.current.panes[0]?.ensurePages(0, 0);
    });
    expect(client.calls.length).toBe(callsBefore + 2);
    expect(result.current.state.generation).toBe(generation + 2);
  });

  it("新页指纹变了就清空选区，没变就保留", async () => {
    const client = createBrowserStub();
    const view = renderHook(() => useDirectoryBrowser(client));
    await waitFor(() => {
      expect(view.result.current.state.total).toBe(3);
    });
    act(() => {
      view.result.current.onKeyDown(key("a", { ctrlKey: true }));
    });
    expect(view.result.current.selected).toBe(3);

    const changed: DirListingPage = {
      entries: [
        {
          id: "file-new",
          name: "new.txt",
          kind: "file",
          sizeBytes: 1,
          modifiedAtMs: null,
          label: null,
          isPlaceholder: false,
          isSymlink: false,
        },
      ],
      total: 1,
      nextOffset: null,
      revision: "bbbbbbbbbbbbbbbb",
    };
    client.setDirectoryPage(USERS, changed);

    act(() => {
      emitChange(client);
    });
    // 换代瞬间选区还在：此时没有新页可比，不该抢先清掉。
    expect(view.result.current.selected).toBe(3);
    act(() => {
      view.result.current.panes[0]?.ensurePages(0, 0);
    });
    await waitFor(() => {
      expect(view.result.current.state.revision).toBe(changed.revision);
    });
    expect(view.result.current.selected).toBe(0);
    expect(view.result.current.state.total).toBe(1);
  });

  it("Ctrl+R 手动刷新：拦默认行为、换代重拉、顺带重试降级的监听", async () => {
    const { client, result } = await mountLarge();
    const generation = result.current.state.generation;
    const watchesBefore = client.watchRequests.length;
    let prevented = false;

    act(() => {
      result.current.onKeyDown(
        key("r", {
          ctrlKey: true,
          preventDefault: () => {
            prevented = true;
          },
        }),
      );
    });

    // WebView2 的默认重载必须先拦下，否则整页刷新会丢会话状态。
    expect(prevented).toBe(true);
    expect(result.current.state.generation).toBe(generation + 1);
    // 同目录刷新口径（票 #74）：不清页、不进加载态、不动滚动位置。
    expect(result.current.state.phase).toBe("ready");
    expect(result.current.state.pages.size).toBeGreaterThan(0);
    await waitFor(() => {
      expect(client.watchRequests.length).toBeGreaterThan(watchesBefore);
    });
  });

  it("F5/F6 仍是跨栏搬运，不会变成刷新（票 #34 第 2 项）", async () => {
    const { result } = await mountLarge();
    const generation = result.current.state.generation;

    act(() => {
      result.current.onKeyDown(key("F5"));
    });
    act(() => {
      result.current.onKeyDown(key("F6"));
    });

    expect(result.current.state.generation).toBe(generation);
  });

  it("切回后台标签时刷新列表，别显示已经删掉的文件（票 #34 第 3 项）", async () => {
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

    const backgroundTab = view.result.current.activeTabId;
    act(() => {
      view.result.current.newTab();
    });
    await waitFor(() => {
      expect(view.result.current.tabs).toHaveLength(2);
    });
    expect(view.result.current.activeTabId).not.toBe(backgroundTab);

    // 后台标签停在前台时，磁盘上的文件被删掉了。
    const changed: DirListingPage = {
      entries: [
        {
          id: "file-only",
          name: "only.txt",
          kind: "file",
          sizeBytes: 1,
          modifiedAtMs: null,
          label: null,
          isPlaceholder: false,
          isSymlink: false,
        },
      ],
      total: 1,
      nextOffset: null,
      revision: "cccccccccccccccc",
    };
    client.setDirectoryPage(USERS, changed);

    act(() => {
      view.result.current.activateTab(backgroundTab);
    });
    // FileList 挂载时按当前 generation 补齐可见窗口。
    act(() => {
      view.result.current.panes[0]?.ensurePages(0, 0);
    });

    await waitFor(() => {
      expect(view.result.current.state.total).toBe(1);
    });
    expect(view.result.current.state.pages.get(0)?.entries[0]?.name).toBe("only.txt");
  });
});
