/**
 * 全局测试预算（票 #181）。
 *
 * `waitFor` 默认 `asyncUtilTimeout: 1000ms` 是按空载机器定的：本机残留进程或
 * CI 共享 runner 一旦抢 CPU，等一次 React 状态翻转/一次异步分页就会超时，
 * 表现成「随机某条 aria/focus 断言失败」。放宽到 5s 只改等待上限，
 * 不改断言、不放水、不加重试——真回归依然会红，只是不再被机器噪声误判。
 */
import { configure } from "@testing-library/react";

configure({ asyncUtilTimeout: 5_000 });

/**
 * jsdom 缺 Radix 依赖的浏览器 API（票 #240）。
 * 只在带 DOM 的测试环境补齐：纯逻辑用例跑 node 环境，没有 Element / MouseEvent。
 * 只补缺失项：用例自行 stub 的替身（如 FileList.test.tsx 的 ResizeObserver，
 * App.grid.test.tsx 依赖的「无 ResizeObserver」前提）优先级更高，不被这里覆盖。
 */
if (typeof globalThis.Element !== "undefined") {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class implements ResizeObserver {
      observe(): void {
        // jsdom 无布局，回调留空；需要真实宽度的用例自行 stub。
      }
      unobserve(): void {
        // 同上。
      }
      disconnect(): void {
        // 同上。
      }
    };
  }

  const elementPrototype = globalThis.Element.prototype;
  if (typeof elementPrototype.hasPointerCapture !== "function") {
    elementPrototype.hasPointerCapture = () => false;
  }
  if (typeof elementPrototype.setPointerCapture !== "function") {
    elementPrototype.setPointerCapture = () => undefined;
  }
  if (typeof elementPrototype.releasePointerCapture !== "function") {
    elementPrototype.releasePointerCapture = () => undefined;
  }
  if (typeof elementPrototype.scrollIntoView !== "function") {
    elementPrototype.scrollIntoView = () => undefined;
  }
  if (typeof globalThis.PointerEvent === "undefined") {
    globalThis.PointerEvent = class extends globalThis.MouseEvent {
      readonly pointerId = 1;
      readonly pointerType = "mouse";
      readonly isPrimary = true;
    } as unknown as typeof PointerEvent;
  }
}
