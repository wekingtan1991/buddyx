/**
 * 空白框选（票 #237）：纯逻辑（起手判定、矩形命中）。指针手势装配在
 * `components/fileView/useMarquee.ts`，与跨栏拖拽（paneDrag.ts）共用同一
 * 指针入口的落点分支——条目上按下 = 拖拽起手（paneInteractions），空白处
 * 按下 = 框选起手（本文件），两者天然互斥。
 */

/**
 * 空白起手判定：滚动容器里只有条目行与骨架行不该起手框选（条目上是拖拽
 * 起手；骨架是加载占位）。表头、状态面板、失败横幅都在滚动容器外，天然
 * 不会进来。
 */
export function isMarqueeSeedTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  return target.closest("[data-entry-index],[data-skeleton]") === null;
}

/** 命中矩形（视口坐标，已归一化到左上/右下）。 */
export interface MarqueeRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** 由起手点与当前点归一化出矩形（框可以往任何方向拖）。 */
export function marqueeRect(
  origin: { x: number; y: number },
  pointer: { x: number; y: number },
): MarqueeRect {
  return {
    left: Math.min(origin.x, pointer.x),
    top: Math.min(origin.y, pointer.y),
    right: Math.max(origin.x, pointer.x),
    bottom: Math.max(origin.y, pointer.y),
  };
}

/**
 * 矩形命中的行号：遍历滚动容器里已渲染的条目元素，与矩形相交即命中。
 * 只读已渲染元素——前端只持可见窗口（ADR-0005），不可见行不参与几何；
 * 滚动经过的行由装配层并入 swept 集合累积（「滚动经过即纳入」）。
 */
export function collectMarqueeHits(container: HTMLElement, rect: MarqueeRect): HTMLElement[] {
  const nodes: HTMLElement[] = [];
  for (const node of container.querySelectorAll<HTMLElement>("[data-entry-index]")) {
    const box = node.getBoundingClientRect();
    if (
      box.left < rect.right &&
      box.right > rect.left &&
      box.top < rect.bottom &&
      box.bottom > rect.top
    ) {
      nodes.push(node);
    }
  }
  return nodes;
}

/** 命中元素的行号集合（data-entry-index 的数值）。 */
export function hitIndices(nodes: readonly HTMLElement[]): number[] {
  const indices: number[] = [];
  for (const node of nodes) {
    const index = Number(node.dataset.entryIndex);
    if (Number.isInteger(index)) {
      indices.push(index);
    }
  }
  return indices;
}
