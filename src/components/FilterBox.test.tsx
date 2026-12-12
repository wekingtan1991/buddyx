// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { useDirectoryBrowser } from "../features/browser/useDirectoryBrowser";
import i18n, { DEFAULT_LANGUAGE } from "../i18n";
import type { IpcClient } from "../ipc/client";
import { createBrowserStub } from "../test/browserStub";
import { FilterBox } from "./FilterBox";

function Harness({ client }: { client: IpcClient }) {
  const controller = useDirectoryBrowser(client);
  return <FilterBox controller={controller} />;
}

/** createEvent + fireEvent：拿到真实事件对象才能断言 defaultPrevented（票 #144）。 */
function keyDown(target: Element, init: { key: string; ctrlKey?: boolean; altKey?: boolean }) {
  const event = createEvent.keyDown(target, init);
  fireEvent(target, event);
  return event;
}

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

describe("过滤框的 WebView2 保留键拦截（票 #144）", () => {
  it("框内按 F5 / Ctrl+R / Alt+← 只拦默认行为，渲染器不被重载", async () => {
    render(<Harness client={createBrowserStub()} />);
    const input = await screen.findByRole("searchbox", {
      name: "筛选当前文件夹",
    });

    // 「不重载」在 jsdom 里的可观测形态：keydown 被 preventDefault。
    // 真正的整页重载由 WebView2 默认行为触发，jsdom 没有；这里锁定的是
    // 「输入框拦了保留键」这个充分条件。
    expect(keyDown(input, { key: "F5" }).defaultPrevented).toBe(true);
    expect(keyDown(input, { key: "r", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(keyDown(input, { key: "ArrowLeft", altKey: true }).defaultPrevented).toBe(true);

    // 页面还在、输入框仍可输入（渲染器若被重载这些都保不住）。
    fireEvent.change(input, { target: { value: "报告" } });
    expect((input as HTMLInputElement).value).toBe("报告");
  });

  it("打字不拦（保留原生编辑），Esc / Enter 既有行为不变", async () => {
    render(<Harness client={createBrowserStub()} />);
    const input = await screen.findByRole("searchbox", {
      name: "筛选当前文件夹",
    });

    expect(keyDown(input, { key: "a" }).defaultPrevented).toBe(false);

    expect(keyDown(input, { key: "Escape" }).defaultPrevented).toBe(true);

    fireEvent.change(input, { target: { value: "报告" } });
    expect(keyDown(input, { key: "Enter" }).defaultPrevented).toBe(true);
  });
});
