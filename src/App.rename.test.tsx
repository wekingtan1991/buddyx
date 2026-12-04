// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub } from "./test/browserStub";

/**
 * jsdom 没有布局：真实的虚拟列表量不到视口高度就不会渲染任何行，
 * 内联重命名的输入框也就无从断言。这里把虚拟器换成「全部渲染」的替身，
 * 只绕过测量，不改被测行为（选中、编辑、提交仍走真实控制器与 IPC stub）。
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

describe("内联重命名", () => {
  it("F2 打开输入框，Enter 提交新名字", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "F2" });

    const input = await screen.findByRole("textbox", { name: "重命名" });
    expect((input as HTMLInputElement).value).toBe("docs");

    fireEvent.change(input, { target: { value: "文档" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(stub.renames).toHaveLength(1);
    expect(stub.renames[0]?.newName).toBe("文档");
  });

  it("Esc 关闭输入框且不提交", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} />);
    await screen.findByText("共 3 项");

    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "F2" });
    const input = await screen.findByRole("textbox", { name: "重命名" });

    fireEvent.keyDown(input, { key: "Escape" });

    expect(screen.queryByRole("textbox", { name: "重命名" })).toBeNull();
    expect(stub.renames).toHaveLength(0);
  });
});
