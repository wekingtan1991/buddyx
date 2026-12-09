// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useDirectoryBrowser } from "../features/browser/useDirectoryBrowser";
import i18n, { DEFAULT_LANGUAGE } from "../i18n";
import type { IpcClient } from "../ipc/client";
import { createBrowserStub } from "../test/browserStub";
import { AddressBar } from "./AddressBar";

function Harness({ client }: { client: IpcClient }) {
  const controller = useDirectoryBrowser(client);
  const { onKeyDown } = controller;

  useEffect(() => {
    const handler = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onKeyDown]);

  return (
    <>
      <span data-testid="address-text">{controller.addressText}</span>
      <AddressBar controller={controller} />
    </>
  );
}

/**
 * jsdom 没有布局：注入 offsetWidth / clientWidth 让 useCrumbPlan 结算出
 * 溢出计划（票 177）。未注入时全为 0 → 纯函数按「未测量」全显。
 */
function injectWidths(map: Record<string, number>, containerWidth: number) {
  // jsdom 把 offsetWidth / clientWidth 的 getter 定义在 HTMLElement.prototype 上，
  // spy 必须落在真实定义处才能拦到实例读取。
  const offsetSpy = vi
    .spyOn(HTMLElement.prototype, "offsetWidth", "get")
    .mockImplementation(function (this: HTMLElement) {
      // 测量行的文本在 data-text（伪元素承载），真实面包屑在 textContent。
      return map[this.dataset.text ?? this.textContent ?? ""] ?? 100;
    });
  const clientSpy = vi
    .spyOn(HTMLElement.prototype, "clientWidth", "get")
    .mockImplementation(function (this: HTMLElement) {
      return containerWidth;
    });
  return () => {
    offsetSpy.mockRestore();
    clientSpy.mockRestore();
  };
}

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

describe("面包屑与可编辑地址栏", () => {
  it("逐级显示路径，当前层级是 aria-current 文本，点击上级直接跳转", async () => {
    const client = createBrowserStub();
    render(<Harness client={client} />);

    // 当前段（Users）不再渲染为「跳转到自己」的按钮（票 177）。
    const current = await screen.findByText("Users");
    expect(current.getAttribute("aria-current")).toBe("location");
    // title 来自 addressText，后者依赖异步 roots 解析：findByText 可能先命中，
    // 负载下偶发 title 还没填好（票 177 自查）。
    await waitFor(() => {
      expect(current.getAttribute("title")).toBe("C:\\Users");
    });

    await userEvent.click(screen.getByRole("button", { name: "本地磁盘 (C:)" }));

    expect(client.calls[client.calls.length - 1]?.target).toEqual({
      rootId: "drive-c",
      segments: [],
    });
    await waitFor(() => {
      expect(screen.queryByText("Users")).toBeNull();
    });
  });

  it("点击地址栏进入编辑态，粘贴路径回车后直达", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByText("Users");

    await userEvent.click(screen.getByLabelText("编辑地址（Ctrl+L）"));
    const input = screen.getByLabelText<HTMLInputElement>("编辑地址（Ctrl+L）");
    expect(input.value).toBe("C:\\Users");

    await userEvent.clear(input);
    await userEvent.type(input, "C:\\Users\\docs{enter}");

    const docs = await screen.findByText("docs");
    expect(docs.getAttribute("aria-current")).toBe("location");
  });

  it("提交无效地址时留在编辑态并给出 i18n 错误文案", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByText("Users");

    await userEvent.click(screen.getByLabelText("编辑地址（Ctrl+L）"));
    const input = screen.getByLabelText("编辑地址（Ctrl+L）");
    await userEvent.clear(input);
    await userEvent.type(input, "Users\\docs{enter}");

    expect(await screen.findByRole("alert")).toBeDefined();
    expect(screen.getByRole("alert").textContent).toContain("地址格式不受支持");
    expect(screen.getByLabelText("编辑地址（Ctrl+L）")).toBeDefined();
  });

  it("Esc 还原面包屑并丢弃草稿", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByText("Users");

    await userEvent.click(screen.getByLabelText("编辑地址（Ctrl+L）"));
    const input = screen.getByLabelText("编辑地址（Ctrl+L）");
    await userEvent.clear(input);
    await userEvent.type(input, "D:\\other{escape}");

    expect(await screen.findByText("Users")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("点击面包屑空白处也能进入编辑态", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByText("Users");
    await waitFor(() => {
      expect(screen.getByTestId("address-text").textContent).toBe("C:\\Users");
    });

    fireEvent.click(screen.getByRole("navigation", { name: "地址栏" }));

    const input = await screen.findByLabelText<HTMLInputElement>("编辑地址（Ctrl+L）");
    expect(input.value).toBe("C:\\Users");
  });

  it("编辑态重复按 Ctrl+L 只聚焦，不丢失未提交草稿", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByText("Users");
    await waitFor(() => {
      expect(screen.getByTestId("address-text").textContent).toBe("C:\\Users");
    });

    await userEvent.click(screen.getByLabelText("编辑地址（Ctrl+L）"));
    const input = screen.getByLabelText<HTMLInputElement>("编辑地址（Ctrl+L）");
    await userEvent.clear(input);
    await userEvent.type(input, "D:\\new");
    fireEvent.keyDown(window, { key: "l", ctrlKey: true });

    expect(screen.getByLabelText<HTMLInputElement>("编辑地址（Ctrl+L）").value).toBe("D:\\new");
  });

  it("Ctrl+L 从列表焦点进入编辑态并全选当前文本", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByText("Users");
    await waitFor(() => {
      expect(screen.getByTestId("address-text").textContent).toBe("C:\\Users");
    });

    fireEvent.keyDown(window, { key: "l", ctrlKey: true });

    const input = await screen.findByLabelText<HTMLInputElement>("编辑地址（Ctrl+L）");
    expect(input.value).toBe("C:\\Users");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("C:\\Users".length);
  });
});

describe("面包屑溢出（票 177）", () => {
  it("窄容器：放不下的祖先折叠进 …，当前目录仍完整可见", async () => {
    // 根 200、当前段 120 + 分隔符 → 根放不下进菜单；容器 400 容得下当前段。
    const restore = injectWidths({ "本地磁盘 (C:)": 200, Users: 120 }, 400);
    render(<Harness client={createBrowserStub()} />);

    const current = await screen.findByText("Users");
    expect(current.getAttribute("aria-current")).toBe("location");
    expect(screen.queryByRole("button", { name: "本地磁盘 (C:)" })).toBeNull();
    expect(screen.getByRole("button", { name: "已折叠 1 级上级目录" })).toBeDefined();
    // 被折叠的 crumb 不渲染，Tab 不会落到看不见的项。
    expect(screen.queryByRole("menuitem")).toBeNull();
    restore();
  });

  it("… 点击打开折叠菜单并导航，不误入编辑态", async () => {
    const restore = injectWidths({ "本地磁盘 (C:)": 200, Users: 120 }, 400);
    const client = createBrowserStub();
    render(<Harness client={client} />);
    const overflow = await screen.findByRole("button", { name: "已折叠 1 级上级目录" });

    await userEvent.click(overflow);
    // 没有切进编辑态：输入框不存在。
    expect(screen.queryByRole("textbox", { name: "编辑地址（Ctrl+L）" })).toBeNull();

    const item = screen.getByRole("menuitem", { name: "本地磁盘 (C:)" });
    await userEvent.click(item);
    expect(client.calls[client.calls.length - 1]?.target).toEqual({
      rootId: "drive-c",
      segments: [],
    });
    await waitFor(() => {
      expect(screen.queryByRole("menuitem")).toBeNull();
    });
    restore();
  });

  it("… 菜单键盘可达：ArrowDown 移动，Esc 关闭并归还焦点", async () => {
    const restore = injectWidths({ "本地磁盘 (C:)": 200, Users: 120 }, 400);
    render(<Harness client={createBrowserStub()} />);
    const overflow = await screen.findByRole("button", { name: "已折叠 1 级上级目录" });

    overflow.focus();
    fireEvent.keyDown(overflow, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "本地磁盘 (C:)" })).toBeDefined();
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "本地磁盘 (C:)" }));

    fireEvent.keyDown(screen.getByRole("menu", { name: "已折叠 1 级上级目录" }), { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("menu")).toBeNull();
    });
    expect(document.activeElement).toBe(overflow);
    restore();
  });

  it("点击菜单外部关闭且不进编辑态", async () => {
    const restore = injectWidths({ "本地磁盘 (C:)": 200, Users: 120 }, 400);
    render(<Harness client={createBrowserStub()} />);
    const overflow = await screen.findByRole("button", { name: "已折叠 1 级上级目录" });

    await userEvent.click(overflow);
    expect(screen.getByRole("menu")).toBeDefined();

    fireEvent.pointerDown(document.body);
    await waitFor(() => {
      expect(screen.queryByRole("menu")).toBeNull();
    });
    expect(screen.queryByRole("textbox", { name: "编辑地址（Ctrl+L）" })).toBeNull();
    restore();
  });

  it("祖先全部折叠仍放不下：当前段自身截断，tooltip 给完整路径", async () => {
    // 容器 200 连当前段（120 + 分隔符）都容不下 → 截断当前段。
    const restore = injectWidths({ Users: 120, "本地磁盘 (C:)": 200 }, 200);
    render(<Harness client={createBrowserStub()} />);

    const current = await screen.findByText("Users");
    expect(current.getAttribute("aria-current")).toBe("location");
    await waitFor(() => {
      expect(current.getAttribute("title")).toBe("C:\\Users");
    });
    expect(screen.queryByRole("button", { name: "本地磁盘 (C:)" })).toBeNull();
    expect(screen.getByRole("button", { name: "已折叠 1 级上级目录" })).toBeDefined();
    restore();
  });
});
