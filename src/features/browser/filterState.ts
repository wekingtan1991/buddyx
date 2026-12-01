/**
 * 当前目录实时过滤的状态机（票 #14）。
 *
 * 只描述「输入框里的草稿」与「已生效的过滤词」这对状态：草稿随击键变，
 * 生效值只在提交（去抖到期 / Enter）时前进。这样每次重拉分页都对应一个
 * 稳定的过滤词，不会把半截输入当成查询发给后端。
 *
 * 纯函数、无 DOM、无计时器：去抖在组件里，状态迁移在这里，测试不需要
 * 模拟键盘或时钟。
 */

/** 过滤状态：随标签走（每个标签各持一份）。 */
export interface FilterState {
  /** 输入框内容（用户最后一次键入）。 */
  draft: string;
  /** 已生效、已下发给后端的过滤词；空串表示不过滤。 */
  applied: string;
  /** Ctrl+F 聚焦请求：自增即请求焦点。 */
  focusNonce: number;
  /** 焦点交还列表：自增即请求把焦点交给文件列表。 */
  exitNonce: number;
}

export type FilterAction =
  /** Ctrl+F：请求聚焦输入框。 */
  | { type: "focus" }
  /** 击键：只改草稿，不改变已生效的过滤结果。 */
  | { type: "draft"; text: string }
  /** 去抖到期 / Enter：草稿转正。 */
  | { type: "commit" }
  /** Esc：清空过滤，焦点回列表（验收线：Esc 恢复全列表）。 */
  | { type: "clear" }
  /** 换目录 / 新标签：清空但不动焦点（导航不该把焦点抢回列表）。 */
  | { type: "reset" }
  /** Enter：保留过滤，把焦点交给列表（键盘接力）。 */
  | { type: "listFocus" };

export const initialFilterState: FilterState = {
  draft: "",
  applied: "",
  focusNonce: 0,
  exitNonce: 0,
};

/** 过滤词的归一化：去首尾空白。大小写与分词是后端语义，前端不做第二套。 */
export function normalizeFilter(text: string): string {
  return text.trim();
}

export function filterReducer(state: FilterState, action: FilterAction): FilterState {
  switch (action.type) {
    case "focus":
      return { ...state, focusNonce: state.focusNonce + 1 };

    case "draft":
      return state.draft === action.text ? state : { ...state, draft: action.text };

    case "commit": {
      const applied = normalizeFilter(state.draft);
      // 没变就不重拉：空过滤下每次 Enter 都刷 10 万条毫无意义。
      return applied === state.applied ? state : { ...state, applied };
    }

    case "clear":
      if (state.draft === "" && state.applied === "") {
        return state;
      }
      return {
        ...state,
        draft: "",
        applied: "",
        exitNonce: state.exitNonce + 1,
      };

    case "reset":
      if (state.draft === "" && state.applied === "") {
        return state;
      }
      return { ...state, draft: "", applied: "" };

    case "listFocus":
      return { ...state, exitNonce: state.exitNonce + 1 };

    default:
      return state;
  }
}
