// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub } from "./test/browserStub";

afterEach(async () => {
  cleanup();
  document.documentElement.removeAttribute("data-theme");
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

describe("应用级偏好与设置入口（票 #60）", () => {
  it("启动时把持久化的六项偏好全部应用到界面与列表", async () => {
    const stub = createBrowserStub();
    const stored = {
      theme: "dark" as const,
      density: "compact" as const,
      defaultSort: { key: "modified" as const, direction: "desc" as const },
      language: "en-US" as const,
      sidebarVisible: false,
      defaultView: "grid" as const,
    };

    render(<App client={stub} initialPreferences={stored} />);

    expect(await screen.findByText("3 items")).toBeDefined();
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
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
    const theme = within(dialog).getByLabelText("主题");
    expect(document.activeElement).toBe(theme);

    await userEvent.tab();
    expect(document.activeElement).toBe(within(dialog).getByLabelText("行高密度"));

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

    await userEvent.selectOptions(within(dialog).getByLabelText("主题"), "light");
    expect(stub.preferenceUpdates[stub.preferenceUpdates.length - 1]?.theme).toBe("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");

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

    await userEvent.selectOptions(within(dialog).getByLabelText("界面语言"), "en-US");
    expect(stub.preferenceUpdates[stub.preferenceUpdates.length - 1]?.language).toBe("en-US");
    expect(await screen.findByText("3 items")).toBeDefined();
  });

  it("主题可以回到跟随系统", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} initialPreferences={{ ...stub.appPreferences, theme: "dark" }} />);
    await screen.findByText("共 3 项");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "设置" });
    await userEvent.selectOptions(within(dialog).getByLabelText("主题"), "system");

    expect(stub.preferenceUpdates[stub.preferenceUpdates.length - 1]?.theme).toBe("system");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });
});
