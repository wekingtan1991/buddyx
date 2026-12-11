import { useEffect, useState, type RefObject } from "react";

/**
 * 观察容器内宽；jsdom 无 ResizeObserver 时返回 null，档位/列数回落默认值（既有测试形态）。
 * 列表与网格共用同一份宽度观测（票 128 / #273）：第二套虚拟化与列表共用同一份口径，
 * 避免两套视图的档位解析各自漂移。
 */
export function useContainerWidth(ref: RefObject<HTMLElement | null>): number | null {
  const [width, setWidth] = useState<number | null>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        setWidth(entry.contentRect.width);
      }
    });
    observer.observe(node);
    setWidth(node.clientWidth);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}
