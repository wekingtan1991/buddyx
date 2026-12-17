// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import type { EntryPreview } from "./ipc/contract";
import { createBrowserStub, type StubIpcClient } from "./test/browserStub";

vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("./test/virtualizerStub");
  return {
    useVirtualizer: ({ count }: { count: number }) => ({
      getVirtualItems: () => Array.from({ length: count }, (_, index) => virtualItem(index)),
      getTotalSize: () => virtualTotal(count),
      scrollToIndex: () => undefined,
      scrollToOffset: () => undefined,
    }),
  };
});

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

function textPreview(entryId: string, name: string, body: string): EntryPreview {
  return {
    entryId,
    name,
    kind: "text",
    mime: "text/plain; charset=utf-8",
    // 用浏览器内 atob 的逆操作造 UTF-8 base64，避免测试依赖 Node Buffer。
    payloadBase64: btoa(String.fromCharCode(...new TextEncoder().encode(body))),
    sizeBytes: body.length,
    truncated: false,
  };
}

/**
 * 默认页面顺序：0=docs(目录)、1=a.txt、2=b.txt。给三行都注入预览，
 * 测试只关心 UI 行为，判型由 Rust 侧单测覆盖。
 */
async function mount(): Promise<StubIpcClient> {
  const client = createBrowserStub();
  client.previewResults.set("dir-docs", textPreview("dir-docs", "docs", "# 标题 文档"));
  client.previewResults.set("file-a", textPreview("file-a", "a.txt", "# 标题 A\n\n正文 A"));
  client.previewResults.set("file-b", textPreview("file-b", "b.txt", "# 标题 B\n\n正文 B"));
  render(<App client={client} />);
  await screen.findByText("共 3 项");
  return client;
}

function listbox() {
  return screen.getByRole("listbox");
}

/** 把光标定位到给定行（Home 幂等重定标，再向下 delta 行）。 */
function cursorTo(row: number) {
  fireEvent.keyDown(listbox(), { key: "Home" });
  for (let index = 0; index < row; index += 1) {
    fireEvent.keyDown(window, { key: "ArrowDown" });
  }
}

describe("Space 预览 Quick Look（票 #338）", () => {
  it("焦点在列表时按 Space 弹浮层，Markdown 文本被渲染", async () => {
    await mount();
    cursorTo(1); // a.txt

    fireEvent.keyDown(window, { key: " " });

    const dialog = await screen.findByRole("dialog", { name: /快速预览/ });
    expect(dialog).toBeTruthy();
    expect(await screen.findByText("标题 A")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "标题 A" }).tagName).toBe("H1");
  });

  it("→ 在选区内切到下一项，← 回到上一项", async () => {
    await mount();
    cursorTo(2); // b.txt 起始
    // 连续选区 anchor..cursor：Shift+ArrowUp 把 a.txt 纳入选区且光标停在 a.txt。
    fireEvent.keyDown(window, { key: "ArrowUp", shiftKey: true });

    fireEvent.keyDown(window, { key: " " });
    await screen.findByRole("dialog", { name: /快速预览/ });
    expect(await screen.findByText("标题 A")).toBeTruthy();
    expect(screen.getByText("1 / 2")).toBeTruthy();

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(await screen.findByText("标题 B")).toBeTruthy();
    expect(screen.getByText("2 / 2")).toBeTruthy();

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(await screen.findByText("标题 A")).toBeTruthy();
  });

  it("Esc 关闭浮层，且不再把 Esc 漏给列表清空选区", async () => {
    const client = await mount();
    cursorTo(1);
    fireEvent.keyDown(window, { key: " " });
    await screen.findByRole("dialog", { name: /快速预览/ });
    expect(await screen.findByText("标题 A")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // 选区仍在：aria-activedescendant 没被 Esc 清掉。
    expect(listbox().getAttribute("aria-activedescendant")).toBe("entry-row-1");
    expect(client.previewRequests).toContain("file-a");
  });

  it("无可预览条目时 Space 不弹浮层", async () => {
    await mount();
    // 不移动光标：光标 null → 序列为空。
    fireEvent.keyDown(window, { key: " " });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
