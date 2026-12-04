import { useEffect, useState, type RefObject } from "react";

import { CSS_ROW_HEIGHT, readRowHeight } from "./rowHeight";

/**
 * 把 CSS 行高令牌读给 TanStack Virtual。
 * 密度类挂在目标元素上，class 变化时重新读取；JS 从不写死行高像素。
 * 首帧用 CSS 生成值，挂载后的 effect 再读真实计算样式。
 */
export function useRowHeight(ref: RefObject<HTMLElement | null>): number {
  const [height, setHeight] = useState(CSS_ROW_HEIGHT);

  useEffect(() => {
    const element = ref.current;
    if (!element) {
      return;
    }
    const update = () => setHeight(readRowHeight(element));
    update();
    const observer = new MutationObserver(update);
    observer.observe(element, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, [ref]);

  return height;
}
