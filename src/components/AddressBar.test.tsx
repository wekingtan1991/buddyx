// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { useDirectoryBrowser } from "../features/browser/useDirectoryBrowser";
import i18n, { DEFAULT_LANGUAGE } from "../i18n";
import type { IpcClient } from "../ipc/client";
import { createBrowserStub } from "../test/browserStub";
import { AddressBar } from "./AddressBar";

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
    </>
  );
}

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

describe("面包屑与可编辑地址栏", () => {
  it("逐级显示路径并高亮当前层级，点击上级直接跳转", async () => {
    const client = createBrowserStub();
    render(<Harness client={client} />);

    const current = await screen.findByRole("button", { name: "Users" });
    expect(current.getAttribute("aria-current")).toBe("location");

    await userEvent.click(screen.getByRole("button", { name: "本地磁盘 (C:)" }));

    expect(client.calls[client.calls.length - 1]?.target).toEqual({
      rootId: "drive-c",
      segments: [],
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Users" })).toBeNull();
    });
  });

  it("点击地址栏进入编辑态，粘贴路径回车后直达", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByRole("button", { name: "Users" });

    await userEvent.click(screen.getByLabelText("编辑地址（Ctrl+L）"));
    const input = screen.getByLabelText<HTMLInputElement>("编辑地址（Ctrl+L）");
    expect(input.value).toBe("C:\\Users");

    await userEvent.clear(input);
    await userEvent.type(input, "C:\\Users\\docs{enter}");

    expect(await screen.findByRole("button", { name: "docs" })).toBeDefined();
    expect(screen.getByRole("button", { name: "docs" }).getAttribute("aria-current")).toBe(
      "location",
    );
  });

  it("提交无效地址时留在编辑态并给出 i18n 错误文案", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByRole("button", { name: "Users" });

    await userEvent.click(screen.getByLabelText("编辑地址（Ctrl+L）"));
    const input = screen.getByLabelText("编辑地址（Ctrl+L）");
    await userEvent.clear(input);
    await userEvent.type(input, "Users\\docs{enter}");

    expect(await screen.findByRole("alert")).toBeDefined();
    expect(screen.getByRole("alert").textContent).toContain("地址格式不受支持");
    expect(screen.getByLabelText("编辑地址（Ctrl+L）")).toBeDefined();
  });

  it("Esc 还原面包屑并丢弃草稿", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByRole("button", { name: "Users" });

    await userEvent.click(screen.getByLabelText("编辑地址（Ctrl+L）"));
    const input = screen.getByLabelText("编辑地址（Ctrl+L）");
    await userEvent.clear(input);
    await userEvent.type(input, "D:\\other{escape}");

    expect(await screen.findByRole("button", { name: "Users" })).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("点击面包屑空白处也能进入编辑态", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByRole("button", { name: "Users" });
    await waitFor(() => {
      expect(screen.getByTestId("address-text").textContent).toBe("C:\\Users");
    });

    fireEvent.click(screen.getByRole("navigation", { name: "地址栏" }));

    const input = await screen.findByLabelText<HTMLInputElement>("编辑地址（Ctrl+L）");
    expect(input.value).toBe("C:\\Users");
  });

  it("编辑态重复按 Ctrl+L 只聚焦，不丢失未提交草稿", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByRole("button", { name: "Users" });
    await waitFor(() => {
      expect(screen.getByTestId("address-text").textContent).toBe("C:\\Users");
    });

    await userEvent.click(screen.getByLabelText("编辑地址（Ctrl+L）"));
    const input = screen.getByLabelText<HTMLInputElement>("编辑地址（Ctrl+L）");
    await userEvent.clear(input);
    await userEvent.type(input, "D:\\new");
    fireEvent.keyDown(window, { key: "l", ctrlKey: true });

    expect(screen.getByLabelText<HTMLInputElement>("编辑地址（Ctrl+L）").value).toBe("D:\\new");
  });

  it("Ctrl+L 从列表焦点进入编辑态并全选当前文本", async () => {
    render(<Harness client={createBrowserStub()} />);
    await screen.findByRole("button", { name: "Users" });
    await waitFor(() => {
      expect(screen.getByTestId("address-text").textContent).toBe("C:\\Users");
    });

    fireEvent.keyDown(window, { key: "l", ctrlKey: true });

    const input = await screen.findByLabelText<HTMLInputElement>("编辑地址（Ctrl+L）");
    expect(input.value).toBe("C:\\Users");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("C:\\Users".length);
  });
});
