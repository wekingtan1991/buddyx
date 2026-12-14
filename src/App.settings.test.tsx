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

describe("应用级偏好与设置入口（票 #60；主题字段已随 #244 删除）", () => {
  it("启动时把持久化的五项偏好全部应用到界面与列表", async () => {
    const stub = createBrowserStub();
    const stored = {
      density: "compact" as const,
      defaultSort: { key: "modified" as const, direction: "desc" as const },
      language: "en-US" as const,
      sidebarVisible: false,
      defaultView: "grid" as const,
      parallelCopy: false,
      showHidden: false,
    };

    render(<App client={stub} initialPreferences={stored} />);

    expect(await screen.findByText("3 items")).toBeDefined();
    expect(document.querySelector(".density-compact")).not.toBeNull();
    expect(screen.queryByRole("navigation", { name: "Navigation pane" })).toBeNull();
    expect(document.querySelector('[data-view="grid"]')).not.toBeNull();
    await waitFor(() => {
      const last = stub.calls[stub.calls.length - 1];
      expect(last?.sort).toEqual({ key: "modified", direction: "desc" });
    });
  });

  it("Ctrl+, 全程键盘可达：打开、Tab 遍历、Esc 关闭", async () => {
    render(<App client={createBrowserStub()} />);
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "设置" });
    const density = within(dialog).getByLabelText("行高密度");
    expect(document.activeElement).toBe(density);

    await userEvent.tab();
    expect(document.activeElement).toBe(within(dialog).getByLabelText("默认排序"));

    await userEvent.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("控件改动即写盘并即时生效；语言切换立即翻译", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    fireEvent.click(screen.getByRole("button", { name: "设置（Ctrl+,）" }));
    const dialog = await screen.findByRole("dialog", { name: "设置" });

    await userEvent.selectOptions(within(dialog).getByLabelText("行高密度"), "spacious");
    expect(stub.preferenceUpdates[stub.preferenceUpdates.length - 1]?.density).toBe("spacious");
    expect(document.querySelector(".density-spacious")).not.toBeNull();

    await userEvent.selectOptions(within(dialog).getByLabelText("默认排序"), "size:desc");
    expect(stub.preferenceUpdates[stub.preferenceUpdates.length - 1]?.defaultSort).toEqual({
      key: "size",
      direction: "desc",
    });

    const sidebar = within(dialog).getByRole("checkbox", { name: "显示导航窗格" });
    sidebar.focus();
    await userEvent.keyboard(" ");
    expect(stub.preferenceUpdates[stub.preferenceUpdates.length - 1]?.sidebarVisible).toBe(false);
    expect(screen.queryByRole("navigation", { name: "导航窗格" })).toBeNull();

    await userEvent.selectOptions(within(dialog).getByLabelText("默认视图"), "grid");
    expect(stub.preferenceUpdates[stub.preferenceUpdates.length - 1]?.defaultView).toBe("grid");
    expect(document.querySelector('[data-view="grid"]')).not.toBeNull();

    // 三态默认视图（票 #126）：列视图同样是可持久化的选项，切过去立即生效。
    await userEvent.selectOptions(within(dialog).getByLabelText("默认视图"), "columns");
    expect(stub.preferenceUpdates[stub.preferenceUpdates.length - 1]?.defaultView).toBe("columns");
    expect(document.querySelector('[data-view="columns"]')).not.toBeNull();

    await userEvent.selectOptions(within(dialog).getByLabelText("界面语言"), "en-US");
    expect(stub.preferenceUpdates[stub.preferenceUpdates.length - 1]?.language).toBe("en-US");
    expect(await screen.findByText("3 items")).toBeDefined();
  });

  it("显示隐藏文件开关落到偏好并让列表按新口径重拉（票 #232）", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} initialPreferences={stub.appPreferences} />);
    await screen.findByText("共 3 项");

    fireEvent.click(screen.getByRole("button", { name: "设置（Ctrl+,）" }));
    const dialog = await screen.findByRole("dialog", { name: "设置" });
    const toggle = within(dialog).getByRole("checkbox", { name: "显示隐藏文件" });
    toggle.focus();
    await userEvent.keyboard(" ");

    expect(stub.preferenceUpdates[stub.preferenceUpdates.length - 1]?.showHidden).toBe(true);
    await waitFor(() => {
      const last = stub.calls[stub.calls.length - 1];
      expect(last?.showHidden).toBe(true);
    });
    // 默认口径下不发 showHidden（缺省 false），契约保持向后兼容。
    const first = stub.calls[0];
    expect(first?.showHidden).toBe(false);
  });

  it("票 #120：外部工具无内置预设，添加/删除即写盘，上限 5 个", async () => {
    const stub = createBrowserStub();
    stub.pickProgramOutcome = { programRef: "prog-19ab3c4d", displayName: "编辑器.exe" };
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    fireEvent.click(screen.getByRole("button", { name: "设置（Ctrl+,）" }));
    const dialog = await screen.findByRole("dialog", { name: "设置" });

    // 出厂清单为空：没有内置预设，添加按钮显示 0/5。
    expect(within(dialog).getByRole("button", { name: /添加程序.*0\/5/ })).toBeDefined();
    expect(stub.externalTools).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: /添加程序.*0\/5/ }));
    await waitFor(() => expect(stub.externalTools).toHaveLength(1));
    expect(stub.externalTools[0]).toEqual({
      programRef: "prog-19ab3c4d",
      displayName: "编辑器.exe",
      argTemplate: "",
    });
    expect(within(dialog).getByRole("button", { name: /添加程序.*1\/5/ })).toBeDefined();

    // 删除后回到空清单。
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(stub.externalTools).toHaveLength(0));
  });

  it("票 #120：满 5 个工具时添加按钮禁用", async () => {
    const stub = createBrowserStub();
    stub.externalTools = Array.from({ length: 5 }, (_, index) => ({
      programRef: `prog-${index + 1}`,
      displayName: `工具 ${index + 1}`,
      argTemplate: "",
    }));
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    fireEvent.click(screen.getByRole("button", { name: "设置（Ctrl+,）" }));
    const dialog = await screen.findByRole("dialog", { name: "设置" });
    const addButton = within(dialog).getByRole("button", { name: /添加程序.*5\/5/ });
    expect(addButton).toHaveProperty("disabled", true);
  });
});
