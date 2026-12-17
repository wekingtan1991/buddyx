import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";

import { ipcClient, type IpcClient } from "../../ipc/client";
import type {
  DirTarget,
  IpcError,
  OperationEntry,
  OperationKind,
  RootDescriptor,
  SortSpec,
} from "../../ipc/contract";
import { toIpcError } from "../../ipc/errors";
import {
  type BrowserAction,
  type BrowserState,
  canGoBack,
  canGoForward,
  canGoUp,
  currentTarget,
  DEFAULT_SORT,
  selectedCount,
  selectionIntent,
  sameTarget,
  targetKey,
} from "./browserState";
import { clipboardMatchesTarget, clipboardReducer, initialClipboardState } from "./clipboardState";
import { useDragIn } from "./dragInHook";
import { createKeyboardController } from "./keyboard";
import { useMutations } from "./mutations";
import { useNavigation } from "./navigation";
import { useNotices } from "./notices";
import { useOperationPipeline } from "./operations";
import { usePaging } from "./paging";
import { usePanes } from "./panes";
import { exceedsShelfLimit, freshShelfItems, initialShelfState, shelfReducer } from "./shelfState";
import { useWatch } from "./watch";
import { activeTab, createTabsState, isSplit, paneTabIds, tabsReducer } from "./tabState";
import type { BrowserController } from "./controllerTypes";

/**
 * 把会话内登记过的根并入当前标签的根清单（票 #55）。
 *
 * 没有新根时原样返回同一个对象：`state` 被大量 effect 依赖，凭空换引用
 * 会让分页与订阅白白重跑一轮。
 */
function withDiscoveredRoots(
  state: BrowserState,
  discovered: readonly RootDescriptor[],
): BrowserState {
  if (discovered.length === 0) {
    return state;
  }
  const missing = discovered.filter((root) => !state.roots.some((known) => known.id === root.id));
  return missing.length === 0 ? state : { ...state, roots: [...state.roots, ...missing] };
}

/**
 * 主窗口浏览控制器（票 #236 拆分后的装配层）：每个标签各持一份浏览状态，
 * 导航历史、分页窗口、选区与滚动位置随标签切换整体换入换出。
 *
 * 各领域拆在相邻模块：keyboard / operations / paging / watch / navigation /
 * mutations / panes / dragInHook / notices；本文件只做依赖排序与组装——领域
 * 间的依赖环（paging ↔ watch、operations ← reportError）在这里用共享 ref 与
 * 装配序解掉。分屏（票 #13）里多栏同时可见：分页请求按标签身份各自发起、
 * 结果按标签身份写回；活动标签始终是活动栏的标签，顶栏组件因此天然作用于
 * 活动栏。分页只按可见栏的可见范围请求，前端不持全量（ADR-0005）。
 */
export function useDirectoryBrowserController(
  client: IpcClient = ipcClient,
  defaultSort: SortSpec = DEFAULT_SORT,
  showHidden = false,
  viewMode: "list" | "grid" | "columns" = "list",
): BrowserController {
  const [tabsState, dispatchTabs] = useReducer(tabsReducer, undefined, () =>
    createTabsState(defaultSort, showHidden),
  );
  /** 偏好是异步读回来的：第一次变化才需要把默认排序灌进所有标签。 */
  const appliedSortRef = useRef(defaultSort);
  useEffect(() => {
    const applied = appliedSortRef.current;
    if (applied.key === defaultSort.key && applied.direction === defaultSort.direction) {
      return;
    }
    appliedSortRef.current = defaultSort;
    dispatchTabs({ type: "applyDefaultSort", sort: defaultSort });
  }, [defaultSort, dispatchTabs]);
  /**
   * 「显示隐藏文件」同样来自异步读回的偏好（票 #232）：口径变化落到全部
   * 标签，等同 setSort 的换代重拉，而不是同目录刷新。
   */
  const appliedShowHiddenRef = useRef(showHidden);
  useEffect(() => {
    if (appliedShowHiddenRef.current === showHidden) {
      return;
    }
    appliedShowHiddenRef.current = showHidden;
    dispatchTabs({ type: "applyShowHidden", showHidden });
  }, [showHidden, dispatchTabs]);
  const [bootNonce, setBootNonce] = useState(0);
  const [clipboard, setClipboard] = useState(initialClipboardState);
  /**
   * OS 剪贴板是否挂着文件载荷（票 #336）：驱动右键「粘贴」的可用性。
   * 只有 focus 时机能可靠刷新（复制多半发生在别的程序里）；粘贴以它为
   * 线索决定先试 OS 剪贴板还是直接走应用内载荷，回执才是权威。
   */
  const [osClipboardHasFiles, setOsClipboardHasFiles] = useState(false);
  /** 暂存架（票 #119）：窗口级共享、会话内有效；投递复用既有 copy/move。 */
  const [shelf, setShelf] = useState(initialShelfState);
  /**
   * 提交文件操作失败时的错误；由 ErrorBanner 展示，用户可见。
   * 横幅是跨域出口（navigation / mutations / operations 都会写），状态留装配层。
   */
  const [operationError, setOperationError] = useState<IpcError | null>(null);
  /**
   * 会话内登记过的 UNC 根（票 #55）。
   *
   * 启动根清单只来自盘符位图；UNC 根是用户敲地址栏时才存在的。后端随导航
   * 结果带回根描述符，这里按应用级收集：分屏里另一栏也能立刻在侧栏看到它。
   * 跨重启的「最近 UNC 根」需要持久化，属票 #73；这里只活到进程退出。
   */
  const [discoveredRoots, setDiscoveredRoots] = useState<RootDescriptor[]>([]);
  const activeId = tabsState.activeId;
  const active = activeTab(tabsState);
  const activeState = active.browser;
  const state = useMemo(
    () => withDiscoveredRoots(activeState, discoveredRoots),
    [activeState, discoveredRoots],
  );
  const target = currentTarget(state);
  // 剪贴板与选区用 ref 同步最新值：连续按键在同一渲染批次里发生时，
  // 事件闭包拿到的 state 可能还是上一帧，粘贴必须读到刚写入的剪贴板。
  const clipboardRef = useRef(clipboard);
  const osClipboardHasFilesRef = useRef(osClipboardHasFiles);
  const shelfRef = useRef(shelf);
  const stateRef = useRef(state);
  const targetRef = useRef(target);
  /** 全部标签的实时快照：分页请求按标签身份取目标，不依赖活动栏闭包。 */
  const tabsStateRef = useRef(tabsState);
  // FileList 的 effect 先于本 hook 的 effect 执行：换目录/同目录刷新的那一帧
  // 必须让子组件的 ensurePages 读到新目标与第二代，否则会拿旧目录的页冒充新页。
  // eslint-disable-next-line react-hooks/refs -- 最新值镜像，非渲染输入；仅此一处写入。
  tabsStateRef.current = tabsState;
  /**
   * 目录监听降级集合的实时镜像（票 #14）：对象在这里创建、watch 域负责同步、
   * paging 域在分页回调里读取——两个域互不依赖，靠这个共享 ref 解环。
   */
  const watchDegradedRef = useRef<ReadonlySet<string>>(new Set());

  const dispatchClipboard = useCallback((action: Parameters<typeof clipboardReducer>[1]) => {
    const next = clipboardReducer(clipboardRef.current, action);
    clipboardRef.current = next;
    setClipboard(next);
  }, []);

  const dispatchShelf = useCallback((action: Parameters<typeof shelfReducer>[1]) => {
    const next = shelfReducer(shelfRef.current, action);
    shelfRef.current = next;
    setShelf(next);
  }, []);

  /** 登记后端回来的根描述符；同一个根只留一份。 */
  const rememberRoot = useCallback((root: RootDescriptor) => {
    setDiscoveredRoots((previous) =>
      previous.some((known) => known.id === root.id) ? previous : [...previous, root],
    );
  }, []);

  useEffect(() => {
    stateRef.current = state;
    targetRef.current = target;
  }, [state, target]);

  // OS 剪贴板快查（票 #336）：挂载时查一次，之后靠窗口 focus 刷新——
  // 用户去别的程序复制再点回来必然触发 focus。快查失败静默降级：
  // 可用性只是线索，真正粘贴失败还有错误横幅兜底。
  useEffect(() => {
    let alive = true;
    const syncOsClipboard = () => {
      client
        .clipboardHasFiles()
        .then((hasFiles) => {
          if (alive) {
            osClipboardHasFilesRef.current = hasFiles;
            setOsClipboardHasFiles(hasFiles);
          }
        })
        .catch(() => {
          // 快查失败不打扰用户：菜单按旧值渲染，粘贴本身另有兜底。
        });
    };
    syncOsClipboard();
    window.addEventListener("focus", syncOsClipboard);
    return () => {
      alive = false;
      window.removeEventListener("focus", syncOsClipboard);
    };
  }, [client]);

  const dispatch = useCallback((action: BrowserAction) => {
    dispatchTabs({ type: "browser", action });
  }, []);

  /** 把浏览器动作精确派发到某个标签（分屏下多栏同时拉分页时用）。 */
  const dispatchAt = useCallback((tabId: string, action: BrowserAction) => {
    dispatchTabs({ type: "browserAt", tabId, action });
  }, []);

  const { notice, showNotice, dismissNotice } = useNotices();

  /**
   * 提交类错误的统一出口（票 #33）。
   *
   * 选区过期（`selectionExpired`）不是普通失败：行号已经对不上用户看到的条目，
   * 必须刷新列表（`refreshExpired` 会连带清空选区）并让用户重选，而不是把
   * 一条看不懂的错误丢进横幅。
   */
  const reportError = useCallback(
    (error: unknown) => {
      const ipcError = toIpcError(error);
      if (ipcError.messageKey === "ipc.error.selectionExpired") {
        setOperationError(null);
        // 后端已明确判行号过期：这里必须整表重拉（连带清选区与回顶），
        // 不能走「同目录刷新」的指纹比对——那会给过期行号第二次机会。
        for (const tabId of paneTabIds(tabsStateRef.current)) {
          dispatchAt(tabId, { type: "refreshExpired" });
        }
        showNotice("browser.notice.selectionExpired", [], []);
        return;
      }
      setOperationError(ipcError);
    },
    [dispatchAt, showNotice],
  );

  // 分页域先行：refreshTab 是 refreshVisible / watch / panes 的公共依赖。
  const {
    retryNonce,
    bumpRetry,
    refreshTab,
    requestPage,
    ensurePagesFor,
    ensureColumnPagesFor,
    retryColumnFor,
    retryTab,
    retryPagesFor,
  } = usePaging({
    client,
    dispatchAt,
    tabsStateRef,
    watchDegradedRef,
  });

  /**
   * 刷新所有可见栏：文件操作可能同时影响源栏与目的栏的列表。
   *
   * 读 `tabsStateRef` 而不是闭包里的 `tabsState`：进度事件订阅的 effect 依赖
   * 这个回调，身份稳定后订阅才不会被每一次 dispatch 拆掉重装（票 #34 第 6 项）。
   */
  const refreshVisible = useCallback(() => {
    for (const tabId of paneTabIds(tabsStateRef.current)) {
      refreshTab(tabId);
    }
  }, [refreshTab, tabsStateRef]);

  /** 清掉所有可见栏的选区：自己的变更落盘后，旧行号不再指向原条目。 */
  const clearVisibleSelection = useCallback(() => {
    for (const tabId of paneTabIds(tabsStateRef.current)) {
      dispatchAt(tabId, { type: "clearSelection" });
    }
  }, [dispatchAt, tabsStateRef]);

  const mutations = useMutations({
    client,
    state,
    dispatch,
    activeId,
    stateRef,
    targetRef,
    refreshVisible,
    clearVisibleSelection,
    showNotice,
    reportError,
  });

  /** 活动栏实时镜像的稳定读取口：身份恒定，操作域回调不随渲染重建。 */
  const getTarget = useCallback(() => targetRef.current, [targetRef]);
  const getSelection = useCallback(() => selectionIntent(stateRef.current), [stateRef]);

  const {
    conflictPrompt,
    permanentDeletePrompt,
    operationIdRef,
    currentOperation,
    operationViews,
    chooseOperation,
    cancelOperation,
    dismissOperation,
    submitTransfer,
    resolveConflicts,
    cancelConflicts,
    deleteSelection,
    confirmPermanentDelete,
    cancelPermanentDelete,
  } = useOperationPipeline({
    client,
    dispatchClipboard,
    refreshUndoState: mutations.refreshUndoState,
    refreshVisible,
    clearVisibleSelection,
    showNotice,
    reportError,
    setOperationError,
    getTarget,
    getSelection,
  });

  const navigation = useNavigation({
    client,
    dispatch,
    dispatchAt,
    dispatchTabs,
    rememberRoot,
    tabsState,
    tabsStateRef,
    stateRef,
    targetRef,
    bootNonce,
    viewMode,
    showNotice,
    reportError,
    dispatchClipboard,
  });

  const { watchDegraded, bumpWatch, refreshCurrent } = useWatch({
    client,
    tabsState,
    tabsStateRef,
    refreshTab,
    refreshVisible,
    renamingRef: mutations.renamingRef,
    watchDegradedRef,
  });

  const { dragOverTabId } = useDragIn({ client, tabsStateRef, reportError, operationIdRef });

  const pasteIntoCurrent = useCallback(async () => {
    const currentTargetValue = targetRef.current;
    if (!currentTargetValue) {
      return;
    }
    // 票 #336：OS 剪贴板优先——Explorer（或本应用 Ctrl+C 的 OS 写入）挂着的
    // CF_HDROP 都能粘进当前目录，后端落同一条 copy/move 管线。OS 没挂文件
    // （回执 total=0，含同目录静默回绝）时回退应用内载荷，两路互不拦截。
    if (osClipboardHasFilesRef.current) {
      operationIdRef.current += 1;
      const operationId = `paste-${Date.now()}-${operationIdRef.current}`;
      try {
        const outcome = await client.pasteEntriesFromClipboard({
          operationId,
          destination: currentTargetValue,
        });
        if (outcome.total > 0) {
          // OS 载荷已消费：应用内若还挂着旧内容一并清掉，保持「粘贴即消费」。
          dispatchClipboard({ type: "clear" });
          return;
        }
      } catch (error: unknown) {
        reportError(error);
        return;
      }
    }
    const payload = clipboardRef.current.payload;
    if (!payload) {
      return;
    }
    if (clipboardMatchesTarget(payload, currentTargetValue)) {
      return; // 同目录粘贴无意义。
    }
    await submitTransfer(
      payload.kind,
      payload.source,
      currentTargetValue,
      { entries: payload.entries, range: payload.range ?? null },
      true,
    );
  }, [client, dispatchClipboard, operationIdRef, reportError, submitTransfer, targetRef]);

  /**
   * 把活动栏当前选区加入暂存架（票 #119）。
   *
   * 只收显式条目：跨未加载页的选区只有行号、拿不到条目 id，shelf 引用无法
   * 成立，故整单拒绝并提示。去重按条目 id（id 是「根+片段+名称+种类」的稳定
   * 哈希，同一文件不会重复收）；超出上限（50）整单拒绝。
   */
  const addSelectionToShelf = useCallback(() => {
    const source = targetRef.current;
    const selection = selectionIntent(stateRef.current);
    if (!source || selection === null) {
      return;
    }
    if (selection.range) {
      showNotice("browser.shelf.rangeUnsupported", [], []);
      return;
    }
    const fresh = freshShelfItems(shelfRef.current.entries, source, selection.entries);
    if (fresh.length === 0) {
      return;
    }
    if (exceedsShelfLimit(shelfRef.current.entries.length, fresh.length)) {
      showNotice("browser.shelf.limitReached", [], []);
      return;
    }
    dispatchShelf({ type: "add", items: fresh });
  }, [dispatchShelf, showNotice]);

  const removeFromShelf = useCallback(
    (index: number) => {
      dispatchShelf({ type: "remove", index });
    },
    [dispatchShelf],
  );

  const clearShelf = useCallback(() => {
    dispatchShelf({ type: "clear" });
  }, [dispatchShelf]);

  /**
   * 把暂存架全部收集项投递到当前目录（票 #119）。
   *
   * 按 source 分组，逐组复用 `submitTransfer`（copy/move 既有管线），不新增
   * 文件操作语义；`source == destination` 的组跳过（原地投递无意义）。投递
   * 不清空 shelf——投递是「复制/移动这些收集项」，清空是显式动作，两者分离。
   */
  const deliverShelfToCurrent = useCallback(
    async (kind: OperationKind) => {
      const destination = targetRef.current;
      if (!destination) {
        return;
      }
      const groups = new Map<string, { source: DirTarget; entries: OperationEntry[] }>();
      for (const item of shelfRef.current.entries) {
        const key = targetKey(item.source);
        const group = groups.get(key) ?? { source: item.source, entries: [] };
        group.entries.push(item.entry);
        groups.set(key, group);
      }
      for (const group of groups.values()) {
        if (sameTarget(group.source, destination)) {
          continue;
        }
        await submitTransfer(
          kind,
          group.source,
          destination,
          {
            entries: group.entries,
            range: null,
          },
          false,
        );
      }
    },
    [submitTransfer],
  );

  const panesResult = usePanes({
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
    openEntryAt: navigation.openEntryAt,
    viewMode,
    openIndexAt: navigation.openIndexAt,
    renaming: mutations.renaming,
    cancelRename: mutations.cancelRename,
    commitRename: mutations.commitRename,
    dragOverTabId,
    submitTransfer,
    reportError,
    stateRef,
    targetRef,
  });

  const reload = useCallback(() => {
    setBootNonce((value) => value + 1);
  }, []);

  /** 顶层错误横幅的重试入口：活动栏失败页 + 降级监听一起重试（票 #34 第 2 项）。 */
  const retry = useCallback(() => {
    // 顶层错误横幅绑活动栏的 `browser.state.error`，重试范围就是活动栏。
    if (viewMode === "columns") {
      const current = targetRef.current;
      if (current) {
        retryColumnFor(activeId, targetKey(current));
      }
    } else {
      retryTab(activeId);
    }
    bumpRetry((value) => value + 1);
    // 降级过的目录借这次重试重新订阅一次（仍是声明式，不做后台轮询）。
    bumpWatch((value) => value + 1);
  }, [activeId, bumpRetry, bumpWatch, retryColumnFor, retryTab, targetRef, viewMode]);

  const { onKeyDown, onContextMenuKeyDown } = useMemo(
    () =>
      // 工厂只在事件期调用这些回调（读 ref 的时机与拆分前 onKeyDown 闭包一致），
      // useMemo 本体不在渲染期触达任何 ref；规则按数据流保守报错，此处豁免。
      // eslint-disable-next-line react-hooks/refs
      createKeyboardController({
        newTab: panesResult.newTab,
        cycleTab: panesResult.cycleTab,
        addPane: panesResult.addPane,
        toggleSplit: panesResult.toggleSplit,
        closeTab: panesResult.closeTab,
        refreshCurrent,
        focusFilter: navigation.focusFilter,
        copySelection: navigation.copySelection,
        copySelectionPaths: navigation.copySelectionPaths,
        cutSelection: navigation.cutSelection,
        pasteIntoCurrent,
        deleteSelection,
        undoLast: mutations.undoLast,
        createFolder: mutations.createFolder,
        beginRename: mutations.beginRename,
        copySelectionToOtherPane: panesResult.copySelectionToOtherPane,
        moveSelectionToOtherPane: panesResult.moveSelectionToOtherPane,
        cancelOperation,
        dismissOperation,
        currentOperation,
        openIndex: navigation.openIndex,
        dispatch,
        cursor: state.cursor,
        total: state.total,
        filterApplied: state.filter.applied,
        filterDraft: state.filter.draft,
      }),
    [
      // 与拆分前 onKeyDown useCallback 的依赖清单逐位一致（搬家不重写）。
      panesResult.addPane,
      mutations.beginRename,
      panesResult.closeTab,
      cancelOperation,
      navigation.copySelection,
      navigation.copySelectionPaths,
      panesResult.copySelectionToOtherPane,
      mutations.createFolder,
      currentOperation,
      navigation.cutSelection,
      panesResult.cycleTab,
      deleteSelection,
      dismissOperation,
      dispatch,
      navigation.focusFilter,
      panesResult.moveSelectionToOtherPane,
      panesResult.newTab,
      navigation.openIndex,
      pasteIntoCurrent,
      refreshCurrent,
      state.cursor,
      state.filter.applied,
      state.filter.draft,
      state.total,
      panesResult.toggleSplit,
      mutations.undoLast,
    ],
  );

  // 首屏：虚拟列表还没测量出可见范围时，先把活动栏第一页拉回来。
  // 其余可见栏由各自的 FileList 在挂载时经 ensurePages 触发。
  useEffect(() => {
    // 列视图的首屏页由该列 FileList 的 ensurePages 发起（含清页列锚点唤醒），
    // 这里再发一次会变成两条请求，违反「每次展开只发一条 DirListingRequest」。
    if (viewMode !== "columns" && state.boot === "ready" && target && state.phase === "loading") {
      requestPage(activeId, 0);
    }
  }, [activeId, requestPage, state.boot, state.phase, target, viewMode]);

  const dismissOperationError = useCallback(() => setOperationError(null), []);

  /** 离开列视图：释放非活动列页缓存；活动列仍是当前目录，listing 不动。 */
  const cancelRename = mutations.cancelRename;
  const clearColumns = useCallback(() => {
    cancelRename();
    dispatch({ type: "columnsClear" });
  }, [cancelRename, dispatch]);

  // 票 #339 子票 b：出口对象每次渲染新建，会让 App 里把整个 controller 当作
  // effect/callback 依赖的地方（keydown 监听等）逐次重挂。这里按字段 memo 化——
  // 上游 domain hook（navigation / mutations / panes / operations）返回的都是每次
  // 新建的普通对象，故依赖必须逐字段摊平，不能整体依赖 domain 对象，否则 memo
  // 恒失效。viewMode / 本地 UI 状态变化时本出口保持引用，state 真变时才换。
  const controller = useMemo(
    () => ({
      state,
      target,
      addressText: state.addressText,
      addressFocusRequest: state.addressFocusRequest,
      selected: selectedCount(state),
      canGoBack: canGoBack(state),
      canGoForward: canGoForward(state),
      canGoUp: canGoUp(state),
      sortBy: navigation.sortBy,
      applyDefaultSort: navigation.applyDefaultSort,
      tabs: panesResult.tabs,
      activeTabId: activeId,
      // 票 #336：应用内载荷或 OS 剪贴板任一有内容即可粘贴。
      hasClipboard: clipboard.payload !== null || osClipboardHasFiles,
      clipboardKind: clipboard.payload?.kind ?? null,
      operation: currentOperation,
      operations: operationViews,
      selectOperation: chooseOperation,
      dismissOperation,
      operationError,
      dismissOperationError,
      canUndo: mutations.undoState?.canUndo ?? false,
      undoDepth: mutations.undoState?.depth ?? 0,
      busy: mutations.busy,
      notice,
      dismissNotice,
      renaming: mutations.renaming,
      conflictPrompt,
      resolveConflicts,
      cancelConflicts,
      permanentDeletePrompt,
      confirmPermanentDelete,
      cancelPermanentDelete,
      externalConfirmPrompt: navigation.externalConfirmPrompt,
      confirmExternalOpen: navigation.confirmExternalOpen,
      cancelExternalOpen: navigation.cancelExternalOpen,
      deleteSelection,
      beginRename: mutations.beginRename,
      commitRename: mutations.commitRename,
      cancelRename: mutations.cancelRename,
      createFolder: mutations.createFolder,
      undoLast: mutations.undoLast,
      copySelection: navigation.copySelection,
      copySelectionPaths: navigation.copySelectionPaths,
      showEntryProperties: navigation.showEntryProperties,
      revealEntry: navigation.revealEntry,
      cutSelection: navigation.cutSelection,
      pasteIntoCurrent,
      cancelOperation,
      refresh: refreshCurrent,
      isSplit: isSplit(tabsState),
      panes: panesResult.panes,
      toggleSplit: panesResult.toggleSplit,
      addPane: panesResult.addPane,
      copySelectionToOtherPane: panesResult.copySelectionToOtherPane,
      moveSelectionToOtherPane: panesResult.moveSelectionToOtherPane,
      dropIntoPane: panesResult.dropIntoPane,
      startExternalDrag: panesResult.startExternalDrag,
      newTab: panesResult.newTab,
      closeTab: panesResult.closeTab,
      activateTab: panesResult.activateTab,
      onKeyDown,
      onContextMenuKeyDown,
      navigateTo: navigation.navigateTo,
      openRoot: navigation.openRoot,
      navigateFromAddress: navigation.navigateFromAddress,
      focusAddress: navigation.focusAddress,
      goBack: navigation.goBack,
      goForward: navigation.goForward,
      goUp: navigation.goUp,
      retry,
      reload,
      refreshRoots: navigation.refreshRoots,
      filter: state.filter,
      clearColumns,
      setFilterDraft: navigation.setFilterDraft,
      commitFilter: mutations.commitFilter,
      focusFilter: navigation.focusFilter,
      clearFilter: navigation.clearFilter,
      focusList: navigation.focusList,
      watchDegraded: target !== null && watchDegraded.has(targetKey(target)),
      shelf,
      addSelectionToShelf,
      removeFromShelf,
      clearShelf,
      deliverShelfToCurrent,
    }),
    [
      // selectedCount/canGoX/filter 都是 state 的纯派生，state 在依赖里即可覆盖。
      state,
      target,
      navigation.sortBy,
      navigation.applyDefaultSort,
      panesResult.tabs,
      activeId,
      clipboard.payload,
      osClipboardHasFiles,
      currentOperation,
      operationViews,
      chooseOperation,
      dismissOperation,
      operationError,
      dismissOperationError,
      mutations.undoState,
      mutations.busy,
      notice,
      dismissNotice,
      mutations.renaming,
      conflictPrompt,
      resolveConflicts,
      cancelConflicts,
      permanentDeletePrompt,
      confirmPermanentDelete,
      cancelPermanentDelete,
      navigation.externalConfirmPrompt,
      navigation.confirmExternalOpen,
      navigation.cancelExternalOpen,
      deleteSelection,
      mutations.beginRename,
      mutations.commitRename,
      mutations.cancelRename,
      mutations.createFolder,
      mutations.undoLast,
      navigation.copySelection,
      navigation.copySelectionPaths,
      navigation.showEntryProperties,
      navigation.revealEntry,
      navigation.cutSelection,
      pasteIntoCurrent,
      cancelOperation,
      refreshCurrent,
      tabsState,
      panesResult.panes,
      panesResult.toggleSplit,
      panesResult.addPane,
      panesResult.copySelectionToOtherPane,
      panesResult.moveSelectionToOtherPane,
      panesResult.dropIntoPane,
      panesResult.startExternalDrag,
      panesResult.newTab,
      panesResult.closeTab,
      panesResult.activateTab,
      onKeyDown,
      onContextMenuKeyDown,
      navigation.navigateTo,
      navigation.openRoot,
      navigation.navigateFromAddress,
      navigation.focusAddress,
      navigation.goBack,
      navigation.goForward,
      navigation.goUp,
      retry,
      reload,
      navigation.refreshRoots,
      clearColumns,
      navigation.setFilterDraft,
      mutations.commitFilter,
      navigation.focusFilter,
      navigation.clearFilter,
      navigation.focusList,
      watchDegraded,
      shelf,
      addSelectionToShelf,
      removeFromShelf,
      clearShelf,
      deliverShelfToCurrent,
    ],
  );
  return controller;
}
