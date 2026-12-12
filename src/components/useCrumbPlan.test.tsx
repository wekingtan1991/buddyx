// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BreadcrumbPlan } from "../features/browser/breadcrumbPlan";
import { useCrumbPlan, type UseCrumbPlanOptions } from "./useCrumbPlan";

const OPTIONS: UseCrumbPlanOptions = {
  overflowLabel: "…",
  itemClass: "text-meta",
  separator: "›",
  separatorClass: "px-0.5",
  gapPx: 4,
};

function Harness({ labels }: { labels: string[] }) {
  const { containerRef, measureRow, plan } = useCrumbPlan(labels, OPTIONS);
  return (
    <>
      <div ref={containerRef} data-testid="container" />
      <span data-testid="plan">{JSON.stringify(plan)}</span>
      {measureRow}
    </>
  );
}

/** 注入段宽：测量行 span 用 data-text 携带文本；容器给一个够宽的值让所有段都显示。 */
function injectWidths(widths: Record<string, number>, containerWidth: number) {
  const offsetSpy = vi
    .spyOn(HTMLElement.prototype, "offsetWidth", "get")
    .mockImplementation(function (this: HTMLElement) {
      return widths[this.dataset.text ?? ""] ?? 10;
    });
  const clientSpy = vi
    .spyOn(HTMLElement.prototype, "clientWidth", "get")
    .mockImplementation(() => containerWidth);
  return () => {
    offsetSpy.mockRestore();
    clientSpy.mockRestore();
  };
}

function readPlan(): BreadcrumbPlan | null {
  return JSON.parse(screen.getByTestId("plan").textContent ?? "null") as BreadcrumbPlan | null;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useCrumbPlan 重测触发（票 #235 第 13 条）", () => {
  it("含换行的单段与两段结构不再撞键，切换后重新结算", async () => {
    // 单段 "a\nb" 宽 400 > 容器 → currentTruncated=true；
    // 两段 "a"/"b" 各宽 30，容器 100 放得下 → currentTruncated=false。
    // 旧实现里两者 join("\n") 都得到 "a\nb"，撞键会跳过重测、plan 停在 true。
    const widths: Record<string, number> = { "a\nb": 400, a: 30, b: 30 };
    const restore = injectWidths(widths, 100);
    try {
      const { rerender } = render(<Harness labels={["a\nb"]} />);
      await waitFor(() => expect(readPlan()?.currentTruncated).toBe(true));

      rerender(<Harness labels={["a", "b"]} />);

      await waitFor(() => {
        expect(readPlan()?.currentTruncated).toBe(false);
      });
    } finally {
      restore();
    }
  });

  it("字体加载完成后再结算一次（fonts.ready）", async () => {
    const holder: { resolve: (() => void) | null } = { resolve: null };
    const ready = new Promise<void>((resolve) => {
      holder.resolve = resolve;
    });
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: { ready },
    });

    // 首帧按回退字体量到 600 > 容器 500 → 当前段被截断；
    // 字体就绪后注入新宽度 40 → 不截断。
    const widths: Record<string, number> = { Users: 600 };
    const restore = injectWidths(widths, 500);
    try {
      render(<Harness labels={["Users"]} />);
      await waitFor(() => expect(readPlan()?.currentTruncated).toBe(true));

      // 字体就绪后改段宽到 40，触发 fonts.ready 的 measure。
      widths.Users = 40;
      holder.resolve?.();
      await waitFor(() => {
        // 当前段独占容器不再截断：measure 读新宽度后 currentTruncated 变 false。
        expect(readPlan()?.currentTruncated).toBe(false);
      });
    } finally {
      restore();
      Reflect.deleteProperty(document, "fonts");
    }
  });
});
