import { selectionIntent, selectionRange, type BrowserState } from "./browserState";
import type { DirTarget, EntrySummary, OperationEntry } from "../../ipc/contract";
import type { PaneDropPayload } from "./useDirectoryBrowser";

/**
 * 跨栏拖拽（票 203，D 路线拍板见票 208）：内部拖拽不经过 HTML5 dataTransfer，
 * 改为前端指针拖拽——`pointerdown` 起手 → 位移过阈值进入拖拽态 → `pointerup`
 * 落到目的栏。本文件放纯逻辑（状态机、效果解析、子树预检），React 装配在
 * `paneDragContext.tsx`；两者合起来是唯一的拖拽状态归属，列表/网格只读它。
 */

/** 起手到进入拖拽态的最小位移（CSS px）：未超过按普通点击处理。 */
export const PANE_DRAG_THRESHOLD_PX = 6;

/** 拖拽效果：与 OperationKind 的复制/移动两个取值一致（票 207 规则 1/2）。 */
export type PaneDragEffect = "copy" | "move";

/**
 * 跨栏拖拽的默认效果解析（票 207 规则 1/2，唯一判定点）：
 * `Ctrl` 强制复制、`Shift` 强制移动，同按优先复制；都不按则同卷 = 移动、
 * 跨卷 = 复制。卷的判定用后端发放的根标识比较，不解析路径（coding-standards §7）。
 * F5/F6 与右键菜单不走这里（它们是显式命令），拖拽落盘必须经过它。
 */
export function resolvePaneDragEffect(args: {
  sourceRootId: string;
  destRootId: string;
  ctrlKey: boolean;
  shiftKey: boolean;
}): PaneDragEffect {
  if (args.ctrlKey) {
    return "copy";
  }
  if (args.shiftKey) {
    return "move";
  }
  return args.sourceRootId === args.destRootId ? "move" : "copy";
}

/**
 * 目标目录是否落在任一被拖条目自己的子树里（含目标 == 被拖目录本身；
 * 票 207：拖到自身子目录拒绝）。与后端 `is_destination_inside_source` 同一口径：
 * 后端测试把 equal（目标 == 被拖目录）也判拒绝，等深的「源目录本身」除外
 * （那由 is_same_location 静默处理）。前端用逻辑标识即时预检给可见错误，
 * 物理防线（junction 规范化）仍由后端兜底。
 */
export function destinationInsideDraggedEntries(
  destination: DirTarget,
  payload: Pick<PaneDropPayload, "source" | "entries">,
): boolean {
  if (destination.rootId !== payload.source.rootId) {
    return false;
  }
  return payload.entries.some((entry) => {
    const prefix = [...payload.source.segments, entry.name];
    return (
      destination.segments.length >= prefix.length &&
      prefix.every((segment, i) => destination.segments[i] === segment)
    );
  });
}

/**
 * 拖拽选区构造（列表行与网格格同一份口径）：拖选中行带走整个选区，拖未
 * 选中的行只带该行；选区跨过未加载页时只能带视图行号（票 #33）。
 */
export function paneDragSelection(
  state: BrowserState,
  index: number,
  entry: EntrySummary,
  sourceTabId: string,
  source: DirTarget,
): PaneDropPayload | null {
  const range = selectionRange(state);
  const dragSelection =
    range !== null && index >= range.start && index <= range.end
      ? selectionIntent(state)
      : { entries: [{ id: entry.id, name: entry.name }] satisfies OperationEntry[], range: null };
  if (dragSelection === null) {
    return null;
  }
  return { sourceTabId, source, ...dragSelection };
}

/** 拖拽状态机：press（按下未过阈值）→ dragging → end。 */
export interface PaneDragState {
  phase: "idle" | "pressing" | "dragging";
  /** 起手指针 id：只跟一个指针，第二根手指 / 另一个鼠标键不接管。 */
  pointerId: number | null;
  payload: PaneDropPayload | null;
  origin: { x: number; y: number } | null;
  pointer: { x: number; y: number } | null;
  /** 实时修饰键：驱动落点光标（复制/移动）随按键变化（票 207 规则 2）。 */
  modifiers: { ctrlKey: boolean; shiftKey: boolean } | null;
  /** 当前悬停的目的栏 tabId；null 表示不在任何栏上（松手即取消）。 */
  hoveredPaneTabId: string | null;
}

export const INITIAL_PANE_DRAG_STATE: PaneDragState = {
  phase: "idle",
  pointerId: null,
  payload: null,
  origin: null,
  pointer: null,
  modifiers: null,
  hoveredPaneTabId: null,
};

export type PaneDragAction =
  | {
      type: "press";
      pointerId: number;
      payload: PaneDropPayload;
      point: { x: number; y: number };
      modifiers: { ctrlKey: boolean; shiftKey: boolean };
    }
  | {
      type: "pointerMove";
      pointerId: number;
      point: { x: number; y: number };
      modifiers: { ctrlKey: boolean; shiftKey: boolean };
    }
  | { type: "hover"; tabId: string | null }
  | { type: "end" };

function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function paneDragReducer(state: PaneDragState, action: PaneDragAction): PaneDragState {
  switch (action.type) {
    case "press": {
      // 已有拖拽在途时不接管第二个指针。
      if (state.phase !== "idle") {
        return state;
      }
      return {
        phase: "pressing",
        pointerId: action.pointerId,
        payload: action.payload,
        origin: action.point,
        pointer: action.point,
        modifiers: action.modifiers,
        hoveredPaneTabId: null,
      };
    }
    case "pointerMove": {
      if (state.phase === "idle" || state.pointerId !== action.pointerId) {
        return state;
      }
      const pointer = action.point;
      const dragging =
        state.phase === "dragging" ||
        (state.origin !== null && distance(state.origin, pointer) > PANE_DRAG_THRESHOLD_PX);
      return {
        ...state,
        phase: dragging ? "dragging" : "pressing",
        pointer,
        modifiers: action.modifiers,
      };
    }
    case "hover": {
      // 只有拖拽态记账落点栏；按下未过阈值时不认栏。
      if (state.phase !== "dragging") {
        return state;
      }
      return { ...state, hoveredPaneTabId: action.tabId };
    }
    case "end":
      return INITIAL_PANE_DRAG_STATE;
  }
}
