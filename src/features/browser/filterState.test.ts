import { describe, expect, it } from "vitest";

import { filterReducer, initialFilterState, normalizeFilter } from "./filterState";

describe("当前目录过滤状态机", () => {
  it("击键只改草稿，不改变已生效的过滤结果", () => {
    const typed = filterReducer(initialFilterState, { type: "draft", text: "报告" });

    expect(typed.draft).toBe("报告");
    expect(typed.applied).toBe("");
  });

  it("提交把草稿转正并去掉首尾空白", () => {
    const typed = filterReducer(initialFilterState, { type: "draft", text: "  报告 q4  " });
    const applied = filterReducer(typed, { type: "commit" });

    expect(applied.applied).toBe("报告 q4");
    expect(applied.draft).toBe("  报告 q4  ");
    expect(normalizeFilter("  报告 q4  ")).toBe("报告 q4");
  });

  it("草稿没变时提交是空操作（不触发重拉 10 万条）", () => {
    const typed = filterReducer(initialFilterState, { type: "draft", text: "a" });
    const applied = filterReducer(typed, { type: "commit" });

    expect(filterReducer(applied, { type: "commit" })).toBe(applied);
  });

  it("Esc 清空过滤并把焦点交还列表", () => {
    const typed = filterReducer(initialFilterState, { type: "draft", text: "报告" });
    const applied = filterReducer(typed, { type: "commit" });
    const cleared = filterReducer(applied, { type: "clear" });

    expect(cleared.draft).toBe("");
    expect(cleared.applied).toBe("");
    expect(cleared.exitNonce).toBe(applied.exitNonce + 1);
  });

  it("空过滤下按 Esc 不产生多余的状态变化", () => {
    expect(filterReducer(initialFilterState, { type: "clear" })).toBe(initialFilterState);
  });

  it("换目录清空过滤但不抢焦点", () => {
    const typed = filterReducer(initialFilterState, { type: "draft", text: "报告" });
    const applied = filterReducer(typed, { type: "commit" });
    const reset = filterReducer(applied, { type: "reset" });

    expect(reset.draft).toBe("");
    expect(reset.applied).toBe("");
    expect(reset.exitNonce).toBe(applied.exitNonce);
  });

  it("Ctrl+F 每次自增聚焦请求，Enter 请求回到列表", () => {
    const focused = filterReducer(filterReducer(initialFilterState, { type: "focus" }), {
      type: "focus",
    });
    expect(focused.focusNonce).toBe(2);

    const back = filterReducer(focused, { type: "listFocus" });
    expect(back.exitNonce).toBe(focused.exitNonce + 1);
  });
});
