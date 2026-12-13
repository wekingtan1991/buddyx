import type { DirTarget, OperationEntry } from "../../ipc/contract";

/**
 * 暂存架（shelf）条目：只持引用（源目录 + 条目 id/名称），不持路径、不持内容。
 *
 * 条目 id 是后端铸造的确定性哈希（`mint_entry_id` = 根 + 片段 + 名称 + 种类），
 * 引用不依赖服务端会话状态；投递时由后端按磁盘真实种类重算验伪。红线
 * （coding-standards §7）：这里没有、也不允许出现路径字符串。
 */
export interface ShelfEntry {
  /** 收集时条目所在的目录（含 root_id）。 */
  source: DirTarget;
  entry: OperationEntry;
}

/**
 * 暂存架状态：会话内、窗口级共享（票 #119 拍板）；关闭窗口/重启即清空，
 * 不持久化（#1 状态模型红线：per-tab 会话态不持久，shelf 也不持久）。
 */
export interface ShelfState {
  entries: ShelfEntry[];
}

/** 收集项上限（票 #119 拍板：50）。红线：必须设上限，避免无界增长。 */
export const SHELF_MAX_ITEMS = 50;

export const initialShelfState: ShelfState = { entries: [] };

export type ShelfAction =
  { type: "add"; items: ShelfEntry[] } | { type: "remove"; index: number } | { type: "clear" };

/**
 * 纯状态变换：去重与超限判定是调用方的业务策略（需要向用户提示），
 * reducer 不代劳——只做 append / 按下标移除 / 清空。
 */
export function shelfReducer(state: ShelfState, action: ShelfAction): ShelfState {
  switch (action.type) {
    case "add":
      return { entries: [...state.entries, ...action.items] };
    case "remove":
      return { entries: state.entries.filter((_, index) => index !== action.index) };
    case "clear":
      return { entries: [] };
    default:
      return state;
  }
}

/**
 * 计算可加入暂存架的条目：按 `entry.id` 去重——id 是「根+片段+名称+种类」
 * 的稳定哈希，同一文件不会重复收。
 */
export function freshShelfItems(
  current: readonly ShelfEntry[],
  source: DirTarget,
  entries: readonly OperationEntry[],
): ShelfEntry[] {
  const existing = new Set(current.map((item) => item.entry.id));
  return entries.filter((entry) => !existing.has(entry.id)).map((entry) => ({ source, entry }));
}

/** 追加后是否超过上限（用于拒绝整单并提示，票 #119 拍板：50）。 */
export function exceedsShelfLimit(currentCount: number, addCount: number): boolean {
  return currentCount + addCount > SHELF_MAX_ITEMS;
}
