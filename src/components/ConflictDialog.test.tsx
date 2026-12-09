// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConflictPolicy } from "../ipc/contract";
import i18n, { DEFAULT_LANGUAGE } from "../i18n";
import { ConflictDialog } from "./ConflictDialog";
import { PermanentDeleteDialog } from "./PermanentDeleteDialog";

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(DEFAULT_LANGUAGE);
});

const conflicts = [
  { entryId: "e1", name: "报告.txt" },
  { entryId: "e2", name: "📊 数据.csv" },
];

describe("同名冲突对话框", () => {
  it("逐项选择 + 应用到全部 + 焦点在单选上按 Enter 提交（票 #230 真实交互路径）", async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn<(policy: ConflictPolicy) => void>();
    const onCancel = vi.fn();
    render(<ConflictDialog conflicts={conflicts} onResolve={onResolve} onCancel={onCancel} />);

    // 应用到全部：覆盖
    fireEvent.click(screen.getByRole("button", { name: "覆盖（旧文件可撤销还原）" }));
    // 逐项覆盖第一项为保留两者
    const radios = screen.getAllByRole("radio");
    fireEvent.click(radios[2]); // 第一项的 keepBoth

    // Radix 打开即聚焦面板内首个 radio；Enter 从单选上提交（票 #230）。
    radios[2].focus();
    await user.keyboard("{Enter}");

    expect(onResolve).toHaveBeenCalledTimes(1);
    const policy = onResolve.mock.calls[0][0];
    expect(policy.default).toBe("skip");
    expect(policy.overrides).toEqual({ e1: "keepBoth", e2: "overwrite" });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("方向键在冲突行间移动真实焦点，落在同列单选上（票 #230）", async () => {
    const user = userEvent.setup();
    render(<ConflictDialog conflicts={conflicts} onResolve={vi.fn()} onCancel={vi.fn()} />);

    const radios = screen.getAllByRole("radio");
    radios[2].focus(); // 第一行第三列（保留两者）
    await user.keyboard("{ArrowDown}");

    const entry2Radios = screen.getAllByRole("radio").slice(3);
    expect(document.activeElement).toBe(entry2Radios[2]);

    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(radios[2]);
  });

  it("焦点在取消按钮上按 Enter 只取消，不提交覆盖（2026-12-02 收口语义保留）", async () => {
    const user = userEvent.setup();
    const onResolve = vi.fn();
    const onCancel = vi.fn();
    render(<ConflictDialog conflicts={conflicts} onResolve={onResolve} onCancel={onCancel} />);

    screen.getByRole("button", { name: "取消粘贴" }).focus();
    await user.keyboard("{Enter}");

    expect(onCancel).toHaveBeenCalledOnce();
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("Esc 取消，不提交任何决策", () => {
    const onResolve = vi.fn();
    const onCancel = vi.fn();
    render(<ConflictDialog conflicts={conflicts} onResolve={onResolve} onCancel={onCancel} />);

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    expect(onCancel).toHaveBeenCalledOnce();
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("每个条目都有跳过/覆盖/保留两者三个单选", () => {
    render(<ConflictDialog conflicts={conflicts} onResolve={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getAllByRole("radio")).toHaveLength(6);
    expect(screen.getByText("报告.txt")).toBeTruthy();
    expect(screen.getByText("📊 数据.csv")).toBeTruthy();
  });
});

describe("永久删除强确认", () => {
  it("明示不可恢复，取消不删除，确认才提交", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <PermanentDeleteDialog
        count={3}
        medium="removable"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    expect(screen.getByText(/删除后无法恢复/)).toBeTruthy();
    expect(screen.getByText(/可移动存储设备/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "仍要永久删除" }));
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("Esc 取消", () => {
    const onCancel = vi.fn();
    render(
      <PermanentDeleteDialog count={1} medium="network" onConfirm={vi.fn()} onCancel={onCancel} />,
    );
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
    expect(onCancel).toHaveBeenCalledOnce();
  });
});
