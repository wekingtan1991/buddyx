import type { DragDropPosition, DragEffect } from "../../ipc/contract";

/**
 * 外部拖入的纯逻辑（票 225）：坐标换算、分栏命中测试与效果判定。
 *
 * Rust 只转发物理像素坐标（`WindowEvent::DragDrop` 原样转发），命中哪一栏、
 * Ctrl 反转成什么效果都由前端判定（票 #207：拖入默认复制、`Ctrl` 移动；
 * 跨卷时 Ctrl+移动按复制处理——跨卷归一在 `drop_paths` 既有管线，前端不做
 * 卷判断）。React 装配在 `useDirectoryBrowser`，本文件保持纯函数可测。
 */

/** 栏矩形的最小形状：与 `DOMRect` 同字段，测试可直接造字面量。 */
export interface PaneRect {
  tabId: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * 物理像素 → CSS 逻辑像素：WebView 按 `devicePixelRatio` 缩放渲染，而
 * `getBoundingClientRect` 返回逻辑像素，先换算再做命中测试。
 */
export function toLogicalPoint(
  position: DragDropPosition,
  devicePixelRatio: number,
): DragDropPosition {
  const scale = devicePixelRatio > 0 ? devicePixelRatio : 1;
  return { x: position.x / scale, y: position.y / scale };
}

/**
 * 分栏命中测试：返回覆盖落点的栏 tabId（先命中先得，同序不重叠时等价于
 * 唯一命中）；未命中任何栏（侧栏 / 标题栏 / 空白）返回 null——拖到那里
 * 等于放弃本次拖入，不调 `drop_paths`（与「拖到自己目录忽略」同口径）。
 */
export function hitTestPanes(panes: PaneRect[], point: DragDropPosition): string | null {
  const hit = panes.find(
    (pane) =>
      point.x >= pane.left &&
      point.x < pane.left + pane.width &&
      point.y >= pane.top &&
      point.y < pane.top + pane.height,
  );
  return hit ? hit.tabId : null;
}

/**
 * 拖入效果判定（票 #207 唯一判定点）：默认复制，drop 时刻 `Ctrl` 按下
 * 反转为移动。键位丢失（拖入期间失焦再落）时按「没按 Ctrl」处理 = 复制，
 * 宁可多复制一份也不误移走用户的文件。
 */
export function resolveDropEffect(ctrlDown: boolean): DragEffect {
  return ctrlDown ? "move" : "copy";
}

/**
 * 从 DOM 收集当前分栏矩形：`[data-pane-tab-id]` 是列表/网格共用的栏标识
 * （与 App 的 `findPaneList` 同源）。无可见栏时返回空数组。
 */
export function collectPaneRects(): PaneRect[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-pane-tab-id]")).map((node) => {
    const rect = node.getBoundingClientRect();
    return {
      tabId: node.dataset.paneTabId ?? "",
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    };
  });
}
