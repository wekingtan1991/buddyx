// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import App from "./App";
import { TAB_PANEL_ID } from "./features/browser/tabA11y";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub } from "./test/browserStub";
import { flushEffects } from "./test/flushEffects";

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

async function mount() {
  render(<App client={createBrowserStub()} />);
  await screen.findByText("共 3 项");
}

function tabs() {
  return screen.getAllByRole("tab");
}

describe("多标签主窗口", () => {
  it("Ctrl+T 新建标签，Ctrl+W 关闭当前标签并回到邻居", async () => {
    await mount();

    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    expect(tabs()).toHaveLength(2);
    expect(tabs()[1].getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(window, { key: "w", ctrlKey: true });
    expect(tabs()).toHaveLength(1);
    expect(tabs()[0].getAttribute("aria-selected")).toBe("true");
  });

  it("点击标签切换后目录与选中集各自还原", async () => {
    await mount();
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("共 1 项");
    const firstTab = tabs()[0];

    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    await screen.findByText("共 1 项");
    // 新标签从当前目录起步，没有上一跳历史；用 Backspace 回上级。
    fireEvent.keyDown(window, { key: "Backspace" });
    await screen.findByText("共 3 项");
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(screen.getByText("已选中 1 项")).toBeDefined();
    const secondTab = tabs()[1];

    fireEvent.click(firstTab);
    expect(await screen.findByText("共 1 项")).toBeDefined();
    expect(screen.getByText("已选中 0 项")).toBeDefined();

    fireEvent.click(secondTab);
    expect(await screen.findByText("共 3 项")).toBeDefined();
    expect(screen.getByText("已选中 1 项")).toBeDefined();
  });

  it("标签名随当前目录更新", async () => {
    await mount();
    expect(tabs()[0].textContent).toContain("Users");

    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    expect(tabs()[1].textContent).toContain("Users");
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(await screen.findByText("共 1 项")).toBeDefined();
    expect(tabs()[1].textContent).toContain("docs");
    expect(tabs()[0].textContent).toContain("Users");
  });

  it("切换标签后前进历史互不串扰", async () => {
    await mount();
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("共 1 项");
    fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
    await screen.findByText("共 3 项");
    expect(screen.getByRole("button", { name: /前进/ }).hasAttribute("disabled")).toBe(false);

    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    await screen.findByText("共 3 项");
    // 新标签从当前目录起步，没有前进一步可走。
    expect(screen.getByRole("button", { name: /前进/ }).hasAttribute("disabled")).toBe(true);

    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    await screen.findByText("共 3 项");
    expect(screen.getByRole("button", { name: /前进/ }).hasAttribute("disabled")).toBe(false);
  });

  it("切换标签时列表滚动位置各自保存与还原", async () => {
    await mount();
    // 挂载期的落位 effect 可能晚一拍执行，把下面写下的滚动位置覆写回 0：
    // 先排空再模拟用户滚动（同 App.refresh.test.tsx 的 181 号票先例，票 #324）。
    await flushEffects();
    const firstList = screen.getByRole("listbox");
    firstList.scrollTop = 60;
    fireEvent.scroll(firstList);
    // 位置已写入滚动表；再排空一次，避免切标签时还挂着待执行 effect。
    await flushEffects();

    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    await screen.findByText("共 3 项");
    await waitFor(() => {
      expect(screen.getByRole("listbox").scrollTop).toBe(0);
    });

    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    expect(await screen.findByText("共 3 项")).toBeDefined();
    await waitFor(() => {
      expect(screen.getByRole("listbox").scrollTop).toBe(60);
    });
  });

  it("Ctrl+Tab 与 Ctrl+Shift+Tab 全程键盘切换标签", async () => {
    await mount();
    fireEvent.keyDown(window, { key: "t", ctrlKey: true });

    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    expect(tabs()[0].getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true, shiftKey: true });
    expect(tabs()[1].getAttribute("aria-selected")).toBe("true");
  });

  it("分屏态隐藏标签条：全部标签平铺成栏，退出分屏后按顺序回到标签条（票 #253）", async () => {
    await mount();
    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    expect(tabs()).toHaveLength(2);

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByRole("listbox")).toHaveLength(2));
    expect(screen.queryAllByRole("tab")).toHaveLength(0);

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getAllByRole("listbox")).toHaveLength(1);
  });

  it("trigger 的 aria-controls 指向当前面板，面板按活动 trigger 命名（票 #254）", async () => {
    await mount();

    const panel = screen.getByRole("tabpanel");
    expect(panel.getAttribute("id")).toBe(TAB_PANEL_ID);
    const first = tabs()[0];
    expect(first.getAttribute("aria-controls")).toBe(TAB_PANEL_ID);
    expect(panel.getAttribute("aria-labelledby")).toBe(first.getAttribute("id"));

    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    const second = tabs()[1];
    // 面板不重挂载（id 不变），只把命名权交给新的活动 trigger。
    await waitFor(() =>
      expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(
        second.getAttribute("id"),
      ),
    );
    expect(second.getAttribute("aria-controls")).toBe(TAB_PANEL_ID);
    expect(screen.getByRole("tabpanel").getAttribute("id")).toBe(TAB_PANEL_ID);
  });
});
