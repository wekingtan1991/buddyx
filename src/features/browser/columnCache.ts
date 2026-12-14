import { DEFAULT_PAGE_SIZE } from "../../ipc/contract";
import type { CachedPage } from "./browserState";
import type { ColumnChain, ColumnHost, ColumnSnapshot } from "./columnsState";
import { targetKey } from "./target";

/**
 * 列缓存记账（票 #126）：所有列共享**固定总页预算**，与列数无关。
 *
 * P0 活动列：8 页（正被操作，必须流畅）。
 * P1 视口内非活动列：2 页（够认出我在哪 + 铺当前视口）。
 * P2 视口外列：0 页，只留 target / 展开源 / 滚动元数据。
 *
 * 淘汰顺序 P2 → P1 → P0；同级按列级 LRU。P1 优先保住展开源页与最近
 * 载入页，避免切列回来时闪一下顶。
 */

export const COLUMN_PAGE_BUDGET = 24;
export const COLUMN_VISIBLE_PAGE_CAP = 2;

export interface ColumnAnchorSource {
  pages: ReadonlyMap<number, CachedPage>;
  childAnchor: { index: number } | null;
  cursor: number | null;
}

/**
 * 清页列重入视口时的首拉页：只取展开源所在页（没有展开源用光标/0），
 * 禁止从第 0 页重拉。返回 null 表示已有页，走正常视口范围。
 */
export function anchorPageFor(column: ColumnAnchorSource): number | null {
  if (column.pages.size > 0) {
    return null;
  }
  const row = column.childAnchor?.index ?? column.cursor ?? 0;
  return Math.max(0, Math.floor(row / DEFAULT_PAGE_SIZE));
}

/**
 * 该列的请求范围：清页列只取展开源页，其余按可见窗口。
 * 返回给分页域直接使用，禁止调用方各自再写一遍锚点判断。
 */
export function columnPageRange(
  column: ColumnAnchorSource,
  first: number,
  last: number,
): { first: number; last: number } {
  const page = anchorPageFor(column);
  if (page === null) {
    return { first, last };
  }
  const offset = page * DEFAULT_PAGE_SIZE;
  return { first: offset, last: offset + DEFAULT_PAGE_SIZE - 1 };
}

export function trimColumnPages<S extends ColumnHost>(state: S): S {
  const chain = state.columns;
  const visible = chain.visibleKeys;
  let changed = false;

  const before = chain.before.map((snapshot) => {
    const key = targetKey(snapshot.target);
    if (!visible.has(key)) {
      if (snapshot.pages.size === 0) {
        return snapshot;
      }
      changed = true;
      return { ...snapshot, pages: new Map<number, CachedPage>() };
    }
    const pages = trimTo(snapshot, COLUMN_VISIBLE_PAGE_CAP);
    if (pages !== snapshot.pages) {
      changed = true;
      return { ...snapshot, pages };
    }
    return snapshot;
  });
  const after = chain.after.map((snapshot) => {
    const key = targetKey(snapshot.target);
    if (!visible.has(key)) {
      if (snapshot.pages.size === 0) {
        return snapshot;
      }
      changed = true;
      return { ...snapshot, pages: new Map<number, CachedPage>() };
    }
    const pages = trimTo(snapshot, COLUMN_VISIBLE_PAGE_CAP);
    if (pages !== snapshot.pages) {
      changed = true;
      return { ...snapshot, pages };
    }
    return snapshot;
  });

  let activePages = state.pages;
  while (activePages.size > 8) {
    const next = new Map(activePages);
    const oldest = next.keys().next();
    if (oldest.done) {
      break;
    }
    next.delete(oldest.value);
    activePages = next;
    changed = true;
  }

  const allSnapshots = [...before, ...after];
  let total =
    activePages.size + allSnapshots.reduce((sum, snapshot) => sum + snapshot.pages.size, 0);
  let nextBefore = before;
  let nextAfter = after;

  while (total > COLUMN_PAGE_BUDGET) {
    // 每轮用工作数组重算候选：淘汰一页后，原快照数组里的旧页不能再被选中。
    const victim = oldestPageAcross([...nextBefore, ...nextAfter]);
    if (!victim) {
      break;
    }
    const targetArray = victim.snapshotIndex < before.length ? nextBefore : nextAfter;
    const arrayIndex =
      victim.snapshotIndex < before.length
        ? victim.snapshotIndex
        : victim.snapshotIndex - before.length;
    const snapshot = targetArray[arrayIndex];
    const pages = new Map(snapshot.pages);
    pages.delete(victim.page);
    const updated = { ...snapshot, pages };
    if (victim.snapshotIndex < before.length) {
      nextBefore = [...nextBefore];
      nextBefore[arrayIndex] = updated;
    } else {
      nextAfter = [...nextAfter];
      nextAfter[arrayIndex] = updated;
    }
    total -= 1;
    changed = true;
  }

  // 极端压力下仍超预算：最后才动活动列最旧页（P0 是最后一级）。
  while (total > COLUMN_PAGE_BUDGET && activePages.size > 0) {
    const next = new Map(activePages);
    const oldest = next.keys().next();
    if (oldest.done) {
      break;
    }
    next.delete(oldest.value);
    activePages = next;
    total -= 1;
    changed = true;
  }

  if (!changed) {
    return state;
  }
  return {
    ...state,
    pages: activePages,
    columns: {
      ...chain,
      before: nextBefore,
      after: nextAfter,
    },
  };
}

function trimTo(snapshot: ColumnSnapshot, cap: number): ReadonlyMap<number, CachedPage> {
  if (snapshot.pages.size <= cap) {
    return snapshot.pages;
  }
  const keep = keepPages(snapshot);
  const next = new Map(snapshot.pages);
  for (const page of [...next.keys()]) {
    if (next.size <= cap) {
      break;
    }
    if (!keep.has(page)) {
      next.delete(page);
    }
  }
  for (const page of [...next.keys()]) {
    if (next.size <= cap) {
      break;
    }
    next.delete(page);
  }
  return next;
}

function keepPages(snapshot: ColumnSnapshot): ReadonlySet<number> {
  const keep = new Set<number>();
  const anchorRow = snapshot.childAnchor?.index ?? snapshot.cursor ?? 0;
  const anchorPage = Math.max(0, Math.floor(anchorRow / DEFAULT_PAGE_SIZE));
  if (snapshot.pages.has(anchorPage)) {
    keep.add(anchorPage);
  }
  const keys = [...snapshot.pages.keys()];
  const newest = keys[keys.length - 1];
  if (newest !== undefined) {
    keep.add(newest);
  }
  return keep;
}

function oldestPageAcross(
  snapshots: readonly ColumnSnapshot[],
): { snapshotIndex: number; page: number } | null {
  let best: { snapshotIndex: number; page: number; tick: number } | null = null;
  for (let index = 0; index < snapshots.length; index += 1) {
    const snapshot = snapshots[index];
    if (snapshot.pages.size === 0) {
      continue;
    }
    const keep = keepPages(snapshot);
    const keys = [...snapshot.pages.keys()];
    const page = keys.find((candidate) => !keep.has(candidate)) ?? keys[0];
    if (page === undefined) {
      continue;
    }
    if (best === null || snapshot.lastUsedTick < best.tick) {
      best = { snapshotIndex: index, page, tick: snapshot.lastUsedTick };
    }
  }
  return best ? { snapshotIndex: best.snapshotIndex, page: best.page } : null;
}

/** 测试与视图断言用的总页数。 */
export function totalCachedPages(state: Pick<ColumnHost, "pages" | "columns">): number {
  const chain = state.columns;
  return (
    state.pages.size +
    [...chain.before, ...chain.after].reduce((sum, snapshot) => sum + snapshot.pages.size, 0)
  );
}

export function chainKeySet(chain: ColumnChain): ReadonlySet<string> {
  return new Set([...chain.before, ...chain.after].map((snapshot) => targetKey(snapshot.target)));
}
