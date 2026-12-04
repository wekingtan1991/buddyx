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
});
