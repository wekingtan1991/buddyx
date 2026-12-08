import { describe, expect, it } from "vitest";

import { hitTestPanes, resolveDropEffect, toLogicalPoint, type PaneRect } from "./dragIn";

const PANES: PaneRect[] = [
  { tabId: "tab-a", left: 0, top: 0, width: 400, height: 300 },
  { tabId: "tab-b", left: 400, top: 0, width: 400, height: 300 },
];

describe("外部拖入纯逻辑（票 #225）", () => {
  it("toLogicalPoint 按物理像素 / devicePixelRatio 换算；非法缩放按 1 兜底", () => {
    expect(toLogicalPoint({ x: 600, y: 450 }, 1.5)).toEqual({ x: 400, y: 300 });
    expect(toLogicalPoint({ x: 200, y: 100 }, 2)).toEqual({ x: 100, y: 50 });
    expect(toLogicalPoint({ x: 200, y: 100 }, 0)).toEqual({ x: 200, y: 100 });
  });

  it("hitTestPanes 命中覆盖落点的栏；左闭右开边界与空白 miss", () => {
    expect(hitTestPanes(PANES, { x: 100, y: 150 })).toBe("tab-a");
    expect(hitTestPanes(PANES, { x: 500, y: 150 })).toBe("tab-b");
    // 左边界闭、右边界开：恰好压线时归左栏，不出现双命中。
    expect(hitTestPanes(PANES, { x: 400, y: 150 })).toBe("tab-b");
    expect(hitTestPanes(PANES, { x: 800, y: 150 })).toBe(null);
    // 标题栏 / 侧栏区域（列表上方）不命中。
    expect(hitTestPanes(PANES, { x: 100, y: -1 })).toBe(null);
  });

  it("resolveDropEffect：默认复制，Ctrl 按下反转移动（票 #207）", () => {
    expect(resolveDropEffect(false)).toBe("copy");
    expect(resolveDropEffect(true)).toBe("move");
  });
});
