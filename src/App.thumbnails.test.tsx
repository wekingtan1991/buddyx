// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import { createBrowserStub } from "./test/browserStub";

// jsdom 无布局：与 App.split.test 同策略，把虚拟器换成「全部渲染」替身。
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

beforeEach(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => ({
      createImageData: (width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),
      }),
      putImageData: vi.fn(),
    }),
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "toDataURL", {
    configurable: true,
    value: () => "data:image/png;base64,THUMB",
  });
});

afterEach(async () => {
  cleanup();
  delete window.__BUDDYX_NO_ENTRY_ICONS__;
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

describe("列表缩略图列（票 #59）", () => {
  it("默认关闭；纯键盘可开启，开启后只为可见条目取图", async () => {
    const client = createBrowserStub();
    client.thumbnailResult = {
      entryId: "file-a",
      width: 1,
      height: 1,
      rgba: [12, 34, 56, 255],
      isFallback: false,
    };
    render(<App client={client} />);
    await screen.findByText("共 3 项");

    const toggle = screen.getByRole("button", { name: "显示缩略图列" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector('[data-column="thumbnail"]')).toBeNull();
    expect(client.thumbnailRequests).toEqual([]);

    // Tab 到开关后用 Space 激活：全程键盘可完成。
    toggle.focus();
    await userEvent.keyboard(" ");
    await waitFor(() => expect(toggle.getAttribute("aria-pressed")).toBe("true"));
    expect(document.querySelector('[data-column="thumbnail"]')).not.toBeNull();
    await waitFor(() => expect(client.thumbnailRequests.length).toBeGreaterThan(0));
    expect(client.thumbnailRequests.every((id) => !id.includes("\\"))).toBe(true);
    expect(document.querySelector("[data-shell-thumbnail]")).not.toBeNull();
  });

  it("核心分页口径下不请求缩略图，开关也不出现", async () => {
    window.__BUDDYX_NO_ENTRY_ICONS__ = true;
    const client = createBrowserStub();
    render(<App client={client} />);
    await screen.findByText("共 3 项");

    expect(screen.queryByRole("button", { name: "显示缩略图列" })).toBeNull();
    expect(client.thumbnailRequests).toEqual([]);
  });

  it("清空只丢展示位图；恢复前台事件后按可见窗口重新取图", async () => {
    const client = createBrowserStub();
    client.thumbnailResult = {
      entryId: "file-a",
      width: 1,
      height: 1,
      rgba: [12, 34, 56, 255],
      isFallback: false,
    };
    render(<App client={client} />);
    await screen.findByText("共 3 项");
    await userEvent.click(screen.getByRole("button", { name: "显示缩略图列" }));
    await waitFor(() => expect(document.querySelector("[data-shell-thumbnail]")).not.toBeNull());
    const before = client.thumbnailRequests.length;

    client.emitThumbnailsInvalidated("cleared");
    await waitFor(() => expect(document.querySelector("[data-shell-thumbnail]")).toBeNull());
    expect(client.thumbnailRequests.length).toBe(before);

    client.emitThumbnailsInvalidated("restored");
    await waitFor(() => expect(document.querySelector("[data-shell-thumbnail]")).not.toBeNull());
    expect(client.thumbnailRequests.length).toBeGreaterThan(before);
  });
});
