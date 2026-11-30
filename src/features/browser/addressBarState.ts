import type { IpcError } from "../../ipc/contract";

/** 地址栏的两种互斥形态：面包屑只读态与输入框编辑态。 */
export type AddressMode = "breadcrumb" | "editing";

export interface AddressBarState {
  mode: AddressMode;
  /** 编辑态的输入内容；只读态保存最近一次后端下发的显示文本。 */
  draft: string;
  /** 上次提交失败的结构化错误；成功或取消时清空。 */
  error: IpcError | null;
}

export type AddressBarAction =
  | { type: "beginEdit"; text: string }
  | { type: "changeDraft"; text: string }
  | { type: "submitFailed"; error: IpcError }
  | { type: "submitSucceeded"; text: string }
  | { type: "cancel"; text: string }
  | { type: "targetChanged"; text: string };

export const initialAddressBarState: AddressBarState = {
  mode: "breadcrumb",
  draft: "",
  error: null,
};

/**
 * 面包屑 ↔ 编辑态状态机。
 *
 * 导航成功会先把显示文本交给后端格式化，再由 `submitSucceeded` 落回只读态；
 * 导航引起的后台文本刷新不许覆盖用户正在输入的草稿。
 */
export function addressBarReducer(
  state: AddressBarState,
  action: AddressBarAction,
): AddressBarState {
  switch (action.type) {
    case "beginEdit":
      return { mode: "editing", draft: action.text, error: null };

    case "changeDraft":
      return state.mode === "editing" ? { ...state, draft: action.text, error: null } : state;

    case "submitFailed":
      return state.mode === "editing" ? { ...state, error: action.error } : state;

    case "submitSucceeded":
    case "cancel":
      return { mode: "breadcrumb", draft: action.text, error: null };

    case "targetChanged":
      return state.mode === "editing" ? state : { ...state, draft: action.text, error: null };

    default:
      return state;
  }
}
