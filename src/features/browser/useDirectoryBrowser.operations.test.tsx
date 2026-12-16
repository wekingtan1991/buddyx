// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

// 控制器用 useTranslation 取本地化文案，测试里先初始化 i18n 实例。
import "../../i18n";
import type { OperationProgress } from "../../ipc/contract";
import { createBrowserStub } from "../../test/browserStub";
import { useDirectoryBrowser, type KeyboardCommandEvent } from "./useDirectoryBrowser";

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

function progressSnapshot(
  operationId: string,
  state: OperationProgress["state"],
  completed: number,
): OperationProgress {
  return {
    operationId,
    kind: "copy",
    state,
    completed,
    failed: 0,
    total: 1,
    currentName: state === "running" ? "a.txt" : "",
    failures: [],
    undoDegraded: false,
  };
}

async function mountBrowser() {
  const client = createBrowserStub();
  const view = renderHook(() => useDirectoryBrowser(client));
  await waitFor(() => {
    expect(view.result.current.state.total).toBe(3);
  });
  return { client, ...view };
}

describe("浏览控制器的文件操作", () => {
  it("Ctrl+C 记录剪贴板但不提交 Transaction", async () => {
    const { client, result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("c", { ctrlKey: true }));
    });

    expect(result.current.hasClipboard).toBe(true);
    expect(result.current.clipboardKind).toBe("copy");
    expect(client.operations).toHaveLength(0);
  });

  it("Ctrl+Shift+C 走后端复制路径：请求无路径、不进文件操作剪贴板（票 #200）", async () => {
    const { client, result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("c", { ctrlKey: true, shiftKey: true }));
    });

    await waitFor(() => expect(client.pathRequests).toHaveLength(1));
    expect(result.current.hasClipboard).toBe(false);
    expect(result.current.clipboardKind).toBe(null);
    expect(JSON.stringify(client.pathRequests[0])).not.toContain("path");
  });

  it("Ctrl+X 记录 move 类型", async () => {
    const { result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("x", { ctrlKey: true }));
    });

    expect(result.current.clipboardKind).toBe("move");
  });

  it("Ctrl+X 写 OS 剪贴板剪切声明（票 #336）", async () => {
    const { client, result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("x", { ctrlKey: true }));
    });

    expect(result.current.clipboardKind).toBe("move");
    await waitFor(() => {
      expect(client.cutRequests).toHaveLength(1);
    });
    // 请求与复制同形：只传源目标与条目 id，不夹带路径（coding-standards §7）。
    const request = client.cutRequests[0];
    expect(request?.source).toEqual({ rootId: "drive-c", segments: ["Users"] });
    expect(request?.entries).toEqual([{ id: "file-a", name: "a.txt" }]);
    expect(JSON.stringify(client.cutRequests)).not.toContain("C:\\");
    // 剪切走独立命令，不串进复制请求清单。
    expect(client.clipboardRequests).toHaveLength(0);
  });

  it("Ctrl+V 只提交逻辑目标与条目 id，不夹带路径", async () => {
    const { client, result } = await mountBrowser();

    // 从 C:\Users 复制 a.txt（第 2 行），用 controller 直接导航到 docs 再粘贴。
    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("c", { ctrlKey: true }));
    });
    act(() => {
      result.current.navigateTo({ rootId: "drive-c", segments: ["Users", "docs"] });
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });

    act(() => {
      result.current.onKeyDown(key("v", { ctrlKey: true }));
    });

    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
    const request = client.operations[0];
    expect(request?.kind).toBe("copy");
    expect(request?.source).toEqual({ rootId: "drive-c", segments: ["Users"] });
    expect(request?.destination).toEqual({ rootId: "drive-c", segments: ["Users", "docs"] });
    expect(request?.entries).toEqual([{ id: "file-a", name: "a.txt" }]);
    const serialized = JSON.stringify(request);
    expect(serialized).not.toContain("C:\\");
  });

  it("同目录粘贴不提交操作", async () => {
    const { client, result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("c", { ctrlKey: true }));
    });
    act(() => {
      result.current.onKeyDown(key("v", { ctrlKey: true }));
    });

    expect(client.operations).toHaveLength(0);
  });

  it("剪切后立即粘贴，载荷仍是 move 且不会带旧目标", async () => {
    const { client, result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("x", { ctrlKey: true }));
    });
    act(() => {
      result.current.navigateTo({ rootId: "drive-c", segments: ["Users", "docs"] });
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });

    act(() => {
      result.current.onKeyDown(key("v", { ctrlKey: true }));
    });

    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
    expect(client.operations[0]?.kind).toBe("move");
  });

  it("OS 剪贴板有文件载荷时 Ctrl+V 优先走 paste_entries_from_clipboard（票 #336）", async () => {
    const { client, result } = await mountBrowser();
    client.osClipboardHasFiles = true;
    client.clipboardPasteOutcome = { operationId: "op-paste-os", total: 2, effect: "copy" };
    // 挂载时的初查已过，手动派发 focus 触发快查刷新；等 hasClipboard 翻真再操作。
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => {
      expect(result.current.hasClipboard).toBe(true);
    });

    act(() => {
      result.current.navigateTo({ rootId: "drive-c", segments: ["Users", "docs"] });
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });

    act(() => {
      result.current.onKeyDown(key("v", { ctrlKey: true }));
    });

    await waitFor(() => {
      expect(client.pasteRequests).toHaveLength(1);
    });
    // 请求只带 Transaction 标识与逻辑目标，不夹带路径（coding-standards §7）。
    const request = client.pasteRequests[0];
    expect(request?.destination).toEqual({ rootId: "drive-c", segments: ["Users", "docs"] });
    expect(request?.operationId).toMatch(/^paste-/);
    expect(JSON.stringify(request)).not.toContain("C:\\");
    // OS 载荷受理成功：不再回退应用内载荷。
    expect(client.operations).toHaveLength(0);
  });

  it("OS 粘贴受理成功后清掉应用内旧载荷（票 #336）", async () => {
    const { client, result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("c", { ctrlKey: true }));
    });
    expect(result.current.clipboardKind).toBe("copy");

    // 焦点回窗口触发快查刷新，模拟「在别的程序里复制过」。
    client.osClipboardHasFiles = true;
    client.clipboardPasteOutcome = { operationId: "op-paste-os", total: 1, effect: "move" };
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => {
      expect(result.current.hasClipboard).toBe(true);
    });

    act(() => {
      result.current.navigateTo({ rootId: "drive-c", segments: ["Users", "docs"] });
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });

    act(() => {
      result.current.onKeyDown(key("v", { ctrlKey: true }));
    });

    await waitFor(() => {
      expect(client.pasteRequests).toHaveLength(1);
    });
    await waitFor(() => {
      expect(result.current.clipboardKind).toBe(null);
    });
    expect(client.operations).toHaveLength(0);
  });

  it("OS 载荷回执 total=0 时回退应用内载荷（票 #336）", async () => {
    const { client, result } = await mountBrowser();
    // 快查为真但后端回 total=0（载荷已失效 / 来源就是落点本身）。
    client.osClipboardHasFiles = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => {
      expect(result.current.hasClipboard).toBe(true);
    });

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("c", { ctrlKey: true }));
    });
    act(() => {
      result.current.navigateTo({ rootId: "drive-c", segments: ["Users", "docs"] });
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });

    act(() => {
      result.current.onKeyDown(key("v", { ctrlKey: true }));
    });

    await waitFor(() => {
      expect(client.pasteRequests).toHaveLength(1);
    });
    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
    expect(client.operations[0]?.kind).toBe("copy");
  });

  it("OS 粘贴失败时错误对用户可见且不回退（票 #336）", async () => {
    const { client, result } = await mountBrowser();
    client.osClipboardHasFiles = true;
    client.failClipboardPaste = {
      code: "IO_ERROR",
      messageKey: "ipc.error.clipboardReadFailed",
      params: {},
    };
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => {
      expect(result.current.hasClipboard).toBe(true);
    });

    act(() => {
      result.current.navigateTo({ rootId: "drive-c", segments: ["Users", "docs"] });
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });

    await act(async () => {
      await result.current.pasteIntoCurrent().catch(() => undefined);
    });

    await waitFor(() => {
      expect(result.current.operationError?.messageKey).toBe("ipc.error.clipboardReadFailed");
    });
    expect(client.operations).toHaveLength(0);
  });

  it("操作进行中按 Esc 取消，空闲时 Esc 仍清空选区", async () => {
    const { client, result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    expect(result.current.selected).toBe(1);
    act(() => {
      result.current.onKeyDown(key("Escape"));
    });
    expect(result.current.selected).toBe(0);

    // 复制并导航，粘贴后推送 running 事件，再按 Esc 应调用取消。
    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("c", { ctrlKey: true }));
    });
    act(() => {
      result.current.navigateTo({ rootId: "drive-c", segments: ["Users", "docs"] });
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });
    await act(async () => {
      await result.current.pasteIntoCurrent();
    });
    await waitFor(() => {
      expect(client.progressListener).not.toBeNull();
    });

    act(() => {
      client.progressListener?.({
        operationId: client.operations[0]?.operationId ?? "",
        kind: "copy",
        state: "running",
        completed: 0,
        failed: 0,
        total: 1,
        currentName: "a.txt",
        failures: [],
        undoDegraded: false,
      });
    });
    await waitFor(() => {
      expect(result.current.operation?.state).toBe("running");
    });

    act(() => {
      result.current.onKeyDown(key("Escape"));
    });
    await waitFor(() => {
      expect(client.cancelledOperations).toHaveLength(1);
    });
  });

  it("提交失败时错误对用户可见", async () => {
    const { client, result } = await mountBrowser();
    client.failOperations = true;

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("c", { ctrlKey: true }));
    });
    act(() => {
      result.current.navigateTo({ rootId: "drive-c", segments: ["Users", "docs"] });
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });

    await act(async () => {
      await result.current.pasteIntoCurrent().catch(() => undefined);
    });

    await waitFor(() => {
      expect(result.current.operationError?.messageKey).toBe("ipc.error.ioError");
    });
    expect(result.current.operation).toBeNull();
  });

  it("粘贴后进度面板收到 queued 快照且可取消", async () => {
    const { result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("c", { ctrlKey: true }));
    });
    act(() => {
      result.current.navigateTo({ rootId: "drive-c", segments: ["Users", "docs"] });
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });

    act(() => {
      result.current.onKeyDown(key("v", { ctrlKey: true }));
    });

    await waitFor(() => {
      expect(result.current.operation?.state).toBe("queued");
    });
    expect(result.current.operation?.total).toBe(1);
    expect(result.current.operation?.canCancel).toBe(true);
  });

  it("相同载荷搬往相同目标不重复提交（票 #34 第 8 项）", async () => {
    const { client, result } = await mountBrowser();

    // 第二个标签导航到 docs，作为拖放/搬运的目的栏。
    act(() => {
      result.current.newTab();
    });
    await waitFor(() => {
      expect(result.current.tabs).toHaveLength(2);
    });
    act(() => {
      result.current.navigateTo({ rootId: "drive-c", segments: ["Users", "docs"] });
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });

    const tabs = result.current.tabs.map((tab) => tab.id);
    const payload = {
      sourceTabId: tabs[0] ?? "",
      source: { rootId: "drive-c", segments: ["Users"] },
      entries: [{ id: "file-a", name: "a.txt" }],
      range: null,
    };
    act(() => {
      result.current.dropIntoPane(tabs[1] ?? "", payload, "move");
    });
    act(() => {
      result.current.dropIntoPane(tabs[1] ?? "", payload, "move");
    });

    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
  });

  it("终态事件丢失时低频对账收口并释放载荷指纹（票 #140）", async () => {
    const { client, result } = await mountBrowser();
    // waitFor 内部也用 setInterval；只收 10s 那一路，避免抓到别的回调。
    const intervals: { callback: () => void; delay?: number }[] = [];
    const intervalSpy = vi.spyOn(window, "setInterval").mockImplementation((callback, delay) => {
      intervals.push({ callback: callback as () => void, delay });
      return 1 as unknown as ReturnType<typeof window.setInterval>;
    });

    try {
      act(() => {
        result.current.onKeyDown(key("ArrowDown"));
      });
      act(() => {
        result.current.onKeyDown(key("c", { ctrlKey: true }));
      });
      act(() => {
        result.current.navigateTo({ rootId: "drive-c", segments: ["Users", "docs"] });
      });
      await waitFor(() => {
        expect(result.current.target?.segments).toEqual(["Users", "docs"]);
      });
      await act(async () => {
        await result.current.pasteIntoCurrent();
      });
      const operationId = client.operations[0]?.operationId ?? "";
      expect(operationId).not.toBe("");

      act(() => {
        client.progressListener?.(progressSnapshot(operationId, "running", 0));
      });
      await waitFor(() => {
        expect(result.current.operation?.state).toBe("running");
      });
      const reconcile = [...intervals].reverse().find((entry) => entry.delay === 10_000)?.callback;
      expect(reconcile).toBeDefined();
      // waitFor 自己也用 setInterval 轮询；拿到回调就还回真实实现。
      intervalSpy.mockRestore();

      // 终态事件没到，但后端登记表里留着快照：下一轮对账应当把它捞回来。
      client.progressSnapshots.set(operationId, progressSnapshot(operationId, "completed", 1));
      await act(async () => {
        reconcile?.();
        await Promise.resolve();
      });
      expect(client.progressQueries).toContain(operationId);
      await waitFor(() => {
        expect(result.current.operation?.state).toBe("completed");
      });
    } finally {
      intervalSpy.mockRestore();
    }

    // 复制粘贴会清空剪贴板，改用同载荷的跨栏拖入验证指纹确已释放。
    act(() => {
      result.current.newTab();
    });
    await waitFor(() => {
      expect(result.current.tabs).toHaveLength(2);
    });
    const tabs = result.current.tabs.map((tab) => tab.id);
    act(() => {
      result.current.navigateTo({ rootId: "drive-c", segments: ["Users"] });
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users"]);
    });
    act(() => {
      result.current.dropIntoPane(
        tabs[0] ?? "",
        {
          sourceTabId: tabs[1] ?? "",
          source: { rootId: "drive-c", segments: ["Users"] },
          entries: [{ id: "file-a", name: "a.txt" }],
          range: null,
        },
        "copy",
      );
    });
    await waitFor(() => {
      expect(client.operations).toHaveLength(2);
    });
  });

  it("长按 Ctrl+V 的自动重复不提交（event.repeat）", async () => {
    const { client, result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("c", { ctrlKey: true }));
    });
    act(() => {
      result.current.navigateTo({ rootId: "drive-c", segments: ["Users", "docs"] });
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });

    act(() => {
      result.current.onKeyDown(key("v", { ctrlKey: true, repeat: true }));
    });
    expect(client.operations).toHaveLength(0);

    act(() => {
      result.current.onKeyDown(key("v", { ctrlKey: true }));
    });
    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
  });
});
