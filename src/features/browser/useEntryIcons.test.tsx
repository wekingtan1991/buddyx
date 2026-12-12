// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EntryIcon } from "../../ipc/contract";
import { useEntryIcons } from "./useEntryIcons";

/** jsdom 没有 canvas 后端：只验证 RGBA → data URL 的接线与形状守卫。 */
beforeEach(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => ({
      createImageData: (width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),
      }),
      putImageData: vi.fn(),
    }),
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "toDataURL", {
    configurable: true,
    value: () => "data:image/png;base64,AAAA",
  });
});

function shellIcon(entryId: string): EntryIcon {
  return { entryId, width: 1, height: 1, rgba: [12, 34, 56, 255], isFallback: false };
}

describe("可见窗口取图（票 #14）", () => {
  it("只为可见 id 发请求，不碰离屏条目", async () => {
    const getEntryIcon = vi.fn((entryId: string) => Promise.resolve(shellIcon(entryId)));
    const { result } = renderHook(() => useEntryIcons(getEntryIcon, ["visible-1", "visible-2"]));

    await waitFor(() => expect(result.current.size).toBe(2));
    expect(getEntryIcon.mock.calls.map(([id]) => id).sort()).toEqual(["visible-1", "visible-2"]);
  });

  it("离屏 id 立即从展示表出队", async () => {
    const getEntryIcon = vi.fn((entryId: string) => Promise.resolve(shellIcon(entryId)));
    const { result, rerender } = renderHook(
      ({ ids }: { ids: string[] }) => useEntryIcons(getEntryIcon, ids),
      { initialProps: { ids: ["one", "two"] } },
    );
    await waitFor(() => expect(result.current.size).toBe(2));

    rerender({ ids: ["two"] });
    await waitFor(() => expect([...result.current.keys()]).toEqual(["two"]));
    expect(getEntryIcon).toHaveBeenCalledTimes(2);
  });

  it("降级结果与失败都保持类型映射字形（展示表为空，不空块）", async () => {
    const getEntryIcon = vi.fn((entryId: string): Promise<EntryIcon> =>
      Promise.resolve({
        entryId,
        width: 0,
        height: 0,
        rgba: [],
        isFallback: true,
      }),
    );
    const { result } = renderHook(() => useEntryIcons(getEntryIcon, ["entry"]));

    await waitFor(() => expect(getEntryIcon).toHaveBeenCalledOnce());
    expect(result.current.size).toBe(0);
  });

  it("请求只带 id，不传任何路径字段", async () => {
    const getEntryIcon = vi.fn((entryId: string) => Promise.resolve(shellIcon(entryId)));
    renderHook(() => useEntryIcons(getEntryIcon, ["a1b2c3d4e5f60718"]));
    await waitFor(() => expect(getEntryIcon).toHaveBeenCalledWith("a1b2c3d4e5f60718"));
    expect(getEntryIcon.mock.calls[0]).toHaveLength(1);
  });

  it("降级结果释放 id，重新滚到时能再取一次（票 #142）", async () => {
    let callCount = 0;
    const getEntryIcon = vi.fn((entryId: string): Promise<EntryIcon> => {
      callCount += 1;
      // 第一次降级，第二次给真图标。
      return Promise.resolve(
        callCount === 1
          ? { entryId, width: 0, height: 0, rgba: [], isFallback: true }
          : shellIcon(entryId),
      );
    });
    const { rerender } = renderHook(
      ({ ids }: { ids: string[] }) => useEntryIcons(getEntryIcon, ids),
      { initialProps: { ids: ["retry-me"] } },
    );
    await waitFor(() => expect(getEntryIcon).toHaveBeenCalledTimes(1));

    // 滚出再滚回：降级 id 必须已从 requestedRef 释放，因此会再次请求。
    rerender({ ids: [] });
    rerender({ ids: ["retry-me"] });
    await waitFor(() => expect(getEntryIcon).toHaveBeenCalledTimes(2));
  });

  it("展示表淘汰 oldest 时同步释放 id，滚回来能重新取图（票 #142）", async () => {
    const getEntryIcon = vi.fn((entryId: string) => Promise.resolve(shellIcon(entryId)));
    // 超过 ICON_DISPLAY_CAPACITY（512）就会淘汰最旧的 id。
    const many = Array.from({ length: 514 }, (_, index) => `id-${index}`);
    const { rerender } = renderHook(
      ({ ids }: { ids: string[] }) => useEntryIcons(getEntryIcon, ids),
      { initialProps: { ids: many } },
    );
    await waitFor(() => expect(getEntryIcon).toHaveBeenCalledTimes(514));

    // 滚回被淘汰的 id-0：若淘汰时没同步删 requestedRef，这里会被短路。
    rerender({ ids: ["id-0"] });
    await waitFor(() =>
      expect(getEntryIcon.mock.calls.filter(([id]) => id === "id-0").length).toBe(2),
    );
  });

  it("解码复用同一个 canvas，不为每张图重复创建（票 #235 第 14 条）", async () => {
    const createSpy = vi.spyOn(document, "createElement");
    const getEntryIcon = vi.fn((entryId: string) => Promise.resolve(shellIcon(entryId)));
    renderHook(() => useEntryIcons(getEntryIcon, ["c1", "c2", "c3"]));

    await waitFor(() => expect(getEntryIcon).toHaveBeenCalledTimes(3));
    // 单例可能已被本文件前面的用例建好；关键是 3 张图不会各自 createElement。
    expect(createSpy.mock.calls.filter(([tag]) => tag === "canvas").length).toBeLessThanOrEqual(1);
  });

  it("卸载后异步 resolve 不产生 React 警告或异常（票 #235 第 14 条）", async () => {
    const holder: { resolve: ((icon: EntryIcon) => void) | null } = { resolve: null };
    const getEntryIcon = vi.fn(
      () =>
        new Promise<EntryIcon>((resolve) => {
          holder.resolve = resolve;
        }),
    );
    const { unmount } = renderHook(() => useEntryIcons(getEntryIcon, ["late"]));
    await waitFor(() => expect(getEntryIcon).toHaveBeenCalledOnce());

    unmount();
    // 卸载后 resolve：有守卫时不会 setState；没有时 React 会打印 act/内存泄漏警告。
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    holder.resolve?.(shellIcon("late"));
    await Promise.resolve();
    await Promise.resolve();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
