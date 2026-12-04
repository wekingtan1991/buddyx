import { useEffect, useMemo, useRef, useState } from "react";

import type { EntryIcon } from "../../ipc/contract";

/** 解码位图展示表上限：只覆盖可见窗口附近，离屏 id 不参与渲染。 */
const ICON_DISPLAY_CAPACITY = 512;

/** 已请求 id 的内存上限，防止长时间滚动后字符串集合无限增长。 */
const ICON_REQUESTED_CAPACITY = 4096;

/** entryId → PNG data URL；取图失败或降级时表里没有该 id，渲染类型映射字形。 */
export type EntryIconUrls = ReadonlyMap<string, string>;

/**
 * 只为可见条目取图（票 #14）。
 *
 * - 请求只有不透明 id，路径反解与 Shell 调用都在 Rust 专用线程。
 * - 可见集合变化时不再为离屏 id 发请求；展示表按可见 id 派生，离屏不渲染。
 * - 取图失败保持类型映射字形，绝不出现空块。
 */
export function useEntryIcons(
  getEntryIcon: ((entryId: string) => Promise<EntryIcon>) | undefined,
  visibleIds: readonly string[],
): EntryIconUrls {
  const [fetched, setFetched] = useState<Map<string, string>>(new Map());
  const requestedRef = useRef<Set<string>>(new Set());

  // 用 NUL 拼接做依赖键：数组引用每次渲染都变，字符串只在可见集合真变了才变。
  const key = visibleIds.join("\u0000");
  useEffect(() => {
    if (!getEntryIcon) {
      return;
    }
    const wanted = key === "" ? new Set<string>() : new Set(key.split("\u0000"));

    for (const id of wanted) {
      if (requestedRef.current.has(id)) {
        continue;
      }
      requestedRef.current.add(id);
      getEntryIcon(id)
        .then((icon) => {
          const url = iconToDataUrl(icon);
          if (url === null) {
            return;
          }
          setFetched((previous) => {
            const next = new Map(previous);
            while (next.size >= ICON_DISPLAY_CAPACITY) {
              const oldest = next.keys().next().value;
              if (oldest === undefined) {
                break;
              }
              next.delete(oldest);
            }
            next.set(id, url);
            return next;
          });
        })
        .catch(() => {
          // 取图失败不是浏览失败；移除记录，下一次滚到该行还能重试。
          requestedRef.current.delete(id);
        });
    }

    if (requestedRef.current.size > ICON_REQUESTED_CAPACITY) {
      requestedRef.current = new Set(wanted);
    }
  }, [getEntryIcon, key]);

  // 展示表按当前可见 id 派生：离屏条目即使留在有界缓存里也不会被渲染。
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
function iconToDataUrl(icon: EntryIcon): string | null {
  if (
    icon.isFallback ||
    icon.width === 0 ||
    icon.height === 0 ||
    icon.rgba.length !== icon.width * icon.height * 4 ||
    typeof document === "undefined"
  ) {
    return null;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = icon.width;
    canvas.height = icon.height;
    const context = canvas.getContext("2d");
    if (!context) {
      return null;
    }
    const image = context.createImageData(icon.width, icon.height);
    image.data.set(icon.rgba);
    context.putImageData(image, 0, 0);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}
