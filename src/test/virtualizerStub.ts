import { CSS_ROW_HEIGHT } from "../lib/rowHeight";

/** 测试替身用的行号 → 行位置换算；行高仍来自 CSS 令牌，不另写像素。 */
export function virtualItem(index: number) {
  return { index, key: index, start: index * CSS_ROW_HEIGHT, size: CSS_ROW_HEIGHT };
}

/** 测试替身用的虚拟画布总高。 */
export function virtualTotal(count: number): number {
  return count * CSS_ROW_HEIGHT;
}
