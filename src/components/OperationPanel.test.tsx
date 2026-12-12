// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import "../i18n";
import type { OperationView } from "../features/browser/useDirectoryBrowser";
import { OperationPanel } from "./OperationPanel";

const failure = (index: number): OperationView["failures"][number] => ({
  entryId: `entry-${index}`,
  name: `文件 ${index}.txt`,
  kind: "IO_ERROR",
  messageKey: "ipc.error.operation.ioError",
  holder: null,
});

function view(failures: OperationView["failures"], failed: number): OperationView {
  return {
    operationId: "op-1",
    kind: "copy",
    state: "partiallyCompleted",
    completed: 1,
    failed,
    total: failures.length + 1,
    currentName: "",
    canCancel: false,
    undoDegraded: false,
    failures,
  };
}

function renderPanel(operation: OperationView) {
  render(
    <OperationPanel
      operation={operation}
      operations={[operation]}
      onSelect={() => undefined}
      onCancel={() => undefined}
      onDismiss={() => undefined}
    />,
  );
}

afterEach(cleanup);

describe("操作进度面板的失败汇总（票 #140）", () => {
  it("少量失败时逐条展示，不出现省略提示", () => {
    renderPanel(view([failure(0), failure(1)], 2));

    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByText(/另有/)).toBeNull();
  });

  it("超过上限时只渲染 200 条并提示省略数", () => {
    renderPanel(
      view(
        Array.from({ length: 205 }, (_, index) => failure(index)),
        205,
      ),
    );

    // 200 条明细 + 1 条省略提示；总条数恒定，不随失败总数增长。
    expect(screen.getAllByRole("listitem")).toHaveLength(201);
    expect(screen.getByText("另有 5 项…")).toBeDefined();
  });

  it("后端已截断明细时按全量失败数计算省略数", () => {
    renderPanel(
      view(
        Array.from({ length: 200 }, (_, index) => failure(index)),
        1000,
      ),
    );

    expect(screen.getAllByRole("listitem")).toHaveLength(201);
    expect(screen.getByText("另有 800 项…")).toBeDefined();
  });
});

describe("进度卡片的标题与关闭入口（票 #178）", () => {
  it("单操作也显示「操作类型 · 状态」", () => {
    renderPanel(view([], 0));

    expect(screen.getByText("复制 · 部分完成")).toBeDefined();
  });

  it("终态给 × 关闭按钮，运行中给取消按钮", () => {
    const onDismiss = vi.fn();
    const onCancel = vi.fn();
    render(
      <OperationPanel
        operation={view([], 0)}
        operations={[view([], 0)]}
        onSelect={() => undefined}
        onCancel={onCancel}
        onDismiss={onDismiss}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "取消操作" })).toBeNull();
  });

  it("运行中只有取消入口，关闭入口不出现", () => {
    const running = { ...view([], 0), state: "running" as const, canCancel: true };
    render(
      <OperationPanel
        operation={running}
        operations={[running]}
        onSelect={() => undefined}
        onCancel={() => undefined}
        onDismiss={() => undefined}
      />,
    );

    expect(screen.getByRole("button", { name: "取消操作（Esc）" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "关闭" })).toBeNull();
  });
});

describe("取消跳过条目的差额展示（票 #290）", () => {
  it("取消终态且有差额时展示「已取消 M 项」，M = total − completed − failed", () => {
    const cancelled = {
      ...view([], 0),
      state: "cancelled" as const,
      completed: 2,
      failed: 1,
      total: 100,
    };
    renderPanel(cancelled);

    expect(screen.getByText("已取消 97 项")).toBeDefined();
  });

  it("取消终态但差额为 0 时不展示", () => {
    const cancelled = {
      ...view([], 0),
      state: "cancelled" as const,
      completed: 3,
      failed: 0,
      total: 3,
    };
    renderPanel(cancelled);

    // 只匹配差额条目本身，不撞标题里的状态词「已取消」。
    expect(screen.queryByText(/^已取消 \d+ 项$/)).toBeNull();
  });

  it("非取消态差额再大也恒不展示（running 的差额只是还没处理到）", () => {
    const running = {
      ...view([], 0),
      state: "running" as const,
      canCancel: true,
      completed: 1,
      failed: 0,
      total: 10,
    };
    renderPanel(running);

    expect(screen.queryByText(/^已取消 \d+ 项$/)).toBeNull();
  });
});

describe("目录子项失败的进度展示（票 #138）", () => {
  it("completed + failed 超过 total 时百分比夹持在 100 以内", () => {
    const partialDir = {
      ...view([failure(0), failure(1), failure(2)], 3),
      completed: 1,
      total: 1,
    };
    renderPanel(partialDir);

    const bar = screen.getByRole("progressbar");
    const now = Number(bar.getAttribute("aria-valuenow"));
    expect(now).toBeLessThanOrEqual(100);
    expect(now).toBeGreaterThan(0);
  });
});
