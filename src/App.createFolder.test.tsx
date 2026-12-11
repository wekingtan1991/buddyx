// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import type { DirListingPage, DirTarget } from "./ipc/contract";
import { createBrowserStub } from "./test/browserStub";

/**
 * jsdom 没有布局：真实的虚拟列表量不到视口高度就不会渲染任何行，
 * 新行的内联改名输入框也就无从断言。这里把虚拟器换成「全部渲染」的替身，
 * 只绕过测量，不改被测行为（新建、reveal、改名提交仍走真实控制器与 IPC stub）。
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
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

const HOME: DirTarget = { rootId: "drive-c", segments: ["Users"] };

/** 根目录夹具末尾追加一个新建文件夹条目（stub 不排序，追加即第 4 行）。 */
function homePageWithNewFolder(name: string): DirListingPage {
  return {
    entries: [
      {
        id: "dir-docs",
        name: "docs",
        kind: "directory",
        sizeBytes: null,
        modifiedAtMs: 1_796_112_000_000,
        label: null,
        isPlaceholder: false,
        isSymlink: false,
      },
      {
        id: "file-a",
        name: "a.txt",
        kind: "file",
        sizeBytes: 1_024,
        modifiedAtMs: 1_796_025_600_000,
        label: null,
        isPlaceholder: false,
        isSymlink: false,
      },
      {
        id: "file-b",
        name: "b.txt",
        kind: "file",
        sizeBytes: 2_048,
        modifiedAtMs: 1_796_000_000_000,
        label: null,
        isPlaceholder: false,
        isSymlink: false,
      },
      {
        id: "dir-new",
        name,
        kind: "directory",
        sizeBytes: null,
        modifiedAtMs: 1_796_112_000_000,
        label: null,
        isPlaceholder: false,
        isSymlink: false,
      },
    ],
    total: 4,
    nextOffset: null,
    // 与默认夹具同一指纹：刷新不走「快照漂移」路径，reveal 正常消费。
    revision: "1111111111111111",
  };
}

describe("新建文件夹后直接改名（票 #233）", () => {
  it("Ctrl+Shift+N 建好即进改名态，提交的改名落在新建行上", async () => {
    const stub = createBrowserStub();
    stub.setDirectoryPage(HOME, homePageWithNewFolder("新建文件夹"));
    render(<App client={stub} />);
    await screen.findByText("共 4 项");

    fireEvent.keyDown(window, { key: "N", ctrlKey: true, shiftKey: true });

    const input = await screen.findByRole("textbox", { name: "重命名" });
    expect((input as HTMLInputElement).value).toBe("新建文件夹");
    // 直接改名的前提就是焦点已经在输入框里，用户可以立刻打字。
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: "资料库" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(stub.renames).toHaveLength(1);
    expect(stub.renames[0]?.newName).toBe("资料库");
    // 改名目标必须是新建的那一行，不是刷新前残留的旧选区。
    expect(stub.renames[0]?.entry.id).toBe("dir-new");
  });

  it("后端对重名去重时，改名框填实际落盘名", async () => {
    const stub = createBrowserStub();
    stub.setDirectoryPage(HOME, homePageWithNewFolder("新建文件夹 (2)"));
    stub.nextMutationOutcome = {
      kind: "createFolder",
      completed: 1,
      skipped: 0,
      failures: [],
      createdName: "新建文件夹 (2)",
    };
    render(<App client={stub} />);
    await screen.findByText("共 4 项");

    fireEvent.keyDown(window, { key: "N", ctrlKey: true, shiftKey: true });

    const input = await screen.findByRole("textbox", { name: "重命名" });
    expect((input as HTMLInputElement).value).toBe("新建文件夹 (2)");
    // 后续的改名提交不能再吃这份覆写。
    stub.nextMutationOutcome = null;
    fireEvent.change(input, { target: { value: "报告" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(stub.renames).toHaveLength(1);
    expect(stub.renames[0]?.entry.id).toBe("dir-new");
  });

  it("过滤生效时新建：先清过滤再进改名态，不让目标被筛掉", async () => {
    const stub = createBrowserStub();
    stub.setDirectoryPage(HOME, homePageWithNewFolder("新建文件夹"));
    render(<App client={stub} />);
    await screen.findByText("共 4 项");

    // 现实路径：过滤后按 Enter 把焦点交回列表，再按 Ctrl+Shift+N。
    // 「txt」命中 a/b.txt 但筛掉新建文件夹——目标不可见的最小场景。
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const box = screen.getByRole("searchbox", { name: "筛选当前文件夹" });
    await userEvent.type(box, "txt");
    expect(await screen.findByText("共 2 项")).toBeDefined();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("listbox"));
    });

    fireEvent.keyDown(window, { key: "N", ctrlKey: true, shiftKey: true });

    expect(await screen.findByText("共 4 项")).toBeDefined();
    const input = await screen.findByRole("textbox", { name: "重命名" });
    expect((input as HTMLInputElement).value).toBe("新建文件夹");
    // 过滤清掉了，但焦点没有被抢回过滤框——reset 不带焦点语义。
    expect((box as HTMLInputElement).value).toBe("");
    expect(document.activeElement).toBe(input);
  });

  it("后端没回 createdName 时不进入改名态", async () => {
    const stub = createBrowserStub();
    stub.setDirectoryPage(HOME, homePageWithNewFolder("新建文件夹"));
    stub.nextMutationOutcome = {
      kind: "createFolder",
      completed: 1,
      skipped: 0,
      failures: [],
      createdName: null,
    };
    render(<App client={stub} />);
    await screen.findByText("共 4 项");

    const before = stub.calls.length;
    fireEvent.keyDown(window, { key: "N", ctrlKey: true, shiftKey: true });
    // 刷新落地（这一窗口已走完）后仍没有改名框。
    await waitFor(() => {
      expect(stub.calls.length).toBeGreaterThan(before);
    });
    expect(screen.queryByRole("textbox", { name: "重命名" })).toBeNull();
  });
});
