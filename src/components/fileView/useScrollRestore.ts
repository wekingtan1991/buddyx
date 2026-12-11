import { useEffect, useRef, type RefObject } from "react";

import type { SortDirection, SortKey } from "../../ipc/contract";
import type { PaneController } from "../../features/browser/useDirectoryBrowser";
import type { ListStatus } from "./listbox";

/** 焦点是否已在模态对话框里；弹窗开着时列表刷新不得把焦点拉到遮罩背后。 */
function isInDialog(target: Element | null): boolean {
  return (
    target instanceof Element && target.closest('[role="dialog"], [role="alertdialog"]') !== null
  );
}

/** 焦点是否在文本控件里（过滤框、地址栏、重命名输入）。 */
function isTextEntry(target: Element | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

/**
 * 滚动落位（票 #74 / 181 号票 / #273 抽共享）：
 * 换目录/排序/过滤词回到顶部；同标签的同目录刷新沿用当前滚动位置，换标签
 * 则还原该标签上次离开时的位置。列表只有换目录的加载态才会卸载，所以必须
 * 等新的滚动容器就位（status 为 null）再落位。`initialTargetKey` 传 "" 表示
 * 首挂载即视为换布局（网格视图切换场景，票 128）；缺省按当前目录键起步。
 */
export function useScrollRestore({
  status,
  tabId,
  targetKey,
  initialTargetKey,
  sortKey,
  sortDirection,
  filterApplied,
  rowHeight,
  scrollRef,
  paneRef,
  virtualizer,
}: {
  status: ListStatus | null;
  tabId: string;
  targetKey: string;
  initialTargetKey?: string;
  sortKey: SortKey;
  sortDirection: SortDirection;
  filterApplied: string;
  /** 行高（列表随密度档位，网格恒定）；读写两端换算共用同一值。 */
  rowHeight: number;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** 栏回调镜像：readScroll / trackScroll 走实时值，不进依赖数组。 */
  paneRef: RefObject<Pick<PaneController, "readScroll" | "trackScroll">>;
  /** TanStack 虚拟器：落位走 scrollToOffset；身份随实例，依赖语义与拆分前一致。 */
  virtualizer: { scrollToOffset: (offset: number) => void };
}): void {
  const layoutRef = useRef({
    tabId,
    targetKey: initialTargetKey ?? targetKey,
    sortKey,
    sortDirection,
    filterApplied,
    rowHeight,
    scrollNode: null as HTMLElement | null,
  });
  useEffect(() => {
    if (status !== null) {
      return;
    }
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    const previous = layoutRef.current;
    const switchedTab = previous.tabId !== tabId;
    const layoutChanged =
      previous.targetKey !== targetKey ||
      previous.sortKey !== sortKey ||
      previous.sortDirection !== sortDirection ||
      previous.filterApplied !== filterApplied;
    layoutRef.current = {
      tabId,
      targetKey,
      sortKey,
      sortDirection,
      filterApplied,
      rowHeight,
      scrollNode: node,
    };
    // 同目录刷新（票 #74 与 181 号票）：滚动容器还是同一个、位置从未丢过，这里再写
    // 一次落位只会读到「尚未记录的最新 scrollTop」把位置清零；行高（密度）变了
    // 仍要按新行高重算落位，容器被重建时也走落位。
    if (
      !switchedTab &&
      !layoutChanged &&
      previous.rowHeight === rowHeight &&
      previous.scrollNode === node
    ) {
      return;
    }
    // 读端换算后取整：DOM 的 scrollTop 本就是整数，避免行单位往返的浮点漂移。
    const offset =
      switchedTab || !layoutChanged ? Math.round(paneRef.current.readScroll() * rowHeight) : 0;
    node.scrollTop = offset;
    virtualizer.scrollToOffset(offset);
    paneRef.current.trackScroll(offset / rowHeight);
  }, [
    status,
    tabId,
    targetKey,
    sortKey,
    sortDirection,
    filterApplied,
    rowHeight,
    paneRef,
    scrollRef,
    virtualizer,
  ]);
}

/**
 * 焦点落位（181 号票 / 2026-12-02 评审，#273 抽共享）：
 * 列表首次出现（加载完成）或切目录后把焦点交给活动栏，键盘流不中断。
 * 过滤框里正在打字时不能抢：每次击键都会重拉列表，抢焦点会打断输入。
 * 弹窗开着时后台监听触发的重挂也不能抢：焦点会掉进 aria-modal 背后。
 * 焦点已经落在别的控件上时也不能抢：异步加载完成比用户点按钮慢半拍时，
 * 抢焦点会让「Tab 到开关 → Space」变成对着列表按空格，纯键盘路径直接断掉。
 */
export function useFocusOnReady({
  status,
  active,
  exitNonce,
  targetKey,
  scrollRef,
}: {
  status: ListStatus | null;
  /** 本栏是否活动栏；非活动栏不抢焦点。 */
  active: boolean;
  /** 过滤框发出的「焦点交还列表」请求序号；0 表示没有待处理请求。 */
  exitNonce: number;
  targetKey: string;
  scrollRef: RefObject<HTMLDivElement | null>;
}): void {
  useEffect(() => {
    if (
      status !== null ||
      !active ||
      isTextEntry(document.activeElement) ||
      isInDialog(document.activeElement) ||
      (document.activeElement !== null && document.activeElement !== document.body)
    ) {
      return;
    }
    scrollRef.current?.focus();
  }, [active, status, targetKey, scrollRef]);

  // 过滤框发出「焦点交还列表」请求（Esc / Enter）。这条请求可能在列表
  // 卸载期间发出，所以在这里等列表真正挂载出来再接走焦点。
  useEffect(() => {
    if (exitNonce === 0 || status !== null || !active || isInDialog(document.activeElement)) {
      return;
    }
    scrollRef.current?.focus();
  }, [exitNonce, active, status, scrollRef]);
}
