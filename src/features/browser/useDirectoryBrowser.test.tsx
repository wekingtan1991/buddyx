// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { IpcError } from "../../ipc/contract";
// 控制器用 useTranslation 取本地化文案，测试里先初始化 i18n 实例。
import "../../i18n";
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

async function mountBrowser() {
  const client = createBrowserStub();
  const view = renderHook(() => useDirectoryBrowser(client));
  await waitFor(() => {
    expect(view.result.current.state.total).toBe(3);
  });
  return { client, ...view };
}

describe("浏览控制器", () => {
  it("启动后打开默认目录并全选状态为空", async () => {
    const { result } = await mountBrowser();

    expect(result.current.state.boot).toBe("ready");
    expect(result.current.target).toEqual({
      rootId: "drive-c",
      segments: ["Users"],
    });
    expect(result.current.selected).toBe(0);
    expect(result.current.canGoUp).toBe(true);
  });

  it("方向键移动选中行，Shift 扩选，Ctrl+A 全选，Esc 清空", async () => {
    const { result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    expect(result.current.state.cursor).toBe(0);
    expect(result.current.selected).toBe(1);

    act(() => {
      result.current.onKeyDown(key("ArrowDown", { shiftKey: true }));
    });
    expect(result.current.state.cursor).toBe(1);
    expect(result.current.selected).toBe(2);

    act(() => {
      result.current.onKeyDown(key("End"));
    });
    expect(result.current.state.cursor).toBe(2);
    expect(result.current.selected).toBe(1);

    act(() => {
      result.current.onKeyDown(key("a", { ctrlKey: true }));
    });
    expect(result.current.selected).toBe(3);

    act(() => {
      result.current.onKeyDown(key("Escape"));
    });
    expect(result.current.selected).toBe(0);
  });

  it("Enter 进入目录，Backspace 返回上级", async () => {
    const { result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("Enter"));
    });

    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });
    await waitFor(() => {
      expect(result.current.state.total).toBe(1);
    });

    act(() => {
      result.current.onKeyDown(key("Backspace"));
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users"]);
    });
    await waitFor(() => {
      expect(result.current.state.total).toBe(3);
    });
  });

  it("Enter 落在文件上不导航", async () => {
    const { result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("Enter"));
    });

    expect(result.current.target?.segments).toEqual(["Users"]);
  });

  it("Alt+←/→ 走历史栈", async () => {
    const { result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("Enter"));
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });

    act(() => {
      result.current.onKeyDown(key("ArrowLeft", { altKey: true }));
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users"]);
    });
    expect(result.current.canGoForward).toBe(true);

    act(() => {
      result.current.onKeyDown(key("ArrowRight", { altKey: true }));
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });
  });

  it("排序切换把排序意图交给后端，并清空选区", async () => {
    const { client, result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    expect(result.current.selected).toBe(1);

    act(() => {
      result.current.sortBy("size");
    });
    expect(result.current.selected).toBe(0);
    await waitFor(() => {
      expect(result.current.state.total).toBe(3);
    });
    expect(client.calls[client.calls.length - 1]?.sort).toEqual({
      key: "size",
      direction: "asc",
    });

    act(() => {
      result.current.sortBy("size");
    });
    await waitFor(() => {
      expect(client.calls[client.calls.length - 1]?.sort).toEqual({
        key: "size",
        direction: "desc",
      });
    });
  });

  it("Alt+↑ 回上级，Ctrl+L 请求地址栏聚焦", async () => {
    const { result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("ArrowUp", { altKey: true }));
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual([]);
    });

    const previousNonce = result.current.addressFocusRequest?.nonce ?? 0;
    act(() => {
      result.current.onKeyDown(key("l", { ctrlKey: true }));
    });
    expect(result.current.addressFocusRequest?.nonce).toBe(previousNonce + 1);
  });

  it("地址栏解析成功后按后端目标导航并使用后端显示文本", async () => {
    const { result } = await mountBrowser();
    let displayPath = "";

    await act(async () => {
      const resolution = await result.current.navigateFromAddress("C:\\Users\\docs");
      if (resolution.ok) {
        displayPath = resolution.view.displayPath;
      }
    });

    expect(displayPath).toBe("C:\\Users\\docs");
    expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    expect(result.current.state.addressText).toBe("C:\\Users\\docs");
  });

  it("地址栏解析失败时返回结构化错误且不导航", async () => {
    const { result } = await mountBrowser();
    let error: IpcError | undefined;

    await act(async () => {
      const resolution = await result.current.navigateFromAddress("Users\\docs");
      if (!resolution.ok) {
        error = resolution.error;
      }
    });

    expect(error?.messageKey).toBe("ipc.error.addressInvalid");
    expect(result.current.target?.segments).toEqual(["Users"]);
  });

  it("文本控件内的方向键不被列表劫持", async () => {
    const { result } = await mountBrowser();
    const select = document.createElement("select");

    act(() => {
      result.current.onKeyDown(key("ArrowDown", { target: select }));
    });

    expect(result.current.state.cursor).toBeNull();
  });
});

describe("出口引用稳定性（票 #339 子票 b）", () => {
  it("无依赖变化的重渲染复用同一个出口对象", async () => {
    const client = createBrowserStub();
    const view = renderHook(() => useDirectoryBrowser(client));
    await waitFor(() => {
      expect(view.result.current.state.total).toBe(3);
    });

    const before = view.result.current;
    // 同样的 client 重渲染：hook 内部各 domain 依赖未变 → 出口须保持引用。
    view.rerender();
    expect(view.result.current).toBe(before);
    // 函数字段身份也应恒定（App 的 effect 依赖它们）。
    expect(view.result.current.onKeyDown).toBe(before.onKeyDown);
    expect(view.result.current.clearColumns).toBe(before.clearColumns);
  });

  it("状态真变时出口换新引用且字段正确更新（无陈旧闭包）", async () => {
    const { result } = await mountBrowser();
    const before = result.current;

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });

    expect(result.current).not.toBe(before);
    expect(result.current.state.cursor).toBe(0);
    expect(result.current.selected).toBe(1);
    // 不依赖 state 的 action 仍稳定；onKeyDown 依赖 cursor，随导航重建是正确语义。
    expect(result.current.clearColumns).toBe(before.clearColumns);
    expect(result.current.dismissNotice).toBe(before.dismissNotice);
  });
});
