/**
 * 视图模式（票 #128 / #126）：列表 / 网格 / 列视图三态，会话内切换，默认列表。
 *
 * 跨会话的「默认视图」是应用级偏好，归票 #60 的偏好清单；`ViewModePreference`
 * 与本类型同步三态，但会话内切换不写盘。
 */
export type ViewMode = "list" | "grid" | "columns";

export const DEFAULT_VIEW_MODE: ViewMode = "list";

/**
 * 全局键盘命令的视图上下文。
 *
 * 方向键的步长取决于当前视图形态：列表一次一行，网格一次一行（即列数格）。
 * 列数由网格视图测量容器宽度后上抛（App 暂存），键盘命令不感知布局细节；
 * 测不到宽度（jsdom / ResizeObserver 未回调）时按网格的回落列数兜底。
 */
export interface KeyboardViewContext {
  mode: ViewMode;
  /** 网格每行列数；列表态忽略。 */
  gridColumns: number;
}
