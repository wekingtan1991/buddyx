import { useCallback, useEffect, useRef, useState } from "react";

import type { IpcClient } from "../../ipc/client";
import type { DirTarget } from "../../ipc/contract";
import { currentTarget, targetKey } from "./browserState";
import type { RenameTarget } from "./controllerTypes";
import { paneTabIds } from "./tabState";
import type { TabsState } from "./tabState";

/** 监听域的注入依赖：客户点、标签实时镜像与两个跨域回调。 */
export interface WatchDeps {
  client: IpcClient;
  /** 订阅清单按渲染值计算（effect 依赖 tabsState）；事件回调走 tabsStateRef。 */
  tabsState: TabsState;
  tabsStateRef: { current: TabsState };
  refreshTab: (tabId: string) => void;
  refreshVisible: () => void;
  /** 内联改名的行可能被刷新抹掉：改名期间跳过活动栏的事件刷新。 */
  renamingRef: { current: RenameTarget | null };
  /** 降级集合实时镜像（对象由 controller 创建，watch 负责同步）。 */
  watchDegradedRef: { current: ReadonlySet<string> };
}

/** 目录监听（票 #14）与断连降级：订阅清单、变化事件与手动重试 nonce。 */
export function useWatch({
  client,
  tabsState,
  tabsStateRef,
  refreshTab,
  refreshVisible,
  renamingRef,
  watchDegradedRef,
}: WatchDeps) {
  /** 自动刷新降级的目录键；只影响提示，不影响浏览本身。 */
  const [watchDegraded, setWatchDegraded] = useState<ReadonlySet<string>>(() => new Set());
  /** 手动重试计数：让「重新订阅」也走同一条声明式通道。 */
  const [watchNonce, setWatchNonce] = useState(0);
  const sentWatchRef = useRef({ key: "", nonce: -1 });

  useEffect(() => {
    watchDegradedRef.current = watchDegraded;
  }, [watchDegraded, watchDegradedRef]);

  // 只监听可见栏所在目录（票 #14）：不在清单里的目录会被后端摘掉订阅，
  // 既不多占句柄，也不会因为看不到的目录在变而反复刷新。
  useEffect(() => {
    const visible = paneTabIds(tabsState);
    const targets: DirTarget[] = [];
    const seen = new Set<string>();
    for (const tabId of visible) {
      const tab = tabsState.tabs.find((candidate) => candidate.id === tabId);
      const next = tab ? currentTarget(tab.browser) : null;
      if (!next) {
        continue;
      }
      const key = targetKey(next);
      if (!seen.has(key)) {
        seen.add(key);
        targets.push(next);
      }
    }

    const key = targets.map(targetKey).join("|");
    const sent = sentWatchRef.current;
    if (key === sent.key && watchNonce === sent.nonce) {
      return;
    }
    const targetsChanged = key !== sent.key;
    sentWatchRef.current = { key, nonce: watchNonce };
    // 只有目标清单真的换了才清空上一轮的降级结论。Ctrl+R 只 bump nonce 重发
    // 同一份清单：提示要留到后端回 changed（订阅恢复）才清，重试失败则继续显示。
    if (targetsChanged) {
      setWatchDegraded((previous) => (previous.size === 0 ? previous : new Set()));
    }

    void client.setWatchedDirectories(targets).catch((error: unknown) => {
      // 订阅失败只丢自动刷新，浏览与手动刷新照旧；留一条诊断线索即可。
      console.warn("[buddyx] 目录监听订阅失败", error);
    });
  }, [client, tabsState, watchNonce]);

  // 外部改动（资源管理器/别的进程）刷新对应标签：事件只带逻辑目标，
  // 由前端按目标匹配标签，后端不需要知道标签结构（票 #14）。
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;

    void client
      .onDirectoryChanged((change) => {
        if (!active) {
          return;
        }
        const changedKeys = new Set(change.changed.map(targetKey));
        const degradedKeys = change.degraded.map(targetKey);
        if (changedKeys.size > 0 || degradedKeys.length > 0) {
          setWatchDegraded((previous) => {
            const next = new Set(previous);
            // 能收到变化说明监听恢复了；降级只在没有变化时保留。
            for (const key of changedKeys) {
              next.delete(key);
            }
            for (const key of degradedKeys) {
              next.add(key);
            }
            return next.size === previous.size && [...next].every((key) => previous.has(key))
              ? previous
              : next;
          });
        }

        for (const tab of tabsStateRef.current.tabs) {
          const tabTarget = currentTarget(tab.browser);
          if (!tabTarget || !changedKeys.has(targetKey(tabTarget))) {
            continue;
          }
          // 正在内联改名的行可能被刷新抹掉：等改名提交/取消后再补刷新。
          if (renamingRef.current && tab.id === tabsStateRef.current.activeId) {
            continue;
          }
          refreshTab(tab.id);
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
        // 订阅失败不打断浏览，但要让用户知道「自动刷新」不可用（降级而非冻结）。
        console.warn("[buddyx] 目录变化事件订阅失败", error);
        setWatchDegraded((previous) => {
          const next = new Set(previous);
          for (const tab of tabsStateRef.current.tabs) {
            const nextTarget = currentTarget(tab.browser);
            if (nextTarget) {
              next.add(targetKey(nextTarget));
            }
          }
          return next.size === previous.size ? previous : next;
        });
      });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [client, refreshTab, renamingRef, tabsStateRef]);

  /**
   * Ctrl+R 手动刷新（票 #34 第 2 项）。
   *
   * 刷新可见栏（外部程序增删过后用户唯一能自己恢复的手段），并顺带重试
   * 已 `degraded` 的监听——`docs/ipc-contract.md`「断连降级」里的「重试」
   * 入口就是它。F5 / F6 保持跨栏搬运，不在这里。
   */
  const refreshCurrent = useCallback(() => {
    refreshVisible();
    setWatchNonce((value) => value + 1);
  }, [refreshVisible]);

  return { watchDegraded, watchNonce, bumpWatch: setWatchNonce, refreshCurrent };
}
