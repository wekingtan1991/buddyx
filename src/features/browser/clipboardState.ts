import type { ClipboardPayload, DirTarget, EntrySummary, OperationEntry } from "../../ipc/contract";
import type { SelectionIntent } from "./browserState";

/**
 * 文件操作剪贴板：记住的是「哪个目录 + 哪些条目 id + 复制还是移动」。
 *
 * 红线（coding-standards §7）：这里没有、也不允许有路径字符串。条目表达与
 * 请求一致（票 #33）：完全落在已缓存页时记显式条目，跨未加载页时只记视图
 * 行号区间，粘贴时才由后端解析——前端全程不知道文件在哪里。
 */
export interface ClipboardState {
  payload: ClipboardPayload | null;
  /** 每次剪切/复制自增；UI 用它高亮「剪贴板里有内容」。 */
  nonce: number;
}

export const initialClipboardState: ClipboardState = {
  payload: null,
  nonce: 0,
};

export type ClipboardAction =
  | { type: "copy"; source: DirTarget; selection: SelectionIntent }
  | { type: "cut"; source: DirTarget; selection: SelectionIntent }
  | { type: "clear" };

/** 把列表条目转成剪贴板条目（只取 id 与展示名，不带路径）。 */
export function toOperationEntries(entries: EntrySummary[]): OperationEntry[] {
  return entries.map((entry) => ({ id: entry.id, name: entry.name }));
}

export function clipboardReducer(state: ClipboardState, action: ClipboardAction): ClipboardState {
  switch (action.type) {
    case "copy":
    case "cut":
      return {
        payload: {
          kind: action.type === "copy" ? "copy" : "move",
          source: action.source,
          entries: action.selection.entries,
          range: action.selection.range,
        },
        nonce: state.nonce + 1,
      };
    case "clear":
      return { payload: null, nonce: state.nonce + 1 };
    default:
      return state;
  }
}

/** 剪贴板是否与目标同目录（同目录粘贴无意义，键盘绑定据此禁用）。 */
export function clipboardMatchesTarget(
  payload: ClipboardPayload | null,
  target: DirTarget | null,
): boolean {
  if (!payload || !target) {
    return false;
  }
  return (
    payload.source.rootId === target.rootId &&
    payload.source.segments.length === target.segments.length &&
    payload.source.segments.every((segment, index) => segment === target.segments[index])
  );
}
