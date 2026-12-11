import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  RefObject,
} from "react";

import type { DirTarget, EntrySummary } from "../../ipc/contract";
import type { BrowserState } from "../../features/browser/browserState";
import { paneDragSelection } from "../../features/browser/paneDrag";
import { usePaneDrag } from "../../features/browser/paneDragContext";
import type { RenameTarget } from "../../features/browser/useDirectoryBrowser";
import type { ContextMenuRequest } from "../ContextMenu";

/**
 * 指针拖拽起手（票 203 D 路线，#273 抽共享）：拖选中行带走整个选区，
 * 拖未选中的行只带该行。列表行与网格格共用同一份守卫与载荷装配。
 */
export function makePressStart({
  drag,
  target,
  renaming,
  state,
  tabId,
}: {
  /** 跨栏拖拽控制器；null = 无 provider 的独立挂载。 */
  drag: ReturnType<typeof usePaneDrag>;
  /** 本栏目标；失败态没有 target，不起手。 */
  target: DirTarget | null;
  renaming: RenameTarget | null;
  state: BrowserState;
  tabId: string;
}): (index: number, entry: EntrySummary, event: ReactPointerEvent) => void {
  return (index, entry, event) => {
    // 单栏（无拖拽 provider）、非主键（右键/中键）与编辑态不起手；
    // 点击选区由行自身的 onClick 处理。
    if (!drag || !target || renaming || event.button !== 0) {
      return;
    }
    const payload = paneDragSelection(state, index, entry, tabId, target);
    if (!payload) {
      return;
    }
    drag.press(
      event.pointerId,
      payload,
      { x: event.clientX, y: event.clientY },
      { ctrlKey: event.ctrlKey, shiftKey: event.shiftKey },
    );
  };
}

/** 右键只挂在列表/网格容器上：未渲染的行没有监听，也不触发分页加载。 */
export function makePaneContextMenu({
  onContextMenuRequest,
  tabId,
  scrollRef,
}: {
  onContextMenuRequest: ((request: ContextMenuRequest) => void) | undefined;
  tabId: string;
  scrollRef: RefObject<HTMLDivElement | null>;
}): (event: ReactMouseEvent<HTMLDivElement>) => void {
  return (event) => {
    if (!onContextMenuRequest) {
      return;
    }
    event.preventDefault();
    const row =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-entry-index]")
        : null;
    const entryIndex = row?.dataset.entryIndex;
    onContextMenuRequest({
      kind: row !== null && entryIndex !== undefined ? "row" : "blank",
      tabId,
      index: row !== null && entryIndex !== undefined ? Number(entryIndex) : undefined,
      x: event.clientX,
      y: event.clientY,
      restoreFocus: row ?? scrollRef.current,
    });
  };
}
