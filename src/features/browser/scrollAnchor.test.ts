import { describe, expect, it } from "vitest";

import type { EntrySummary } from "../../ipc/contract";
import { PAGE_SIZE, type CachedPage } from "./browserState";
import { captureScrollAnchor, resolveAnchoredScroll } from "./scrollAnchor";

const ROW = 38;

function makeEntry(id: string): EntrySummary {
  return {
    id,
    name: id,
    kind: "file",
    sizeBytes: 1,
    modifiedAtMs: null,
    label: null,
    isPlaceholder: false,
    isSymlink: false,
  };
}

function pages(names: string[], generation = 1): Map<number, CachedPage> {
  return new Map([
    [
      0,
      {
        generation,
        entries: names.map((name) => makeEntry(name)),
      },
    ],
  ]);
}

describe("同目录刷新的视口锚点（票 #158）", () => {
  it("记住视口首行的条目 id 与行内像素偏移", () => {
    const anchor = captureScrollAnchor(pages(["a", "b", "c"]), ROW * 2 + 7, ROW);
    expect(anchor).toEqual({ entryId: "c", row: 2, intraRowPx: 7 });
  });

  it("视口顶部行还没加载时不建立锚点", () => {
    expect(captureScrollAnchor(new Map(), 300, ROW)).toBeNull();
  });

  it("上方插行后按 id 找回条目，同一像素位置不漂移", () => {
    const before = pages(["a.txt", "b.txt", "c.txt"]);
    const anchor = captureScrollAnchor(before, 2 * ROW + 5, ROW);
    expect(anchor?.entryId).toBe("c.txt");

    // 新快照在顶部插了一行：同一条目从第 2 行挪到第 3 行。
    const after = pages(["inserted.txt", "a.txt", "b.txt", "c.txt"], 2);
    expect(resolveAnchoredScroll(after, anchor!, ROW)).toBe(3 * ROW + 5);
  });

  it("锚点条目已删除时不猜位置", () => {
    const anchor = captureScrollAnchor(pages(["a", "b", "c"]), ROW + 5, ROW);
    expect(resolveAnchoredScroll(pages(["x", "y", "z"]), anchor!, ROW)).toBeNull();
  });

  it("锚点移到下一页也能找回（分页窗口上限内）", () => {
    const first = Array.from({ length: PAGE_SIZE }, (_, index) => makeEntry(`f-${index}`));
    const before = new Map<number, CachedPage>([[0, { entries: first, generation: 1 }]]);
    const anchor = captureScrollAnchor(before, (PAGE_SIZE - 1) * ROW, ROW);
    expect(anchor?.entryId).toBe(`f-${PAGE_SIZE - 1}`);

    const after = new Map<number, CachedPage>([
      [0, { entries: [makeEntry("inserted"), ...first.slice(0, PAGE_SIZE - 1)], generation: 2 }],
      [1, { entries: [first[PAGE_SIZE - 1]], generation: 2 }],
    ]);
    expect(resolveAnchoredScroll(after, anchor!, ROW)).toBe(PAGE_SIZE * ROW);
  });
});
