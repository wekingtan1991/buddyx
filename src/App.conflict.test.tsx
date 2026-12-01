// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub } from "./test/browserStub";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        start: index * 30,
        size: 30,
      })),
    getTotalSize: () => count * 30,
    scrollToIndex: () => undefined,
    scrollToOffset: () => undefined,
  }),
}));

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

describe("粘贴冲突与删除强确认", () => {
  it("粘贴遇同名弹冲突框，选择后提交带 conflictPolicy", async () => {
    const stub = createBrowserStub();
    stub.conflictProbe = {
      conflicts: [{ entryId: "file-a", name: "a.txt" }],
      medium: "fixed",
    };
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    // 选中 a.txt 并复制，进入 docs 目录粘贴（目标里没有 a.txt，但 stub 探测返回冲突）。
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "c", ctrlKey: true });
    fireEvent.doubleClick(screen.getByText("docs"));
    await screen.findByText("共 1 项");
    fireEvent.keyDown(window, { key: "v", ctrlKey: true });

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeTruthy();
    expect(stub.operations).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "覆盖（旧文件可撤销还原）" }));
    fireEvent.click(screen.getByRole("button", { name: "确认处理" }));

    await waitFor(() => expect(stub.operations).toHaveLength(1));
    expect(stub.operations[0].conflictPolicy?.default).toBe("skip");
    expect(stub.operations[0].conflictPolicy?.overrides["file-a"]).toBe("overwrite");
  });

  it("取消冲突对话框不提交任何操作", async () => {
    const stub = createBrowserStub();
    stub.conflictProbe = {
      conflicts: [{ entryId: "file-a", name: "a.txt" }],
      medium: "fixed",
    };
    render(<App client={stub} />);
    await screen.findByText("共 3 项");
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "c", ctrlKey: true });
    fireEvent.doubleClick(screen.getByText("docs"));
    await screen.findByText("共 1 项");
    fireEvent.keyDown(window, { key: "v", ctrlKey: true });

    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "取消粘贴" }));
    expect(stub.operations).toHaveLength(0);
  });

  it("不可回收介质删除：确认前不删，确认后带 allowPermanent", async () => {
    const stub = createBrowserStub();
    stub.deleteProbe = { medium: "removable", permanent: true };
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Delete" });

    const alert = await screen.findByRole("alertdialog");
    expect(alert).toBeTruthy();
    expect(stub.deletions).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "仍要永久删除" }));
    await waitFor(() => expect(stub.deletions).toHaveLength(1));
    expect(stub.deletions[0].allowPermanent).toBe(true);
  });

  it("取消强确认不删除", async () => {
    const stub = createBrowserStub();
    stub.deleteProbe = { medium: "network", permanent: true };
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Delete" });
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    expect(stub.deletions).toHaveLength(0);
  });

  it("固定盘删除仍直接进回收站，不弹确认", async () => {
    const stub = createBrowserStub();
    stub.deleteProbe = { medium: "fixed", permanent: false };
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Delete" });

    await waitFor(() => expect(stub.deletions).toHaveLength(1));
    expect(stub.deletions[0].allowPermanent).toBe(false);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});
