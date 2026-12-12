// @vitest-environment jsdom

import { describe, expect, it } from "vitest";

import { collectMarqueeHits, hitIndices, isMarqueeSeedTarget, marqueeRect } from "./marquee";

describe("框选纯逻辑（票 #237）", () => {
  it("空白起手判定：条目行与骨架行不seed，其余滚动容器内容可 seed", () => {
    expect(isMarqueeSeedTarget(null)).toBe(false);
    expect(isMarqueeSeedTarget(document.createElement("div"))).toBe(true);

    const row = document.createElement("div");
    row.dataset.entryIndex = "3";
    expect(isMarqueeSeedTarget(row)).toBe(false);
    const inside = document.createElement("span");
    row.append(inside);
    expect(isMarqueeSeedTarget(inside)).toBe(false);

    const skeleton = document.createElement("div");
    skeleton.dataset.skeleton = "true";
    expect(isMarqueeSeedTarget(skeleton)).toBe(false);
  });

  it("矩形归一化：拖往任何方向都得到左上/右下", () => {
    expect(marqueeRect({ x: 10, y: 20 }, { x: 30, y: 40 })).toEqual({
      left: 10,
      top: 20,
      right: 30,
      bottom: 40,
    });
    expect(marqueeRect({ x: 30, y: 40 }, { x: 10, y: 20 })).toEqual({
      left: 10,
      top: 20,
      right: 30,
      bottom: 40,
    });
  });

  it("命中计算：矩形与已渲染条目相交才命中，返回命中的元素与其行号", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const rows: HTMLElement[] = [];
    for (let index = 0; index < 4; index += 1) {
      const row = document.createElement("div");
      row.dataset.entryIndex = String(index);
      container.append(row);
      rows.push(row);
    }
    // jsdom 无布局：逐行 stub 视口矩形，行高 20、竖排。
    rows.forEach((row, index) => {
      row.getBoundingClientRect = () =>
        ({ left: 0, top: index * 20, right: 100, bottom: index * 20 + 20 }) as DOMRect;
    });

    const hits = collectMarqueeHits(container, { left: 5, top: 25, right: 50, bottom: 45 });
    // 矩形盖住第 1、2 行（10–30 / 30–50），与第 0 行（0–20）只在 25 无交、
    // 与第 3 行（60–80）无交。
    expect(hitIndices(hits)).toEqual([1, 2]);

    // 贴边不算命中：矩形底边恰在行顶。
    expect(
      hitIndices(collectMarqueeHits(container, { left: 5, top: 40, right: 50, bottom: 60 })),
    ).toEqual([2]);

    container.remove();
  });

  it("非整数 data-entry-index 的元素不算命中", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const row = document.createElement("div");
    row.dataset.entryIndex = "abc";
    container.append(row);
    row.getBoundingClientRect = () => ({ left: 0, top: 0, right: 100, bottom: 20 }) as DOMRect;
    expect(
      hitIndices(collectMarqueeHits(container, { left: 0, top: 0, right: 50, bottom: 10 })),
    ).toEqual([]);
    container.remove();
  });
});
