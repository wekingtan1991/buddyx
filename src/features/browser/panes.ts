import { useCallback, useMemo, useRef } from "react";

import type { IpcClient } from "../../ipc/client";
import type { DirTarget, OperationKind, SortKey } from "../../ipc/contract";
import type { BrowserAction, BrowserState, SelectionIntent } from "./browserState";
import { currentTarget, selectedCount, selectionIntent } from "./browserState";
import type { PaneController, PaneDropPayload, RenameTarget, TabSummary } from "./controllerTypes";
import { destinationInsideDraggedEntries, type PaneDragEffect } from "./paneDrag";
import { isSplit, paneTabIds, tabTitle, transferDestinationId } from "./tabState";
import type { TabsAction, TabsState } from "./tabState";

/** 栏域的注入依赖：标签状态、跨域命令与活动栏实时镜像。 */
export interface PanesDeps {
  client: IpcClient;
  tabsState: TabsState;
  /** 活动标签 id（激活/循环切换按它判定）。 */
  activeId: string;
  dispatchTabs: (action: TabsAction) => void;
  dispatchAt: (tabId: string, action: BrowserAction) => void;
  /** 切换标签后的同目录刷新（后台标签可能落后于磁盘）。 */
  refreshTab: (tabId: string) => void;
  ensurePagesFor: (tabId: string, first: number, last: number, generation?: number) => void;
  retryPagesFor: (tabId: string) => void;
  retryNonce: number;
  openIndexAt: (tabId: string, index: number) => void;
  /** 内联改名状态（只发生在活动栏）。 */
  renaming: RenameTarget | null;
  cancelRename: () => void;
  commitRename: (name: string) => Promise<void>;
  /** 外部拖入悬停命中的栏（拖入域产出）。 */
  dragOverTabId: string | null;
  submitTransfer: (
    kind: OperationKind,
    source: DirTarget,
    destination: DirTarget,
    selection: SelectionIntent,
    clearClipboardOnSubmit: boolean,
  ) => Promise<void>;
  reportError: (error: unknown) => void;
  stateRef: { current: BrowserState };
  targetRef: { current: DirTarget | null };
}

/**
 * 标签 / 分屏域（票 #13 / #61）：标签与栏的动作、每栏滚动快照与
 * `PaneController` 投影——FileList 只依赖这个切面。
 */
export function usePanes({
  client,
  tabsState,
  activeId,
  dispatchTabs,
  dispatchAt,
  refreshTab,
  ensurePagesFor,
  retryPagesFor,
  retryNonce,
  openIndexAt,
  renaming,
  cancelRename,
  commitRename,
  dragOverTabId,
  submitTransfer,
  reportError,
  stateRef,
  targetRef,
}: PanesDeps) {
  /** 每栏滚动位置的实时值；切换栏/标签时 reducer 侧再落一份快照。 */
  const scrollTopMapRef = useRef(new Map<string, number>());

  const newTab = useCallback(() => {
    cancelRename();
    dispatchTabs({ type: "tabOpened" });
  }, [cancelRename, dispatchTabs]);

  const activateTab = useCallback(
    (id: string) => {
      if (id === activeId) {
        return;
      }
      const next = tabsState.tabs.find((tab) => tab.id === id);
      if (!next) {
        return;
      }
      // 编辑态跟着活动标签走：切走就放弃未提交的名字，避免写到错误的目录。
      cancelRename();
      dispatchTabs({ type: "tabActivated", id });
      // 后台标签的列表可能已经落后于磁盘（票 #34 第 3 项）：删除 / 撤销只刷新
      // 当时可见的栏，切回来时已删的文件还挂在列表上，点它才报句柄过期。
      // 走同目录刷新：指纹没变时页、滚动位置与选区都保留（票 #74）。
      refreshTab(id);
    },
    [activeId, cancelRename, dispatchTabs, refreshTab, tabsState.tabs],
  );

  const closeTab = useCallback(
    (id = activeId) => {
      if (!tabsState.tabs.some((tab) => tab.id === id)) {
        return;
      }
      // 接管者由 reducer 决定（分屏时优先让留下的栏接管）。
      dispatchTabs({ type: "tabClosed", id });
      // 标签已不存在：滚动还原点一并清掉，长会话不积垃圾。
      scrollTopMapRef.current.delete(id);
      if (id === activeId) {
        cancelRename();
      }
    },
    [activeId, cancelRename, dispatchTabs, tabsState.tabs],
  );

  /** 分屏开关：只切换排列方式（堆叠 ↔ 平铺），标签集合与活动标签都不变。 */
  const toggleSplit = useCallback(() => {
    cancelRename();
    dispatchTabs({ type: isSplit(tabsState) ? "splitExited" : "splitEntered" });
  }, [cancelRename, dispatchTabs, tabsState]);

  /** 追加一栏 = 新建标签（落最右并激活）；未分屏时等同进入分屏。 */
  const addPane = useCallback(() => {
    cancelRename();
    dispatchTabs({ type: isSplit(tabsState) ? "tabOpened" : "splitEntered" });
  }, [cancelRename, dispatchTabs, tabsState]);

  const cycleTab = useCallback(
    (delta: number) => {
      const index = tabsState.tabs.findIndex((tab) => tab.id === activeId);
      if (index < 0) {
        return;
      }
      const length = tabsState.tabs.length;
      const next = tabsState.tabs[(index + delta + length) % length];
      if (next) {
        activateTab(next.id);
      }
    },
    [activateTab, activeId, tabsState.tabs],
  );

  /** F5/F6：把活动栏选区搬到下一栏（2 栏时即对栏）。 */
  const transferToOtherPane = useCallback(
    async (kind: OperationKind) => {
      if (!isSplit(tabsState)) {
        return;
      }
      const selection = selectionIntent(stateRef.current);
      const currentTargetValue = targetRef.current;
      const destTabId = transferDestinationId(tabsState);
      const destTab = destTabId
        ? tabsState.tabs.find((candidate) => candidate.id === destTabId)
        : undefined;
      const destTarget = destTab ? currentTarget(destTab.browser) : null;
      if (!currentTargetValue || !destTarget || selection === null) {
        return;
      }
      await submitTransfer(kind, currentTargetValue, destTarget, selection, false);
    },
    [stateRef, submitTransfer, tabsState, targetRef],
  );

  /**
   * 拖放跨栏：激活目的栏后提交搬运。
   *
   * 两栏的刷新由终态收尾统一兜住（票 #34 第 7 项起复制/移动也会刷新），
   * 不再只有「监听事件到达」这一条路。效果由拖拽层的唯一判定点
   * `resolvePaneDragEffect` 解析后传入（票 207/208），这里不再有第二份判定。
   *
   * 拖进自身子目录：前端用逻辑标识即时预检给可见错误（票 207 条款），物理
   * 防线（junction 规范化）仍由后端 `is_destination_inside_source` 兜底。
   */
  const dropIntoPane = useCallback(
    (destTabId: string, payload: PaneDropPayload, effect: PaneDragEffect) => {
      const destTab = tabsState.tabs.find((candidate) => candidate.id === destTabId);
      const destTarget = destTab ? currentTarget(destTab.browser) : null;
      if (!destTarget || destTabId === payload.sourceTabId) {
        return;
      }
      if (destinationInsideDraggedEntries(destTarget, payload)) {
        reportError({
          code: "CONTRACT_VIOLATION",
          messageKey: "ipc.error.operationDestinationInsideSource",
          params: {},
        });
        return;
      }
      activateTab(destTabId);
      void submitTransfer(
        effect,
        payload.source,
        destTarget,
        { entries: payload.entries, range: payload.range ?? null },
        false,
      );
    },
    [activateTab, reportError, submitTransfer, tabsState],
  );

  /**
   * 对外拖出（票 205）：把源选择交给 Rust 的 OLE 拖出，条目只带逻辑标识
   * （coding-standards §7）。恒声明 COPY（拖到 Explorer 是复制，永不移动源
   * 文件）；失败走统一错误出口（`entryHandleExpired` 会顺带刷新列表），
   * 不进撤销栈、不改选中态。
   */
  const startExternalDrag = useCallback(
    (payload: PaneDropPayload) => {
      void client
        .startDrag({
          source: payload.source,
          entries: payload.entries,
          range: payload.range ?? null,
        })
        .catch(reportError);
    },
    [client, reportError],
  );

  // 标签条在分屏态不渲染，但这份投影仍是标签条的唯一数据源（顺序 = tabs 顺序）。
  const tabs = useMemo<TabSummary[]>(
    () =>
      tabsState.tabs.map((tab) => ({
        id: tab.id,
        label: tabTitle(tabsState, tab.id),
        active: tab.id === activeId,
      })),
    [activeId, tabsState],
  );

  const panes = useMemo<PaneController[]>(() => {
    return paneTabIds(tabsState).flatMap((tabId) => {
      const tab = tabsState.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return [];
      }
      const isActive = tabId === activeId;
      const pane: PaneController = {
        tabId,
        active: isActive,
        state: tab.browser,
        target: currentTarget(tab.browser),
        addressText: tab.browser.addressText,
        selected: selectedCount(tab.browser),
        renaming: isActive ? renaming : null,
        retryNonce,
        readScroll: () => scrollTopMapRef.current.get(tabId) ?? 0,
        trackScroll: (offset: number) => {
          scrollTopMapRef.current.set(tabId, offset);
        },
        ensurePages: (first: number, last: number, generation?: number) =>
          ensurePagesFor(tabId, first, last, generation),
        retryPages: () => retryPagesFor(tabId),
        selectIndex: (index: number, extend: boolean) => {
          dispatchAt(tabId, { type: "setCursor", index, extend });
        },
        toggleIndex: (index: number) => {
          dispatchAt(tabId, { type: "togglePicked", index });
        },
        pickIndices: (indices: readonly number[], additive: boolean) => {
          dispatchAt(tabId, { type: "setPicked", indices, additive });
        },
        openIndex: (index: number) => openIndexAt(tabId, index),
        sortBy: (key: SortKey) => {
          dispatchAt(tabId, { type: "setSort", key });
        },
        commitRename,
        cancelRename,
        activate: () => activateTab(tabId),
        dragOver: dragOverTabId === tabId,
      };
      return [pane];
    });
  }, [
    activeId,
    activateTab,
    cancelRename,
    commitRename,
    dispatchAt,
    dragOverTabId,
    ensurePagesFor,
    openIndexAt,
    renaming,
    retryNonce,
    retryPagesFor,
    tabsState,
  ]);

  const copySelectionToOtherPane = useCallback(
    () => transferToOtherPane("copy"),
    [transferToOtherPane],
  );
  const moveSelectionToOtherPane = useCallback(
    () => transferToOtherPane("move"),
    [transferToOtherPane],
  );

  return {
    tabs,
    panes,
    newTab,
    activateTab,
    closeTab,
    cycleTab,
    toggleSplit,
    addPane,
    copySelectionToOtherPane,
    moveSelectionToOtherPane,
    dropIntoPane,
    startExternalDrag,
  };
}
