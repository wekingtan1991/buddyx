// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub } from "./test/browserStub";

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

describe("主窗口", () => {
  it("启动后加载默认目录，并在状态栏显示总数与选中数", async () => {
    render(<App client={createBrowserStub()} />);

    expect(await screen.findByText("共 3 项")).toBeDefined();
    expect(screen.getByText("已选中 0 项")).toBeDefined();
    const nav = within(screen.getByRole("navigation", { name: "地址栏" }));
    expect(nav.getByRole("button", { name: "本地磁盘 (C:)" })).toBeDefined();
    // 当前段（Users）是 aria-current 文本，不再是「跳转到自己」的按钮（票 177）。
    expect(nav.getByText("Users").getAttribute("aria-current")).toBe("location");
    expect(screen.getByRole("listbox").getAttribute("aria-label")).toBe("目录内容");
  });

  it("撤销深度为 0 时不显示「可撤销」提示（票 #235 第 6 条）", async () => {
    render(<App client={createBrowserStub()} />);
    await screen.findByText("共 3 项");

    expect(screen.queryByText(/可撤销 \d+ 步/)).toBeNull();
  });

  it("存在撤销步时状态栏显示可撤销步数（票 #235 第 6 条）", async () => {
    const stub = createBrowserStub();
    stub.undoState = { canUndo: true, depth: 3, capacity: 20 };
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    expect(await screen.findByText("可撤销 3 步")).toBeDefined();
  });

  it("Alt+↑ 回上级后地址栏面包屑同步", async () => {
    render(<App client={createBrowserStub()} />);
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("共 1 项");

    fireEvent.keyDown(window, { key: "ArrowUp", altKey: true });

    expect(await screen.findByText("共 3 项")).toBeDefined();
    const nav = within(screen.getByRole("navigation", { name: "地址栏" }));
    expect(nav.getByText("Users").getAttribute("aria-current")).toBe("location");
    expect(nav.queryByText("docs")).toBeNull();
  });

  it("可切换到英文，状态栏与位置标签同步翻译", async () => {
    render(<App client={createBrowserStub()} />);

    await screen.findByText("共 3 项");
    await userEvent.selectOptions(screen.getByLabelText("界面语言"), "en-US");

    expect(await screen.findByText("3 items")).toBeDefined();
    expect(screen.getByText("0 selected")).toBeDefined();
    expect(
      within(screen.getByRole("navigation", { name: "Address bar" })).getByRole("button", {
        name: "Local Disk (C:)",
      }),
    ).toBeDefined();
  });

  it("目录加载失败时给出可重试的错误横幅，且不渲染原始错误", async () => {
    const stub = createBrowserStub();
    const denied = Object.assign(new Error("access denied"), {
      code: "ACCESS_DENIED",
      messageKey: "ipc.error.accessDenied",
      params: {},
    });
    stub.listDirectoryPage = () => Promise.reject(denied);

    render(<App client={stub} />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("没有访问权限");
    expect(alert.textContent).toContain("重试");
  });

  it("撤销遇原路径占用时，提示条明确列出改名结果并可关闭", async () => {
    const stub = createBrowserStub();
    stub.undoState = { canUndo: true, depth: 1, capacity: 20 };
    stub.nextUndoOutcome = {
      kind: "delete",
      completed: 1,
      skipped: 0,
      failures: [],
      renames: [{ from: "docs", to: "docs (冲突恢复)" }],
      state: { canUndo: false, depth: 0, capacity: 20 },
    };

    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    // 撤销栈状态是异步查询的：等按钮可用再按键，否则按键会被 canUndo=false 拦掉。
    const undoButton = screen.getByRole("button", { name: "撤销（Ctrl+Z）" });
    await waitFor(() => {
      expect((undoButton as HTMLButtonElement).disabled).toBe(false);
    });

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });

    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("原位置已被占用");
    expect(status.textContent).toContain("docs → docs (冲突恢复)");

    fireEvent.click(screen.getByRole("button", { name: "知道了" }));
    // 关闭走 140ms 退场（票 #178），元素不是立刻消失。
    await waitFor(() => {
      expect(screen.queryByRole("status")).toBeNull();
    });
  });
});
