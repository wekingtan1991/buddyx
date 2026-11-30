import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";

import { ipcClient, type IpcClient } from "../../ipc/client";
import type {
  ClipboardPayload,
  DirListingRequest,
  DirTarget,
  FileOperationRequest,
  IpcError,
  NavigationTargetView,
  OperationProgress,
  SortKey,
} from "../../ipc/contract";
import { toIpcError } from "../../ipc/errors";
import { clipboardMatchesTarget, clipboardReducer, initialClipboardState } from "./clipboardState";
import {
  type AddressFocusRequest,
  type BrowserAction,
  type BrowserState,
  canGoBack,
  canGoForward,
  canGoUp,
  currentTarget,
  entryAt,
  PAGE_SIZE,
  selectedCount,
  selectionRange,
} from "./browserState";
import {
  activeTab,
  closingTabNeighbour,
  createTabsState,
  nextTabId,
  tabTitle,
  tabsReducer,
} from "./tabState";

/** PageUp/PageDown 的默认跳行数（M0 不按视口高度算）。 */
const PAGE_JUMP = 10;

/**
 * 键盘事件的最小结构。
 *
 * React 合成事件与原生 `KeyboardEvent` 都满足它，这样同一套键盘逻辑
 * 既能挂 window 监听，也能在组件里复用。
 */
export interface KeyboardCommandEvent {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  target: EventTarget | null;
  preventDefault(): void;
}

/** 标签条展示用的最小投影，不把内部 reducer 结构漏给组件。 */
export interface TabSummary {
  id: string;
  label: string;
  active: boolean;
}

/** 地址栏提交结果：成功时带后端生成的显示文本，失败时带结构化错误。 */
export type AddressResolution =
  { ok: true; view: NavigationTargetView } | { ok: false; error: IpcError };

/** 文件操作进度面板的展示模型；null 表示当前没有进行中的操作。 */
export interface OperationView {
  operationId: string;
  state: OperationProgress["state"];
  completed: number;
  failed: number;
  total: number;
  currentName: string;
  canCancel: boolean;
  /** 跳过项明细：名称 + 分类 + 占用者，用于完成后汇总。 */
  failures: OperationProgress["failures"];
}

export interface BrowserController {
  state: BrowserState;
  target: DirTarget | null;
  /** 后端生成的当前位置文本；前端不自行拼路径。 */
  addressText: string;
  /** 每次 Ctrl+L 递增，地址栏据此进入编辑态并聚焦。 */
  addressFocusRequest: AddressFocusRequest | null;
  selected: number;
  canGoBack: boolean;
  canGoForward: boolean;
  canGoUp: boolean;
  /** 重试计数：变化时让可见窗口重新触发分页请求。 */
  retryNonce: number;
  tabs: TabSummary[];
  activeTabId: string;
  /** 活动标签上次记下的滚动位置，列表在切标签时还原。 */
  scrollTop: number;
  /** 文件操作剪贴板是否有内容（Ctrl+C / Ctrl+X 后置位）。 */
  hasClipboard: boolean;
  /** 剪贴板里的操作类型；无内容时为 null。 */
  clipboardKind: ClipboardPayload["kind"] | null;
  /** 当前操作进度；无操作时为 null。 */
  operation: OperationView | null;
  /** 提交文件操作的错误；null 表示无错误。 */
  operationError: IpcError | null;
  /** 清除操作错误提示。 */
  dismissOperationError: () => void;
  /** 复制选中项到剪贴板（Ctrl+C）。 */
  copySelection: () => void;
  /** 剪切选中项到剪贴板（Ctrl+X）。 */
  cutSelection: () => void;
  /** 把剪贴板内容粘贴到当前目录（Ctrl+V）。 */
  pasteIntoCurrent: () => Promise<void>;
  /** 取消当前操作。 */
  cancelOperation: () => void;
  newTab: () => void;
  closeTab: (id?: string) => void;
  activateTab: (id: string) => void;
  trackScroll: (offset: number) => void;
  ensurePages: (first: number, last: number) => void;
  onKeyDown: (event: KeyboardCommandEvent) => void;
  selectIndex: (index: number, extend: boolean) => void;
  openIndex: (index: number) => void;
  sortBy: (key: SortKey) => void;
  /** 面包屑/侧栏跳转：只传逻辑目标。 */
  navigateTo: (target: DirTarget) => void;
  openRoot: (rootId: string) => void;
  /** 提交地址栏输入：解析、导航并刷新显示文本。 */
  navigateFromAddress: (input: string) => Promise<AddressResolution>;
  focusAddress: () => void;
  goBack: () => void;
  goForward: () => void;
  goUp: () => void;
  retry: () => void;
  /** 重新拉取根列表（启动信息失败时用）。 */
  reload: () => void;
}

/**
 * 主窗口浏览控制器：每个标签各持一份浏览状态，导航历史、分页窗口、
 * 选区与滚动位置随标签切换整体换入换出。
 *
 * 分页只按活动标签的可见范围请求；在途请求带标签身份校验，
 * 切标签后旧请求的结果不会污染新标签。
 */
export function useDirectoryBrowser(client: IpcClient = ipcClient): BrowserController {
  const [tabsState, dispatchTabs] = useReducer(tabsReducer, undefined, createTabsState);
  const [bootNonce, setBootNonce] = useState(0);
  const [retryNonce, setRetryNonce] = useState(0);
  const [clipboard, setClipboard] = useState(initialClipboardState);
  const [progress, setProgress] = useState<OperationProgress | null>(null);
  /** 提交文件操作失败时的错误；由 ErrorBanner 展示，用户可见。 */
  const [operationError, setOperationError] = useState<IpcError | null>(null);
  const activeId = tabsState.activeId;
  const active = activeTab(tabsState);
  const state = active.browser;
  const target = currentTarget(state);
  const generation = state.generation;
  const sort = state.sort;
  const operationIdRef = useRef(0);
  // 剪贴板与选区用 ref 同步最新值：连续按键在同一渲染批次里发生时，
  // 事件闭包拿到的 state 可能还是上一帧，粘贴必须读到刚写入的剪贴板。
  const clipboardRef = useRef(clipboard);
  const stateRef = useRef(state);
  const targetRef = useRef(target);

  const dispatchClipboard = useCallback((action: Parameters<typeof clipboardReducer>[1]) => {
    const next = clipboardReducer(clipboardRef.current, action);
    clipboardRef.current = next;
    setClipboard(next);
  }, []);

  useEffect(() => {
    stateRef.current = state;
    targetRef.current = target;
  }, [state, target]);

  const activeIdRef = useRef(activeId);
  const scrollTopRef = useRef(active.scrollTop);
  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  const dispatch = useCallback((action: BrowserAction) => {
    dispatchTabs({ type: "browser", action });
  }, []);

  const bucket = useMemo(
    () => ({
      generation,
      tabId: activeId,
      inFlight: new Set<number>(),
      failed: new Set<number>(),
    }),
    [activeId, generation],
  );

  // 进度事件是操作状态的唯一来源；终端态也保留最后一份快照供面板展示。
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;

    void client
      .onOperationProgress((next) => {
        if (active) {
          setProgress(next);
        }
      })
      .then((dispose) => {
        if (active) {
          unlisten = dispose;
        } else {
          dispose();
        }
      })
      .catch((error: unknown) => {
        // 订阅失败不打断浏览，但要让用户知道进度可能不更新。
        setOperationError(toIpcError(error));
      });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [client]);

  useEffect(() => {
    let cancelled = false;

    void client
      .getBrowserHome()
      .then((home) => {
        if (!cancelled) {
          dispatch({ type: "homeLoaded", home });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          dispatch({ type: "homeFailed", error: toIpcError(error) });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [client, bootNonce, dispatch]);

  // 地址栏显示文本由后端从逻辑目标格式化；过期目标的结果由 reducer 丢弃。
  useEffect(() => {
    if (!target) {
      return;
    }
    let cancelled = false;
    void client
      .describeNavigationTarget(target)
      .then((view) => {
        if (!cancelled) {
          dispatch({ type: "addressTextLoaded", target, text: view.displayPath });
        }
      })
      .catch(() => {
        if (!cancelled) {
          dispatch({ type: "addressTextLoaded", target, text: "" });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [client, dispatch, target]);

  const requestPage = useCallback(
    (pageIndex: number) => {
      const tabId = activeId;
      const pageGeneration = generation;
      // 过期闭包（上一标签/上一代导航的 effect）不许往当前标签写状态。
      if (!target || bucket.generation !== pageGeneration || bucket.tabId !== tabId) {
        return;
      }
      if (bucket.inFlight.has(pageIndex) || bucket.failed.has(pageIndex)) {
        return;
      }

      bucket.inFlight.add(pageIndex);
      const offset = pageIndex * PAGE_SIZE;
      const request: DirListingRequest = {
        target,
        page: { offset, limit: PAGE_SIZE },
        sort,
      };

      void client
        .listDirectoryPage(request)
        .then((page) => {
          if (activeIdRef.current === tabId) {
            dispatch({ type: "pageLoaded", generation: pageGeneration, offset, page });
          }
        })
        .catch((error: unknown) => {
          bucket.failed.add(pageIndex);
          if (activeIdRef.current === tabId) {
            dispatch({ type: "pageFailed", generation: pageGeneration, error: toIpcError(error) });
          }
        })
        .finally(() => {
          bucket.inFlight.delete(pageIndex);
        });
    },
    [activeId, bucket, client, dispatch, generation, sort, target],
  );

  /** 保证 `[first, last]` 行覆盖的页都在缓存里；重复调用无副作用。 */
  const ensurePages = useCallback(
    (first: number, last: number) => {
      if (!target) {
        return;
      }
      const firstPage = Math.max(0, Math.floor(first / PAGE_SIZE));
      const lastPage = Math.max(firstPage, Math.floor(last / PAGE_SIZE));
      for (let page = firstPage; page <= lastPage; page += 1) {
        if (!state.pages.has(page)) {
          requestPage(page);
        }
      }
    },
    [requestPage, state.pages, target],
  );

  // 首屏：虚拟列表还没测量出可见范围时，先把第一页拉回来。
  useEffect(() => {
    if (state.boot === "ready" && target && state.phase === "loading") {
      requestPage(0);
    }
  }, [requestPage, state.boot, state.phase, target]);

  const navigateTo = useCallback(
    (next: DirTarget) => {
      dispatch({ type: "navigate", target: next });
    },
    [dispatch],
  );

  /** 地址栏提交：只把用户输入的文本交给后端解析，成功后再导航。 */
  const navigateFromAddress = useCallback(
    async (input: string): Promise<AddressResolution> => {
      try {
        const view = await client.resolveNavigationTarget(input);
        dispatch({ type: "navigate", target: view.target });
        dispatch({ type: "addressTextLoaded", target: view.target, text: view.displayPath });
        return { ok: true, view };
      } catch (error: unknown) {
        return { ok: false, error: toIpcError(error) };
      }
    },
    [client, dispatch],
  );

  const focusAddress = useCallback(() => {
    dispatch({ type: "focusAddress" });
  }, [dispatch]);

  const openIndex = useCallback(
    (index: number) => {
      const entry = entryAt(state.pages, index);
      if (entry?.kind !== "directory" || !target) {
        return;
      }
      // EntrySummary.name 在 M0 就是磁盘上的名称（无 .lnk 显示名分离），
      // 可以直接作为下一级片段；将来做显示名分离时必须改用独立 segment 字段。
      navigateTo({
        rootId: target.rootId,
        segments: [...target.segments, entry.name],
      });
    },
    [navigateTo, state.pages, target],
  );

  const openRoot = useCallback(
    (rootId: string) => {
      navigateTo({ rootId, segments: [] });
    },
    [navigateTo],
  );

  const goBack = useCallback(() => dispatch({ type: "goBack" }), [dispatch]);
  const goForward = useCallback(() => dispatch({ type: "goForward" }), [dispatch]);
  const goUp = useCallback(() => dispatch({ type: "goUp" }), [dispatch]);

  const retry = useCallback(() => {
    bucket.failed.clear();
    dispatch({ type: "retry" });
    if (!state.pages.has(0)) {
      requestPage(0);
    }
    // 让可见窗口重新走一遍 ensurePages：失败的可能不是第 0 页。
    setRetryNonce((value) => value + 1);
  }, [bucket, dispatch, requestPage, state.pages]);

  const reload = useCallback(() => {
    setBootNonce((value) => value + 1);
  }, []);

  const selectIndex = useCallback(
    (index: number, extend: boolean) => {
      dispatch({ type: "setCursor", index, extend });
    },
    [dispatch],
  );

  const sortBy = useCallback(
    (key: SortKey) => {
      dispatch({ type: "setSort", key });
    },
    [dispatch],
  );

  /** 当前选区对应的条目（只取 id 与展示名）；外页未加载的行不参与操作。 */
  const selectedEntries = useCallback(
    (current: BrowserState, currentTarget: DirTarget | null): { id: string; name: string }[] => {
      const range = selectionRange(current);
      if (!range || !currentTarget) {
        return [];
      }
      const entries: { id: string; name: string }[] = [];
      for (let index = range.start; index <= range.end; index += 1) {
        const entry = entryAt(current.pages, index);
        if (entry) {
          entries.push({ id: entry.id, name: entry.name });
        }
      }
      return entries;
    },
    [],
  );

  const copySelection = useCallback(() => {
    // 从 ref 读最新状态：连续按键（如 Ctrl+X 紧跟 Ctrl+V）时闭包可能还是上一帧。
    const currentState = stateRef.current;
    const currentTarget = targetRef.current;
    const entries = selectedEntries(currentState, currentTarget);
    if (entries.length === 0 || !currentTarget) {
      return;
    }
    dispatchClipboard({ type: "copy", source: currentTarget, entries });
  }, [dispatchClipboard, selectedEntries]);

  const cutSelection = useCallback(() => {
    const currentState = stateRef.current;
    const currentTarget = targetRef.current;
    const entries = selectedEntries(currentState, currentTarget);
    if (entries.length === 0 || !currentTarget) {
      return;
    }
    dispatchClipboard({ type: "cut", source: currentTarget, entries });
  }, [dispatchClipboard, selectedEntries]);

  const pasteIntoCurrent = useCallback(async () => {
    const payload = clipboardRef.current.payload;
    const currentTarget = targetRef.current;
    if (!payload || !currentTarget) {
      return;
    }
    if (clipboardMatchesTarget(payload, currentTarget)) {
      return; // 同目录粘贴无意义。
    }

    operationIdRef.current += 1;
    const operationId = `op-${Date.now()}-${operationIdRef.current}`;
    const request: FileOperationRequest = {
      operationId,
      kind: payload.kind,
      source: payload.source,
      destination: currentTarget,
      entries: payload.entries,
    };

    setProgress({
      operationId,
      kind: payload.kind,
      state: "queued",
      completed: 0,
      failed: 0,
      total: payload.entries.length,
      currentName: "",
      failures: [],
    });
    setOperationError(null);

    try {
      await client.startOperation(request);
      // 剪切成功后清空剪贴板：一个 Transaction 只能粘贴一次。
      if (payload.kind === "move") {
        dispatchClipboard({ type: "clear" });
      }
    } catch (error: unknown) {
      // 提交失败必须让用户看见：静默吞掉等于「按了 Ctrl+V 什么都没发生」。
      setProgress(null);
      setOperationError(toIpcError(error));
    }
  }, [client, dispatchClipboard]);

  const cancelOperation = useCallback(() => {
    if (!progress) {
      return;
    }
    void client.cancelOperation(progress.operationId).then(
      () => undefined,
      (error: unknown) => setOperationError(toIpcError(error)),
    );
  }, [client, progress]);

  const dismissOperationError = useCallback(() => setOperationError(null), []);

  const trackScroll = useCallback((offset: number) => {
    // 滚动每帧都触发，存 ref 不进 reducer，避免 10 万项滚动时整窗重渲染。
    scrollTopRef.current = offset;
  }, []);

  const newTab = useCallback(() => {
    activeIdRef.current = nextTabId(tabsState);
    dispatchTabs({ type: "tabOpened", scrollTop: scrollTopRef.current });
    scrollTopRef.current = 0;
  }, [tabsState]);

  const activateTab = useCallback(
    (id: string) => {
      if (id === activeId) {
        return;
      }
      const next = tabsState.tabs.find((tab) => tab.id === id);
      if (!next) {
        return;
      }
      activeIdRef.current = id;
      dispatchTabs({ type: "tabActivated", id, scrollTop: scrollTopRef.current });
      scrollTopRef.current = next.scrollTop;
    },
    [activeId, tabsState.tabs],
  );

  const closeTab = useCallback(
    (id = activeId) => {
      if (!tabsState.tabs.some((tab) => tab.id === id)) {
        return;
      }
      const neighbour = closingTabNeighbour(tabsState, id);
      dispatchTabs({ type: "tabClosed", id, scrollTop: scrollTopRef.current });
      if (id === activeId) {
        activeIdRef.current = neighbour?.id ?? nextTabId(tabsState);
        scrollTopRef.current = neighbour?.scrollTop ?? 0;
      }
    },
    [activeId, tabsState],
  );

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

  const tabs = useMemo<TabSummary[]>(
    () =>
      tabsState.tabs.map((tab) => ({
        id: tab.id,
        label: tabTitle(tabsState, tab.id),
        active: tab.id === activeId,
      })),
    [activeId, tabsState],
  );

  const onKeyDown = useCallback(
    (event: KeyboardCommandEvent) => {
      if (event.ctrlKey && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === "t") {
          event.preventDefault();
          newTab();
          return;
        }
        if (key === "w") {
          event.preventDefault();
          closeTab();
          return;
        }
        if (event.key === "Tab") {
          event.preventDefault();
          cycleTab(event.shiftKey ? -1 : 1);
          return;
        }
      }

      // Alt+←/→ 必须最先拦：WebView2 自己会把它们当成网页前进后退。
      if (event.altKey && event.key === "ArrowLeft") {
        event.preventDefault();
        dispatch({ type: "goBack" });
        return;
      }
      if (event.altKey && event.key === "ArrowRight") {
        event.preventDefault();
        dispatch({ type: "goForward" });
        return;
      }
      if (event.altKey && event.key === "ArrowUp") {
        event.preventDefault();
        dispatch({ type: "goUp" });
        return;
      }

      // Ctrl+L 在输入框里也要能重新聚焦地址栏，因此先于文本控件判断。
      if (event.ctrlKey && event.key.toLowerCase() === "l") {
        event.preventDefault();
        dispatch({ type: "focusAddress" });
        return;
      }

      if (isTextEntry(event.target)) {
        return;
      }

      // 文件操作快捷键：复制/剪切只记录逻辑目标 + 条目 id，粘贴时才提交 Transaction。
      if (event.ctrlKey && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === "c") {
          event.preventDefault();
          copySelection();
          return;
        }
        if (key === "x") {
          event.preventDefault();
          cutSelection();
          return;
        }
        if (key === "v") {
          event.preventDefault();
          void pasteIntoCurrent();
          return;
        }
      }

      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          dispatch({ type: "moveCursor", delta: 1, extend: event.shiftKey });
          break;
        case "ArrowUp":
          event.preventDefault();
          dispatch({ type: "moveCursor", delta: -1, extend: event.shiftKey });
          break;
        case "PageDown":
          event.preventDefault();
          dispatch({
            type: "moveCursor",
            delta: PAGE_JUMP,
            extend: event.shiftKey,
          });
          break;
        case "PageUp":
          event.preventDefault();
          dispatch({
            type: "moveCursor",
            delta: -PAGE_JUMP,
            extend: event.shiftKey,
          });
          break;
        case "Home":
          event.preventDefault();
          dispatch({ type: "setCursor", index: 0, extend: event.shiftKey });
          break;
        case "End":
          event.preventDefault();
          dispatch({
            type: "setCursor",
            index: state.total - 1,
            extend: event.shiftKey,
          });
          break;
        case "Enter":
          if (state.cursor !== null) {
            event.preventDefault();
            openIndex(state.cursor);
          }
          break;
        case "Backspace":
          event.preventDefault();
          dispatch({ type: "goUp" });
          break;
        case "Escape":
          // 操作进行中时 Esc 优先取消操作；否则清空选区（键盘优先验收线）。
          if (progress && (progress.state === "queued" || progress.state === "running")) {
            event.preventDefault();
            cancelOperation();
          } else {
            dispatch({ type: "clearSelection" });
          }
          break;
        case "a":
        case "A":
          if (event.ctrlKey) {
            event.preventDefault();
            dispatch({ type: "selectAll" });
          }
          break;
        default:
          break;
      }
    },
    [
      closeTab,
      cancelOperation,
      copySelection,
      cutSelection,
      cycleTab,
      dispatch,
      newTab,
      openIndex,
      pasteIntoCurrent,
      progress,
      state.cursor,
      state.total,
    ],
  );

  return {
    state,
    target,
    addressText: state.addressText,
    addressFocusRequest: state.addressFocusRequest,
    selected: selectedCount(state),
    canGoBack: canGoBack(state),
    canGoForward: canGoForward(state),
    canGoUp: canGoUp(state),
    retryNonce,
    tabs,
    activeTabId: activeId,
    scrollTop: active.scrollTop,
    hasClipboard: clipboard.payload !== null,
    clipboardKind: clipboard.payload?.kind ?? null,
    operation: progress
      ? {
          operationId: progress.operationId,
          state: progress.state,
          completed: progress.completed,
          failed: progress.failed,
          total: progress.total,
          currentName: progress.currentName,
          // partiallyCompleted 是终态：记录已从后端登记表移除，不能再取消。
          canCancel: progress.state === "queued" || progress.state === "running",
          failures: progress.failures,
        }
      : null,
    operationError,
    dismissOperationError,
    copySelection,
    cutSelection,
    pasteIntoCurrent,
    cancelOperation,
    newTab,
    closeTab,
    activateTab,
    trackScroll,
    ensurePages,
    onKeyDown,
    selectIndex,
    openIndex,
    sortBy,
    navigateTo,
    openRoot,
    navigateFromAddress,
    focusAddress,
    goBack,
    goForward,
    goUp,
    retry,
    reload,
  };
}

function isTextEntry(target: EventTarget | null): boolean {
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
