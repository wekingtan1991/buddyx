/**
 * WebView2 保留键的输入框内拦截（票 #144）。
 *
 * F5 / Ctrl+R 的整页重载与 Alt+←/→ 的历史后退是 WebView2 的默认行为；
 * 全局键盘 handler（`features/browser/keyboard.ts`）对这些键的 preventDefault
 * 都挂在冒泡链上，文本输入框一旦 stopPropagation 它就收不到——输入框里按
 * F5 = 整个 renderer 重载，标签、选区、滚动与操作订阅全部丢失。想阻断冒泡
 * 的输入框必须自己把这几颗保留键拦下。
 *
 * 返回 true 表示已拦（调用方处理完直接 return）；false 表示放行。
 * 键位口径与全局 handler 一致：Ctrl+R 不含 Ctrl+Alt+R（后者不是重载键位）。
 */
export function preventWebViewReloadKeys(event: {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  preventDefault: () => void;
}): boolean {
  const reload =
    event.key === "F5" || (event.ctrlKey && !event.altKey && event.key.toLowerCase() === "r");
  const history = event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight");
  if (!reload && !history) {
    return false;
  }
  event.preventDefault();
  return true;
}
