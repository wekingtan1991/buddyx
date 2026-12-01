import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { ipcClient, type IpcClient } from "../../ipc/client";
import type {
  ClipboardPayload,
  ConflictEntry,
  ConflictPolicy,
  DeleteProbe,
  DeleteRequest,
  DirListingRequest,
  DirTarget,
  FileOperationRequest,
  IpcError,
  MutationKind,
  MutationOutcome,
  NavigationTargetView,
  OperationFailure,
  OperationProgress,
  RestoreRename,
  SortKey,
  UndoState,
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

/** 变更/撤销后的提示条：改名恢复与跳过项必须让用户看见（ADR-0003）。 */
export interface BrowserNotice {
  /** 递增 id，用于 React key 与关闭按钮定位。 */
  id: number;
  messageKey: string;
  /** 自动改名的条目（原名 → 实际名）。 */
  renames: RestoreRename[];
  /** 被跳过的条目及其分类文案。 */
  failures: OperationFailure[];
}

/** 正在内联重命名的条目；null 表示没有编辑态。 */
export interface RenameTarget {
  id: string;
  name: string;
}

/** 待用户决策的同名冲突：请求原样保留，用户选完后补策略提交。 */
export interface ConflictPrompt {
  request: FileOperationRequest;
  conflicts: ConflictEntry[];
}

/** 待强确认的不可回收删除。 */
export interface PermanentDeletePrompt {
  request: DeleteRequest;
  medium: DeleteProbe["medium"];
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
  /** 撤销栈是否可以后退（Ctrl+Z 的可用性）。 */
  canUndo: boolean;
  /** 撤销栈当前深度，状态栏展示用。 */
  undoDepth: number;
  /** 正在进行的变更动作；非 null 时忽略重复的键盘命令。 */
  busy: MutationKind | "undo" | null;
  /** 变更/撤销后的提示；用户可关闭。 */
  notice: BrowserNotice | null;
  /** 关闭提示条。 */
  dismissNotice: () => void;
  /** 正在内联重命名的条目。 */
  renaming: RenameTarget | null;
  /** 待用户决策的同名冲突；非 null 时 Application 应弹 ConflictDialog。 */
  conflictPrompt: ConflictPrompt | null;
  /** 用户选完冲突策略后提交（policy 里 default 用于「应用到全部」）。 */
  resolveConflicts: (policy: ConflictPolicy) => Promise<void>;
  /** 取消冲突对话框：整个粘贴作废。 */
  cancelConflicts: () => void;
  /** 待强确认的不可回收删除；非 null 时 Application 应弹 PermanentDeleteDialog。 */
  permanentDeletePrompt: PermanentDeletePrompt | null;
  /** 用户在强确认里点了确认：带 allowPermanent 提交。 */
  confirmPermanentDelete: () => Promise<void>;
  /** 取消强确认：不删除任何东西。 */
  cancelPermanentDelete: () => void;
  /** 删除选中条目到回收站（Del）。 */
  deleteSelection: () => Promise<void>;
  /** 进入内联重命名（F2，仅单选）。 */
  beginRename: () => void;
  /** 提交重命名（Enter）。 */
  commitRename: (name: string) => Promise<void>;
  /** 取消重命名（Esc）。 */
  cancelRename: () => void;
  /** 新建文件夹（Ctrl+Shift+N）。 */
  createFolder: () => Promise<void>;
  /** 撤销当前窗口最近一步（Ctrl+Z）。 */
  undoLast: () => Promise<void>;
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
  const { t } = useTranslation();
  const [tabsState, dispatchTabs] = useReducer(tabsReducer, undefined, createTabsState);
  const [bootNonce, setBootNonce] = useState(0);
  const [retryNonce, setRetryNonce] = useState(0);
  const [clipboard, setClipboard] = useState(initialClipboardState);
  const [progress, setProgress] = useState<OperationProgress | null>(null);
  /** 提交文件操作失败时的错误；由 ErrorBanner 展示，用户可见。 */
  const [operationError, setOperationError] = useState<IpcError | null>(null);
  /** 撤销栈状态：后端是权威，前端只在动作后刷新。 */
  const [undoState, setUndoState] = useState<UndoState | null>(null);
  /** 变更动作的进行中标记：防止连按 Del/Ctrl+Z 重复提交。 */
  const [busy, setBusy] = useState<MutationKind | "undo" | null>(null);
  const busyRef = useRef(false);
  const [notice, setNotice] = useState<BrowserNotice | null>(null);
  const noticeSeq = useRef(0);
  const [renaming, setRenaming] = useState<RenameTarget | null>(null);
  const renamingRef = useRef<RenameTarget | null>(null);
  const [conflictPrompt, setConflictPrompt] = useState<ConflictPrompt | null>(null);
  const [permanentDeletePrompt, setPermanentDeletePrompt] = useState<PermanentDeletePrompt | null>(
    null,
  );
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

  /** 撤销栈状态以后端为准；每次变更/撤销后重新查询。 */
  const refreshUndoState = useCallback(() => {
    void client.getUndoState().then(setUndoState, () => setUndoState(null));
  }, [client]);

  useEffect(() => {
    refreshUndoState();
  }, [refreshUndoState]);

  const showNotice = useCallback(
    (messageKey: string, renames: RestoreRename[], failures: OperationFailure[]) => {
      noticeSeq.current += 1;
      setNotice({ id: noticeSeq.current, messageKey, renames, failures });
    },
    [],
  );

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
          // 移动完成后后端已登记撤销步骤；复制不产生撤销（ADR-0003）。
          const settled = next.state === "completed" || next.state === "partiallyCompleted";
          if (settled && next.kind === "move") {
            refreshUndoState();
          }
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
  }, [client, refreshUndoState]);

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

  /** 真正提交一个 Transaction（探测通过 / 用户决策后用）。 */
  const submitOperation = useCallback(
    async (request: FileOperationRequest, policy: ConflictPolicy) => {
      setProgress({
        operationId: request.operationId,
        kind: request.kind,
        state: "queued",
        completed: 0,
        failed: 0,
        total: request.entries.length,
        currentName: "",
        failures: [],
      });
      setOperationError(null);

      try {
        await client.startOperation({ ...request, conflictPolicy: policy });
        // 剪切成功后清空剪贴板：一个 Transaction 只能粘贴一次。
        if (request.kind === "move") {
          dispatchClipboard({ type: "clear" });
        }
      } catch (error: unknown) {
        // 提交失败必须让用户看见：静默吞掉等于「按了 Ctrl+V 什么都没发生」。
        setProgress(null);
        setOperationError(toIpcError(error));
      }
    },
    [client, dispatchClipboard],
  );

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

    try {
      // 提交前先探测同名冲突：后端解析真实路径，前端只展示决策UI（路径红线）。
      const probe = await client.probeConflicts(request);
      if (probe.conflicts.length > 0) {
        setConflictPrompt({ request, conflicts: probe.conflicts });
        return;
      }
      await submitOperation(request, { default: "skip", overrides: {} });
    } catch (error: unknown) {
      setOperationError(toIpcError(error));
    }
  }, [client, submitOperation]);

  const resolveConflicts = useCallback(
    async (policy: ConflictPolicy) => {
      const pending = conflictPrompt;
      setConflictPrompt(null);
      if (pending) {
        await submitOperation(pending.request, policy);
      }
    },
    [conflictPrompt, submitOperation],
  );

  const cancelConflicts = useCallback(() => {
    setConflictPrompt(null);
  }, []);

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

  /** 变更动作统一入口：串行化、错误可见、完成后刷新列表与撤销栈。 */
  const runMutation = useCallback(
    async (kind: MutationKind | "undo", action: () => Promise<void>) => {
      if (busyRef.current) {
        return;
      }
      busyRef.current = true;
      setBusy(kind);
      try {
        await action();
      } catch (error: unknown) {
        setOperationError(toIpcError(error));
      } finally {
        busyRef.current = false;
        setBusy(null);
      }
    },
    [],
  );

  /** 变更成功后统一收尾：列表重拉、撤销栈刷新、跳过项提示。 */
  const afterMutation = useCallback(
    (outcome: MutationOutcome) => {
      dispatch({ type: "refresh" });
      refreshUndoState();
      if (outcome.skipped > 0) {
        showNotice("browser.notice.skipped", [], outcome.failures);
      }
    },
    [dispatch, refreshUndoState, showNotice],
  );

  const deleteSelection = useCallback(async () => {
    const currentTarget = targetRef.current;
    const entries = selectedEntries(stateRef.current, currentTarget);
    if (!currentTarget || entries.length === 0) {
      return;
    }
    await runMutation("delete", async () => {
      const probe = await client.probeDeleteTarget(currentTarget);
      const request: DeleteRequest = {
        target: currentTarget,
        entries,
        allowPermanent: false,
      };
      if (probe.permanent) {
        // 不可回收介质：必须先强确认，确认前不碰文件系统。
        setPermanentDeletePrompt({ request, medium: probe.medium });
        return;
      }
      const outcome = await client.deleteEntries(request);
      afterMutation(outcome);
    });
  }, [afterMutation, client, runMutation, selectedEntries]);

  const confirmPermanentDelete = useCallback(async () => {
    const pending = permanentDeletePrompt;
    setPermanentDeletePrompt(null);
    if (!pending) {
      return;
    }
    await runMutation("delete", async () => {
      const outcome = await client.deleteEntries({
        ...pending.request,
        allowPermanent: true,
      });
      afterMutation(outcome);
    });
  }, [afterMutation, client, permanentDeletePrompt, runMutation]);

  const cancelPermanentDelete = useCallback(() => {
    setPermanentDeletePrompt(null);
  }, []);

  const beginRename = useCallback(() => {
    const currentState = stateRef.current;
    const range = selectionRange(currentState);
    if (!range || range.start !== range.end) {
      return;
    }
    const entry = entryAt(currentState.pages, range.start);
    if (!entry) {
      return;
    }
    const next = { id: entry.id, name: entry.name };
    renamingRef.current = next;
    setRenaming(next);
  }, []);

  const cancelRename = useCallback(() => {
    renamingRef.current = null;
    setRenaming(null);
  }, []);

  const commitRename = useCallback(
    async (name: string) => {
      const currentTarget = targetRef.current;
      const current = renamingRef.current;
      const trimmed = name.trim();
      // 名字没变/为空：等同取消，不产生一步撤销。
      if (!currentTarget || !current || trimmed === "" || trimmed === current.name) {
        cancelRename();
        return;
      }
      await runMutation("rename", async () => {
        try {
          const outcome = await client.renameEntry({
            target: currentTarget,
            entry: { id: current.id, name: current.name },
            newName: trimmed,
          });
          afterMutation(outcome);
        } finally {
          // 失败时也要收起编辑态：否则输入框停在「已提交」状态，再按 Enter 没有反应。
          cancelRename();
        }
      });
    },
    [afterMutation, cancelRename, client, runMutation],
  );

  const createFolder = useCallback(async () => {
    const currentTarget = targetRef.current;
    if (!currentTarget) {
      return;
    }
    const suggested = t("browser.actions.newFolderName");
    await runMutation("createFolder", async () => {
      const outcome = await client.createFolder({ target: currentTarget, name: suggested });
      afterMutation(outcome);
    });
  }, [afterMutation, client, runMutation, t]);

  const undoLast = useCallback(async () => {
    if (!undoState?.canUndo) {
      return;
    }
    await runMutation("undo", async () => {
      const outcome = await client.undoLast();
      setUndoState(outcome.state);
      dispatch({ type: "refresh" });
      if (outcome.renames.length > 0) {
        // 「明显提示」：改名恢复必须让用户知道内容去了哪里。
        showNotice("browser.notice.undoRenamed", outcome.renames, outcome.failures);
      } else if (outcome.skipped > 0) {
        showNotice("browser.notice.undoSkipped", [], outcome.failures);
      } else {
        showNotice("browser.notice.undone", [], []);
      }
    });
  }, [client, dispatch, runMutation, showNotice, undoState]);

  const dismissNotice = useCallback(() => setNotice(null), []);

  const trackScroll = useCallback((offset: number) => {
    // 滚动每帧都触发，存 ref 不进 reducer，避免 10 万项滚动时整窗重渲染。
    scrollTopRef.current = offset;
  }, []);

  const newTab = useCallback(() => {
    cancelRename();
    activeIdRef.current = nextTabId(tabsState);
    dispatchTabs({ type: "tabOpened", scrollTop: scrollTopRef.current });
    scrollTopRef.current = 0;
  }, [cancelRename, tabsState]);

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
      activeIdRef.current = id;
      dispatchTabs({ type: "tabActivated", id, scrollTop: scrollTopRef.current });
      scrollTopRef.current = next.scrollTop;
    },
    [activeId, cancelRename, tabsState.tabs],
  );

  const closeTab = useCallback(
    (id = activeId) => {
      if (!tabsState.tabs.some((tab) => tab.id === id)) {
        return;
      }
      const neighbour = closingTabNeighbour(tabsState, id);
      dispatchTabs({ type: "tabClosed", id, scrollTop: scrollTopRef.current });
      if (id === activeId) {
        cancelRename();
        activeIdRef.current = neighbour?.id ?? nextTabId(tabsState);
        scrollTopRef.current = neighbour?.scrollTop ?? 0;
      }
    },
    [activeId, cancelRename, tabsState],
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

      // 变更快捷键：撤销优先于输入法/浏览器默认，Del 走回收站（票 #11）。
      if (event.ctrlKey && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === "z") {
          event.preventDefault();
          void undoLast();
          return;
        }
        if (key === "n" && event.shiftKey) {
          event.preventDefault();
          void createFolder();
          return;
        }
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
        case "Delete":
          event.preventDefault();
          void deleteSelection();
          break;
        case "F2":
          event.preventDefault();
          beginRename();
          break;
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
      beginRename,
      closeTab,
      cancelOperation,
      copySelection,
      createFolder,
      cutSelection,
      cycleTab,
      deleteSelection,
      dispatch,
      newTab,
      openIndex,
      pasteIntoCurrent,
      progress,
      state.cursor,
      state.total,
      undoLast,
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
    canUndo: undoState?.canUndo ?? false,
    undoDepth: undoState?.depth ?? 0,
    busy,
    notice,
    dismissNotice,
    renaming,
    conflictPrompt,
    resolveConflicts,
    cancelConflicts,
    permanentDeletePrompt,
    confirmPermanentDelete,
    cancelPermanentDelete,
    deleteSelection,
    beginRename,
    commitRename,
    cancelRename,
    createFolder,
    undoLast,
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
