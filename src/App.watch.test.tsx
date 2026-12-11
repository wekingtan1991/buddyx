// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import type { DirListingPage, DirListingRequest, DirTarget } from "./ipc/contract";
import { createBrowserStub, type StubIpcClient } from "./test/browserStub";

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

/** lib 是 ES2020，不能用 Array.prototype.at。 */
function lastCall(stub: StubIpcClient): DirListingRequest | undefined {
  return stub.calls[stub.calls.length - 1];
}

function lastWatchRequest(stub: StubIpcClient): DirTarget[] | undefined {
  return stub.watchRequests[stub.watchRequests.length - 1];
}

const USERS = { rootId: "drive-c", segments: ["Users"] };
const DOCS = { rootId: "drive-c", segments: ["Users", "docs"] };

/** 外部进程新增一个文件后的目录内容（readme.md 不含过滤词 t）。 */
const PAGE_WITH_EXTRA: DirListingPage = {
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
      id: "file-new",
      name: "readme.md",
      kind: "file",
      sizeBytes: 64,
      modifiedAtMs: 1_796_200_000_000,
      label: null,
      isPlaceholder: false,
      isSymlink: false,
    },
  ],
  total: 4,
  nextOffset: null,
  revision: "3333333333333333",
};

describe("目录监听刷新（票 #14）", () => {
  it("只声明可见栏的目录，导航后重新声明", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    expect(lastWatchRequest(stub)).toEqual([USERS]);

    // jsdom 里虚拟列表没有可视高度，行不会挂载：用键盘进入子目录。
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });

    await waitFor(() => {
      expect(lastWatchRequest(stub)).toEqual([DOCS]);
    });
  });

  it("外部新增文件后自动刷新对应标签，且保留过滤词", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    const box = screen.getByRole("searchbox", { name: "筛选当前文件夹" });
    await userEvent.type(box, "t");
    await screen.findByText("共 2 项");
    const callsBefore = stub.calls.length;

    stub.setDirectoryPage(USERS, PAGE_WITH_EXTRA);
    stub.emitDirectoryChange({ changed: [USERS], degraded: [] });

    await waitFor(() => {
      expect(stub.calls.length).toBeGreaterThan(callsBefore);
    });
    expect(lastCall(stub)?.filter).toBe("t");
    // 过滤词仍生效：readme.md 不含 t，所以命中数还是 2。
    expect(await screen.findByText("共 2 项")).toBeDefined();
    expect((box as HTMLInputElement).value).toBe("t");
  });

  it("监听降级只给提示，列表照常可用", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    stub.emitDirectoryChange({ changed: [], degraded: [USERS] });

    expect(await screen.findByText("自动刷新已暂停")).toBeDefined();
    expect(screen.getByText("共 3 项")).toBeDefined();

    // 降级不等于冻结：收到该目录的变化即视为恢复。
    stub.emitDirectoryChange({ changed: [USERS], degraded: [] });
    await waitFor(() => {
      expect(screen.queryByText("自动刷新已暂停")).toBeNull();
    });
  });

  it("Ctrl+R 重发清单时保留降级提示，直到后端确认订阅恢复", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    stub.emitDirectoryChange({ changed: [], degraded: [USERS] });
    expect(await screen.findByText("自动刷新已暂停")).toBeDefined();

    const before = stub.watchRequests.length;
    fireEvent.keyDown(window, { key: "r", ctrlKey: true });
    await waitFor(() => {
      expect(stub.watchRequests.length).toBeGreaterThan(before);
    });
    // 重发清单只改 nonce：不能先把提示抹掉，否则重试失败的瞬间用户看不到降级。
    expect(screen.getByText("自动刷新已暂停")).toBeDefined();

    stub.emitDirectoryChange({ changed: [], degraded: [USERS] });
    expect(screen.getByText("自动刷新已暂停")).toBeDefined();

    stub.emitDirectoryChange({ changed: [USERS], degraded: [] });
    await waitFor(() => {
      expect(screen.queryByText("自动刷新已暂停")).toBeNull();
    });
  });

  it("事件只触发目标匹配的标签重拉", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    const usersCalls = () => stub.calls.filter((call) => call.target.rootId === "drive-c").length;
    const before = usersCalls();

    stub.emitDirectoryChange({
      changed: [{ rootId: "drive-z", segments: ["备份"] }],
      degraded: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(usersCalls()).toBe(before);

    stub.emitDirectoryChange({ changed: [USERS], degraded: [] });
    await waitFor(() => {
      expect(usersCalls()).toBeGreaterThan(before);
    });
    expect(lastCall(stub)?.target).toEqual(USERS);
  });

  it("三栏同目录只声明一次监听；换目录后按去重清单重发", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    // 两栏同起点（Users）再加一栏：三栏都指向同一目录。
    fireEvent.keyDown(window, { key: "\\", code: "Backslash", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByRole("listbox")).toHaveLength(2));
    fireEvent.keyDown(window, {
      key: "|",
      code: "Backslash",
      ctrlKey: true,
      shiftKey: true,
    });
    await waitFor(() => expect(screen.getAllByRole("listbox")).toHaveLength(3));

    // 同一个目录只声明一次；第三栏是活动栏。
    await waitFor(() => expect(lastWatchRequest(stub)).toEqual([USERS]));

    // 第三栏进 docs：清单按显示顺序去重后重发（jsdom 无布局，用键盘导航）。
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    await waitFor(() => expect(lastWatchRequest(stub)).toEqual([USERS, DOCS]));
  });
});
