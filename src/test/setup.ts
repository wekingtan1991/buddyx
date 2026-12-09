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

  /**
   * 票 #243：Animate UI 的 `useShouldReduceMotion` 用
   * `useSyncExternalStore` 订阅 `matchMedia("(prefers-reduced-motion: reduce)")`，
   * 本机 jsdom 未实现 matchMedia 时整棵动画树直接崩在渲染期。
   * 默认「不减少动效」；需要 reduce 语义的用例自己 stub 这份实现。
   */
  if (typeof globalThis.matchMedia !== "function") {
    globalThis.matchMedia = (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }) as MediaQueryList;
  }

  /**
   * 票 #243：Animate UI 的菜单在打开时用 Web Animations API 给菜单项做 stagger
   * （`row.animate(...)`），jsdom 没有 `Element.prototype.animate`，菜单一打开就
   * `TypeError: row.animate is not a function`。这里补一个不做视觉变换的替身：
   * `finished` 立即 resolve，样式由断言另行读取——测试要的是语义与结构，不是帧。
   */
  if (typeof elementPrototype.animate !== "function") {
    elementPrototype.animate = (() => ({
      finished: Promise.resolve(),
      cancel: () => undefined,
      finish: () => undefined,
      pause: () => undefined,
      play: () => undefined,
      currentTime: 0,
      playState: "finished",
      effect: { getComputedTiming: () => ({ endTime: 0 }) },
    })) as unknown as Element["animate"];
  }
  if (typeof elementPrototype.getAnimations !== "function") {
    elementPrototype.getAnimations = () => [];
  }
}
