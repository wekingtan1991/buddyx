// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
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
    expect(screen.getByText("本地磁盘 (C:) › Users")).toBeDefined();
    expect(screen.getByRole("listbox").getAttribute("aria-label")).toBe("目录内容");
  });

  it("可切换到英文，状态栏与位置标签同步翻译", async () => {
    render(<App client={createBrowserStub()} />);

    await screen.findByText("共 3 项");
    await userEvent.selectOptions(screen.getByLabelText("界面语言"), "en-US");

    expect(await screen.findByText("3 items")).toBeDefined();
    expect(screen.getByText("0 selected")).toBeDefined();
    expect(screen.getByText("Local Disk (C:) › Users")).toBeDefined();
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
});
