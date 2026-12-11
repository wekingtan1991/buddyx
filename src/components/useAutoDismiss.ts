import { useEffect, useRef } from "react";

/**
 * 自动消失的唯一时长（票 #178）：干净终态的进度卡片与 status / success 提示共用，
 * 不允许各处各写一个数字。
 */
export const AUTO_DISMISS_MS = 5000;

/**
 * 到点回调一次的倒计时。
 *
 * `paused` 为真（悬停 / 焦点在通知栈内 / 窗口不可见）时不计时，恢复后**从头**再计；
 * `active` 变假即撤销计时。回调走 ref，重渲染不会重置已经在走的倒计时。
 */
export function useAutoDismiss(
  active: boolean,
  paused: boolean,
  onDismiss: () => void,
  ms: number = AUTO_DISMISS_MS,
): void {
  const onDismissRef = useRef(onDismiss);

  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  useEffect(() => {
    if (!active || paused) {
      return;
    }
    const timer = window.setTimeout(() => onDismissRef.current(), ms);
    return () => window.clearTimeout(timer);
  }, [active, ms, paused]);
}
