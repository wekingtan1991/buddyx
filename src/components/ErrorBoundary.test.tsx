// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import i18n, { DEFAULT_LANGUAGE } from "../i18n";
import { ErrorBoundary } from "./ErrorBoundary";

/** 模拟一条含绝对路径的渲染异常，用来验证路径不进兜底 UI（§6）。 */
const SENSITIVE_PATH = "C:\\Users\\secret\\private-file.txt";

function ThrowingComponent(): React.JSX.Element {
  throw new Error(`渲染失败：${SENSITIVE_PATH}`);
}

// React 在捕获渲染错误时会向 console.error 输出原始错误；测试期静音，避免污染输出。
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("根级 ErrorBoundary（票 #136）", () => {
  it("渲染期抛错时显示兜底文案与重载入口，而不是白屏", () => {
    render(
      <ErrorBoundary>
        <ThrowingComponent />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("界面遇到问题");
    expect(alert.textContent).toContain("界面渲染时发生异常");
    expect(screen.getByRole("button", { name: "重新加载" })).toBeDefined();
    expect(document.body.textContent).not.toContain(SENSITIVE_PATH);
  });

  it("重载按钮调用注入的 onReload 回调", async () => {
    const onReload = vi.fn();
    render(
      <ErrorBoundary onReload={onReload}>
        <ThrowingComponent />
      </ErrorBoundary>,
    );

    await userEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("切到 en-US 后兜底文案同步切换，且没有中文残留", async () => {
    await i18n.changeLanguage("en-US");
    render(
      <ErrorBoundary>
        <ThrowingComponent />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Something went wrong");
    expect(alert.textContent).toContain("Reload the window to try again");
    expect(screen.getByRole("button", { name: "Reload" })).toBeDefined();
    expect(alert.textContent).not.toMatch(/[\u3400-\u9fff]/);
    expect(document.body.textContent).not.toContain(SENSITIVE_PATH);
  });

  it("子组件正常渲染时不显示兜底页", () => {
    render(
      <ErrorBoundary>
        <div>正常内容</div>
      </ErrorBoundary>,
    );

    expect(screen.getByText("正常内容")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
