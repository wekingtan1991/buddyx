// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import { ConflictDialog } from "./components/ConflictDialog";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub, type StubIpcClient } from "./test/browserStub";

vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("./test/virtualizerStub");
  return {
    useVirtualizer: ({ count }: { count: number }) => {
      const visible = Math.min(count, 20);
      return {
        getVirtualItems: () => Array.from({ length: visible }, (_, index) => virtualItem(index)),
        getTotalSize: () => virtualTotal(count),
        scrollToIndex: () => undefined,
        scrollToOffset: () => undefined,
      };
    },
  };
});

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

const DOCS = { rootId: "drive-c", segments: ["Users", "docs"] };
const conflicts = [{ entryId: "e1", name: "a.txt" }];

/** 走「复制 → 进 docs → 粘贴」路径打开冲突对话框。 */
async function openConflictDialog(stub: StubIpcClient) {
  stub.conflictProbe = { conflicts, medium: "fixed" };
  render(<App client={stub} />);
  await screen.findByText("共 3 项");
  fireEvent.keyDown(window, { key: "ArrowDown" });
  fireEvent.keyDown(window, { key: "ArrowDown" });
  fireEvent.keyDown(window, { key: "c", ctrlKey: true });
  fireEvent.doubleClick(screen.getByText("docs"));
  await screen.findByText("共 1 项");
  // 焦点落位是异步 effect（`useFocusOnReady`，src/components/fileView/useScrollRestore.ts）：
  // 等它真正交给列表再快照。慢机/CI 负载下这里若直接读，抓到的是 <body>，
  // 而对话框恢复焦点用的是「打开那一刻」的落点（列表容器），两个元素根本不同，
  // 后续断言再套 waitFor 也等不到（票 #324）。
  const trigger = await waitFor(() => {
    const active = document.activeElement;
    expect(active).not.toBe(document.body);
    expect(screen.getByRole("listbox").contains(active)).toBe(true);
    return active as HTMLElement;
  });
  fireEvent.keyDown(window, { key: "v", ctrlKey: true });
  const dialog = await screen.findByRole("dialog");
  return { dialog, trigger };
}

describe("强确认对话框的键盘收口（2026-12-02 评审）", () => {
  it("焦点在取消按钮上按 Enter 是取消，焦点在单选上按 Enter 才提交（票 #230）", async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn();
    const onCancel = vi.fn();
    render(<ConflictDialog conflicts={conflicts} onResolve={onResolve} onCancel={onCancel} />);

    const cancel = screen.getByRole("button", { name: "取消粘贴" });
    cancel.focus();
    await user.keyboard("{Enter}");
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onResolve).not.toHaveBeenCalled();

    // 真实交互路径：焦点回到单选（对话框打开时的默认落点），Enter 提交。
    screen.getAllByRole("radio")[0].focus();
    await user.keyboard("{Enter}");
    expect(onResolve).toHaveBeenCalledOnce();
  });

  it("Tab 不走出对话框，关闭后焦点回到触发前的位置", async () => {
    const user = userEvent.setup();
    const stub = createBrowserStub();
    const { dialog, trigger } = await openConflictDialog(stub);
    expect(dialog.contains(document.activeElement)).toBe(true);

    for (let index = 0; index < 8; index += 1) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }

    fireEvent.click(screen.getByRole("button", { name: "取消粘贴" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // 焦点恢复同样由 effect 完成，等它落地再判，避免把「还在路上」判成回归（票 #324）。
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("对话框打开期间列表刷新，焦点仍在对话框内且 Esc 可用", async () => {
    const stub = createBrowserStub();
    const { dialog } = await openConflictDialog(stub);
    const before = stub.calls.length;
    const focused = document.activeElement;

    stub.emitDirectoryChange({ changed: [DOCS], degraded: [] });
    await waitFor(() => expect(stub.calls.length).toBeGreaterThan(before));
    expect(document.activeElement).toBe(focused);
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("右下角 Toast 提示", () => {
  /** 选中一行、提交固定盘删除、推终态进度。 */
  async function deleteToRecycleBin(stub: StubIpcClient, undoDegraded = false) {
    render(<App client={stub} />);
    await screen.findByText("共 3 项");
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Delete" });
    await waitFor(() => expect(stub.deletions).toHaveLength(1));
    stub.emitOperationProgress({
      operationId: stub.deletions[0]?.operationId ?? "",
      kind: "delete",
      state: "completed",
      completed: 1,
      failed: 0,
      total: 1,
      currentName: "",
      failures: [],
      undoDegraded,
    });
  }

  it("回收站删除成功走 status Toast，不抢列表焦点", async () => {
    const stub = createBrowserStub();
    stub.deleteProbe = { medium: "fixed", permanent: false };
    await deleteToRecycleBin(stub);
    const message = await screen.findByText("已移到回收站，可撤销");
    expect(message.closest('[role="status"]')).not.toBeNull();
    expect(document.activeElement?.getAttribute("role")).toBe("listbox");
  });

  it("undoDegraded 走 alert Toast；关闭按钮键盘可达", async () => {
    const user = userEvent.setup();
    const stub = createBrowserStub();
    stub.deleteProbe = { medium: "fixed", permanent: false };
    await deleteToRecycleBin(stub, true);
    const message = await screen.findByText(/本次操作无法撤销/);
    expect(message.closest('[role="alert"]')).not.toBeNull();

    await user.click(screen.getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByText(/本次操作无法撤销/)).toBeNull());
  });
});
