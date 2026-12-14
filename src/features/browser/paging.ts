import { useCallback, useRef, useState } from "react";

import type { IpcClient } from "../../ipc/client";
import type { DirListingPage, DirListingRequest, DirTarget, SortSpec } from "../../ipc/contract";
import { toIpcError } from "../../ipc/errors";
import type { BrowserAction } from "./browserState";
import { currentTarget, PAGE_SIZE, pageBelongsToSnapshot, targetKey } from "./browserState";
import type { TabsState } from "./tabState";

/**
 * 一列的请求描述符（票 #126）：来自该列渲染快照，而不是活动标签的实时状态。
 *
 * 切列是同步 dispatch，子组件 effect 读 tabsStateRef 可能还是上一帧；把
 * target/sort/filter/generation 一起带过来，请求就永远指向用户眼前那一列。
 */
export interface ColumnPageDescriptor {
  target: DirTarget;
  sort: SortSpec;
  filter: string;
  showHidden: boolean;
  generation: number;
}

/** 单个标签的分页请求去重桶：同代同页只发一次请求。 */
interface PageBucket {
  inFlight: Set<number>;
  failed: Set<number>;
}

/**
 * 同目录刷新的在途标记（票 #74）。
 *
 * 刷新换代后，可见窗口的所有页都要重取；期间又来的同目录事件只记 dirty，
 * 等这一轮页请求全部落地再补一次，避免「generation 追赶循环」。
 */
interface PendingRefresh {
  sourceGeneration: number;
  targetGeneration: number;
  dirty: boolean;
}

/** 分页域的注入依赖：客户点、派发器与两个跨域共享的实时镜像。 */
export interface PagingDeps {
  client: IpcClient;
  dispatchAt: (tabId: string, action: BrowserAction) => void;
  /** 全部标签的实时快照：分页请求按标签身份取目标，不依赖活动栏闭包。 */
  tabsStateRef: { current: TabsState };
  /** 目录监听降级集合的实时值（watch 域维护，分页回调判断是否补刷）。 */
  watchDegradedRef: { current: ReadonlySet<string> };
}

/** 分页与同目录刷新（票 #74）：去重、换代守卫与失败重试全部收在这一域。 */
export function usePaging({ client, dispatchAt, tabsStateRef, watchDegradedRef }: PagingDeps) {
  /** 分页去重桶，键为 `${tabId}:${generation}`。 */
  const bucketsRef = useRef(new Map<string, PageBucket>());
  /** 每个标签当前在途的同目录刷新；键为 tabId。 */
  const pendingRefreshRef = useRef(new Map<string, PendingRefresh>());
  /** 手动重试计数：让各栏的 ensurePages 重新触发失败页请求。 */
  const [retryNonce, setRetryNonce] = useState(0);

  /**
   * 发起一次「同目录」刷新（票 #74）。
   *
   * 与 `resetListing` 不同，它不清列表也不动滚动位置；在途时只记一次 dirty，
   * 让本轮可见窗口的页请求落地后再补一轮，事件再密也不会叠加 generation。
   */
  const refreshTab = useCallback(
    (tabId: string) => {
      const tab = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
      if (!tab || !currentTarget(tab.browser)) {
        return;
      }
      const pending = pendingRefreshRef.current.get(tabId);
      // 导航/改排序/改过滤也会换代；那之后的旧 in-flight 标记已经失效。
      if (
        pending &&
        tab.browser.generation !== pending.sourceGeneration &&
        tab.browser.generation !== pending.targetGeneration
      ) {
        pendingRefreshRef.current.delete(tabId);
      }
      const current = pendingRefreshRef.current.get(tabId);
      if (current) {
        current.dirty = true;
        return;
      }
      dispatchAt(tabId, { type: "refresh" });
      pendingRefreshRef.current.set(tabId, {
        sourceGeneration: tab.browser.generation,
        targetGeneration: tab.browser.generation + 1,
        dirty: false,
      });
    },
    [dispatchAt, tabsStateRef],
  );

  /** 本轮刷新的页请求全部落地：有 dirty 就补一次，否则清掉 in-flight 标记。 */
  const settleRefresh = useCallback(
    (tabId: string, generation: number, requestsRemaining: number) => {
      if (requestsRemaining > 0) {
        return;
      }
      const pending = pendingRefreshRef.current.get(tabId);
      if (pending?.targetGeneration !== generation) {
        return;
      }
      if (pending.dirty) {
        dispatchAt(tabId, { type: "refresh" });
        pendingRefreshRef.current.set(tabId, {
          sourceGeneration: generation,
          targetGeneration: generation + 1,
          dirty: false,
        });
      } else {
        pendingRefreshRef.current.delete(tabId);
      }
    },
    [dispatchAt],
  );

  /**
   * 页来自另一份快照时 reducer 会丢弃它（票 #70 / #74）。
   *
   * 正常路径由目录监听事件触发的刷新收口；监听已降级（网络盘断连等）时没有
   * 后续事件，这里补一次刷新，否则列表会永远停在旧页上。判断口径与 reducer
   * 共用 `pageBelongsToSnapshot`，不各写一套。
   */
  const refreshIfSnapshotDrifted = useCallback(
    (tabId: string, generation: number, tabTarget: DirTarget, page: DirListingPage) => {
      const latest = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
      // 已经换代（导航/刷新）的响应由 reducer 的 generation 守卫处理，不该在这里补刷。
      if (latest?.browser.generation !== generation) {
        return;
      }
      if (pageBelongsToSnapshot(latest.browser, page)) {
        return;
      }
      if (watchDegradedRef.current.has(targetKey(tabTarget))) {
        refreshTab(tabId);
      }
    },
    [refreshTab, tabsStateRef, watchDegradedRef],
  );

  const requestPage = useCallback(
    (tabId: string, pageIndex: number, generationOverride?: number) => {
      const tab = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      const tabTarget = currentTarget(tab.browser);
      const { sort } = tab.browser;
      // 子组件的 effect 先于父组件跑：同目录刷新时传进来的 generation
      // 才是权威值，不能从尚未同步的 ref 里读旧代。
      const generation = generationOverride ?? tab.browser.generation;
      if (!tabTarget) {
        return;
      }
      const filter = tab.browser.filter.applied;
      // 可见性口径随请求显式下发（票 #232）：同一标签的分页窗口只属于一个口径。
      const showHidden = tab.browser.showHidden;
      const key = `${tabId}:${generation}`;
      let bucket = bucketsRef.current.get(key);
      if (!bucket) {
        // 同一标签旧 generation 的桶一并清掉，长会话不积垃圾。
        for (const existing of [...bucketsRef.current.keys()]) {
          if (existing.startsWith(`${tabId}:`)) {
            bucketsRef.current.delete(existing);
          }
        }
        bucket = { inFlight: new Set(), failed: new Set() };
        bucketsRef.current.set(key, bucket);
      }
      if (bucket.inFlight.has(pageIndex) || bucket.failed.has(pageIndex)) {
        return;
      }

      bucket.inFlight.add(pageIndex);
      const offset = pageIndex * PAGE_SIZE;
      const request: DirListingRequest = {
        target: tabTarget,
        page: { offset, limit: PAGE_SIZE },
        sort,
        // 空过滤词发 null：后端按不过滤处理，缓存也照旧命中。
        filter: filter === "" ? null : filter,
        showHidden,
      };

      void client
        .listDirectoryPage(request)
        .then((page: DirListingPage) => {
          dispatchAt(tabId, {
            type: "pageLoaded",
            generation,
            offset,
            page,
            targetKey: targetKey(tabTarget),
          });
          refreshIfSnapshotDrifted(tabId, generation, tabTarget, page);
        })
        .catch((error: unknown) => {
          bucket?.failed.add(pageIndex);
          dispatchAt(tabId, {
            type: "pageFailed",
            generation,
            pageIndex,
            error: toIpcError(error),
            targetKey: targetKey(tabTarget),
          });
        })
        .finally(() => {
          bucket.inFlight.delete(pageIndex);
          // 本轮刷新的页请求都落地了：期间的新事件只需补一次（票 #74）。
          settleRefresh(tabId, generation, bucket.inFlight.size);
        });
    },
    [client, dispatchAt, refreshIfSnapshotDrifted, settleRefresh, tabsStateRef],
  );

  /** 保证某栏 `[first, last]` 行覆盖的页都在缓存里；重复调用无副作用。 */
  const ensurePagesFor = useCallback(
    (tabId: string, first: number, last: number, generation?: number) => {
      const tab = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
      if (!tab || !currentTarget(tab.browser)) {
        return;
      }
      const expectedGeneration = generation ?? tab.browser.generation;
      const firstPage = Math.max(0, Math.floor(first / PAGE_SIZE));
      const lastPage = Math.max(firstPage, Math.floor(last / PAGE_SIZE));
      for (let page = firstPage; page <= lastPage; page += 1) {
        // 刷新后的旧页先留着显示，但可见窗口必须按新一代重取（票 #74）。
        if (tab.browser.pages.get(page)?.generation !== expectedGeneration) {
          requestPage(tabId, page, expectedGeneration);
        }
      }
    },
    [requestPage, tabsStateRef],
  );

  /** 当前 tab 的在途页请求总数（含所有列）；同目录刷新的收口用。 */
  const inFlightForTab = useCallback((tabId: string): number => {
    let total = 0;
    for (const [key, bucket] of bucketsRef.current) {
      if (key.startsWith(`${tabId}:`)) {
        total += bucket.inFlight.size;
      }
    }
    return total;
  }, []);

  /**
   * 单列页请求（票 #126）：target / sort / filter / generation 全部来自
   * 该列的渲染描述符，不读活动栏闭包；响应按 targetKey + generation 双键
   * 路由回活动列或快照。
   */
  const requestColumnPage = useCallback(
    (tabId: string, descriptor: ColumnPageDescriptor, pageIndex: number) => {
      const key = targetKey(descriptor.target);
      const generation = descriptor.generation;
      const bucketKey = `${tabId}:${key}:${generation}`;
      let bucket = bucketsRef.current.get(bucketKey);
      if (!bucket) {
        // 同一列旧 generation 的桶一并清掉，长会话不积垃圾。
        for (const existing of [...bucketsRef.current.keys()]) {
          if (existing.startsWith(`${tabId}:${key}:`)) {
            bucketsRef.current.delete(existing);
          }
        }
        bucket = { inFlight: new Set(), failed: new Set() };
        bucketsRef.current.set(bucketKey, bucket);
      }
      if (bucket.inFlight.has(pageIndex) || bucket.failed.has(pageIndex)) {
        return;
      }
      bucket.inFlight.add(pageIndex);
      const offset = pageIndex * PAGE_SIZE;
      const request: DirListingRequest = {
        target: descriptor.target,
        page: { offset, limit: PAGE_SIZE },
        sort: descriptor.sort,
        filter: descriptor.filter === "" ? null : descriptor.filter,
        showHidden: descriptor.showHidden,
      };
      void client
        .listDirectoryPage(request)
        .then((page: DirListingPage) => {
          dispatchAt(tabId, {
            type: "columnPageLoaded",
            targetKey: key,
            generation,
            offset,
            page,
          });
        })
        .catch((error: unknown) => {
          bucket?.failed.add(pageIndex);
          dispatchAt(tabId, {
            type: "columnPageFailed",
            targetKey: key,
            generation,
            pageIndex,
            error: toIpcError(error),
          });
        })
        .finally(() => {
          bucket.inFlight.delete(pageIndex);
          const latest = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
          const activeKey = latest ? currentTarget(latest.browser) : null;
          if (activeKey && targetKey(activeKey) === key) {
            settleRefresh(tabId, generation, inFlightForTab(tabId));
          }
        });
    },
    [client, dispatchAt, inFlightForTab, settleRefresh, tabsStateRef],
  );

  /** 保证某列 `[first, last]` 行覆盖的页都在该列缓存里。 */
  const ensureColumnPagesFor = useCallback(
    (tabId: string, descriptor: ColumnPageDescriptor, first: number, last: number) => {
      const tab = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      const key = targetKey(descriptor.target);
      const activeTarget = currentTarget(tab.browser);
      const listing =
        activeTarget !== null && targetKey(activeTarget) === key
          ? tab.browser
          : (tab.browser.columns.before.find((snapshot) => targetKey(snapshot.target) === key) ??
            tab.browser.columns.after.find((snapshot) => targetKey(snapshot.target) === key));
      if (listing?.generation !== descriptor.generation) {
        return;
      }
      const { pages } = listing;
      const firstPage = Math.max(0, Math.floor(first / PAGE_SIZE));
      const lastPage = Math.max(firstPage, Math.floor(last / PAGE_SIZE));
      for (let page = firstPage; page <= lastPage; page += 1) {
        if (pages.get(page)?.generation !== descriptor.generation) {
          requestColumnPage(tabId, descriptor, page);
        }
      }
    },
    [requestColumnPage, tabsStateRef],
  );

  /** 按列重试失败页：清桶 + 清该列 failedPages，再让可见窗口重跑一次。 */
  const retryColumnFor = useCallback(
    (tabId: string, key: string) => {
      const prefix = `${tabId}:${key}:`;
      for (const [bucketKey, bucket] of bucketsRef.current) {
        if (bucketKey.startsWith(prefix)) {
          bucket.failed.clear();
        }
      }
      dispatchAt(tabId, { type: "columnRetry", targetKey: key });
      setRetryNonce((value) => value + 1);
    },
    [dispatchAt],
  );

  /**
   * 按标签重试失败页（票 #61 收口票 #34 遗留）。
   *
   * 失败页桶按 `${tabId}:${generation}` 存放；重试入口可能来自任意一栏
   * （行内「重试」）或顶层错误横幅（活动栏）。统一走这里按 tabId 清桶，
   * 避免清错栏导致 requestPage 在 `bucket.failed` 上直接 return。
   */
  const retryTab = useCallback(
    (tabId: string) => {
      const tab = tabsStateRef.current.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      const generation = tab.browser.generation;
      bucketsRef.current.get(`${tabId}:${generation}`)?.failed.clear();
      pendingRefreshRef.current.delete(tabId);
      dispatchAt(tabId, { type: "retry" });
      if (tab.browser.pages.get(0)?.generation !== generation) {
        requestPage(tabId, 0);
      }
    },
    [dispatchAt, requestPage, tabsStateRef],
  );

  /**
   * 按栏重试失败页（票 #34 第 9 项）。
   *
   * 分屏里非活动栏过去没有任何重试入口：失败页被 `bucket.failed` 永久挡住，
   * 用户只能看到一个无法解释的骨架屏。行内「重试」按栏调用这里。
   */
  const retryPagesFor = useCallback(
    (tabId: string) => {
      retryTab(tabId);
      // 让所有栏的 ensurePages 重跑一遍：只有失败页会真正发请求，其余命中缓存。
      setRetryNonce((value) => value + 1);
    },
    [retryTab],
  );

  return {
    retryNonce,
    /** 手动重试入口（顶层错误横幅）递增计数，让 ensurePages 重新触发。 */
    bumpRetry: setRetryNonce,
    refreshTab,
    requestPage,
    ensurePagesFor,
    requestColumnPage,
    ensureColumnPagesFor,
    retryColumnFor,
    retryTab,
    retryPagesFor,
  };
}
