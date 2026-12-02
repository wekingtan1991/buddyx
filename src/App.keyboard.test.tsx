// @vitest-environment jsdom
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import type { DirListingRequest } from "./ipc/contract";
import { createBrowserStub } from "./test/browserStub";

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

async function mount() {
  const client = createBrowserStub();
  render(<App client={client} />);
  await screen.findByText("共 3 项");
  return client;
}

function listbox() {
  return screen.getByRole("listbox");
}

/** 让探测/提交这类 promise 链跑完，再断言「什么都没发生」。 */
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("键盘命令的焦点归属（票 #63）", () => {
  it("焦点在列表或没有具体焦点时：方向键照旧移动光标", async () => {
    await mount();

    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-0");

    // 点了侧栏空白处这类非交互区域：activeElement 退回 body，全局命令仍生效。
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "ArrowDown" });
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-1");
  });

  it("标签关闭按钮拿焦点时：Enter 激活按钮，不打开光标所在条目", async () => {
    await mount();

    await userEvent.click(screen.getByRole("button", { name: "新建标签（Ctrl+T）" }));
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(2));
    // 在活动标签里把光标停在 docs 上：修好之前，Enter 会被当成「打开条目」。
    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-0");

    const closeButton = screen.getAllByRole("button", { name: /关闭/ })[0];
    closeButton.focus();
    await userEvent.keyboard("{Enter}");

    // 原生激活生效（标签被关掉），列表命令没有抢走这次 Enter（没有进 docs）。
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));
    expect(screen.queryByText("inside.txt")).toBeNull();
    expect(screen.getByText("共 3 项")).toBeDefined();
  });

  it("工具栏按钮拿焦点时：Del / F2 / Backspace / 方向键不作用于列表", async () => {
    const client = await mount();
    fireEvent.keyDown(listbox(), { key: "ArrowDown" });

    const deleteButton = screen.getByRole("button", { name: "删除到回收站（Del）" });
    deleteButton.focus();

    const del = createEvent.keyDown(deleteButton, { key: "Delete" });
    fireEvent(deleteButton, del);
    fireEvent.keyDown(deleteButton, { key: "F2" });
    fireEvent.keyDown(deleteButton, { key: "Backspace" });
    fireEvent.keyDown(deleteButton, { key: "ArrowDown" });
    await flush();

    // 事件没有被列表命令吞掉，按钮的原生行为归它自己。
    expect(del.defaultPrevented).toBe(false);
    expect(client.deletions).toHaveLength(0);
    expect(screen.queryByLabelText("重命名")).toBeNull();
    expect(screen.getByText("共 3 项")).toBeDefined();
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-0");
  });

  it("错误横幅的「重试」拿焦点时：Enter 触发重试，不打开列表条目", async () => {
    const client = createBrowserStub();
    const listDirectoryPage = client.listDirectoryPage.bind(client);
    let deniedOnce = false;
    client.listDirectoryPage = (request: DirListingRequest) => {
      if (request.target.segments.join("/") === "Users/docs" && !deniedOnce) {
        deniedOnce = true;
        return Promise.reject(
          Object.assign(new Error("access denied"), {
            code: "ACCESS_DENIED" as const,
            messageKey: "ipc.error.accessDenied",
            params: {},
          }),
        );
      }
      return listDirectoryPage(request);
    };

    render(<App client={client} />);
    await screen.findByText("共 3 项");
    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    fireEvent.keyDown(listbox(), { key: "Enter" });

    const retry = await screen.findByRole("button", { name: "重试" });
    const callsBefore = client.calls.length;

    // 焦点在横幅按钮上时，Backspace 不能当成「回上级」把错误状态带走。
    retry.focus();
    fireEvent.keyDown(retry, { key: "Backspace" });
    await flush();
    expect(client.calls.length).toBe(callsBefore);
    expect(screen.getByRole("button", { name: "重试" })).toBeDefined();

    // Enter 走按钮自己的激活：重新拉当前目录，而不是打开列表条目。
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(client.calls.length).toBeGreaterThan(callsBefore));
    expect(await screen.findByText("共 1 项")).toBeDefined();
  });

  it("焦点在工具栏时 Alt+←/→ 仍全局生效", async () => {
    await mount();
    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    fireEvent.keyDown(listbox(), { key: "Enter" });
    await screen.findByText("共 1 项");

    const splitToggle = screen.getByRole("button", { name: /分屏开关/ });
    splitToggle.focus();
    fireEvent.keyDown(splitToggle, { key: "ArrowLeft", altKey: true });

    expect(await screen.findByText("共 3 项")).toBeDefined();
  });

  it("地址栏编辑态按 Ctrl+W 不关标签；焦点在列表时照旧关", async () => {
    await mount();
    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(2));

    await userEvent.click(screen.getByRole("button", { name: "编辑地址（Ctrl+L）" }));
    const input = screen.getByRole("textbox", { name: "编辑地址（Ctrl+L）" });
    fireEvent.keyDown(input, { key: "w", ctrlKey: true });
    expect(screen.getAllByRole("tab")).toHaveLength(2);

    fireEvent.keyDown(listbox(), { key: "w", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));
  });
});
