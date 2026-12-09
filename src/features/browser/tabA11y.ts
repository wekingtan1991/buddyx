/**
 * 标签与面板的 DOM id 约定（票 #254）。
 *
 * 单栏态：标签条 trigger ↔ 唯一面板，trigger 的 `aria-controls` 指向面板，
 * 面板的 `aria-labelledby` 指回活动 trigger。
 * 分屏态：此时没有 tablist，每栏是独立 `tabpanel`，`aria-labelledby` 指向
 * 自己的栏头（栏头承担标签身份，见票 #253）。
 *
 * 两处都从这里取 id：前缀各写一份就会漂移，而漂移的可访问性关联不会报错，
 * 只会安静地失效。
 */

/** 单栏态唯一面板的 id。面板随活动标签换内容但不重挂载，故 id 不随标签变。 */
export const TAB_PANEL_ID = "tab-panel";

/** 标签条 trigger 的 id：面板的 `aria-labelledby` 要指它。 */
export function tabTriggerId(tabId: string): string {
  return `tab-trigger-${tabId}`;
}

/** 分屏栏头的 id：该栏的 `aria-labelledby` 要指它。 */
export function paneHeaderId(tabId: string): string {
  return `pane-header-${tabId}`;
}
