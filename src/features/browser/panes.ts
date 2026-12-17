import { useCallback, useMemo, useRef } from "react";

import type { IpcClient } from "../../ipc/client";
import type { DirTarget, OperationKind, SortKey } from "../../ipc/contract";
import type { BrowserAction, BrowserState, SelectionIntent } from "./browserState";
import { currentTarget, selectedCount, selectionIntent } from "./browserState";
import { columnPageRange } from "./columnCache";
import {
  EMPTY_INDEX_SET,
  columnAt,
  entryAtColumn,
  filterFromApplied,
  type ColumnRecord,
} from "./columnsState";
import type {
  ColumnChainView,
  ColumnView,
  ListViewPane,
  PaneController,
  PaneDropPayload,
  RenameTarget,
  TabSummary,
} from "./controllerTypes";
import type { ColumnPageDescriptor } from "./paging";
import type { ViewMode } from "./viewMode";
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
  ensureColumnPagesFor: (
    tabId: string,
    descriptor: ColumnPageDescriptor,
    first: number,
    last: number,
  ) => void;
  retryPagesFor: (tabId: string) => void;
  retryColumnFor: (tabId: string, key: string) => void;
  retryNonce: number;
  /** 当前视图形态：列视图里「打开」文件夹 = 展开下一列，不再是替换式导航。 */
  viewMode: ViewMode;
  /** 按显式目标打开文件（列视图的非活动列也能走系统默认动作）。 */
  openEntryAt: (target: DirTarget, entry: { id: string; name: string }) => void;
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

/** 列头目录名：逻辑目标尾段或根标签，前端不拼路径。 */
function columnTitle(target: DirTarget, roots: BrowserState["roots"]): string {
  const leaf = target.segments[target.segments.length - 1];
  if (leaf !== undefined) {
    return leaf;
  }
  return roots.find((root) => root.id === target.rootId)?.label ?? target.rootId;
}

/** 非活动列的合成浏览器状态：只给 FileList 渲染与选择判定用。 */
function snapshotState(base: BrowserState, record: ColumnRecord): BrowserState {
  return {
    ...base,
    history: [record.target],
    historyIndex: 0,
    addressText: "",
    addressFocusRequest: null,
    sort: record.sort,
    generation: record.generation,
    total: record.total,
    revision: record.revision,
    revisionGeneration: record.revisionGeneration,
    pages: record.pages,
    failedPages: record.failedPages,
    phase: record.phase,
    error: record.error,
    // 非活动列不显示强选中；快照自己的 cursor/anchor 留给重新激活时恢复。
    cursor: null,
    anchor: null,
    picked: EMPTY_INDEX_SET,
    scrollToCursorNonce: 0,
    revealName: null,
    filter: filterFromApplied(record.filterApplied),
  };
}

/**
 * 票 #339 子票 b：snapshotState 每次渲染新建引用，即使该列的 record 与 base
 * 都没变（例如分屏里活动栏方向键导航，非活动栏的列快照跟着白重建一次）。
 * 以 record 为 key（reducer 用 replaceSnapshot 只换被触及的列，未触及列引用
 * 保留）缓存快照，base 引用相同才复用——base 变则必重算，绝不返回陈旧页。
 * WeakMap 让废弃 record 随 GC 回收，不留长会话垃圾。
 */
const snapshotCache = new WeakMap<ColumnRecord, { base: BrowserState; snapshot: BrowserState }>();

function cachedSnapshotState(base: BrowserState, record: ColumnRecord): BrowserState {
  const hit = snapshotCache.get(record);
  if (hit?.base === base) {
    return hit.snapshot;
  }
  const snapshot = snapshotState(base, record);
  snapshotCache.set(record, { base, snapshot });
  return snapshot;
}

function descriptorFor(
  record: ColumnRecord,
  showHidden: boolean,
  generation = record.generation,
): ColumnPageDescriptor {
  return {
    target: record.target,
    sort: record.sort,
    filter: record.filterApplied,
    showHidden,
    generation,
  };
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
  ensureColumnPagesFor,
  retryPagesFor,
  retryColumnFor,
  retryNonce,
  viewMode,
  openEntryAt,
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
  /** 列视图每列自己的滚动位置：列卸载后仍能原位回来（票 #126）。 */
  const columnScrollMapRef = useRef(new Map<string, number>());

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

  /** 打开某列某行：文件夹展开/聚焦下一列；文件走既有 openEntry。 */
  const openColumnEntry = useCallback(
    (tabId: string, index: number, row: number) => {
      const tab = tabsState.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      const record = columnAt(tab.browser, index);
      if (!record) {
        return;
      }
      const entry = entryAtColumn(record, row);
      if (!entry) {
        return;
      }
      if (entry.kind === "directory") {
        dispatchAt(tabId, {
          type: "columnOpenFolder",
          index,
          row,
          entryId: entry.id,
          entryName: entry.name,
        });
        return;
      }
      if (!record.active) {
        dispatchAt(tabId, { type: "columnActivate", index });
      }
      // 文件用显式 target 打开：不依赖切列后的顶层状态，双击/Enter 同一条路。
      openEntryAt(record.target, { id: entry.id, name: entry.name });
    },
    [dispatchAt, openEntryAt, tabsState.tabs],
  );

  /** 行点击：普通文件夹单击 = 展开；文件 / Shift / Ctrl = 只改选区。 */
  const selectColumnRow = useCallback(
    (tabId: string, index: number, row: number, extend: boolean, toggle: boolean) => {
      const tab = tabsState.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      const record = columnAt(tab.browser, index);
      if (!record) {
        return;
      }
      if (!extend && !toggle) {
        const entry = entryAtColumn(record, row);
        if (entry?.kind === "directory") {
          openColumnEntry(tabId, index, row);
          return;
        }
      }
      dispatchAt(tabId, { type: "columnSelect", index, row, extend, toggle });
    },
    [dispatchAt, openColumnEntry, tabsState.tabs],
  );

  /** 右键非活动列：先原子激活 + 选中，App 的菜单命令才落到用户点的那一列。 */
  const prepareColumnContextMenu = useCallback(
    (tabId: string, index: number, row: number | undefined, isPaneActive: boolean) => {
      const tab = tabsState.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      const record = columnAt(tab.browser, index);
      if (!record) {
        return;
      }
      if (!isPaneActive) {
        activateTab(tabId);
      }
      if (record.active) {
        return;
      }
      dispatchAt(tabId, {
        type: "columnSelect",
        index,
        row: row ?? record.cursor ?? 0,
        extend: false,
        toggle: false,
      });
    },
    [activateTab, dispatchAt, tabsState.tabs],
  );

  /** 视口可见性上报：只影响 P1/P2 缓存优先级，活动列恒 P0。 */
  const setColumnVisible = useCallback(
    (tabId: string, key: string, visible: boolean) => {
      dispatchAt(tabId, { type: "columnVisibility", targetKey: key, visible });
    },
    [dispatchAt],
  );

  const readPaneScroll = useCallback((tabId: string) => scrollTopMapRef.current.get(tabId), []);
  const writePaneScroll = useCallback((tabId: string, offset: number) => {
    scrollTopMapRef.current.set(tabId, offset);
  }, []);
  const readColumnScroll = useCallback((key: string) => columnScrollMapRef.current.get(key), []);
  const writeColumnScroll = useCallback((key: string, offset: number) => {
    columnScrollMapRef.current.set(key, offset);
  }, []);

  const panes = useMemo<PaneController[]>(() => {
    // 滚动位置是事件期读写的可变镜像，不在渲染期求值；编译器无法证明，故豁免。
    // eslint-disable-next-line react-hooks/refs
    return paneTabIds(tabsState).flatMap((tabId) => {
      const tab = tabsState.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return [];
      }
      const isPaneActive = tabId === activeId;

      const buildColumnView = (index: number, columnActive: boolean): ColumnView | null => {
        const record = columnAt(tab.browser, index);
        if (!record) {
          return null;
        }
        const scrollKey = `${tabId}:${record.key}`;
        const fallbackRow = record.childAnchor?.index ?? record.cursor ?? 0;
        const adapter: ListViewPane = {
          tabId,
          // active 只控制「抢焦点 / 可改名」；非活动 pane 的活动列不高亮选中项。
          active: columnActive && isPaneActive,
          state: columnActive ? tab.browser : cachedSnapshotState(tab.browser, record),
          target: record.target,
          renaming: columnActive && isPaneActive ? renaming : null,
          retryNonce,
          readScroll: () => readColumnScroll(scrollKey) ?? fallbackRow,
          trackScroll: (offset) => {
            writeColumnScroll(scrollKey, offset);
          },
          ensurePages: (first: number, last: number, generation?: number) => {
            // 清页列重入视口：首拉只取展开源页，禁止从第 0 页重拉。
            const range = columnPageRange(record, first, last);
            ensureColumnPagesFor(
              tabId,
              descriptorFor(record, tab.browser.showHidden, generation),
              range.first,
              range.last,
            );
          },
          retryPages: () => retryColumnFor(tabId, record.key),
          selectIndex: (row, extend) => selectColumnRow(tabId, index, row, extend, false),
          toggleIndex: (row) => selectColumnRow(tabId, index, row, false, true),
          pickIndices: (indices, additive) => {
            dispatchAt(tabId, { type: "columnPick", index, indices, additive });
          },
          openIndex: (row) => openColumnEntry(tabId, index, row),
          sortBy: (sortKey) => {
            dispatchAt(tabId, { type: "columnSort", index, key: sortKey });
          },
          commitRename,
          cancelRename,
          activate: () => {
            if (!isPaneActive) {
              activateTab(tabId);
            }
            if (!columnActive) {
              dispatchAt(tabId, { type: "columnActivate", index });
            }
          },
          dragOver: columnActive && dragOverTabId === tabId,
        };
        return {
          index,
          key: record.key,
          target: record.target,
          title: columnTitle(record.target, tab.browser.roots),
          active: columnActive,
          expandedIndex: record.childAnchor?.index ?? null,
          pane: adapter,
        };
      };

      const activeIndex = tab.browser.columns.before.length;
      const items: ColumnView[] = [];
      for (let index = 0; index < activeIndex; index += 1) {
        const view = buildColumnView(index, false);
        if (view) {
          items.push(view);
        }
      }
      const activeView = buildColumnView(activeIndex, true);
      if (activeView) {
        items.push(activeView);
      }
      for (
        let index = activeIndex + 1;
        index < activeIndex + 1 + tab.browser.columns.after.length;
        index += 1
      ) {
        const view = buildColumnView(index, false);
        if (view) {
          items.push(view);
        }
      }
      const columnChain: ColumnChainView = { items, activeIndex };

      const pane: PaneController = {
        tabId,
        active: isPaneActive,
        state: tab.browser,
        target: currentTarget(tab.browser),
        addressText: tab.browser.addressText,
        selected: selectedCount(tab.browser),
        renaming: isPaneActive ? renaming : null,
        retryNonce,
        readScroll: () => readPaneScroll(tabId) ?? 0,
        trackScroll: (offset: number) => {
          writePaneScroll(tabId, offset);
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
        openIndex: (index: number) =>
          viewMode === "columns"
            ? openColumnEntry(tabId, activeIndex, index)
            : openIndexAt(tabId, index),
        sortBy: (key: SortKey) => {
          dispatchAt(tabId, { type: "setSort", key });
        },
        commitRename,
        cancelRename,
        activate: () => activateTab(tabId),
        dragOver: dragOverTabId === tabId,
        columns: columnChain,
        setColumnVisible: (key, visible) => setColumnVisible(tabId, key, visible),
        prepareColumnContextMenu: (index, row) =>
          prepareColumnContextMenu(tabId, index, row, isPaneActive),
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
    ensureColumnPagesFor,
    ensurePagesFor,
    openColumnEntry,
    openIndexAt,
    prepareColumnContextMenu,
    readColumnScroll,
    readPaneScroll,
    renaming,
    retryColumnFor,
    retryNonce,
    retryPagesFor,
    selectColumnRow,
    setColumnVisible,
    tabsState,
    viewMode,
    writeColumnScroll,
    writePaneScroll,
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
