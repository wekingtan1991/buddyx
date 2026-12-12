// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EntryThumbnail } from "../../ipc/contract";
import { useEntryThumbnails } from "./useEntryThumbnails";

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
    value: () => "data:image/png;base64,THUMB",
  });
});

function shellThumbnail(entryId: string): EntryThumbnail {
  return { entryId, width: 1, height: 1, rgba: [12, 34, 56, 255], isFallback: false };
}

function noThumbnail(entryId: string): EntryThumbnail {
  return { entryId, width: 0, height: 0, rgba: [], isFallback: true };
}

describe("可见窗口缩略图管线（票 #59）", () => {
  it("只为可见 id 发请求；离屏 id 立即从展示表出队", async () => {
    const get = vi.fn((entryId: string) => Promise.resolve(shellThumbnail(entryId)));
    const { result, rerender } = renderHook(
      ({ ids }: { ids: string[] }) => useEntryThumbnails(get, ids, true, 0, 0),
      { initialProps: { ids: ["one", "two"] } },
    );
    await waitFor(() => expect(result.current.size).toBe(2));
    expect(get.mock.calls.map(([id]) => id).sort()).toEqual(["one", "two"]);

    rerender({ ids: ["two"] });
    await waitFor(() => expect([...result.current.keys()]).toEqual(["two"]));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("默认关闭时不发任何请求", () => {
    const get = vi.fn((entryId: string) => Promise.resolve(shellThumbnail(entryId)));
    const { result } = renderHook(() => useEntryThumbnails(get, ["one"], false, 0, 0));
    expect(result.current.size).toBe(0);
    expect(get).not.toHaveBeenCalled();
  });

  it("已知无缩略图的条目不重复请求：清空像素与恢复前台都不重试", async () => {
    const get = vi.fn((entryId: string) => Promise.resolve(noThumbnail(entryId)));
    const { result, rerender } = renderHook(
      ({ clear, reload }: { clear: number; reload: number }) =>
        useEntryThumbnails(get, ["none"], true, clear, reload),
      { initialProps: { clear: 0, reload: 0 } },
    );
    await waitFor(() => expect(get).toHaveBeenCalledOnce());
    expect(result.current.size).toBe(0);

    rerender({ clear: 1, reload: 0 });
    rerender({ clear: 1, reload: 1 });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  });

  it("清空像素只丢展示位图，恢复前台才按可见窗口重新取图", async () => {
    const get = vi.fn((entryId: string) => Promise.resolve(shellThumbnail(entryId)));
    const { result, rerender } = renderHook(
      ({ clear, reload }: { clear: number; reload: number }) =>
        useEntryThumbnails(get, ["one"], true, clear, reload),
      { initialProps: { clear: 0, reload: 0 } },
    );
    await waitFor(() => expect(result.current.get("one")).toBe("data:image/png;base64,THUMB"));

    rerender({ clear: 1, reload: 0 });
    await waitFor(() => expect(result.current.size).toBe(0));
    expect(get).toHaveBeenCalledTimes(1);

    rerender({ clear: 1, reload: 1 });
    await waitFor(() => expect(result.current.get("one")).toBe("data:image/png;base64,THUMB"));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("解码复用同一个 canvas，不为每张缩略图重复创建（票 #235 第 14 条）", async () => {
    const createSpy = vi.spyOn(document, "createElement");
    const get = vi.fn((entryId: string) => Promise.resolve(shellThumbnail(entryId)));
    renderHook(() => useEntryThumbnails(get, ["c1", "c2", "c3"], true, 0, 0));

    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    // 单例可能已被本文件前面的用例建好；关键是 3 张图不会各自 createElement。
    expect(createSpy.mock.calls.filter(([tag]) => tag === "canvas").length).toBeLessThanOrEqual(1);
  });

  it("卸载后异步 resolve 不产生 React 警告或异常（票 #235 第 14 条）", async () => {
    const holder: { resolve: ((thumb: EntryThumbnail) => void) | null } = { resolve: null };
    const get = vi.fn(
      () =>
        new Promise<EntryThumbnail>((resolve) => {
          holder.resolve = resolve;
        }),
    );
    const { unmount } = renderHook(() => useEntryThumbnails(get, ["late"], true, 0, 0));
    await waitFor(() => expect(get).toHaveBeenCalledOnce());

    unmount();
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    holder.resolve?.(shellThumbnail("late"));
    await Promise.resolve();
    await Promise.resolve();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
