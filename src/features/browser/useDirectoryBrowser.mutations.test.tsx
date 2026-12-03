// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

// 控制器用 useTranslation 取「新建文件夹」的建议名，测试里先初始化 i18n 实例。
import "../../i18n";
import type { OperationProgress, UndoOutcome } from "../../ipc/contract";
import { createBrowserStub } from "../../test/browserStub";
import { useDirectoryBrowser, type KeyboardCommandEvent } from "./useDirectoryBrowser";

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

async function mountBrowser(client = createBrowserStub()) {
  const view = renderHook(() => useDirectoryBrowser(client));
  await waitFor(() => {
    expect(view.result.current.state.total).toBe(3);
  });
  return { client, ...view };
}

/** 选中第一行（夹具里是 docs 目录）。 */
function selectFirst(result: { current: ReturnType<typeof useDirectoryBrowser> }) {
  act(() => {
    result.current.onKeyDown(key("ArrowDown"));
  });
}

describe("浏览控制器的删除与撤销", () => {
  it("Del 只提交逻辑目标与条目 id，并刷新列表", async () => {
    const { client, result } = await mountBrowser();
    selectFirst(result);

    act(() => {
      result.current.onKeyDown(key("Delete"));
    });

    await waitFor(() => {
      expect(client.deletions).toHaveLength(1);
    });
    const request = client.deletions[0];
    expect(request?.target).toEqual({ rootId: "drive-c", segments: ["Users"] });
    expect(request?.entries).toEqual([{ id: "dir-docs", name: "docs" }]);
    expect(JSON.stringify(request)).not.toContain("C:\\");

    // 票 #44：提交后不立即改列表；终态进度到达才重拉并清空选区。
    act(() => {
      client.emitOperationProgress({
        operationId: request?.operationId ?? "",
        kind: "delete",
        state: "completed",
        completed: 1,
        failed: 0,
        total: 1,
        currentName: "",
        failures: [],
        undoDegraded: false,
      });
    });
    await waitFor(() => {
      expect(result.current.selected).toBe(0);
    });
  });

  it("没有选中项时 Del 不提交", async () => {
    const { client, result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("Delete"));
    });

    expect(client.deletions).toHaveLength(0);
    expect(result.current.notice).toBeNull();
  });

  it("删除有跳过项时给出可视提示", async () => {
    const { client, result } = await mountBrowser();
    const failure: OperationProgress["failures"][number] = {
      entryId: "dir-docs",
      name: "docs",
      kind: "FILE_LOCKED",
      messageKey: "ipc.error.operation.fileLocked",
      holder: "explorer.exe",
    };
    selectFirst(result);

    act(() => {
      result.current.onKeyDown(key("Delete"));
    });
    await waitFor(() => {
      expect(client.deletions).toHaveLength(1);
    });

    act(() => {
      client.emitOperationProgress({
        operationId: client.deletions[0]?.operationId ?? "",
        kind: "delete",
        state: "partiallyCompleted",
        completed: 0,
        failed: 1,
        total: 1,
        currentName: "",
        failures: [failure],
        undoDegraded: false,
      });
    });

    await waitFor(() => {
      expect(result.current.notice?.messageKey).toBe("browser.notice.skipped");
    });
    expect(result.current.notice?.failures[0]?.name).toBe("docs");
  });

  it("删除撤销步被降级时明确告知用户不可撤销", async () => {
    const { client, result } = await mountBrowser();
    selectFirst(result);
    act(() => {
      result.current.onKeyDown(key("Delete"));
    });
    await waitFor(() => {
      expect(client.deletions).toHaveLength(1);
    });

    act(() => {
      client.emitOperationProgress({
        operationId: client.deletions[0]?.operationId ?? "",
        kind: "delete",
        state: "completed",
        completed: 1,
        failed: 0,
        total: 1,
        currentName: "",
        failures: [],
        undoDegraded: true,
      });
    });

    await waitFor(() => {
      expect(result.current.notice?.messageKey).toBe("browser.notice.undoDegraded");
    });
  });

  it("撤销栈为空时 Ctrl+Z 不调用后端", async () => {
    const { client, result } = await mountBrowser();
    await waitFor(() => {
      expect(result.current.canUndo).toBe(false);
    });

    act(() => {
      result.current.onKeyDown(key("z", { ctrlKey: true }));
    });

    expect(client.undoCalls).toBe(0);
  });

  it("Ctrl+Z 成功撤销后刷新列表并回传改名提示", async () => {
    const stub = createBrowserStub();
    stub.undoState = { canUndo: true, depth: 1, capacity: 20 };
    const { client, result } = await mountBrowser(stub);
    const outcome: UndoOutcome = {
      kind: "delete",
      completed: 1,
      skipped: 0,
      failures: [],
      renames: [{ from: "docs", to: "docs (冲突恢复)" }],
      state: { canUndo: false, depth: 0, capacity: 20 },
    };
    client.nextUndoOutcome = outcome;
    await waitFor(() => {
      expect(result.current.canUndo).toBe(true);
    });

    act(() => {
      result.current.onKeyDown(key("z", { ctrlKey: true }));
    });

    await waitFor(() => {
      expect(client.undoCalls).toBe(1);
    });
    await waitFor(() => {
      expect(result.current.notice?.messageKey).toBe("browser.notice.undoRenamed");
    });
    expect(result.current.notice?.renames).toEqual([{ from: "docs", to: "docs (冲突恢复)" }]);
    expect(result.current.canUndo).toBe(false);
    expect(result.current.undoDepth).toBe(0);
  });

  it("撤销被跳过时提示里带失败原因", async () => {
    const stub = createBrowserStub();
    stub.undoState = { canUndo: true, depth: 1, capacity: 20 };
    const { client, result } = await mountBrowser(stub);
    client.nextUndoOutcome = {
      kind: "delete",
      completed: 0,
      skipped: 1,
      failures: [
        {
          entryId: "undo-0",
          name: "docs",
          kind: "NOT_IN_TRASH",
          messageKey: "ipc.error.operation.notInTrash",
          holder: null,
        },
      ],
      renames: [],
      state: { canUndo: false, depth: 0, capacity: 20 },
    };

    await waitFor(() => {
      expect(result.current.canUndo).toBe(true);
    });
    act(() => {
      result.current.onKeyDown(key("z", { ctrlKey: true }));
    });

    await waitFor(() => {
      expect(result.current.notice?.messageKey).toBe("browser.notice.undoSkipped");
    });
    expect(result.current.notice?.failures[0]?.kind).toBe("NOT_IN_TRASH");
  });

  it("提示条可由用户关闭", async () => {
    const stub = createBrowserStub();
    stub.undoState = { canUndo: true, depth: 1, capacity: 20 };
    const { client, result } = await mountBrowser(stub);
    client.nextUndoOutcome = {
      kind: "delete",
      completed: 1,
      skipped: 0,
      failures: [],
      renames: [],
      state: { canUndo: false, depth: 0, capacity: 20 },
    };

    await waitFor(() => {
      expect(result.current.canUndo).toBe(true);
    });
    act(() => {
      result.current.onKeyDown(key("z", { ctrlKey: true }));
    });
    await waitFor(() => {
      expect(result.current.notice).not.toBeNull();
    });

    act(() => {
      result.current.dismissNotice();
    });
    expect(result.current.notice).toBeNull();
  });
});

describe("浏览控制器的重命名与新建", () => {
  it("F2 进入编辑态，Enter 提交重命名", async () => {
    const { client, result } = await mountBrowser();
    // 第二行是 a.txt。
    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("F2"));
    });

    expect(result.current.renaming).toEqual({ id: "file-a", name: "a.txt" });

    await act(async () => {
      await result.current.commitRename("改名.txt");
    });

    expect(client.renames).toHaveLength(1);
    expect(client.renames[0]?.entry).toEqual({ id: "file-a", name: "a.txt" });
    expect(client.renames[0]?.newName).toBe("改名.txt");
    expect(result.current.renaming).toBeNull();
  });

  it("名字没变或为空时不提交重命名", async () => {
    const { client, result } = await mountBrowser();
    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("F2"));
    });

    await act(async () => {
      await result.current.commitRename("  ");
    });
    await act(async () => {
      await result.current.commitRename("docs");
    });

    expect(client.renames).toHaveLength(0);
    expect(result.current.renaming).toBeNull();
  });

  it("取消重命名不会提交", async () => {
    const { client, result } = await mountBrowser();
    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("F2"));
    });
    act(() => {
      result.current.cancelRename();
    });

    expect(result.current.renaming).toBeNull();
    expect(client.renames).toHaveLength(0);
  });

  it("多选时 F2 不进入编辑态", async () => {
    const { result } = await mountBrowser();
    act(() => {
      result.current.onKeyDown(key("ArrowDown"));
    });
    act(() => {
      result.current.onKeyDown(key("ArrowDown", { shiftKey: true }));
    });

    act(() => {
      result.current.onKeyDown(key("F2"));
    });

    expect(result.current.renaming).toBeNull();
  });

  it("Ctrl+Shift+N 用本地化的建议名新建文件夹", async () => {
    const { client, result } = await mountBrowser();

    act(() => {
      result.current.onKeyDown(key("N", { ctrlKey: true, shiftKey: true }));
    });

    await waitFor(() => {
      expect(client.createdFolders).toHaveLength(1);
    });
    expect(client.createdFolders[0]?.name).toBe("新建文件夹");
    expect(client.createdFolders[0]?.target).toEqual({
      rootId: "drive-c",
      segments: ["Users"],
    });
  });

  it("变更失败时错误对用户可见", async () => {
    const { client, result } = await mountBrowser();
    client.failMutation = {
      code: "IO_ERROR",
      messageKey: "ipc.error.ioError",
      params: {},
    };
    selectFirst(result);

    act(() => {
      result.current.onKeyDown(key("Delete"));
    });

    await waitFor(() => {
      expect(result.current.operationError?.messageKey).toBe("ipc.error.ioError");
    });
  });
});
