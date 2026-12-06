import { describe, expect, it } from "vitest";

import { DEFAULT_GRID_COLUMNS, GRID_CELL_MIN_PX, columnsForWidth } from "./FileGrid";

describe("网格列数解析（票 #128）", () => {
  it("按单格最小宽度向下取整，至少 1 列", () => {
    expect(columnsForWidth(0)).toBe(1);
    expect(columnsForWidth(-120)).toBe(1);
    expect(columnsForWidth(GRID_CELL_MIN_PX - 1)).toBe(1);
    expect(columnsForWidth(GRID_CELL_MIN_PX)).toBe(1);
    expect(columnsForWidth(GRID_CELL_MIN_PX * 4)).toBe(4);
    expect(columnsForWidth(GRID_CELL_MIN_PX * 4 + 1)).toBe(4);
    expect(columnsForWidth(100_000)).toBe(Math.floor(100_000 / GRID_CELL_MIN_PX));
  });

  it("测不到宽度时的回落列数是合法值（测试替身的确定性契约）", () => {
    expect(DEFAULT_GRID_COLUMNS).toBeGreaterThanOrEqual(1);
  });
});
