import { act } from "@testing-library/react";

/**
 * 排空挂载期被动副作用（181 号票 / #324 统一）。
 *
 * 列表就绪的 `findByText` / `findByRole` 只保证 DOM 到位，不保证挂载期那些
 * 落位 effect 已经跑完。慢机或并发负载下它们会「晚一拍」执行，把测试刚写下的
 * 状态覆写掉——滚动位置被 `useScrollRestore` 复位、焦点被 `useFocusOnReady`
 * 抢走，红的是时序而不是被测行为。
 *
 * 在「模拟用户输入」之前调一次，把待执行 effect 与微任务排干，让测试观察到的
 * 是稳定态。它只消抖，不放宽断言：真实回归照样红。
 */
export async function flushEffects(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
