// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import type { OpenOutcome } from "./ipc/contract";
import { createBrowserStub, type StubIpcClient } from "./test/browserStub";

/**
 * 文件打开（票 188）的 jsdom 用例：双击 / Enter / 右键「打开」三条入口
 * 汇到同一条 `open_entry`（只传逻辑目标 + 条目标识，§7）；目录仍走导航，
 * 不进本命令。四类回执（无关联 / 占位 / 外链确认）全部有可见反馈。
 */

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
  vi.restoreAllMocks();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

const USERS = { rootId: "drive-c", segments: ["Users"] };

async function mount(): Promise<StubIpcClient> {
  const client = createBrowserStub();
  render(<App client={client} />);
  await screen.findByText("共 3 项");
  return client;
}

function row(name: string): HTMLElement {
  const node = screen.getByText(name).closest('[role="option"]');
  if (!(node instanceof HTMLElement)) {
    throw new Error(`找不到行 ${name}`);
  }
  return node;
}

function contextMenuItem(id: string): HTMLElement {
  const node = screen.getByRole("menu").querySelector(`[data-context-action="${id}"]`);
  if (!(node instanceof HTMLElement)) {
    throw new Error(`找不到「${id}」菜单项`);
  }
  return node;
}

/** 让 open_entry 这类 promise 链跑完再断言。 */
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("文件打开（票 188）", () => {
  it("双击文件：交给 open_entry，只带逻辑目标与条目标识（§7）", async () => {
    const client = await mount();

    fireEvent.doubleClick(row("a.txt"));
    await flush();

    expect(client.openRequests).toEqual([
      { target: USERS, entry: { id: "file-a", name: "a.txt" } },
    ]);
  });

  it("双击目录：不进 open_entry，行为与现在完全一致（导航）", async () => {
    const client = await mount();

    fireEvent.doubleClick(row("docs"));
    await flush();

    expect(client.openRequests).toHaveLength(0);
    expect(await screen.findByText("inside.txt")).toBeDefined();
  });

  it("Enter 键：与双击同一条命令", async () => {
    const client = await mount();

    // 光标起点为 null，两次 ArrowDown：第 0 行是 docs 目录，第二格才是 a.txt。
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await flush();

    expect(client.openRequests).toEqual([
      { target: USERS, entry: { id: "file-a", name: "a.txt" } },
    ]);
  });

  it("右键「打开」：与双击同一条命令", async () => {
    const client = await mount();

    fireEvent.contextMenu(row("b.txt"), { clientX: 40, clientY: 60 });
    fireEvent.click(contextMenuItem("open"));
    await flush();

    expect(client.openRequests).toEqual([
      { target: USERS, entry: { id: "file-b", name: "b.txt" } },
    ]);
  });

  it("条目 id 已失效：结构化错误可见，不静默", async () => {
    const client = await mount();
    client.failOpen = {
      code: "NOT_FOUND",
      messageKey: "ipc.error.entryHandleExpired",
      params: {},
    };

    fireEvent.doubleClick(row("a.txt"));
    await flush();

    expect(await screen.findByText("条目信息已过期，请刷新目录后重试。")).toBeDefined();
  });

  it("无关联程序：提示而不是没反应", async () => {
    const client = await mount();
    client.openOutcomes = [{ result: "noAssociation" }];

    fireEvent.doubleClick(row("a.txt"));
    await flush();

    expect(await screen.findByText("系统没有关联程序，无法打开此文件。")).toBeDefined();
  });

  it("占位文件：提示先下载，不静默触发水合", async () => {
    const client = await mount();
    client.openOutcomes = [{ result: "needsDownload" }];

    fireEvent.doubleClick(row("a.txt"));
    await flush();

    expect(await screen.findByText("这是云占位文件，先下载后才能打开。")).toBeDefined();
  });

  describe(".url 外链两阶段确认（票 #234：自绘对话框）", () => {
    const EXTERNAL: OpenOutcome = {
      result: "needsExternalConfirm",
      url: "https://example.com/handbook",
    };

    async function openConfirmDialog(): Promise<StubIpcClient> {
      const client = await mount();
      client.openOutcomes = [EXTERNAL];
      fireEvent.doubleClick(row("a.txt"));
      await flush();
      // 确认框带目标预览（coding-standards §6），URL 完整可见。
      expect(await screen.findByText("https://example.com/handbook")).toBeDefined();
      return client;
    }

    it("确认后带 allowExternal 重发，对话框收起", async () => {
      const client = await openConfirmDialog();

      fireEvent.click(screen.getByRole("button", { name: "确认打开" }));
      await flush();

      expect(client.openRequests).toEqual([
        { target: USERS, entry: { id: "file-a", name: "a.txt" } },
        {
          target: USERS,
          entry: { id: "file-a", name: "a.txt" },
          allowExternal: true,
        },
      ]);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("拒绝就停在原地，不重发", async () => {
      const client = await openConfirmDialog();

      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      await flush();

      expect(client.openRequests).toHaveLength(1);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("Esc 等同拒绝", async () => {
      const client = await openConfirmDialog();
      const dialog = screen.getByRole("dialog");

      fireEvent.keyDown(dialog, { key: "Escape" });
      await flush();

      expect(client.openRequests).toHaveLength(1);
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });
});
