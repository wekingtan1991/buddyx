/**
 * 由 Rust 启动脚本注入的图标开关（票 #129）。
 *
 * 它不是 IPC 命令，也不是契约 DTO：启动参数 `--no-entry-icons` 经 AppState
 * 变成固定字面量的初始化脚本，在页面首次渲染前设定。测试环境没有该脚本时
 * 默认开启图标，保持既有行为。
 */
declare global {
  interface Window {
    __BUDDYX_NO_ENTRY_ICONS__?: boolean;
  }
}

/** 核心分页度量口径下返回 false：前端不请求 Shell 图标，只用类型映射字形。 */
export function areEntryIconsEnabled(): boolean {
  return typeof window === "undefined" || window.__BUDDYX_NO_ENTRY_ICONS__ !== true;
}
