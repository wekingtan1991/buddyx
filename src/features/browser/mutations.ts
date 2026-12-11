import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { IpcClient } from "../../ipc/client";
import type {
  DirTarget,
  MutationKind,
  MutationOutcome,
  OperationFailure,
  RestoreRename,
  UndoState,
} from "../../ipc/contract";
import type { BrowserAction, BrowserState } from "./browserState";
import { entryAt, singleSelectedIndex } from "./browserState";
import { normalizeFilter } from "./filterState";
import type { RenameTarget } from "./controllerTypes";

/** 变更域的注入依赖：客户点、活动栏实时镜像与跨域收尾回调。 */
export interface MutationsDeps {
  client: IpcClient;
  /** 活动栏浏览状态（reveal 消费 effect 依赖其换代）。 */
  state: BrowserState;
  /** 浏览动作派发（过滤 reset / beginReveal）。 */
  dispatch: (action: BrowserAction) => void;
  /** 活动标签 id：「新建后改名」意图按栏绑定。 */
  activeId: string;
  stateRef: { current: BrowserState };
  targetRef: { current: DirTarget | null };
  /** 变更落盘后的可见栏刷新。 */
  refreshVisible: () => void;
  /** 自己提交的变更落盘后清选区。 */
  clearVisibleSelection: () => void;
  /** 提示条出口（undoRenamed / undoSkipped / skipped）。 */
  showNotice: (messageKey: string, renames: RestoreRename[], failures: OperationFailure[]) => void;
  /** 变更动作的统一错误出口。 */
  reportError: (error: unknown) => void;
}

/**
 * 变更域：撤销栈、串行化变更入口（runMutation）、内联改名与「新建后改名」
 * （票 #233）、新建文件夹、撤销——改动文件系统的动作收在这一域。
 */
export function useMutations({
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
}: MutationsDeps) {
  const { t } = useTranslation();
  /** 撤销栈状态：后端是权威，前端只在动作后刷新。 */
  const [undoState, setUndoState] = useState<UndoState | null>(null);
  /** 变更动作的进行中标记：防止连按 Del/Ctrl+Z 重复提交。 */
  const [busy, setBusy] = useState<MutationKind | "undo" | null>(null);
  const busyRef = useRef(false);
  const [renaming, setRenaming] = useState<RenameTarget | null>(null);
  const renamingRef = useRef<RenameTarget | null>(null);
  /**
   * 票 #233：「新建文件夹后直接改名」的待兑现意图。新建成功后记下目标名，
   * 等 reveal（定位意图）被 pageLoaded 消费、光标落到新行时进入改名态；
   * 换代、导航等场景 reveal 作废，这里随之留在原地等待被下一次消费或覆盖。
   */
  const pendingRenameRef = useRef<{ tabId: string; name: string } | null>(null);
  /** 上一渲染的 revealName：只在「有 → 无」的边界认定 reveal 被消费（票 #233）。 */
  const prevRevealRef = useRef<string | null>(null);

  /** 撤销栈状态以后端为准；每次变更/撤销后重新查询。 */
  const refreshUndoState = useCallback(() => {
    void client.getUndoState().then(setUndoState, () => setUndoState(null));
  }, [client]);

  useEffect(() => {
    refreshUndoState();
  }, [refreshUndoState]);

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
        reportError(error);
      } finally {
        busyRef.current = false;
        setBusy(null);
      }
    },
    [reportError],
  );

  /** 变更成功后统一收尾：可见栏列表重拉、撤销栈刷新、跳过项提示。 */
  const afterMutation = useCallback(
    (outcome: MutationOutcome) => {
      // 自己提交的变更落盘后，旧行号指向的条目可能已不存在：直接清选区，
      // 不等新页指纹来判（外部临时文件的「先建后删」才走指纹比对）。
      clearVisibleSelection();
      refreshVisible();
      refreshUndoState();
      if (outcome.skipped > 0) {
        showNotice("browser.notice.skipped", [], outcome.failures);
      }
    },
    [clearVisibleSelection, refreshUndoState, refreshVisible, showNotice],
  );

  const beginRename = useCallback(() => {
    const currentState = stateRef.current;
    const index = singleSelectedIndex(currentState);
    if (index === null) {
      return;
    }
    const entry = entryAt(currentState.pages, index);
    if (!entry) {
      return;
    }
    const next = { id: entry.id, name: entry.name };
    renamingRef.current = next;
    setRenaming(next);
  }, [stateRef]);

  const cancelRename = useCallback(() => {
    renamingRef.current = null;
    setRenaming(null);
  }, []);

  // 票 #233：reveal 意图被 pageLoaded 消费的瞬间（revealName 有 → 无，光标
  // 已落到命中行），若挂着「新建后改名」的待兑现意图且仍指向本栏，就地进入
  // 改名态。消费判定放在 effect 而不是镜像进 requestPage：reducer 里 reveal
  // 的全部细节（换代作废、跨页等待、指纹丢弃）不用抄第二遍。
  useEffect(() => {
    const consumed = prevRevealRef.current !== null && state.revealName === null;
    prevRevealRef.current = state.revealName;
    if (!consumed) {
      return;
    }
    const pending = pendingRenameRef.current;
    pendingRenameRef.current = null;
    const entry = state.cursor === null ? undefined : entryAt(state.pages, state.cursor);
    if (pending?.tabId === activeId && entry?.name === pending.name) {
      beginRename();
    }
  }, [activeId, beginRename, state]);

  /**
   * 提交过滤词（去抖到期 / Enter）。
   *
   * 过滤一旦生效，正在改名的行可能被筛掉：先结束改名，避免提交到空行。
   */
  const commitFilter = useCallback(() => {
    const current = stateRef.current.filter;
    if (normalizeFilter(current.draft) !== current.applied) {
      cancelRename();
    }
    dispatch({ type: "filter", action: { type: "commit" } });
  }, [cancelRename, dispatch, stateRef]);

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
    [afterMutation, cancelRename, client, runMutation, targetRef],
  );

  const createFolder = useCallback(async () => {
    const currentTarget = targetRef.current;
    if (!currentTarget) {
      return;
    }
    const suggested = t("browser.actions.newFolderName");
    await runMutation("createFolder", async () => {
      // 过滤生效时新文件夹可能被筛掉，改名目标就看不见了（票 #233）：建前
      // 先清过滤。用 reset 不动焦点——「清掉并还给列表焦点」是 Esc（clear）
      // 的语义。放在 runMutation 里：busy 挡下的连按不该顺带清掉过滤词。
      dispatch({ type: "filter", action: { type: "reset" } });
      const outcome = await client.createFolder({ target: currentTarget, name: suggested });
      afterMutation(outcome);
      if (outcome.createdName) {
        pendingRenameRef.current = { tabId: activeId, name: outcome.createdName };
        // reveal 意图在刷新换代之后登记才有效：refresh 分支不动 revealName，
        // 新一代的页到达时正好消费它（beginReveal 只写意图，不触发换代）。
        dispatch({ type: "beginReveal", name: outcome.createdName });
      }
    });
  }, [activeId, afterMutation, client, dispatch, runMutation, t, targetRef]);

  const undoLast = useCallback(async () => {
    if (!undoState?.canUndo) {
      return;
    }
    await runMutation("undo", async () => {
      const outcome = await client.undoLast();
      setUndoState(outcome.state);
      refreshVisible();
      if (outcome.renames.length > 0) {
        // 「明显提示」：改名恢复必须让用户知道内容去了哪里。
        showNotice("browser.notice.undoRenamed", outcome.renames, outcome.failures);
      } else if (outcome.skipped > 0) {
        showNotice("browser.notice.undoSkipped", [], outcome.failures);
      } else {
        showNotice("browser.notice.undone", [], []);
      }
    });
  }, [client, refreshVisible, runMutation, showNotice, undoState]);

  return {
    /** 撤销栈后端状态（canUndo / depth）。 */
    undoState,
    /** 撤销栈刷新：操作终态收口也走这里（操作域注入）。 */
    refreshUndoState,
    busy,
    renaming,
    renamingRef,
    beginRename,
    cancelRename,
    commitRename,
    commitFilter,
    createFolder,
    undoLast,
  };
}
