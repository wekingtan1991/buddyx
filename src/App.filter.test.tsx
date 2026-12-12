// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import type { DirListingRequest } from "./ipc/contract";
import { createBrowserStub, type StubIpcClient } from "./test/browserStub";

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

/** 过滤框：用 role=searchbox 定位，不依赖占位符文案。 */
function filterBox(): HTMLElement {
  return screen.getByRole("searchbox", { name: "筛选当前文件夹" });
}

/** 最近一次分页请求（tsconfig 的 lib 是 ES2020，不能用 Array.prototype.at）。 */
function lastCall(stub: StubIpcClient): DirListingRequest | undefined {
  return stub.calls[stub.calls.length - 1];
}

describe("当前目录实时过滤（票 #14）", () => {
  it("Ctrl+F 聚焦过滤框，输入即筛，Esc 恢复全列表", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const box = filterBox();
    expect(document.activeElement).toBe(box);

    await userEvent.type(box, "b");
    expect(await screen.findByText("共 1 项")).toBeDefined();
    expect(screen.getByText("筛选：b")).toBeDefined();
    // 过滤词确实交给了后端，而不是前端自己筛（10 万条目不进前端）。
    expect(lastCall(stub)?.filter).toBe("b");

    fireEvent.keyDown(box, { key: "Escape" });

    expect(await screen.findByText("共 3 项")).toBeDefined();
    expect(screen.queryByText("筛选：b")).toBeNull();
    expect(lastCall(stub)?.filter).toBeNull();
    // 焦点回到列表，方向键可以立刻接管。
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("listbox"));
    });
  });

  it("过滤后在过滤框里按 Enter，焦点交给列表且方向键能选中", async () => {
    render(<App client={createBrowserStub()} />);
    await screen.findByText("共 3 项");

    await userEvent.click(filterBox());
    await userEvent.type(filterBox(), "txt");
    expect(await screen.findByText("共 2 项")).toBeDefined();

    fireEvent.keyDown(filterBox(), { key: "Enter" });

    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("listbox"));
    });
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(screen.getByRole("listbox").getAttribute("aria-activedescendant")).toBe("entry-row-0");
  });

  it("过滤没有命中时说「没有匹配的项目」，不说文件夹为空", async () => {
    render(<App client={createBrowserStub()} />);
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    await userEvent.type(filterBox(), "zzz");

    expect(await screen.findByText("没有匹配的项目")).toBeDefined();
    expect(screen.queryByText("此文件夹为空")).toBeNull();
    expect(screen.getByText("共 0 项")).toBeDefined();
  });

  it("过滤词随目录切换清空，不跨目录漂移", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    await userEvent.type(filterBox(), "docs");
    expect(await screen.findByText("共 1 项")).toBeDefined();

    // 进入唯一命中的目录：新目录应回到「没有过滤词」的状态。
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });

    expect(await screen.findByText("共 1 项")).toBeDefined();
    await waitFor(() => {
      expect(lastCall(stub)?.target.segments).toEqual(["Users", "docs"]);
    });
    expect((filterBox() as HTMLInputElement).value).toBe("");
    expect(lastCall(stub)?.filter).toBeNull();
  });

  it("草稿已输入但未落定时也可清除（票 #235 第 7 条）", async () => {
    render(<App client={createBrowserStub()} />);
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const box = filterBox();
    // fireEvent.change 同步派发：draft 已变、debounce 未到，applied 仍空。
    fireEvent.change(box, { target: { value: "无" } });

    const clear = screen.getByRole("button", { name: "清除筛选（Esc）" });
    fireEvent.click(clear);

    expect((box as HTMLInputElement).value).toBe("");
  });

  it("过滤框里打字不会触发列表快捷键（F5 不搬文件）", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    await userEvent.click(filterBox());
    fireEvent.keyDown(filterBox(), { key: "F5" });
    await userEvent.type(filterBox(), "t");

    expect(await screen.findByText("共 2 项")).toBeDefined();
    expect(stub.operations).toHaveLength(0);
  });
});
