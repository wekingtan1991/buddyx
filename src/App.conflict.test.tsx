// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub } from "./test/browserStub";

vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("./test/virtualizerStub");
  return {
    // 只渲染前 20 行：小目录等于全量，大目录则刻意留着未加载页——「跨页选区」
    // 的用例必须让列表拿不到全部页，否则测的就不是 range 路径（票 #64）。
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

const USERS = { rootId: "drive-c", segments: ["Users"] };
/** 跨页目录规模：500 项 = 3 页（PAGE_SIZE 200），Ctrl+A 必有未加载页。 */
const SPANNING_TOTAL = 500;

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

  it("网络目的地覆盖：勾选不可恢复才提交，且带 allowPermanentOverwrite", async () => {
    const stub = createBrowserStub();
    stub.conflictProbe = {
      conflicts: [{ entryId: "file-a", name: "a.txt" }],
      medium: "network",
    };
    render(<App client={stub} />);
    await screen.findByText("共 3 项");
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "c", ctrlKey: true });
    fireEvent.doubleClick(screen.getByText("docs"));
    await screen.findByText("共 1 项");
    fireEvent.keyDown(window, { key: "v", ctrlKey: true });

    const dialog = await screen.findByRole("dialog");
    // 网络目的地：对话框先明示旧文件不可恢复。
    expect(dialog.textContent).toContain("覆盖时旧文件直接删除");

    fireEvent.click(screen.getByRole("button", { name: "覆盖（旧文件可撤销还原）" }));
    const confirm = screen.getByRole<HTMLButtonElement>("button", { name: "确认处理" });
    expect(confirm.disabled).toBe(true);
    expect(stub.operations).toHaveLength(0);

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(confirm);

    await waitFor(() => expect(stub.operations).toHaveLength(1));
    expect(stub.operations[0].allowPermanentOverwrite).toBe(true);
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
    // 单行选区走 entries 路径，数字必须仍是 1（票 #64 回归面）。
    expect(alert.textContent).toContain("1 个项目");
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

  it("跨页 Ctrl+A 后删除：强确认数字按区间计，不是 0（票 #64）", async () => {
    const stub = createBrowserStub();
    // 3 页的目录：列表只加载首页，Ctrl+A 的选区必然跨到未加载页 → 只发 range。
    stub.setLargeDirectory(USERS, SPANNING_TOTAL);
    stub.deleteProbe = { medium: "removable", permanent: true };
    render(<App client={stub} />);
    await screen.findByText(`共 ${SPANNING_TOTAL} 项`);

    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    fireEvent.keyDown(window, { key: "Delete" });

    const alert = await screen.findByRole("alertdialog");
    // 不可逆操作前的计数必须是真实区间长度，不能因为 entries 为空显示 0
    // （注意别写成 not.toContain("0 个项目")：它是「500 个项目」的子串）。
    expect(alert.textContent).toContain(`${SPANNING_TOTAL} 个项目`);
    expect(alert.textContent).not.toContain("删除 0 个项目");
    expect(stub.deletions).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "仍要永久删除" }));
    await waitFor(() => expect(stub.deletions).toHaveLength(1));

    const request = stub.deletions[0];
    expect(request.entries).toEqual([]);
    expect(request.range).toMatchObject({ start: 0, end: SPANNING_TOTAL - 1 });

    // 弹窗数字与进度分母同源：确认后进度面板的分母必须等于刚才看到的数字。
    expect(screen.getByText(`0/${SPANNING_TOTAL}`)).toBeTruthy();
  });
});
