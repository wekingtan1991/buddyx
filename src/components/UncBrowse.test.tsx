// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useDirectoryBrowser } from "../features/browser/useDirectoryBrowser";
import i18n, { DEFAULT_LANGUAGE } from "../i18n";
import type { IpcClient } from "../ipc/client";
import { createBrowserStub, UNC_SHARE } from "../test/browserStub";
import { AddressBar } from "./AddressBar";
import { ConflictDialog } from "./ConflictDialog";

vi.mock("@tanstack/react-virtual", async () => {
  const { virtualItem, virtualTotal } = await import("../test/virtualizerStub");
  return {
    useVirtualizer: ({ count }: { count: number }) => ({
      getVirtualItems: () =>
        Array.from({ length: Math.min(count, 20) }, (_, index) => virtualItem(index)),
      getTotalSize: () => virtualTotal(count),
      scrollToIndex: () => undefined,
      scrollToOffset: () => undefined,
    }),
  };
});

function Harness({ client }: { client: IpcClient }) {
  const controller = useDirectoryBrowser(client);
  const { onKeyDown } = controller;

  useEffect(() => {
    const handler = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onKeyDown]);

  return (
    <>
      <span data-testid="address-text">{controller.addressText}</span>
      <AddressBar controller={controller} />
      <span data-testid="roots">
        {controller.state.roots.map((root) => `${root.kind}:${root.label}`).join("|")}
      </span>
    </>
  );
}

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

describe("UNC 基础浏览（票 #55）", () => {
  it("地址栏输入 UNC 共享回车直达，根随导航结果登记进侧栏", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByRole("button", { name: "Users" });

    await userEvent.click(screen.getByLabelText("编辑地址（Ctrl+L）"));
    const input = screen.getByLabelText<HTMLInputElement>("编辑地址（Ctrl+L）");
    await userEvent.clear(input);
    await userEvent.type(input, `${UNC_SHARE}{enter}`);

    // 面包屑根节点用「网络共享」模板，不是盘符模板。
    expect(await screen.findByRole("button", { name: `网络共享 (${UNC_SHARE})` })).toBeDefined();
    await waitFor(() => {
      expect(screen.getByTestId("address-text").textContent).toBe(UNC_SHARE);
    });
    expect(screen.getByTestId("roots").textContent).toContain(`unc:${UNC_SHARE}`);
  });

  it("从 UNC 退回本地目录，历史与地址文本都跟着回来", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByRole("button", { name: "Users" });

    await userEvent.click(screen.getByLabelText("编辑地址（Ctrl+L）"));
    const input = screen.getByLabelText<HTMLInputElement>("编辑地址（Ctrl+L）");
    await userEvent.clear(input);
    await userEvent.type(input, `${UNC_SHARE}{enter}`);
    await screen.findByRole("button", { name: `网络共享 (${UNC_SHARE})` });

    fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });

    await waitFor(() => {
      expect(screen.getByTestId("address-text").textContent).toBe("C:\\Users");
    });
    expect(await screen.findByRole("button", { name: "Users" })).toBeDefined();
  });
});

describe("网络目的地上的覆盖强确认（票 #55）", () => {
  it("网络目的地勾选覆盖时，未确认不可提交；确认后回调带 acknowledged", () => {
    const onResolve = vi.fn();
    render(
      <ConflictDialog
        conflicts={[{ entryId: "e1", name: "报告.txt" }]}
        permanentOverwrite
        onResolve={onResolve}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByText(/覆盖时旧文件直接删除/)).toBeDefined();

    // 选择覆盖 → 出现确认勾选框，未勾选时确认按钮禁用。
    fireEvent.click(screen.getAllByRole("radio")[1]);
    const ack = screen.getByRole<HTMLInputElement>("checkbox");
    expect(ack.checked).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "确认处理" }).disabled).toBe(true);

    // 未确认时按 Enter 也不提交。
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter" });
    expect(onResolve).not.toHaveBeenCalled();

    fireEvent.click(ack);
    fireEvent.click(screen.getByRole("button", { name: "确认处理" }));

    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve.mock.calls[0][1]).toBe(true);
  });

  it("只选跳过/保留两者时不需要确认", () => {
    const onResolve = vi.fn();
    render(
      <ConflictDialog
        conflicts={[{ entryId: "e1", name: "报告.txt" }]}
        permanentOverwrite
        onResolve={onResolve}
        onCancel={vi.fn()}
      />,
    );

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter" });

    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve.mock.calls[0][1]).toBe(false);
  });
});
