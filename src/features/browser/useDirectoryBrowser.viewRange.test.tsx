// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

// 控制器用 useTranslation 取本地化文案，测试里先初始化 i18n 实例。
import "../../i18n";
import { createBrowserStub } from "../../test/browserStub";
import { useDirectoryBrowser, type KeyboardCommandEvent } from "./useDirectoryBrowser";

const USERS = { rootId: "drive-c", segments: ["Users"] };
const DOCS = { rootId: "drive-c", segments: ["Users", "docs"] };
/** 500 页（每页 200 条）的目录：前端只可能加载到其中一两页。 */
const TOTAL = 100_000;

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

async function mountLargeBrowser() {
  const client = createBrowserStub();
  client.setLargeDirectory(USERS, TOTAL);
  const view = renderHook(() => useDirectoryBrowser(client));
  await waitFor(() => {
    expect(view.result.current.state.total).toBe(TOTAL);
  });
  return { client, ...view };
}

describe("选区跨未加载页（票 #33）", () => {
  it("Ctrl+A 后删除按视图区间提交，不逐条回传", async () => {
    const { client, result } = await mountLargeBrowser();

    act(() => {
      result.current.onKeyDown(key("a", { ctrlKey: true }));
    });
    // 状态栏显示的就是真实区间数：它必须与实际提交的选区一致。
    expect(result.current.selected).toBe(TOTAL);

    act(() => {
      result.current.onKeyDown(key("Delete"));
    });

    await waitFor(() => {
      expect(client.deletions).toHaveLength(1);
    });
    const request = client.deletions[0];
    expect(request?.entries).toEqual([]);
    expect(request?.range).toEqual({
      start: 0,
      end: TOTAL - 1,
      expectedTotal: TOTAL,
      // 合成大目录的固定指纹，见 `src/test/browserStub.ts`。
      expectedRevision: "a1a1a1a1a1a1a1a1",
      sort: { key: "name", direction: "asc" },
      filter: null,
      showHidden: false,
    });
    // 区间形态同样不夹带路径（coding-standards §7）。
    expect(JSON.stringify(request)).not.toContain("C:\\");
  });

  it("Ctrl+C 只记区间，粘贴时按区间提交", async () => {
    const { client, result } = await mountLargeBrowser();

    act(() => {
      result.current.onKeyDown(key("a", { ctrlKey: true }));
    });
    act(() => {
      result.current.onKeyDown(key("c", { ctrlKey: true }));
    });
    expect(result.current.hasClipboard).toBe(true);
    expect(client.operations).toHaveLength(0);

    act(() => {
      result.current.navigateTo(DOCS);
    });
    await waitFor(() => {
      expect(result.current.target?.segments).toEqual(["Users", "docs"]);
    });

    await act(async () => {
      await result.current.pasteIntoCurrent();
    });

    await waitFor(() => {
      expect(client.operations).toHaveLength(1);
    });
    const request = client.operations[0];
    expect(request?.entries).toEqual([]);
    expect(request?.range?.expectedTotal).toBe(TOTAL);
    expect(request?.source).toEqual(USERS);
    expect(request?.destination).toEqual(DOCS);
    // 进度分母用区间行数，不能因为 entries 为空显示 0。
    expect(result.current.operation?.total).toBe(TOTAL);
  });

  it("选区完全落在已缓存页时仍逐条发 entries（行为不变）", async () => {
    const client = createBrowserStub();
    const view = renderHook(() => useDirectoryBrowser(client));
    await waitFor(() => {
      expect(view.result.current.state.total).toBe(3);
    });

    act(() => {
      view.result.current.onKeyDown(key("a", { ctrlKey: true }));
    });
    act(() => {
      view.result.current.onKeyDown(key("Delete"));
    });

    await waitFor(() => {
      expect(client.deletions).toHaveLength(1);
    });
    const request = client.deletions[0];
    expect(request?.range).toBeNull();
    expect(request?.entries.map((entry) => entry.id)).toEqual(["dir-docs", "file-a", "file-b"]);
  });

  it("选区过期：刷新列表、提示重选，不按过期行号动手", async () => {
    const { client, result } = await mountLargeBrowser();
    client.failMutation = {
      code: "NOT_FOUND",
      messageKey: "ipc.error.selectionExpired",
      params: {},
    };

    act(() => {
      result.current.onKeyDown(key("a", { ctrlKey: true }));
    });
    const requestsBefore = client.calls.length;
    act(() => {
      result.current.onKeyDown(key("Delete"));
    });

    await waitFor(() => {
      expect(result.current.notice?.messageKey).toBe("browser.notice.selectionExpired");
    });
    // 过期不是普通失败：不塞错误横幅，而是清空选区让用户重选。
    expect(result.current.operationError).toBeNull();
    expect(result.current.selected).toBe(0);
    // 列表被重新枚举，过期行号不会留在界面上继续误导。
    await waitFor(() => {
      expect(client.calls.length).toBeGreaterThan(requestsBefore);
    });
  });
});
