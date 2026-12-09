// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Badge } from "./components/ui/Badge";
import { Button } from "./components/ui/Button";
import { Input } from "./components/ui/Input";

/**
 * 票 #243：动效真的接上了 + 系统 `prefers-reduced-motion` 下真的关掉。
 *
 * jsdom 没有真实帧循环，动画值不一定会推进到终点，所以断言不读「动画结束值」，
 * 读两类**同步可见**的信号：
 *
 * - 库版 Button 在非 reduce 时 `initial: { transform: "scale(1)" }` 会立刻写
 *   inline transform；reduce 时 initial 为 undefined，transform 保持空。
 * - 手写件（Input / Badge）在 reduce 时压根不挂 whileHover/whileTap。
 */
function stubMotionPreference(reduce: boolean) {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: query.includes("reduced-motion") ? reduce : false,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("全元素动画接线（票 #243）", () => {
  it("库版 Button 挂载即带 press spring 的起始缩放", () => {
    stubMotionPreference(false);
    render(<Button>确定</Button>);
    const button = screen.getByRole("button", { name: "确定" });

    expect(button.style.transform).toContain("scale(1)");
  });

  it("系统要求减少动效时，Button / Input / Badge 都不再产生 transform 动画", async () => {
    stubMotionPreference(true);
    render(
      <>
        <Button>确定</Button>
        <Input aria-label="过滤" />
        <Badge tone="accent">占位</Badge>
      </>,
    );

    const button = screen.getByRole("button", { name: "确定" });
    const input = screen.getByRole("textbox", { name: "过滤" });
    const badge = screen.getByText("占位");

    expect(button.style.transform).toBe("");
    expect(input.style.transform).toBe("");
    expect(badge.style.transform).toBe("");

    // reduce 下 whileHover/whileTap 是 undefined，交互也不该补出任何 transform。
    fireEvent.pointerEnter(button);
    fireEvent.pointerDown(button);
    fireEvent.pointerEnter(badge);
    fireEvent.pointerDown(input);

    await waitFor(() => {
      expect(button.style.transform).toBe("");
      expect(input.style.transform).toBe("");
      expect(badge.style.transform).toBe("");
    });
  });
});
