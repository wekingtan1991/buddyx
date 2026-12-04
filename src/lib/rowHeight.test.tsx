// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import snapshot from "../../tools/design/tokens.generated.json";
import { CSS_ROW_HEIGHT, readRowHeight } from "./rowHeight";
import { useRowHeight } from "./useRowHeight";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** jsdom 不解析自定义属性；按真实 getComputedStyle 契约返回 --row-height。 */
function stubRowHeight(valueFor: (element: Element) => string) {
  vi.stubGlobal("getComputedStyle", (element: Element) => ({
    getPropertyValue: (property: string) => (property === "--row-height" ? valueFor(element) : ""),
  }));
}

describe("行高单一真相源", () => {
  it("默认值来自 App.css 生成的令牌快照，落在 36–40px 区间", () => {
    expect(CSS_ROW_HEIGHT).toBeGreaterThanOrEqual(snapshot.densities.compact);
    expect(CSS_ROW_HEIGHT).toBeLessThanOrEqual(snapshot.densities.spacious);
  });

  it("从元素计算样式读取 --row-height，读不到时回落生成值", () => {
    const node = document.createElement("div");
    stubRowHeight(() => `${snapshot.densities.spacious}px`);
    expect(readRowHeight(node)).toBe(snapshot.densities.spacious);
    vi.unstubAllGlobals();
    expect(readRowHeight(null)).toBe(CSS_ROW_HEIGHT);
  });

  it("密度 class 变化时 hook 重新读取令牌", async () => {
    stubRowHeight(
      (element) =>
        `${element.className.includes("density-spacious") ? snapshot.densities.spacious : snapshot.densities.comfortable}px`,
    );
    function Probe({ density }: { density: string }) {
      const ref = useRef<HTMLDivElement>(null);
      const height = useRowHeight(ref);
      return (
        <div ref={ref} className={density} data-height={height}>
          probe
        </div>
      );
    }
    const { container, rerender } = render(<Probe density="density-comfortable" />);
    const node = container.firstElementChild as HTMLElement;
    await waitFor(() => expect(node.dataset.height).toBe(String(snapshot.densities.comfortable)));
    rerender(<Probe density="density-spacious" />);
    await waitFor(() => expect(node.dataset.height).toBe(String(snapshot.densities.spacious)));
  });
});
