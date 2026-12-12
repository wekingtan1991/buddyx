import { useEffect, useMemo, useRef, useState } from "react";

import type { EntryThumbnail } from "../../ipc/contract";

/** 展示表上限：只覆盖可见窗口附近，离屏 id 不渲染（ADR-0005 可见窗口语义）。 */
const THUMBNAIL_DISPLAY_CAPACITY = 128;

/** 已请求 / 负结果集合上限，防止长时间滚动后字符串集合无限增长。 */
const THUMBNAIL_ID_CAPACITY = 4096;

/** 空展示表；缓存失效期间直接派生到它，不需要在 effect 里 setState。 */
const EMPTY_URLS: ReadonlyMap<string, string> = new Map();

/** entryId → PNG data URL；无缩略图 / 降级时表里没有该 id，渲染类型映射字形。 */
export type EntryThumbnailUrls = ReadonlyMap<string, string>;

/**
 * 模块级复用解码 canvas（票 #235 第 14 条）：避免滚动时每张缩略图都
 * createElement。toDataURL 同步，复用同一实例安全，设置尺寸即清空旧内容。
 */
let sharedDecodeCanvas: HTMLCanvasElement | null = null;

interface ThumbnailSnapshot {
  generation: number;
  urls: Map<string, string>;
}

/**
 * 只为可见条目取缩略图（票 #59）。
 *
 * - 请求只有不透明 id，Shell 取图、路径反解与像素缓存都在 Rust 专用线程。
 * - `isFallback` 的 id 记为负结果：清空像素 / 回前台都不再重试已知失败项。
 * - `clearNonce`（最小化 / 持续失焦）与 `reloadNonce`（恢复前台）共同组成
 *   generation：变化即让旧位图不可见；只有可见窗口变化或回前台后的 effect
 *   会重新发请求。两者都不新增 IPC 命令。
 */
export function useEntryThumbnails(
  getEntryThumbnail: ((entryId: string) => Promise<EntryThumbnail>) | undefined,
  visibleIds: readonly string[],
  enabled: boolean,
  clearNonce: number,
  reloadNonce: number,
): EntryThumbnailUrls {
  const generation = clearNonce + reloadNonce;
  const [snapshot, setSnapshot] = useState<ThumbnailSnapshot>({
    generation: 0,
    urls: new Map(),
  });
  const negativeRef = useRef<Set<string>>(new Set());
  const requestedRef = useRef<Set<string>>(new Set());
  // 卸载守卫：异步取图 resolve 后组件可能已卸载（票 #235 第 14 条）。
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // 只丢像素时不要把刚清空的缓存立刻 refill：取图 effect 只认 reloadNonce。
  // 该 effect 声明在取图 effect 之前，同一批 commit 里先同步清空号。
  const clearNonceRef = useRef(clearNonce);
  useEffect(() => {
    clearNonceRef.current = clearNonce;
  }, [clearNonce]);

  // 生成号变化只重置「已请求」集合；负结果与像素分离，前者必须保留。
  useEffect(() => {
    requestedRef.current = new Set();
  }, [generation]);

  // 用 NUL 拼接做依赖键：数组引用每次渲染都变，字符串只在可见集合真变了才变。
  const key = enabled ? visibleIds.join("\u0000") : "";
  const fetched: ReadonlyMap<string, string> =
    snapshot.generation === generation ? snapshot.urls : EMPTY_URLS;

  useEffect(() => {
    if (!getEntryThumbnail || !enabled) {
      return;
    }
    // 从 ref 读 clearNonce，避免「清空像素」变化触发重新取图。
    const currentGeneration = clearNonceRef.current + reloadNonce;
    const wanted = key === "" ? new Set<string>() : new Set(key.split("\u0000"));
    for (const id of wanted) {
      if (negativeRef.current.has(id) || requestedRef.current.has(id)) {
        continue;
      }
      requestedRef.current.add(id);
      getEntryThumbnail(id)
        .then((thumb) => {
          const url = thumbnailToDataUrl(thumb);
          if (url === null) {
            negativeRef.current.add(id);
            return;
          }
          if (!mountedRef.current) {
            return;
          }
          setSnapshot((previous) => {
            // 失效前到达的旧响应不能把已清空的像素写回来。
            const base =
              previous.generation === currentGeneration ? previous.urls : new Map<string, string>();
            const next = new Map<string, string>(base);
            while (next.size >= THUMBNAIL_DISPLAY_CAPACITY) {
              const oldest = next.keys().next().value;
              if (oldest === undefined) {
                break;
              }
              next.delete(oldest);
            }
            next.set(id, url);
            return { generation: currentGeneration, urls: next };
          });
        })
        .catch(() => {
          // 传输 / 熔断是瞬时失败，不记负结果；下一次可见或回前台仍可重试。
          requestedRef.current.delete(id);
        });
    }

    if (requestedRef.current.size > THUMBNAIL_ID_CAPACITY) {
      requestedRef.current = new Set(wanted);
    }
    if (negativeRef.current.size > THUMBNAIL_ID_CAPACITY) {
      negativeRef.current = new Set([...negativeRef.current].filter((id) => wanted.has(id)));
    }
  }, [getEntryThumbnail, key, enabled, reloadNonce]);

  // 展示表按当前可见 id 派生：清空后即使旧位图还在有界表里也不会被渲染。
  return useMemo(() => {
    const visible = new Map<string, string>();
    if (key === "") {
      return visible;
    }
    for (const id of key.split("\u0000")) {
      const url = fetched.get(id);
      if (url !== undefined) {
        visible.set(id, url);
      }
    }
    return visible;
  }, [fetched, key]);
}

/** RGBA8888 位图 → PNG data URL；形状不对或 canvas 不可用时返回 null（降级）。 */
function thumbnailToDataUrl(thumb: EntryThumbnail): string | null {
  if (
    thumb.isFallback ||
    thumb.width === 0 ||
    thumb.height === 0 ||
    thumb.rgba.length !== thumb.width * thumb.height * 4 ||
    typeof document === "undefined"
  ) {
    return null;
  }
  try {
    const canvas = (sharedDecodeCanvas ??= document.createElement("canvas"));
    canvas.width = thumb.width;
    canvas.height = thumb.height;
    const context = canvas.getContext("2d");
    if (!context) {
      return null;
    }
    const image = context.createImageData(thumb.width, thumb.height);
    image.data.set(thumb.rgba);
    context.putImageData(image, 0, 0);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}
