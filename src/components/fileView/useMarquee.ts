import { useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

import type { PaneController } from "../../features/browser/useDirectoryBrowser";
import { PANE_DRAG_THRESHOLD_PX } from "../../features/browser/paneDrag";
import {
  collectMarqueeHits,
  hitIndices,
  isMarqueeSeedTarget,
  marqueeRect,
} from "../../features/browser/marquee";

interface MarqueeSession {
  pointerId: number;
  origin: { x: number; y: number };
  swept: ReadonlySet<number>;
  hitNodes: HTMLElement[];
  started: boolean;
  handlers: {
    move: (event: PointerEvent) => void;
    up: (event: PointerEvent) => void;
    cancel: () => void;
    key: (event: KeyboardEvent) => void;
  };
}

/**
 * 空白框选装配（票 #237）：条目行上的按下走拖拽起手（paneInteractions），
 * 空白处按下走本手势——位移过 `PANE_DRAG_THRESHOLD_PX`（与拖拽共用阈值）
 * 开始画框，松手把命中行号交给 `pickIndices`（Ctrl 按住 = 追加）。
 *
 * 预览全程走 DOM 直写（overlay 坐标 + 命中行 `data-marquee-hit` 属性），
 * 不进 React 状态：拖动是 60Hz 事件流，进状态会每帧重渲染整个视图。
 * 结算只在 pointerup 发生一次 dispatch，重渲染天然清掉预览属性。
 * 「滚动经过即纳入」：每帧命中并入 swept 集合，滚动后离开矩形的行不丢；
 * 边缘自动滚动不进本票（滚轮/触控板滚动时按最后指针位置重算命中）。
 */
export function useMarquee({
  pane,
  scrollRef,
}: {
  pane: PaneController;
  scrollRef: RefObject<HTMLDivElement | null>;
}): {
  /** 滚动容器的 onPointerDown：空白起手进入框选手势，其余落点忽略。 */
  seedPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  /** 框选矩形的 overlay 元素；装配在视图 JSX 里（fixed、默认 hidden）。 */
  overlayRef: RefObject<HTMLDivElement | null>;
} {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  // 手势会话跨渲染存活：监听器引用存在 session 里，teardown 用同一份移除，
  // 不受中途重渲染（其他状态更新）影响。
  const session = useRef<MarqueeSession | null>(null);

  function teardown() {
    const current = session.current;
    session.current = null;
    document.documentElement.style.userSelect = "";
    if (!current) {
      return;
    }
    document.removeEventListener("pointermove", current.handlers.move);
    document.removeEventListener("pointerup", current.handlers.up);
    document.removeEventListener("pointercancel", current.handlers.cancel);
    window.removeEventListener("keydown", current.handlers.key);
    for (const node of current.hitNodes) {
      delete node.dataset.marqueeHit;
    }
    const overlay = overlayRef.current;
    if (overlay) {
      overlay.style.display = "none";
    }
  }

  /** 松手结算：swept ∪ 末帧命中交给离散集合；Esc 取消不结算。 */
  function commit(additive: boolean) {
    const current = session.current;
    if (!current) {
      return;
    }
    const indices = hitIndices(current.hitNodes);
    const combined =
      current.swept.size > 0 ? [...new Set([...current.swept, ...indices])] : indices;
    teardown();
    if (combined.length > 0) {
      pane.pickIndices(combined, additive);
    } else if (!additive) {
      // 普通框选落成空白小框 = 清空选区（Explorer 口径）；Ctrl 空框不动选区。
      pane.pickIndices([], false);
    }
    scrollRef.current?.focus();
  }

  function seedPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !isMarqueeSeedTarget(event.target) || session.current) {
      return;
    }
    // 空白按下同样激活本栏：顶栏与工具栏跟活动栏走（Explorer 口径）。
    pane.activate();
    // 框选位移不该把行名拖蓝（行没有 select-none），按下起即禁文本选择；
    // paneDragContext 同款手法（active effect 内切换），这里生命周期跟 session。
    // eslint-disable-next-line react-hooks/immutability -- paneDragContext 先例。
    document.documentElement.style.userSelect = "none";
    const current: MarqueeSession = {
      pointerId: event.pointerId,
      origin: { x: event.clientX, y: event.clientY },
      swept: new Set<number>(),
      hitNodes: [],
      started: false,
      handlers: { move, up, cancel, key },
    };
    session.current = current;
    document.addEventListener("pointermove", current.handlers.move);
    document.addEventListener("pointerup", current.handlers.up);
    document.addEventListener("pointercancel", current.handlers.cancel);
    window.addEventListener("keydown", current.handlers.key);
  }

  function move(event: PointerEvent) {
    const current = session.current;
    if (current?.pointerId !== event.pointerId) {
      return;
    }
    // 与拖拽共用同一阈值：未超过按普通点击，不出框。
    if (
      !current.started &&
      Math.hypot(event.clientX - current.origin.x, event.clientY - current.origin.y) <=
        PANE_DRAG_THRESHOLD_PX
    ) {
      return;
    }
    current.started = true;
    const rect = marqueeRect(current.origin, { x: event.clientX, y: event.clientY });
    const overlay = overlayRef.current;
    if (overlay) {
      overlay.style.display = "block";
      overlay.style.left = `${rect.left}px`;
      overlay.style.top = `${rect.top}px`;
      overlay.style.width = `${rect.right - rect.left}px`;
      overlay.style.height = `${rect.bottom - rect.top}px`;
    }
    const container = scrollRef.current;
    if (!container) {
      return;
    }
    for (const node of current.hitNodes) {
      delete node.dataset.marqueeHit;
    }
    current.hitNodes = collectMarqueeHits(container, rect);
    const swept = new Set(current.swept);
    for (const index of hitIndices(current.hitNodes)) {
      swept.add(index);
    }
    current.swept = swept;
    for (const node of current.hitNodes) {
      node.dataset.marqueeHit = "true";
    }
  }

  function up(event: PointerEvent) {
    const current = session.current;
    if (current?.pointerId !== event.pointerId) {
      return;
    }
    commit(event.ctrlKey);
  }

  function cancel() {
    teardown();
  }

  function key(event: KeyboardEvent) {
    // Esc 取消当前框选（票 #237 验收）：不写选区，只清预览。
    if (event.key === "Escape") {
      teardown();
    }
  }

  return { seedPointerDown, overlayRef };
}
