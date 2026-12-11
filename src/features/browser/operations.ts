import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { IpcClient } from "../../ipc/client";
import type {
  ConflictPolicy,
  DeleteRequest,
  DirTarget,
  FileOperationRequest,
  IpcError,
  OperationEntry,
  OperationFailure,
  OperationKind,
  OperationProgress,
  RestoreRename,
  ViewRange,
} from "../../ipc/contract";
import { toIpcError } from "../../ipc/errors";
import type { SelectionIntent } from "./browserState";
import {
  isTerminalTransactionState,
  requestEntryCount,
  sameTarget,
  targetKey,
} from "./browserState";
import { clipboardReducer } from "./clipboardState";
import type { ConflictPrompt, OperationView, PermanentDeletePrompt } from "./controllerTypes";

/** 进度订阅不可用时的对账间隔（票 #34）。 */
const PROGRESS_POLL_INTERVAL_MS = 1_500;

/**
 * 订阅正常时仍保留的低频对账间隔（票 #140）。
 *
 * 终态事件可能丢一条而订阅本身仍是好的：此时 `isInFlight` 指纹永不释放，
 * 用户再按同样载荷会被当成重复提交。10s 远长于正常 emit，又足够在后端
 * 30s 终态保留期内把漏掉的结束信号捞回来。
 */
const PROGRESS_RECONCILE_INTERVAL_MS = 10_000;

/** 面板最多同时保留的进度项；超限只淘汰已结束的项，绝不丢可取消的操作。 */
const MAX_TRACKED_OPERATIONS = 8;

/** 剪贴板动作（clipboardReducer 的输入）；粘贴成功后清空剪贴板用。 */
type ClipboardAction = Parameters<typeof clipboardReducer>[1];

/**
 * 一次提交的载荷指纹（票 #34）。
 *
 * 去重口径是「相同载荷 + 相同目标」：`entries` 与 `range` 二选一，跨未加载
 * 页的选区只有行号，就只能比较行号与视图口径（总数 / 排序 / 过滤词）。
 */
function operationFingerprint(input: {
  kind: OperationKind;
  source: DirTarget;
  destination?: DirTarget | null;
  entries: readonly OperationEntry[];
  range?: ViewRange | null;
}): string {
  const { range } = input;
  const scope = range
    ? `range:${range.start}-${range.end}:${range.expectedTotal}:${range.sort.key}:${range.sort.direction}:${range.filter ?? ""}`
    : `entries:${input.entries.map((entry) => entry.id).join(",")}`;
  return [
    input.kind,
    targetKey(input.source),
    input.destination ? targetKey(input.destination) : "",
    scope,
  ].join("|");
}

/** 复制 / 移动请求的指纹。 */
function transferFingerprint(request: FileOperationRequest): string {
  return operationFingerprint({
    kind: request.kind,
    source: request.source,
    destination: request.destination,
    entries: request.entries,
    range: request.range,
  });
}

/** 删除请求的指纹；与复制/移动共用一套口径。 */
function deleteFingerprint(request: DeleteRequest): string {
  return operationFingerprint({
    kind: "delete",
    source: request.target,
    entries: request.entries,
    range: request.range,
  });
}

/** 进度快照 → 面板展示模型；`canCancel` 只对未终结状态为真。 */
function toOperationView(progress: OperationProgress): OperationView {
  return {
    operationId: progress.operationId,
    kind: progress.kind,
    state: progress.state,
    completed: progress.completed,
    failed: progress.failed,
    total: progress.total,
    currentName: progress.currentName,
    canCancel: !isTerminalTransactionState(progress.state),
    undoDegraded: progress.undoDegraded,
    failures: progress.failures,
  };
}

/** 登记表超限时先淘汰最旧的已结束项；都在跑就宁可超限，也不丢可取消的操作。 */
function pruneOperations(draft: Map<string, OperationProgress>, incomingId: string): void {
  while (draft.size > MAX_TRACKED_OPERATIONS) {
    let removed = false;
    for (const [operationId, progress] of draft) {
      if (operationId !== incomingId && isTerminalTransactionState(progress.state)) {
        draft.delete(operationId);
        removed = true;
        break;
      }
    }
    if (!removed) {
      return;
    }
  }
}

/** 登记表里最新提交的一项（Map 插入顺序即提交顺序）。 */
function lastOperation(
  operations: ReadonlyMap<string, OperationProgress>,
): OperationProgress | undefined {
  let latest: OperationProgress | undefined;
  for (const progress of operations.values()) {
    latest = progress;
  }
  return latest;
}

/** 登记表里最新提交且还没结束的一项；全部终态时返回 undefined。 */
function latestRunningOperation(
  operations: ReadonlyMap<string, OperationProgress>,
): OperationProgress | undefined {
  let latest: OperationProgress | undefined;
  for (const progress of operations.values()) {
    if (!isTerminalTransactionState(progress.state)) {
      latest = progress;
    }
  }
  return latest;
}

/** 操作域的注入依赖：跨域收尾回调与活动栏实时镜像的读取口。 */
export interface OperationPipelineDeps {
  client: IpcClient;
  /** 剪贴板派发：粘贴提交成功后清空剪贴板（一个 Transaction 只能粘贴一次）。 */
  dispatchClipboard: (action: ClipboardAction) => void;
  /** 终态 / 对账后的撤销栈刷新（撤销域维护）。 */
  refreshUndoState: () => void;
  /** 终态 / 对账后的可见栏刷新（分页域 refreshTab 的批量封装）。 */
  refreshVisible: () => void;
  /** 删除落盘后清选区（票 #44）。 */
  clearVisibleSelection: () => void;
  /** 提示条出口（progressLost 等）。 */
  showNotice: (messageKey: string, renames: RestoreRename[], failures: OperationFailure[]) => void;
  /** 提交类错误的统一出口（装配层持有，含 selectionExpired 特判）。 */
  reportError: (error: unknown) => void;
  /** 操作错误横幅的写入口（状态在装配层，订阅失败 / 取消失败也走它）。 */
  setOperationError: (error: IpcError | null) => void;
  /** 活动栏当前目标（删除入口按实时值发起）。 */
  getTarget: () => DirTarget | null;
  /** 活动栏当前选区（删除入口按实时值发起）。 */
  getSelection: () => SelectionIntent | null;
}

/**
 * 文件操作管线（票 #34）：登记表、事件订阅、轮询对账、提交 / 探测 / 冲突、
 * 删除与强确认、载荷指纹去重——操作相关的全部状态收在这一域。
 */
export function useOperationPipeline({
  client,
  dispatchClipboard,
  refreshUndoState,
  refreshVisible,
  clearVisibleSelection,
  showNotice,
  reportError,
  setOperationError,
  getTarget,
  getSelection,
}: OperationPipelineDeps) {
  /**
   * 已登记的 Operation 进度，键为 operationId（票 #34）。
   *
   * 单槽 `progress` 会让后提交的操作覆盖前一个：前一个从面板消失、Esc 也
   * 取消不到它。Map 的插入顺序就是提交顺序，面板据此切换（#54 用户故事 11）。
   */
  const [operations, setOperations] = useState<ReadonlyMap<string, OperationProgress>>(
    () => new Map(),
  );
  /** 登记表的实时镜像：事件回调与轮询都要读最新值，不能依赖闭包里的 state。 */
  const operationsRef = useRef<ReadonlyMap<string, OperationProgress>>(new Map());
  /** 显式选中的操作；null 表示「跟随最新」。 */
  const [selectedOperationId, setSelectedOperationId] = useState<string | null>(null);
  const selectedOperationIdRef = useRef<string | null>(null);
  /** 进度事件订阅失败：之后靠 `getOperationProgress` 定时对账（票 #34）。 */
  const [progressWatchFailed, setProgressWatchFailed] = useState(false);
  /** 提交中的载荷指纹 → operationId；终态或提交失败时释放（票 #34 去重）。 */
  const inFlightOperationsRef = useRef(new Map<string, string>());
  const [conflictPrompt, setConflictPrompt] = useState<ConflictPrompt | null>(null);
  const [permanentDeletePrompt, setPermanentDeletePrompt] = useState<PermanentDeletePrompt | null>(
    null,
  );
  /** 已提交到回收站的 Operation id：进度只带 kind，不带是否永久删除，故在此记一笔。 */
  const trashOperationIds = useRef<Set<string>>(new Set());
  /** 操作 id 计数器：提交 / 删除 / 拖入共用一套前缀规则。 */
  const operationIdRef = useRef(0);

  /**
   * 登记表唯一的写入口：同步更新 ref 与 state。
   *
   * 事件回调、轮询与提交路径都从这里改，避免「ref 与 state 各说各话」。
   */
  const updateOperations = useCallback(
    (mutate: (draft: Map<string, OperationProgress>) => void) => {
      const draft = new Map(operationsRef.current);
      mutate(draft);
      operationsRef.current = draft;
      setOperations(draft);
    },
    [],
  );

  /** 切换面板展示的操作；ref 与 state 一起走，Esc / 取消读得到最新值。 */
  const chooseOperation = useCallback((operationId: string | null) => {
    selectedOperationIdRef.current = operationId;
    setSelectedOperationId(operationId);
  }, []);

  /** 记录一次提交的载荷指纹：相同载荷在 queued / running 期间不重复提交（票 #34）。 */
  const reserveInFlight = useCallback((fingerprint: string, operationId: string) => {
    inFlightOperationsRef.current.set(fingerprint, operationId);
  }, []);

  /** 该载荷是否已有操作在跑。 */
  const isInFlight = useCallback(
    (fingerprint: string) => inFlightOperationsRef.current.has(fingerprint),
    [],
  );

  /** 操作结束（终态 / 提交失败 / 弹窗取消）：释放它占的指纹。 */
  const releaseInFlight = useCallback((operationId: string) => {
    for (const [fingerprint, id] of inFlightOperationsRef.current) {
      if (id === operationId) {
        inFlightOperationsRef.current.delete(fingerprint);
      }
    }
  }, []);

  /** 变更/撤销后的提示：改名恢复与跳过项必须让用户看见（ADR-0003）。 */
  const showMutationNotice = useCallback(
    (progress: OperationProgress) => {
      const wasTrash = trashOperationIds.current.delete(progress.operationId);
      if (progress.undoDegraded) {
        showNotice("browser.notice.undoDegraded", [], progress.failures);
      } else if (progress.failed > 0) {
        showNotice("browser.notice.skipped", [], progress.failures);
      } else if (
        wasTrash &&
        (progress.state === "completed" || progress.state === "partiallyCompleted")
      ) {
        // 回收站删除的成功提示：永久删除走强确认，不进这条分支。
        showNotice("browser.notice.trashed", [], []);
      }
    },
    [showNotice],
  );

  /**
   * 登记一份进度快照（事件与轮询共用，票 #34）。
   *
   * 终态不可被非终态覆盖：轮询与事件可能乱序，晚到的 running 快照不能把
   * 「已完成」改回去。终态只收口一次——刷新列表、刷新撤销栈、提示跳过项。
   */
  const applyProgress = useCallback(
    (next: OperationProgress) => {
      const previous = operationsRef.current.get(next.operationId);
      if (previous && isTerminalTransactionState(previous.state)) {
        return;
      }
      updateOperations((draft) => {
        draft.set(next.operationId, next);
        pruneOperations(draft, next.operationId);
      });
      if (!isTerminalTransactionState(next.state)) {
        return;
      }
      releaseInFlight(next.operationId);
      refreshUndoState();
      // 自己的删除已落盘：旧行号直接清掉，不等指纹比对（票 #44）。
      // 复制/移动保留选区，由新页指纹决定是否清空——复制后源行本来还在。
      if (next.kind === "delete") {
        clearVisibleSelection();
      }
      // 复制/移动同样刷新（票 #34 第 7 项）：监听降级时没有事件兜底，
      // 目的栏会一直显示旧内容，选区还指向已经搬走的行。
      refreshVisible();
      showMutationNotice(next);
    },
    [
      clearVisibleSelection,
      refreshUndoState,
      refreshVisible,
      releaseInFlight,
      showMutationNotice,
      updateOperations,
    ],
  );

  /**
   * 进度事件订阅只装一次（票 #34 第 6 项）。
   *
   * 这个 effect 过去依赖 `refreshVisible`，而它随每次 dispatch 换身份：翻页、
   * 按键都会触发一轮 unsubscribe → subscribe，空窗期里的终态事件永久丢失。
   * 回调现在走稳定的 `applyProgress`，依赖只剩 `client`。
   */
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;

    void client
      .onOperationProgress((next) => {
        if (active) {
          applyProgress(next);
        }
      })
      .then((dispose) => {
        if (active) {
          unlisten = dispose;
          setProgressWatchFailed(false);
        } else {
          dispose();
        }
      })
      .catch((error: unknown) => {
        if (!active) {
          return;
        }
        // 订阅失败不打断浏览：改用 getOperationProgress 定时对账，并给一条
        // 专用文案——归到「磁盘操作失败」会让用户去查盘，方向是错的。
        setProgressWatchFailed(true);
        setOperationError({
          ...toIpcError(error),
          messageKey: "browser.operation.subscribeFailed",
        });
      });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [applyProgress, client, setOperationError]);

  /**
   * 轮询对账一次（票 #34 第 4 项）。
   *
   * 后端已不认识这个 id 说明操作在事件丢失期间结束了；终态快照拿不到，
   * 就不编造「已完成」——把这一项收起来、刷新列表与撤销栈，并如实提示。
   */
  const reconcileOperation = useCallback(
    async (operationId: string) => {
      let snapshot: OperationProgress | null;
      try {
        snapshot = await client.getOperationProgress(operationId);
      } catch {
        // 一次查询失败不打断面板，下一轮再试。
        return;
      }
      if (snapshot) {
        applyProgress(snapshot);
        return;
      }
      if (!operationsRef.current.has(operationId)) {
        return;
      }
      updateOperations((draft) => {
        draft.delete(operationId);
      });
      if (selectedOperationIdRef.current === operationId) {
        chooseOperation(null);
      }
      releaseInFlight(operationId);
      refreshUndoState();
      refreshVisible();
      showNotice("browser.notice.progressLost", [], []);
    },
    [
      applyProgress,
      chooseOperation,
      client,
      refreshUndoState,
      refreshVisible,
      releaseInFlight,
      showNotice,
      updateOperations,
    ],
  );

  /** 还有多少个操作没结束；归零后不必再排轮询。 */
  const pendingOperationCount = useMemo(
    () =>
      [...operations.values()].filter((progress) => !isTerminalTransactionState(progress.state))
        .length,
    [operations],
  );

  /** 对账所有未终结的操作；订阅好/坏都走这里，只是周期不同。 */
  const reconcilePendingOperations = useCallback(() => {
    for (const progress of operationsRef.current.values()) {
      if (!isTerminalTransactionState(progress.state)) {
        void reconcileOperation(progress.operationId);
      }
    }
  }, [reconcileOperation]);

  useEffect(() => {
    if (pendingOperationCount === 0) {
      return;
    }
    // 只有订阅已坏时才立即对账：健康路径下刚提交的操作后端还没快照，
    // 立刻查一次会把它误判成「进度丢失」并抹掉 queued 状态（票 #140）。
    if (progressWatchFailed) {
      reconcilePendingOperations();
    }
    const interval = progressWatchFailed
      ? PROGRESS_POLL_INTERVAL_MS
      : PROGRESS_RECONCILE_INTERVAL_MS;
    const timer = window.setInterval(reconcilePendingOperations, interval);
    return () => window.clearInterval(timer);
  }, [pendingOperationCount, progressWatchFailed, reconcilePendingOperations]);

  /** 真正提交一个 Transaction（探测通过 / 用户决策后用）。 */
  const submitOperation = useCallback(
    async (
      request: FileOperationRequest,
      policy: ConflictPolicy,
      clearClipboardOnSubmit: boolean,
      /** 网络目的地上的覆盖已被强确认（票 #55）；固定盘上无意义。 */
      allowPermanentOverwrite = false,
    ) => {
      setOperationError(null);
      try {
        await client.startOperation({
          ...request,
          conflictPolicy: policy,
          ...(allowPermanentOverwrite ? { allowPermanentOverwrite: true } : {}),
        });
        // 后端受理后才登记进面板：受理之前这个 id 在后端还不存在，轮询会查到
        // null 而被误判成「已结束」，把刚提交的操作从面板上抹掉（票 #34）。
        // 进度事件若先到，登记表里已有更准的快照，这里不覆盖。
        updateOperations((draft) => {
          if (!draft.has(request.operationId)) {
            draft.set(request.operationId, {
              operationId: request.operationId,
              kind: request.kind,
              state: "queued",
              completed: 0,
              // 区间形态的条目数就是行数：后端回执会给权威值。
              total: requestEntryCount(request),
              failed: 0,
              currentName: "",
              failures: [],
              undoDegraded: false,
            });
            pruneOperations(draft, request.operationId);
          }
        });
        // 新提交的操作接管面板（「展示最新」）；用户仍可切回并发的另一个。
        chooseOperation(null);
        // 剪切粘贴成功后清空剪贴板：一个 Transaction 只能粘贴一次。
        // 跨栏搬运（F5/F6/拖拽）不经过剪贴板，不动它。
        if (clearClipboardOnSubmit) {
          dispatchClipboard({ type: "clear" });
        }
      } catch (error: unknown) {
        // 提交失败必须让用户看见：静默吞掉等于「按了 Ctrl+V 什么都没发生」。
        releaseInFlight(request.operationId);
        reportError(error);
      }
    },
    [
      chooseOperation,
      client,
      dispatchClipboard,
      releaseInFlight,
      reportError,
      setOperationError,
      updateOperations,
    ],
  );

  /**
   * 跨目录搬运的统一入口：探测同名冲突 → 有冲突先弹决策 UI，
   * 否则按缺省策略提交。source 与 destination 同目录时无事可做。
   *
   * 相同载荷搬往相同目标、且已有相同的 Operation 在 queued / running 时忽略
   * （票 #34 第 8 项）：并发模型允许多个 Operation 并存，但同一件事不该提交
   * 两遍——重复提交会让第二份 Transaction 抢同一批源条目，报一堆跳过。
   */
  const submitTransfer = useCallback(
    async (
      kind: OperationKind,
      source: DirTarget,
      destination: DirTarget,
      selection: SelectionIntent,
      clearClipboardOnSubmit: boolean,
    ): Promise<void> => {
      if (selection.entries.length === 0 && selection.range === null) {
        return;
      }
      if (sameTarget(source, destination)) {
        return;
      }
      operationIdRef.current += 1;
      const operationId = `op-${Date.now()}-${operationIdRef.current}`;
      const request: FileOperationRequest = {
        operationId,
        kind,
        source,
        destination,
        entries: selection.entries,
        range: selection.range,
      };
      const fingerprint = transferFingerprint(request);
      if (isInFlight(fingerprint)) {
        return;
      }
      // 先占位再探测：探测是异步往返，空窗期里连按两下 Ctrl+V 会各提交一份。
      reserveInFlight(fingerprint, operationId);

      try {
        // 提交前先探测同名冲突：后端解析真实路径，前端只展示决策UI（路径红线）。
        const probe = await client.probeConflicts(request);
        if (probe.conflicts.length > 0) {
          // 决策弹窗期间保留占位：弹窗是模态的，重复提交只会互相打架。
          setConflictPrompt({
            request,
            conflicts: probe.conflicts,
            clearClipboardOnSubmit,
            medium: probe.medium,
          });
          return;
        }
        await submitOperation(request, { default: "skip", overrides: {} }, clearClipboardOnSubmit);
      } catch (error: unknown) {
        releaseInFlight(operationId);
        reportError(error);
      }
    },
    [client, isInFlight, releaseInFlight, reportError, reserveInFlight, submitOperation],
  );

  const resolveConflicts = useCallback(
    async (policy: ConflictPolicy, acknowledgedPermanentOverwrite = false) => {
      const pending = conflictPrompt;
      setConflictPrompt(null);
      if (pending) {
        const permanent = acknowledgedPermanentOverwrite && pending.medium === "network";
        await submitOperation(pending.request, policy, pending.clearClipboardOnSubmit, permanent);
      }
    },
    [conflictPrompt, submitOperation],
  );

  const cancelConflicts = useCallback(() => {
    // 整个粘贴作废：连占位一起释放，否则同一载荷会被永久当成「在跑」。
    if (conflictPrompt) {
      releaseInFlight(conflictPrompt.request.operationId);
    }
    setConflictPrompt(null);
  }, [conflictPrompt, releaseInFlight]);

  /** 取消面板当前展示的操作（Esc / 面板按钮）；已终结的项不发请求。 */
  const cancelOperation = useCallback(() => {
    const selectedId = selectedOperationIdRef.current;
    const tracked = operationsRef.current;
    const target = (selectedId ? tracked.get(selectedId) : undefined) ?? lastOperation(tracked);
    if (!target || isTerminalTransactionState(target.state)) {
      return;
    }
    void client.cancelOperation(target.operationId).then(
      () => undefined,
      (error: unknown) => setOperationError(toIpcError(error)),
    );
  }, [client, setOperationError]);

  /**
   * 关闭已结束的操作项。
   *
   * 未终结的项不能靠关闭隐藏：那会把唯一的取消入口藏掉（票 #34 第 1 项）。
   */
  const dismissOperation = useCallback(
    (operationId: string) => {
      const tracked = operationsRef.current.get(operationId);
      if (!tracked || !isTerminalTransactionState(tracked.state)) {
        return;
      }
      updateOperations((draft) => {
        draft.delete(operationId);
      });
      if (selectedOperationIdRef.current === operationId) {
        chooseOperation(null);
      }
    },
    [chooseOperation, updateOperations],
  );

  const dismissOperationError = useCallback(() => setOperationError(null), [setOperationError]);

  /**
   * 提交一个删除 Transaction（票 #44）：与复制/移动同构的立即回执，
   * 进度与取消走同一个 OperationPanel；失败直接可见，不静默吞掉。
   */
  const submitDelete = useCallback(
    async (request: DeleteRequest) => {
      if (!request.allowPermanent) {
        trashOperationIds.current.add(request.operationId);
      }
      setOperationError(null);
      try {
        await client.deleteEntries(request);
        // 与复制/移动同一套登记口径（原因见 submitOperation）。
        updateOperations((draft) => {
          if (!draft.has(request.operationId)) {
            draft.set(request.operationId, {
              operationId: request.operationId,
              kind: "delete",
              state: "queued",
              completed: 0,
              total: requestEntryCount(request),
              failed: 0,
              currentName: "",
              failures: [],
              undoDegraded: false,
            });
            pruneOperations(draft, request.operationId);
          }
        });
        chooseOperation(null);
      } catch (error: unknown) {
        trashOperationIds.current.delete(request.operationId);
        releaseInFlight(request.operationId);
        reportError(error);
      }
    },
    [chooseOperation, client, releaseInFlight, reportError, setOperationError, updateOperations],
  );

  const deleteSelection = useCallback(async () => {
    const currentTarget = getTarget();
    const selection = getSelection();
    if (!currentTarget || selection === null) {
      return;
    }
    const request: DeleteRequest = {
      operationId: `del-${Date.now()}-${(operationIdRef.current += 1)}`,
      target: currentTarget,
      entries: selection.entries,
      range: selection.range,
      allowPermanent: false,
    };
    // 去重与复制/移动同口径（票 #34 第 8 项）：同一选区在 queued / running
    // 期间再按 Del 直接忽略——按住 Del 的自动重复也由这一层挡住。
    const fingerprint = deleteFingerprint(request);
    if (isInFlight(fingerprint)) {
      return;
    }
    reserveInFlight(fingerprint, request.operationId);
    try {
      const probe = await client.probeDeleteTarget(currentTarget);
      if (probe.permanent) {
        // 不可回收介质：必须先强确认，确认前不碰文件系统。
        setPermanentDeletePrompt({ request, medium: probe.medium });
        return;
      }
      await submitDelete(request);
    } catch (error: unknown) {
      releaseInFlight(request.operationId);
      reportError(error);
    }
  }, [
    client,
    getSelection,
    getTarget,
    isInFlight,
    releaseInFlight,
    reportError,
    reserveInFlight,
    submitDelete,
  ]);

  const confirmPermanentDelete = useCallback(async () => {
    const pending = permanentDeletePrompt;
    setPermanentDeletePrompt(null);
    if (!pending) {
      return;
    }
    await submitDelete({ ...pending.request, allowPermanent: true });
  }, [permanentDeletePrompt, submitDelete]);

  const cancelPermanentDelete = useCallback(() => {
    // 取消强确认：占位跟着作废，同一选区可以重新发起删除。
    if (permanentDeletePrompt) {
      releaseInFlight(permanentDeletePrompt.request.operationId);
    }
    setPermanentDeletePrompt(null);
  }, [permanentDeletePrompt, releaseInFlight]);

  /**
   * 卡片展示的操作：显式选择优先，否则最新提交且仍在运行的那个。
   *
   * 当前展示项被关闭后回退到最新运行项（票 #178）；没有运行项时再退到最新
   * 剩余项，登记表空了就整体卸载，不留空壳。
   */
  const currentOperation = useMemo(() => {
    const picked = selectedOperationId ? operations.get(selectedOperationId) : undefined;
    const progress = picked ?? latestRunningOperation(operations) ?? lastOperation(operations);
    return progress ? toOperationView(progress) : null;
  }, [operations, selectedOperationId]);

  /** 面板的切换列表，按提交顺序（最旧 → 最新）。 */
  const operationViews = useMemo(() => [...operations.values()].map(toOperationView), [operations]);

  return {
    /** 已登记的全部操作（state）。 */
    operations,
    /** 显式选中的操作 id；null 表示「跟随最新」。 */
    selectedOperationId,
    progressWatchFailed,
    dismissOperationError,
    conflictPrompt,
    permanentDeletePrompt,
    /** 操作 id 计数器：拖入提交与删除共用。 */
    operationIdRef,
    currentOperation,
    operationViews,
    chooseOperation,
    reserveInFlight,
    isInFlight,
    releaseInFlight,
    submitOperation,
    submitTransfer,
    resolveConflicts,
    cancelConflicts,
    cancelOperation,
    dismissOperation,
    submitDelete,
    deleteSelection,
    confirmPermanentDelete,
    cancelPermanentDelete,
  };
}
