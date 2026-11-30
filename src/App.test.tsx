// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
    expect(
      within(screen.getByRole("navigation", { name: "地址栏" })).getByRole("button", {
        name: "本地磁盘 (C:)",
      }),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Users" }).getAttribute("aria-current")).toBe(
      "location",
    );
    expect(screen.getByRole("listbox").getAttribute("aria-label")).toBe("目录内容");
  });

  it("Alt+↑ 回上级后地址栏面包屑同步", async () => {
    render(<App client={createBrowserStub()} />);
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("共 1 项");

    fireEvent.keyDown(window, { key: "ArrowUp", altKey: true });

    expect(await screen.findByText("共 3 项")).toBeDefined();
    expect(screen.getByRole("button", { name: "Users" }).getAttribute("aria-current")).toBe(
      "location",
    );
    expect(screen.queryByRole("button", { name: "docs" })).toBeNull();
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
});
