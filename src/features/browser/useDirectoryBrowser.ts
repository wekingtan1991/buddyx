import { useCallback, useEffect, useMemo, useReducer, useState } from "react";

import { ipcClient, type IpcClient } from "../../ipc/client";
import type {
  DirListingRequest,
  DirTarget,
  IpcError,
  NavigationTargetView,
  SortKey,
} from "../../ipc/contract";
import { toIpcError } from "../../ipc/errors";
import {
  browserReducer,
  type AddressFocusRequest,
  canGoBack,
  canGoForward,
  canGoUp,
  currentTarget,
  entryAt,
  initialBrowserState,
  PAGE_SIZE,
  selectedCount,
  type BrowserState,
} from "./browserState";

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

/** 地址栏提交结果：成功时带后端生成的显示文本，失败时带结构化错误。 */
export type AddressResolution =
  { ok: true; view: NavigationTargetView } | { ok: false; error: IpcError };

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
 * 主窗口浏览控制器：导航历史、分页窗口、选区与键盘全部收敛在这里。
 *
 * 分页只按可见范围请求；每代导航各自持有一份在途/已加载/失败的页集合，
 * 过期响应由 reducer 的 generation 校验丢弃。
 */
export function useDirectoryBrowser(client: IpcClient = ipcClient): BrowserController {
  const [state, dispatch] = useReducer(browserReducer, initialBrowserState);
  const [bootNonce, setBootNonce] = useState(0);
  const [retryNonce, setRetryNonce] = useState(0);
  const target = currentTarget(state);
  const generation = state.generation;
  const sort = state.sort;

  const bucket = useMemo(
    () => ({
      generation,
      inFlight: new Set<number>(),
      failed: new Set<number>(),
    }),
    [generation],
  );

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
  }, [client, bootNonce]);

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
  }, [client, target]);

  const requestPage = useCallback(
    (pageIndex: number) => {
      // 过期闭包（上一代导航的 effect）不许往新目录的页集合里写状态。
      if (!target || bucket.generation !== generation) {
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
          dispatch({ type: "pageLoaded", generation, offset, page });
        })
        .catch((error: unknown) => {
          bucket.failed.add(pageIndex);
          dispatch({ type: "pageFailed", generation, error: toIpcError(error) });
        })
        .finally(() => {
          bucket.inFlight.delete(pageIndex);
        });
    },
    [bucket, client, generation, sort, target],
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

  const navigateTo = useCallback((next: DirTarget) => {
    dispatch({ type: "navigate", target: next });
  }, []);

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
    [client],
  );

  const focusAddress = useCallback(() => {
    dispatch({ type: "focusAddress" });
  }, []);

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

  const goBack = useCallback(() => dispatch({ type: "goBack" }), []);
  const goForward = useCallback(() => dispatch({ type: "goForward" }), []);
  const goUp = useCallback(() => dispatch({ type: "goUp" }), []);

  const retry = useCallback(() => {
    bucket.failed.clear();
    dispatch({ type: "retry" });
    if (!state.pages.has(0)) {
      requestPage(0);
    }
    // 让可见窗口重新走一遍 ensurePages：失败的可能不是第 0 页。
    setRetryNonce((value) => value + 1);
  }, [bucket, requestPage, state.pages]);

  const reload = useCallback(() => {
    setBootNonce((value) => value + 1);
  }, []);

  const selectIndex = useCallback((index: number, extend: boolean) => {
    dispatch({ type: "setCursor", index, extend });
  }, []);

  const sortBy = useCallback((key: SortKey) => {
    dispatch({ type: "setSort", key });
  }, []);

  const onKeyDown = useCallback(
    (event: KeyboardCommandEvent) => {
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
          dispatch({ type: "clearSelection" });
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
    [openIndex, state.cursor, state.total],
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
