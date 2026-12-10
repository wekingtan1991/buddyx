// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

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
