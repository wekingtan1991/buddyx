import type {
  DirListingPage,
  DirTarget,
  EntrySummary,
  IpcError,
  SortSpec,
} from "../../ipc/contract";
import { DEFAULT_PAGE_SIZE } from "../../ipc/contract";
import type { CachedPage, ListingPhase } from "./browserState";
import type { FilterState } from "./filterState";
import { targetKey } from "./target";

/**
 * 列链（票 #126）：活动列仍是 BrowserState 的顶层 listing 字段；本模块只
 * 管理它左右两侧的非活动列快照与切换。
 *
 * 不变量：
 * - `before` 从远到近排列，最后一个紧邻活动列；`after` 从近到远排列。
 * - 每列的 `childAnchor` 指向它展开成下一列的那一行；活动列的锚点是
 *   `chain.activeAnchor`。
 * - `visibleKeys` 只影响缓存优先级，不是渲染真相；视口挂载由视图层决定。
 */

/** 展开源：某列里「点进下一列」的那一行。 */
export interface ColumnAnchor {
  index: number;
  entryId: string;
  entryName: string;
}

/**
 * 非活动列的分页窗口快照。
 *
 * 只存可见窗口所需字段；没有全量条目数组（ADR-0005 红线）。
 */
export interface ColumnSnapshot {
  target: DirTarget;
  sort: SortSpec;
  /** 只保留已生效过滤词；草稿在切列时丢弃。 */
  filterApplied: string;
  generation: number;
  total: number;
  revision: string | null;
  revisionGeneration: number | null;
  pages: ReadonlyMap<number, CachedPage>;
  failedPages: ReadonlySet<number>;
  phase: ListingPhase;
  error: IpcError | null;
  cursor: number | null;
  anchor: number | null;
  picked: ReadonlySet<number>;
  childAnchor: ColumnAnchor | null;
  /** 页缓存 LRU 的列级时间戳；由 reducer 在页到达/可见时推进。 */
  lastUsedTick: number;
}

export interface ColumnChain {
  before: ColumnSnapshot[];
  after: ColumnSnapshot[];
  activeAnchor: ColumnAnchor | null;
  /** 视口内非活动列的 targetKey 集合；P1 缓存用。 */
  visibleKeys: ReadonlySet<string>;
  /** 列级 LRU 时间戳计数器。 */
  tick: number;
  /** 新建列的 generation 分配种子，保证同列重展开也不会撞旧响应。 */
  generationSeed: number;
}

export const EMPTY_INDEX_SET: ReadonlySet<number> = new Set<number>();

export const EMPTY_COLUMN_CHAIN: ColumnChain = {
  before: [],
  after: [],
  activeAnchor: null,
  visibleKeys: new Set<string>(),
  tick: 0,
  generationSeed: 0,
};

/** 列链操作需要的最小宿主状态；BrowserState 结构上满足它。 */
export interface ColumnHost {
  sort: SortSpec;
  filter: FilterState;
  generation: number;
  total: number;
  revision: string | null;
  revisionGeneration: number | null;
  pages: ReadonlyMap<number, CachedPage>;
  failedPages: ReadonlySet<number>;
  phase: ListingPhase;
  error: IpcError | null;
  cursor: number | null;
  anchor: number | null;
  picked: ReadonlySet<number>;
  revealName: string | null;
  scrollToCursorNonce: number;
  history: DirTarget[];
  historyIndex: number;
  addressText: string;
  columns: ColumnChain;
}

/** 一列的完整读取视图：活动列由顶层字段投影，非活动列取快照。 */
export interface ColumnRecord {
  index: number;
  key: string;
  target: DirTarget;
  sort: SortSpec;
  filterApplied: string;
  generation: number;
  total: number;
  revision: string | null;
  revisionGeneration: number | null;
  pages: ReadonlyMap<number, CachedPage>;
  failedPages: ReadonlySet<number>;
  phase: ListingPhase;
  error: IpcError | null;
  cursor: number | null;
  anchor: number | null;
  picked: ReadonlySet<number>;
  childAnchor: ColumnAnchor | null;
  active: boolean;
}

export function currentTargetOf(
  state: Pick<ColumnHost, "history" | "historyIndex">,
): DirTarget | null {
  if (state.historyIndex < 0) {
    return null;
  }
  return state.history[state.historyIndex] ?? null;
}

export function columnCount(chain: ColumnChain): number {
  return chain.before.length + 1 + chain.after.length;
}

export function activeColumnIndex(chain: ColumnChain): number {
  return chain.before.length;
}

/** 取一列的读取视图；越界返回 null。 */
export function columnAt(state: ColumnHost, index: number): ColumnRecord | null {
  const activeIndex = state.columns.before.length;
  if (index < 0 || index >= columnCount(state.columns)) {
    return null;
  }
  if (index === activeIndex) {
    const target = currentTargetOf(state);
    if (!target) {
      return null;
    }
    return {
      index,
      key: targetKey(target),
      target,
      sort: state.sort,
      filterApplied: state.filter.applied,
      generation: state.generation,
      total: state.total,
      revision: state.revision,
      revisionGeneration: state.revisionGeneration,
      pages: state.pages,
      failedPages: state.failedPages,
      phase: state.phase,
      error: state.error,
      cursor: state.cursor,
      anchor: state.anchor,
      picked: state.picked,
      childAnchor: state.columns.activeAnchor,
      active: true,
    };
  }
  const snapshot =
    index < activeIndex
      ? state.columns.before[index]
      : state.columns.after[index - activeIndex - 1];
  return snapshot ? snapshotRecord(snapshot, index) : null;
}

export function snapshotRecord(snapshot: ColumnSnapshot, index: number): ColumnRecord {
  return {
    index,
    key: targetKey(snapshot.target),
    target: snapshot.target,
    sort: snapshot.sort,
    filterApplied: snapshot.filterApplied,
    generation: snapshot.generation,
    total: snapshot.total,
    revision: snapshot.revision,
    revisionGeneration: snapshot.revisionGeneration,
    pages: snapshot.pages,
    failedPages: snapshot.failedPages,
    phase: snapshot.phase,
    error: snapshot.error,
    cursor: snapshot.cursor,
    anchor: snapshot.anchor,
    picked: snapshot.picked,
    childAnchor: snapshot.childAnchor,
    active: false,
  };
}

/** 取某列某行的条目；该页未加载时返回 undefined。 */
export function entryAtColumn(
  record: Pick<ColumnRecord, "pages">,
  index: number,
): EntrySummary | undefined {
  const page = record.pages.get(Math.floor(index / DEFAULT_PAGE_SIZE));
  return page?.entries[index % DEFAULT_PAGE_SIZE];
}

/**
 * 由活动列生成快照。
 *
 * `selection` 缺省时原样保留 cursor/anchor/picked；展开文件夹时传入
 * 「只选中展开源」的显式选区——切列与展开是两种不同语义。
 */
export function snapshotActive(
  target: DirTarget,
  state: ColumnHost,
  childAnchor: ColumnAnchor | null,
  lastUsedTick: number,
  selection?: {
    cursor: number | null;
    anchor: number | null;
    picked: ReadonlySet<number>;
  },
): ColumnSnapshot {
  return {
    target,
    sort: state.sort,
    filterApplied: state.filter.applied,
    generation: state.generation,
    total: state.total,
    revision: state.revision,
    revisionGeneration: state.revisionGeneration,
    pages: state.pages,
    failedPages: state.failedPages,
    phase: state.phase,
    error: state.error,
    cursor: selection ? selection.cursor : state.cursor,
    anchor: selection ? selection.anchor : state.anchor,
    picked: selection ? selection.picked : state.picked,
    childAnchor,
    lastUsedTick,
  };
}

/** 把快照装回顶层 listing 字段；history / 列数组由调用方处理。 */
export function applySnapshot<S extends ColumnHost>(state: S, snapshot: ColumnSnapshot): S {
  return {
    ...state,
    sort: snapshot.sort,
    filter: filterFromApplied(snapshot.filterApplied),
    generation: snapshot.generation,
    total: snapshot.total,
    revision: snapshot.revision,
    revisionGeneration: snapshot.revisionGeneration,
    pages: snapshot.pages,
    failedPages: snapshot.failedPages,
    phase: snapshot.phase,
    error: snapshot.error,
    cursor: snapshot.cursor,
    anchor: snapshot.anchor,
    picked: snapshot.picked,
    revealName: null,
    scrollToCursorNonce: 0,
    addressText: "",
  };
}

export function filterFromApplied(applied: string): FilterState {
  return { draft: applied, applied, focusNonce: 0, exitNonce: 0 };
}

/**
 * 切到指定列。
 *
 * 焦点移动不新增历史项：只把当前 history[index] 替换成目标目录，避免
 * Alt+←/→ 被列内的左右移动污染。
 */
export function activateColumn<S extends ColumnHost>(state: S, index: number): S {
  const activeIndex = state.columns.before.length;
  if (index === activeIndex || index < 0 || index >= columnCount(state.columns)) {
    return state;
  }
  const target = currentTargetOf(state);
  if (!target) {
    return state;
  }
  const oldActive = snapshotActive(
    target,
    state,
    state.columns.activeAnchor,
    state.columns.tick + 1,
  );
  let before: ColumnSnapshot[];
  let after: ColumnSnapshot[];
  let nextActive: ColumnSnapshot;
  if (index < activeIndex) {
    nextActive = state.columns.before[index];
    before = state.columns.before.slice(0, index);
    after = [...state.columns.before.slice(index + 1), oldActive, ...state.columns.after];
  } else {
    const offset = index - activeIndex - 1;
    nextActive = state.columns.after[offset];
    before = [...state.columns.before, oldActive, ...state.columns.after.slice(0, offset)];
    after = state.columns.after.slice(offset + 1);
  }

  const applied = applySnapshot(state, nextActive);
  const history = historyWithTarget(
    applied.history,
    applied.historyIndex,
    nextActive.target,
    "activate",
  );
  return {
    ...applied,
    history: history.history,
    historyIndex: history.historyIndex,
    addressText: "",
    columns: {
      before,
      after,
      activeAnchor: nextActive.childAnchor,
      visibleKeys: withVisible(
        pruneVisibleKeys(state.columns.visibleKeys, [...before, ...after]),
        oldActive.target,
      ),
      tick: state.columns.tick + 1,
      generationSeed: state.columns.generationSeed,
    },
  };
}

/**
 * 展开某列某行的文件夹；`index` 可以是祖先列。
 *
 * - 点祖先列：先切过去，再截断其右侧，最后追加新列。
 * - 点当前展开源：等价于把焦点移到下一列，不重新请求。
 */
export function expandColumn<S extends ColumnHost>(
  state: S,
  index: number,
  row: number,
  entryId: string,
  entryName: string,
): S {
  if (index < 0 || index >= columnCount(state.columns)) {
    return state;
  }
  // 点祖先列 = 跳转语义：即使点的正是它当前的展开源，也要截断右侧再重开。
  const wasAncestor = index < state.columns.before.length;
  const activated = index === state.columns.before.length ? state : activateColumn(state, index);
  const activeIndex = activated.columns.before.length;
  const target = currentTargetOf(activated);
  if (!target) {
    return activated;
  }

  const anchor = { index: row, entryId, entryName };
  const current = activated.columns.activeAnchor;
  if (
    !wasAncestor &&
    current?.index === row &&
    current?.entryId === entryId &&
    activated.columns.after.length > 0
  ) {
    return activateColumn(activated, activeIndex + 1);
  }

  const parent = snapshotActive(target, activated, anchor, activated.columns.tick + 1, {
    cursor: row,
    anchor: row,
    picked: EMPTY_INDEX_SET,
  });
  const generation = allocateGeneration(activated);
  const childTarget: DirTarget = {
    rootId: target.rootId,
    segments: [...target.segments, entryName],
  };
  const history = historyWithTarget(activated.history, activated.historyIndex, childTarget, "open");
  return {
    ...activated,
    generation,
    total: 0,
    revision: null,
    revisionGeneration: null,
    pages: new Map(),
    failedPages: new Set(),
    phase: "loading",
    error: null,
    cursor: null,
    anchor: null,
    picked: EMPTY_INDEX_SET,
    revealName: null,
    scrollToCursorNonce: 0,
    filter: filterFromApplied(""),
    history: history.history,
    historyIndex: history.historyIndex,
    addressText: "",
    columns: {
      before: [...activated.columns.before, parent],
      after: [],
      activeAnchor: null,
      visibleKeys: withVisible(
        pruneVisibleKeys(activated.columns.visibleKeys, [...activated.columns.before, parent]),
        target,
      ),
      tick: activated.columns.tick + 1,
      generationSeed: generation,
    },
  };
}

/** Backspace 退列：关掉活动列及右侧，焦点回左邻列；最左列由调用方回落 goUp。 */
export function backColumn<S extends ColumnHost>(state: S): S {
  const before = state.columns.before;
  if (before.length === 0) {
    return state;
  }
  const left = before[before.length - 1];
  const nextBefore = before.slice(0, -1);
  const applied = applySnapshot(state, { ...left, childAnchor: null });
  const history = historyWithTarget(applied.history, applied.historyIndex, left.target, "activate");
  return {
    ...applied,
    history: history.history,
    historyIndex: history.historyIndex,
    addressText: "",
    columns: {
      before: nextBefore,
      after: [],
      activeAnchor: null,
      visibleKeys: pruneVisibleKeys(state.columns.visibleKeys, nextBefore),
      tick: state.columns.tick + 1,
      generationSeed: state.columns.generationSeed,
    },
  };
}

/**
 * 整表重置但保留左侧祖先列（排序 / 过滤 / 显示隐藏 / 选择过期）。
 *
 * 与浏览器级的 resetListing 不同：那些是显式导航，必须清空整条列链。
 */
export function resetActiveColumn<S extends ColumnHost>(state: S): S {
  return {
    ...state,
    generation: state.generation + 1,
    total: 0,
    revision: null,
    revisionGeneration: null,
    pages: new Map(),
    failedPages: new Set(),
    phase: "loading",
    error: null,
    cursor: null,
    anchor: null,
    picked: EMPTY_INDEX_SET,
    revealName: null,
    scrollToCursorNonce: 0,
    columns: {
      ...state.columns,
      after: [],
      activeAnchor: null,
      visibleKeys: pruneVisibleKeys(state.columns.visibleKeys, state.columns.before),
    },
  };
}

/** 离开列视图：只丢非活动列页缓存，活动列 listing 原样保留。 */
export function clearColumns<S extends ColumnHost>(state: S): S {
  return state.columns === EMPTY_COLUMN_CHAIN ? state : { ...state, columns: EMPTY_COLUMN_CHAIN };
}

/**
 * 活动列刷新后的展开源核对：锚点行不再是同一条目（改名/移动/删除）或
 * total 已不够时，截断右侧列——宁关列，不指向错误目录。
 */
export function reconcileActiveAnchor<S extends ColumnHost>(
  state: S,
  offset: number,
  page: DirListingPage,
): S {
  const anchor = state.columns.activeAnchor;
  if (!anchor) {
    return state;
  }
  if (page.total <= anchor.index) {
    return truncateAfter(state);
  }
  const end = offset + page.entries.length;
  if (anchor.index < offset || anchor.index >= end) {
    return state;
  }
  const entry = page.entries[anchor.index - offset];
  if (entry?.id === anchor.entryId && entry?.name === anchor.entryName) {
    return state;
  }
  return truncateAfter(state);
}

export function truncateAfter<S extends ColumnHost>(state: S): S {
  if (state.columns.after.length === 0 && state.columns.activeAnchor === null) {
    return state;
  }
  return {
    ...state,
    columns: {
      ...state.columns,
      after: [],
      activeAnchor: null,
      visibleKeys: pruneVisibleKeys(state.columns.visibleKeys, state.columns.before),
    },
  };
}

export function allocateGeneration(state: ColumnHost): number {
  return Math.max(state.generation, state.columns.generationSeed) + 1;
}

/** 页到达 / 列可见时推进列级 LRU 时间戳。 */
export function touchSnapshot(
  chain: ColumnChain,
  key: string,
): { chain: ColumnChain; snapshot: ColumnSnapshot | null } {
  const beforeIndex = chain.before.findIndex((snapshot) => targetKey(snapshot.target) === key);
  if (beforeIndex >= 0) {
    const snapshot = { ...chain.before[beforeIndex], lastUsedTick: chain.tick + 1 };
    const before = [...chain.before];
    before[beforeIndex] = snapshot;
    return { chain: { ...chain, before, tick: chain.tick + 1 }, snapshot };
  }
  const afterIndex = chain.after.findIndex((snapshot) => targetKey(snapshot.target) === key);
  if (afterIndex >= 0) {
    const snapshot = { ...chain.after[afterIndex], lastUsedTick: chain.tick + 1 };
    const after = [...chain.after];
    after[afterIndex] = snapshot;
    return { chain: { ...chain, after, tick: chain.tick + 1 }, snapshot };
  }
  return { chain, snapshot: null };
}

export function setVisibleKey(chain: ColumnChain, key: string, visible: boolean): ColumnChain {
  if (visible) {
    if (chain.visibleKeys.has(key)) {
      return chain;
    }
    const next = new Set(chain.visibleKeys);
    next.add(key);
    return { ...chain, visibleKeys: next };
  }
  if (!chain.visibleKeys.has(key)) {
    return chain;
  }
  const next = new Set(chain.visibleKeys);
  next.delete(key);
  return { ...chain, visibleKeys: next };
}

export function pruneVisibleKeys(
  visible: ReadonlySet<string>,
  snapshots: readonly ColumnSnapshot[],
): ReadonlySet<string> {
  const keys = new Set(snapshots.map((snapshot) => targetKey(snapshot.target)));
  const next = new Set<string>();
  for (const key of visible) {
    if (keys.has(key)) {
      next.add(key);
    }
  }
  return next.size === visible.size && [...next].every((key) => visible.has(key)) ? visible : next;
}

function withVisible(visible: ReadonlySet<string>, target: DirTarget): ReadonlySet<string> {
  const key = targetKey(target);
  if (visible.has(key)) {
    return visible;
  }
  const next = new Set(visible);
  next.add(key);
  return next;
}

/**
 * 列链里的历史推进（票 #126）。
 *
 * - `activate`：焦点移动到既有列，只在历史里定位最近的目标项，不改写历史；
 *   这样 Alt+←/→ 仍能看到完整的列链路径，不会出现重复环。
 * - `open`：展开下一列；正好是历史里的下一项就直接前进，否则截断前进分支
 *   再压入——与列表态「导航到新目录」的直觉一致。
 */
function historyWithTarget(
  history: readonly DirTarget[],
  historyIndex: number,
  target: DirTarget,
  mode: "activate" | "open",
): { history: DirTarget[]; historyIndex: number } {
  if (historyIndex < 0) {
    return { history: [target], historyIndex: 0 };
  }
  const key = targetKey(target);
  if (mode === "activate") {
    let best = -1;
    for (let index = 0; index < history.length; index += 1) {
      if (targetKey(history[index]) !== key) {
        continue;
      }
      if (best < 0 || Math.abs(index - historyIndex) < Math.abs(best - historyIndex)) {
        best = index;
      }
    }
    if (best >= 0) {
      return { history: [...history], historyIndex: best };
    }
    const next = [...history.slice(0, historyIndex + 1), target];
    return { history: next, historyIndex: next.length - 1 };
  }
  const nextEntry = history[historyIndex + 1];
  if (nextEntry && targetKey(nextEntry) === key) {
    return { history: [...history], historyIndex: historyIndex + 1 };
  }
  const next = [...history.slice(0, historyIndex + 1), target];
  return { history: next, historyIndex: next.length - 1 };
}
