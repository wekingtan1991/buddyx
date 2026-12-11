// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

// 控制器用 useTranslation 取本地化文案，测试里先初始化 i18n 实例。
import "../../i18n";
import type { OperationProgress } from "../../ipc/contract";
import { createBrowserStub } from "../../test/browserStub";
import { useDirectoryBrowser, type KeyboardCommandEvent } from "./useDirectoryBrowser";

const USERS = { rootId: "drive-c", segments: ["Users"] };
const DOCS = { rootId: "drive-c", segments: ["Users", "docs"] };

function key(value: string, init: Partial<KeyboardCommandEvent> = {}): KeyboardCommandEvent {
  return {
    key: value,
    altKey: false,
    ctrlKey: false,
    shiftKey: false,
    repeat: false,
    target: null,
    preventDefault: () => undefined,
    ...init,
  };
}

function progressOf(
  operationId: string,
  kind: OperationProgress["kind"],
  state: OperationProgress["state"],
  completed: number,
): OperationProgress {
  return {
    operationId,
    kind,
    state,
    completed,
    failed: 0,
    total: 1,
    currentName: "a.txt",
    failures: [],
    undoDegraded: false,
  };
}

async function mountBrowser(stub = createBrowserStub()) {
  const view = renderHook(() => useDirectoryBrowser(stub));
  await waitFor(() => {
    expect(view.result.current.state.total).toBe(3);
  });
  return { client: stub, ...view };
}

/** 复制第 row 行（从 Users 的 docs 起算）并粘贴到 docs；返回提交前的调用数。 */
async function copyRowToDocs(
  result: { current: ReturnType<typeof useDirectoryBrowser> },
  row: number,
) {
  act(() => {
    result.current.navigateTo(USERS);
  });
  await waitFor(() => {
    expect(result.current.state.total).toBe(3);
  });
  for (let press = 0; press < row; press += 1) {
    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
  }
  act(() => {
    result.current.onKeyDown(key("c", { ctrlKey: true }));
  });
  act(() => {
    result.current.navigateTo(DOCS);
  });
  await waitFor(() => {
    expect(result.current.target?.segments).toEqual(["Users", "docs"]);
  });
  act(() => {
    result.current.onKeyDown(key("v", { ctrlKey: true }));
  });
}

describe("并发进度与订阅健壮性（票 #34）", () => {
  it("两个并发 Operation 都留在面板里，可切换查看并分别取消", async () => {
    const { client, result } = await mountBrowser();

    await copyRowToDocs(result, 2);
    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
    await copyRowToDocs(result, 3);
    await waitFor(() => {
      expect(client.operations).toHaveLength(2);
    });

    const [first, second] = client.operations;
    expect(first).toBeDefined();
    expect(second).toBeDefined();

    // 事件乱序到达：两个都必须留在登记表里，不能互相覆盖。
    act(() => {
      client.emitOperationProgress(progressOf(second?.operationId ?? "", "copy", "running", 0));
      client.emitOperationProgress(progressOf(first?.operationId ?? "", "copy", "running", 1));
    });

    await waitFor(() => {
      expect(result.current.operations).toHaveLength(2);
    });
    // 列表按提交顺序；默认展示最新提交的那个。
    expect(result.current.operations.map((item) => item.operationId)).toEqual([
      first?.operationId,
      second?.operationId,
    ]);
    expect(result.current.operation?.operationId).toBe(second?.operationId);

    act(() => {
      result.current.selectOperation(first?.operationId ?? null);
    });
    expect(result.current.operation?.operationId).toBe(first?.operationId);
    expect(result.current.operation?.completed).toBe(1);

    // Esc 取消的是面板展示的那个，另一个不受影响。
    act(() => {
      result.current.onKeyDown(key("Escape"));
    });
    await waitFor(() => {
      expect(client.cancelledOperations).toEqual([first?.operationId]);
    });
    // 取消只是「发请求」：终态事件到达前，面板仍停在被取消的这一项上。
    expect(result.current.operation?.operationId).toBe(first?.operationId);
    expect(result.current.operation?.canCancel).toBe(true);
  });

  it("进度订阅不随 dispatch 拆装：翻页、导航后仍只有一次订阅", async () => {
    const { client, result } = await mountBrowser();
    expect(client.progressSubscriptions).toBe(1);

    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.navigateTo(DOCS);
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });
    act(() => {
      result.current.panes[0]?.ensurePages(0, 0);
    });
    await waitFor(() => {
      expect(result.current.state.pages.get(0)).toBeDefined();
    });

    // 旧实现在每次 dispatch 后重建 effect：这条断言会看到 2 次以上订阅。
    expect(client.progressSubscriptions).toBe(1);
  });

  it("进度订阅失败：文案独立，靠轮询把进度追上来", async () => {
    const stub = createBrowserStub();
    stub.failProgressSubscription = true;
    // 后端已有进度快照：轮询一次就能看到 running，不必等事件。
    stub.progressSnapshotFallback = progressOf("", "copy", "running", 1);

    const { client, result } = await mountBrowser(stub);
    await waitFor(() => {
      expect(result.current.operationError?.messageKey).toBe("browser.operation.subscribeFailed");
    });

    await copyRowToDocs(result, 2);
    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
    const operationId = client.operations[0]?.operationId ?? "";

    await waitFor(() => {
      expect(result.current.operation?.state).toBe("running");
    });
    expect(client.progressQueries).toContain(operationId);
  });

  it("轮询发现后端已忘记该 id：收起该项、刷新列表并如实提示", async () => {
    const stub = createBrowserStub();
    stub.failProgressSubscription = true;
    stub.progressSnapshotFallback = null;

    const { client, result } = await mountBrowser(stub);
    await copyRowToDocs(result, 2);
    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
    const generation = result.current.state.generation;

    // 终态事件丢了、后端登记表也已清理：不能编造「已完成」。
    // 以「如实提示」为同步点——它只会在轮询确认操作已结束后出现。
    await waitFor(() => {
      expect(result.current.notice?.messageKey).toBe("browser.notice.progressLost");
    });
    expect(result.current.operations).toHaveLength(0);
    expect(result.current.operation).toBeNull();
    expect(result.current.state.generation).toBeGreaterThan(generation);
  });

  it("复制终态也刷新列表（票 #34 第 7 项）", async () => {
    const { client, result } = await mountBrowser();
    await copyRowToDocs(result, 2);
    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
    const generation = result.current.state.generation;

    act(() => {
      client.emitOperationProgress(
        progressOf(client.operations[0]?.operationId ?? "", "copy", "completed", 1),
      );
    });

    await waitFor(() => {
      expect(result.current.state.generation).toBeGreaterThan(generation);
    });
    // 复制不产生撤销步骤（ADR-0003），撤销栈不该被翻起来。
    expect(result.current.canUndo).toBe(false);
  });

  it("删除终态：清选区、刷新列表，并刷新撤销栈（测试缺口）", async () => {
    const { client, result } = await mountBrowser();
    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    expect(result.current.selected).toBe(1);
    expect(result.current.canUndo).toBe(false);

    await act(async () => {
      await result.current.deleteSelection();
    });
    await waitFor(() => {
      expect(client.deletions).toHaveLength(1);
    });
    const generation = result.current.state.generation;

    act(() => {
      client.emitOperationProgress(
        progressOf(client.deletions[0]?.operationId ?? "", "delete", "completed", 1),
      );
    });

    await waitFor(() => {
      expect(result.current.selected).toBe(0);
    });
    expect(result.current.state.generation).toBeGreaterThan(generation);
    // 终态到达时后端已经登记了撤销步骤：前端必须重查，否则 Ctrl+Z 不可用。
    await waitFor(() => {
      expect(result.current.canUndo).toBe(true);
    });
  });
});

describe("终态卡片关闭与展示项回退（票 #178）", () => {
  /** 提交两个并发操作并让它们各自进入指定状态。 */
  async function mountTwoOperations(
    first: OperationProgress["state"],
    second: OperationProgress["state"],
  ) {
    const { client, result } = await mountBrowser();
    await copyRowToDocs(result, 2);
    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
    await copyRowToDocs(result, 3);
    await waitFor(() => {
      expect(client.operations).toHaveLength(2);
    });
    const [firstId, secondId] = client.operations.map((item) => item.operationId);
    act(() => {
      client.emitOperationProgress(progressOf(firstId ?? "", "copy", first, 1));
      client.emitOperationProgress(progressOf(secondId ?? "", "copy", second, 1));
    });
    await waitFor(() => {
      expect(result.current.operations).toHaveLength(2);
    });
    return { client, result, firstId: firstId ?? "", secondId: secondId ?? "" };
  }

  it("关掉当前展示项后回退到最新运行项", async () => {
    const { result, firstId, secondId } = await mountTwoOperations("completed", "running");

    act(() => {
      result.current.selectOperation(firstId);
    });
    expect(result.current.operation?.operationId).toBe(firstId);

    act(() => {
      result.current.dismissOperation(firstId);
    });
    expect(result.current.operation?.operationId).toBe(secondId);
  });

  it("没有运行项时回退到最新剩余项，登记表清空后整体卸载", async () => {
    const { result, firstId, secondId } = await mountTwoOperations("completed", "completed");

    act(() => {
      result.current.selectOperation(firstId);
    });
    act(() => {
      result.current.dismissOperation(firstId);
    });
    expect(result.current.operation?.operationId).toBe(secondId);

    act(() => {
      result.current.dismissOperation(secondId);
    });
    expect(result.current.operations).toHaveLength(0);
    expect(result.current.operation).toBeNull();
  });

  it("终态按 Esc 关闭卡片，不发取消请求", async () => {
    const { client, result, firstId } = await mountTwoOperations("completed", "running");

    act(() => {
      result.current.selectOperation(firstId);
    });
    act(() => {
      result.current.onKeyDown(key("Escape"));
    });

    expect(result.current.operations.map((item) => item.operationId)).not.toContain(firstId);
    expect(client.cancelledOperations).toHaveLength(0);
  });
});
