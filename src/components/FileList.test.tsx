// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import "../i18n";
import { initialBrowserState, type BrowserState } from "../features/browser/browserState";
import type { PaneController } from "../features/browser/useDirectoryBrowser";
import { FileList } from "./FileList";

// 没有全局 afterEach 的自动清理：每个用例自己收尾，避免 DOM 串场。
afterEach(cleanup);

const USERS = { rootId: "drive-c", segments: ["Users"] };

function paneWith(state: BrowserState, retryPages: () => void): PaneController {
  return {
    tabId: "tab-1",
    active: true,
    state,
    target: USERS,
    addressText: "C:\\Users",
    selected: 0,
    renaming: null,
    retryNonce: 0,
    readScroll: () => 0,
    trackScroll: () => undefined,
    ensurePages: () => undefined,
    retryPages,
    selectIndex: () => undefined,
    openIndex: () => undefined,
    sortBy: () => undefined,
    commitRename: () => Promise.resolve(),
    cancelRename: () => undefined,
    activate: () => undefined,
  };
}

/** 大目录 + 指定失败页：可见窗口落在第 0 页。 */
function stateWithFailedPages(failedPages: number[]): BrowserState {
  return {
    ...initialBrowserState,
    boot: "ready",
    history: [USERS],
    historyIndex: 0,
    addressText: "C:\\Users",
    generation: 1,
    total: 100_000,
    phase: "ready",
    pages: new Map(),
    failedPages: new Set(failedPages),
  };
}

describe("失败页的行内错误（票 #34 第 9 项）", () => {
  it("可见页拉取失败时给出错误与重试入口，重试回调按栏触发", () => {
    const retryPages = vi.fn();
    render(<FileList pane={paneWith(stateWithFailedPages([0]), retryPages)} />);

    expect(screen.getByRole("alert").textContent).toContain("这一页读取失败");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(retryPages).toHaveBeenCalledTimes(1);
  });

  it("失败页不在可见窗口时不打扰用户", () => {
    render(<FileList pane={paneWith(stateWithFailedPages([5]), () => undefined)} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("没有失败页时列表顶部保持干净", () => {
    render(<FileList pane={paneWith(stateWithFailedPages([]), () => undefined)} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
