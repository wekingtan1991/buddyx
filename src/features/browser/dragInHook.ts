import { useCallback, useEffect, useRef, useState } from "react";

import type { IpcClient } from "../../ipc/client";
import type { DragInSummary, DirTarget } from "../../ipc/contract";
import { collectPaneRects, hitTestPanes, resolveDropEffect, toLogicalPoint } from "./dragIn";
import { currentTarget } from "./browserState";
import type { TabsState } from "./tabState";

/** 拖入装配域的注入依赖：客户点、标签实时镜像与错误出口。 */
export interface DragInHookDeps {
  client: IpcClient;
  tabsStateRef: { current: TabsState };
  /** drop_paths 提交失败走统一错误出口。 */
  reportError: (error: unknown) => void;
  /** 操作 id 计数器（操作域持有，拖入共用前缀规则）。 */
  operationIdRef: { current: number };
}

/**
 * 外部拖入（票 225）的 React 装配：Ctrl 按下态跟踪、悬停高亮状态与摘要消费。
 * 坐标换算与命中测试的纯逻辑在 `dragIn.ts`，本文件只做订阅与提交。
 *
 * 效果判定（票 #207）在 drop 时刻做：`Ctrl` 按下即移动，否则复制；拖入
 * 期间失焦再落回落为复制，宁可多复制一份也不误移走文件。命中测试用
 * `[data-pane-tab-id]` 的实时矩形——未命中任何栏（侧栏 / 标题栏 / 空白）
 * 等于放弃拖入，不调 `drop_paths`。落盘请求走既有管线：进度卡片 / 取消 /
 * 撤销入口全部复用，句柄过期 / 子树拒绝等结构化错误走统一错误出口。
 */
export function useDragIn({ client, tabsStateRef, reportError, operationIdRef }: DragInHookDeps) {
  const dragCtrlRef = useRef(false);
  const [dragOverTabId, setDragOverTabId] = useState<string | null>(null);

  useEffect(() => {
    const sync = (event: KeyboardEvent) => {
      dragCtrlRef.current = event.ctrlKey;
    };
    const reset = () => {
      dragCtrlRef.current = false;
    };
    window.addEventListener("keydown", sync);
    window.addEventListener("keyup", sync);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", sync);
      window.removeEventListener("keyup", sync);
      window.removeEventListener("blur", reset);
    };
  }, []);

  const submitDragIn = useCallback(
    (destination: DirTarget, summary: DragInSummary) => {
      const operationId = `drop-${Date.now()}-${(operationIdRef.current += 1)}`;
      void client
        .dropPaths({
          operationId,
          destination,
          handles: summary.handles,
          // 跨卷时 Ctrl+移动按复制处理：归一在 drop_paths 既有管线，前端不做卷判断。
          effect: resolveDropEffect(dragCtrlRef.current),
        })
        .catch(reportError);
    },
    [client, operationIdRef, reportError],
  );

  useEffect(() => {
    let active = true;
    const unlisteners: (() => void)[] = [];
    void client
      .onDragOver((notice) => {
        if (!active) {
          return;
        }
        // 拖拽离开（position=null）清高亮；其余按物理→逻辑坐标换算后命中测试。
        if (notice.position === null) {
          setDragOverTabId(null);
          return;
        }
        const point = toLogicalPoint(notice.position, window.devicePixelRatio);
        const tabId = hitTestPanes(collectPaneRects(), point);
        setDragOverTabId((previous) => (previous === tabId ? previous : tabId));
      })
      .then((dispose) => {
        if (active) {
          unlisteners.push(dispose);
        } else {
          dispose();
        }
      })
      .catch((error: unknown) => {
        // 订阅失败只丢悬停高亮，拖入功能不受影响；降级而非冻结。
        console.warn("[buddyx] 拖入悬停事件订阅失败", error);
      });
    void client
      .onDragInSummary((summary) => {
        if (!active) {
          return;
        }
        setDragOverTabId(null);
        const point = toLogicalPoint(summary.position, window.devicePixelRatio);
        const tabId = hitTestPanes(collectPaneRects(), point);
        const pane = tabId === null ? null : tabsStateRef.current.tabs.find((t) => t.id === tabId);
        const destination = pane ? currentTarget(pane.browser) : null;
        // 未命中任何栏：忽略本次拖入（与「拖到来源目录忽略」同口径）。
        if (!destination) {
          return;
        }
        submitDragIn(destination, summary);
      })
      .then((dispose) => {
        if (active) {
          unlisteners.push(dispose);
        } else {
          dispose();
        }
      })
      .catch((error: unknown) => {
        console.warn("[buddyx] 拖入摘要事件订阅失败", error);
      });
    return () => {
      active = false;
      for (const dispose of unlisteners) {
        dispose();
      }
    };
  }, [client, submitDragIn, tabsStateRef]);

  return { dragOverTabId };
}
