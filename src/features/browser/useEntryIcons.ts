import { useEffect, useMemo, useRef, useState } from "react";

import type { EntryIcon } from "../../ipc/contract";

/** 解码位图展示表上限：只覆盖可见窗口附近，离屏 id 不参与渲染。 */
const ICON_DISPLAY_CAPACITY = 512;

/**
 * 已请求 id 的兜底上限，与后端 `contract::ICON_REGISTRY_CAPACITY`（2048，
 * 8 页 × 200 + 余量）对齐——票 #142。
 *
 * 正常路径下 requestedRef 随展示表淘汰同步收缩，涨不到这里；此上限只防异常。
 * 若它大于后端登记表容量，滚过 2048 个 id 后后端已淘汰路径，前端却因 id
 * 仍在集合里跳过请求 → 永久字形。这里不是 IPC 契约字段，只是前端内存表口径，
 * 因此不进 `ipc/contract.ts`（该文件每个导出都要求 Rust 权威对应物）。
 */
const ICON_REQUESTED_CAPACITY = 2048;

/** entryId → PNG data URL；取图失败或降级时表里没有该 id，渲染类型映射字形。 */
export type EntryIconUrls = ReadonlyMap<string, string>;

/**
 * 模块级复用解码 canvas（票 #235 第 14 条）：每次取图都 createElement 会把
 * canvas 分配压力压在滚动热路径上。toDataURL 是同步的，复用同一个实例安全；
 * 设置 width/height 会清空旧内容，无需手动清理。
 */
let sharedDecodeCanvas: HTMLCanvasElement | null = null;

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
  // 卸载守卫：取图是异步的，组件卸载后 resolve 不能再 setState（票 #235 第 14 条）。
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
            // 降级结果给一次性重试窗口（票 #142）：释放 id，否则它永远粘在
            // requestedRef 里，滚回来被「已请求」短路，永久停在类型字形。
            requestedRef.current.delete(id);
            return;
          }
          if (!mountedRef.current) {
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
              // 展示表淘汰与 requestedRef 必须同步（票 #142）：否则 URL 没了
              // 但 id 仍被当作「已请求」，滚回来跳过取图 → 永久字形。
              requestedRef.current.delete(oldest);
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
    const canvas = (sharedDecodeCanvas ??= document.createElement("canvas"));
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
