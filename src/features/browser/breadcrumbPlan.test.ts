import { describe, expect, it } from "vitest";

import { planBreadcrumb } from "./breadcrumbPlan";

/** 构造 n 段、每段 w px 的面包屑宽度（0 = 根，n-1 = 当前段）。 */
function widths(n: number, w: number): number[] {
  return Array.from({ length: n }, () => w);
}

describe("planBreadcrumb（票 177）", () => {
  it("空间富余：全部可见，无折叠菜单", () => {
    const plan = planBreadcrumb(widths(4, 60), 400, 30);
    expect(plan).toEqual({ visibleFrom: 0, showMenu: false, currentTruncated: false });
  });

  it("当前段优先：先折叠最远的祖先（含根），最近的祖先保留", () => {
    // 预算 198：当前 60 + 祖先2 60 + 祖先1 60 = 180 放得下，根(60)折叠；
    // 第二轮预留菜单后放不下祖先1，回吐为只剩祖先2。
    const plan = planBreadcrumb(widths(4, 60), 200, 30);
    expect(plan).toEqual({ visibleFrom: 2, showMenu: true, currentTruncated: false });
  });

  it("从最近祖先向根方向填充，不做半段截断", () => {
    // 预算 398：当前 100 → 祖先2 → 祖先1（各 100），根放不下整段折叠。
    const plan = planBreadcrumb(widths(4, 100), 400, 40);
    expect(plan).toEqual({ visibleFrom: 1, showMenu: true, currentTruncated: false });
  });

  it("恰好卡在安全余量边界：全显且不出现折叠菜单", () => {
    // 4 × 60 = 240，容器 242 = 240 + 安全余量 2 → 恰好全放得下。
    const plan = planBreadcrumb(widths(4, 60), 242, 30);
    expect(plan).toEqual({ visibleFrom: 0, showMenu: false, currentTruncated: false });
  });

  it("祖先全部折叠仍放不下：当前段自身截断", () => {
    const plan = planBreadcrumb(widths(3, 100), 80, 30);
    expect(plan).toEqual({ visibleFrom: 2, showMenu: true, currentTruncated: true });
  });

  it("单段超宽：截断当前段且无菜单（无祖先可折叠）", () => {
    const plan = planBreadcrumb([300], 200, 30);
    expect(plan).toEqual({ visibleFrom: 0, showMenu: false, currentTruncated: true });
  });

  it("仅根 + 当前段：空间够就都显示", () => {
    const plan = planBreadcrumb([60, 80], 200, 30);
    expect(plan).toEqual({ visibleFrom: 0, showMenu: false, currentTruncated: false });
  });

  it("边界：减去安全余量后刚好放不下的那一段折叠", () => {
    // 2 段 ×100：容器 202 = 100 + 100 + 2 → 放得下；201 → 差 1px，根折叠。
    expect(planBreadcrumb([100, 100], 202, 30)).toEqual({
      visibleFrom: 0,
      showMenu: false,
      currentTruncated: false,
    });
    expect(planBreadcrumb([100, 100], 201, 30).visibleFrom).toBe(1);
    expect(planBreadcrumb([100, 100], 201, 30).showMenu).toBe(true);
  });

  it("深路径（20 层）只保留放得下的最近祖先链", () => {
    // 第一轮预算 450 容当前 + 8 祖先；第二轮扣菜单 40 后回吐为 7 个。
    const plan = planBreadcrumb(widths(20, 50), 452, 40);
    expect(plan.visibleFrom).toBe(12);
    expect(plan.showMenu).toBe(true);
    expect(plan.currentTruncated).toBe(false);
  });

  it("0 宽按未测量处理：全显（jsdom 首帧口径，真实渲染不会出现）", () => {
    const plan = planBreadcrumb(widths(3, 100), 0, 30);
    expect(plan).toEqual({ visibleFrom: 0, showMenu: false, currentTruncated: false });
  });

  it("空面包屑：零值计划", () => {
    expect(planBreadcrumb([], 200, 30)).toEqual({
      visibleFrom: 0,
      showMenu: false,
      currentTruncated: false,
    });
  });
});
