import { useCallback, useEffect, useRef, useState } from "react";

import type { EntryPreview } from "../../ipc/contract";
import { toIpcError } from "../../ipc/errors";
import type { IpcClient } from "../../ipc/client";
import { entryAt, pickedIndices, selectionRange, type BrowserState } from "./browserState";

/**
 * 选区在 Quick Look 里的行号序列（票 #338）。
 *
 * 连续选区展开为 `[start..end]`，离散多选给升序 `pickedIndices`；两者不同时
 * 活跃（browserState 不变式）。无选区但光标在某一行时给单行——Space 在焦点
 * 行上按下就该弹预览，这是 Explorer 的既有行为。
 *
 * 只收录**已加载页**里的条目：前端只持可见窗口（ADR-0005），未加载页没有
 * 条目 id，无法向后端请求载荷；←/→ 在这份序列内切换。
 */
export function quickLookIndices(state: BrowserState): number[] {
  let indices: number[];
  const range = selectionRange(state);
  if (range !== null) {
    indices = [];
    for (let index = range.start; index <= range.end; index += 1) {
      indices.push(index);
    }
  } else {
    const picked = pickedIndices(state);
    indices = picked.length > 0 ? picked : state.cursor === null ? [] : [state.cursor];
  }
  return indices.filter((index) => entryAt(state.pages, index) !== undefined);
}

export interface QuickLookEntry {
  index: number;
  entryId: string;
  name: string;
}

/** 从状态里取当前预览条目的逻辑标识（不含路径，§7）。 */
export function quickLookEntry(
  state: BrowserState,
  indices: readonly number[],
  position: number,
): QuickLookEntry | null {
  const index = indices[position];
  if (index === undefined) {
    return null;
  }
  const entry = entryAt(state.pages, index);
  return entry ? { index, entryId: entry.id, name: entry.name } : null;
}

export interface QuickLookController {
  open: boolean;
  close: () => void;
  /** 从当前光标/选区打开；返回是否成功（无选中条目时不打开）。 */
  openFromSelection: () => boolean;
  /** 在选区序列内前后切换，返回是否真的移动了。 */
  step: (delta: number) => boolean;
  position: number;
  total: number;
  entry: QuickLookEntry | null;
  preview: EntryPreview | null;
  loading: boolean;
  errorKey: string | null;
}

interface LoadedPreview {
  entryId: string;
  preview: EntryPreview | null;
  errorKey: string | null;
}

/**
 * Quick Look 会话态（票 #338）。
 *
 * 打开瞬间冻结选区序列（`indices`）：浮层开着时目录可能被监听刷新，若让
 * 序列随 state 漂移，←/→ 会在用户没按键的情况下跳到别的条目。关闭即丢弃。
 *
 * 载荷按 `entryId` 存一份结果，展示态从「结果 id 是否等于当前 id」派生：
 * 换条目时旧载荷自然不再显示（loading=true），迟到响应按 generation 丢弃。
 * 这样 effect 体里没有任何同步 setState，符合 React 编译器的渲染纪律。
 */
export function useQuickLook(client: IpcClient, state: BrowserState): QuickLookController {
  const [open, setOpen] = useState(false);
  const [indices, setIndices] = useState<number[]>([]);
  const [position, setPosition] = useState(0);
  const [loaded, setLoaded] = useState<LoadedPreview | null>(null);
  const generationRef = useRef(0);

  const entry = quickLookEntry(state, indices, position);
  const entryId = entry?.entryId ?? null;
  const current = loaded?.entryId === entryId ? loaded : null;

  const openFromSelection = useCallback(() => {
    const frozen = quickLookIndices(state);
    if (frozen.length === 0) {
      return false;
    }
    // 起点：光标落在选区内就从它开始，否则用序列首项。
    const cursor = state.cursor;
    const start = cursor === null ? 0 : Math.max(0, frozen.indexOf(cursor));
    generationRef.current += 1;
    setIndices(frozen);
    setPosition(start);
    setLoaded(null);
    setOpen(true);
    return true;
  }, [state]);

  const close = useCallback(() => {
    generationRef.current += 1;
    setOpen(false);
    setLoaded(null);
  }, []);

  const step = useCallback(
    (delta: number) => {
      const next = Math.min(indices.length - 1, Math.max(0, position + delta));
      if (next === position) {
        return false;
      }
      setPosition(next);
      return true;
    },
    [indices.length, position],
  );

  // 载荷请求：只在浮层打开时按「当前条目的 id」拉取；换条目即 generation+1，
  // 迟到响应一律丢弃（慢盘 / 网络盘上切 ←→ 不会串图）。
  useEffect(() => {
    if (!open || entryId === null) {
      return;
    }
    const generation = ++generationRef.current;
    void client
      .getEntryPreview({ entryId })
      .then((preview) => {
        if (generation === generationRef.current) {
          setLoaded({ entryId, preview, errorKey: null });
        }
      })
      .catch((error: unknown) => {
        if (generation === generationRef.current) {
          setLoaded({ entryId, preview: null, errorKey: toIpcError(error).messageKey });
        }
      });
  }, [client, entryId, open]);

  return {
    open,
    close,
    openFromSelection,
    step,
    position,
    total: indices.length,
    entry,
    preview: current?.preview ?? null,
    loading: open && entryId !== null && current === null,
    errorKey: current?.errorKey ?? null,
  };
}
