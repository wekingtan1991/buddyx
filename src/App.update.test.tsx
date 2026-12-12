// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import App from "./App";
import i18n, { DEFAULT_LANGUAGE } from "./i18n";
import type { OperationProgress } from "./ipc/contract";
import { createBrowserStub, type StubIpcClient } from "./test/browserStub";

const AVAILABLE = {
  status: "available" as const,
  version: "0.2.0",
  date: "2026-12-08T09:30:00Z",
  notes: "新增更新器与设置入口。",
};

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

function updateDialog() {
  return screen.getByRole("dialog", { name: "应用更新" });
}

async function openCheckDialog(stub: StubIpcClient): Promise<void> {
  render(<App client={stub} />);
  await screen.findByText("共 3 项");
  fireEvent.click(screen.getByRole("button", { name: "设置（Ctrl+,）" }));
  const settings = await screen.findByRole("dialog", { name: "设置" });
  fireEvent.click(within(settings).getByRole("button", { name: "检查更新" }));
  await screen.findByRole("dialog", { name: "应用更新" });
}

async function openAvailableDialog(stub: StubIpcClient): Promise<void> {
  await openCheckDialog(stub);
  expect(await within(updateDialog()).findByText("发现新版本 0.2.0，是否更新？")).toBeDefined();
}

describe("更新对话框（票 #198）", () => {
  it("检查 → 下载 → 安装是三次独立调用，notes 纯文本可见", async () => {
    const stub = createBrowserStub();
    stub.updateCheckOutcome = AVAILABLE;
    await openAvailableDialog(stub);

    expect(stub.updateCheckCalls).toHaveLength(1);
    expect(within(updateDialog()).getByText("新增更新器与设置入口。")).toBeDefined();
    expect(stub.updateDownloadCalls).toHaveLength(0);
    expect(stub.updateInstallCalls).toHaveLength(0);

    fireEvent.click(within(updateDialog()).getByRole("button", { name: "立即更新" }));
    expect(stub.updateDownloadCalls).toHaveLength(1);
    expect(stub.updateInstallCalls).toHaveLength(0);

    act(() => {
      stub.emitUpdateDownload({ kind: "started", downloaded: 0, total: 1024 });
      stub.emitUpdateDownload({ kind: "progress", downloaded: 512, total: 1024 });
    });
    await waitFor(() => {
      expect(within(updateDialog()).getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
        "50",
      );
    });

    act(() => {
      stub.emitUpdateDownload({ kind: "finished", downloaded: 1024, total: 1024 });
    });
    expect(
      await within(updateDialog()).findByText("版本 0.2.0 已下载完成，可以安装。"),
    ).toBeDefined();
    expect(stub.updateInstallCalls).toHaveLength(0);

    fireEvent.click(within(updateDialog()).getByRole("button", { name: "安装更新" }));
    await waitFor(() => expect(stub.updateInstallCalls).toHaveLength(1));
  });

  it("下载中可取消，迟到的事件不会重新打开已放弃的流程", async () => {
    const stub = createBrowserStub();
    stub.updateCheckOutcome = AVAILABLE;
    await openAvailableDialog(stub);
    fireEvent.click(within(updateDialog()).getByRole("button", { name: "立即更新" }));

    fireEvent.click(within(updateDialog()).getByRole("button", { name: "取消下载" }));
    expect(stub.updateCancelCalls).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "应用更新" })).toBeNull());

    act(() => {
      stub.emitUpdateDownload({ kind: "finished", downloaded: 10, total: 10 });
    });
    expect(screen.queryByRole("dialog", { name: "应用更新" })).toBeNull();
    expect(stub.updateInstallCalls).toHaveLength(0);
  });

  it("installing 阶段禁用取消并说明原因", async () => {
    const stub = createBrowserStub();
    stub.updateCheckOutcome = AVAILABLE;
    stub.installUpdate = () => new Promise<void>(() => undefined);
    await openAvailableDialog(stub);
    fireEvent.click(within(updateDialog()).getByRole("button", { name: "立即更新" }));
    act(() => {
      stub.emitUpdateDownload({ kind: "finished", downloaded: 10, total: 10 });
    });
    await within(updateDialog()).findByText("版本 0.2.0 已下载完成，可以安装。");

    fireEvent.click(within(updateDialog()).getByRole("button", { name: "安装更新" }));
    // 正文与 footer 都是「正在安装更新…」：正文说明不可取消，footer 换中性文案（票 #235 第 16 条）。
    expect((await within(updateDialog()).findAllByText("正在安装更新…")).length).toBeGreaterThan(0);
    expect(
      within(updateDialog())
        .getByRole("button", { name: "正在安装更新…" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(within(updateDialog()).queryByRole("button", { name: "取消下载" })).toBeNull();
    expect(
      within(updateDialog()).getByText("安装阶段无法取消，Windows 安装器接管后必须完成。"),
    ).toBeDefined();
    expect(stub.updateCancelCalls).toHaveLength(0);
  });

  it("有进行中 Operation 时禁用安装并给出理由", async () => {
    const stub = createBrowserStub();
    stub.updateCheckOutcome = AVAILABLE;
    const running: OperationProgress = {
      operationId: "op-running",
      kind: "copy",
      state: "running",
      completed: 0,
      failed: 0,
      total: 2,
      currentName: "报告.txt",
      failures: [],
      undoDegraded: false,
    };
    stub.progressSnapshotFallback = running;
    await openAvailableDialog(stub);
    await waitFor(() => expect(stub.progressListener).not.toBeNull());
    act(() => stub.emitOperationProgress(running));

    fireEvent.click(within(updateDialog()).getByRole("button", { name: "立即更新" }));
    act(() => {
      stub.emitUpdateDownload({ kind: "finished", downloaded: 10, total: 10 });
    });
    await within(updateDialog()).findByText("版本 0.2.0 已下载完成，可以安装。");
    expect(
      within(updateDialog()).getByRole("button", { name: "安装更新" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(within(updateDialog()).getByText(/还有文件操作正在进行/)).toBeDefined();
    expect(stub.updateInstallCalls).toHaveLength(0);
  });

  it("检查失败在对话框里显示双语错误文案", async () => {
    const stub = createBrowserStub();
    stub.failUpdateCheck = {
      code: "IO_ERROR",
      messageKey: "ipc.error.updateCheckFailed",
      params: {},
    };
    await openCheckDialog(stub);
    expect(
      await within(updateDialog()).findByText("检查更新失败，请检查网络后重试。"),
    ).toBeDefined();
  });

  it("启动期读回的失败留痕只提示一次，关掉即清", async () => {
    render(<App client={createBrowserStub()} initialUpdateFailure={{ stage: "download" }} />);
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("上次下载更新失败，请检查网络后重试。")).toBeDefined();
    fireEvent.click(within(alert).getByRole("button", { name: "知道了" }));
    await waitFor(() =>
      expect(screen.queryByText("上次下载更新失败，请检查网络后重试。")).toBeNull(),
    );
  });

  it("版本信息缺失时不渲染空版本插值文案（票 #235 第 16 条）", async () => {
    const stub = createBrowserStub();
    stub.updateCheckOutcome = { ...AVAILABLE, version: "" };
    await openCheckDialog(stub);

    expect(await within(updateDialog()).findByText("发现新版本，是否更新？")).toBeDefined();
    // 旧实现会用带 {{version}} 的模板产出「发现新版本 ，是否更新？」（版本位为空串）。
    expect(screen.queryByText("发现新版本 ，是否更新？")).toBeNull();
  });

  it("无更新时明确告知，不静默", async () => {
    const stub = createBrowserStub();
    render(<App client={stub} />);
    await screen.findByText("共 3 项");
    fireEvent.click(screen.getByRole("button", { name: "设置（Ctrl+,）" }));
    const settings = await screen.findByRole("dialog", { name: "设置" });
    fireEvent.click(within(settings).getByRole("button", { name: "检查更新" }));
    expect(await within(updateDialog()).findByText("当前已是最新版本。")).toBeDefined();
    expect(stub.updateDownloadCalls).toHaveLength(0);
  });
});
