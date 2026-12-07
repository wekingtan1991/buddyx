import { describe, expect, it } from "vitest";

import {
  destinationInsideDraggedEntries,
  INITIAL_PANE_DRAG_STATE,
  paneDragReducer,
  PANE_DRAG_THRESHOLD_PX,
  resolvePaneDragEffect,
} from "./paneDrag";

const USERS = { rootId: "drive-c", segments: ["Users"] };
const USERS_DOCS = { rootId: "drive-c", segments: ["Users", "docs"] };
const UNC_SHARE = { rootId: "unc-nas", segments: [] };

describe("resolvePaneDragEffect（#207 规则 1/2，唯一判定点）", () => {
  const base = { sourceRootId: "drive-c", destRootId: "drive-c" };

  it("同卷无修饰键 = 移动，跨卷无修饰键 = 复制", () => {
    expect(resolvePaneDragEffect({ ...base, ctrlKey: false, shiftKey: false })).toBe("move");
    expect(
      resolvePaneDragEffect({
        sourceRootId: "drive-c",
        destRootId: "unc-nas",
        ctrlKey: false,
        shiftKey: false,
      }),
    ).toBe("copy");
  });

  it("Ctrl 强制复制（同卷/跨卷都一样）", () => {
    expect(resolvePaneDragEffect({ ...base, ctrlKey: true, shiftKey: false })).toBe("copy");
    expect(
      resolvePaneDragEffect({
        sourceRootId: "drive-c",
        destRootId: "unc-nas",
        ctrlKey: true,
        shiftKey: false,
      }),
    ).toBe("copy");
  });

  it("Shift 强制移动（跨卷也不例外）", () => {
    expect(
      resolvePaneDragEffect({
        sourceRootId: "drive-c",
        destRootId: "unc-nas",
        ctrlKey: false,
        shiftKey: true,
      }),
    ).toBe("move");
    expect(resolvePaneDragEffect({ ...base, ctrlKey: false, shiftKey: true })).toBe("move");
  });

  it("Ctrl+Shift 同按优先复制（与 Windows 资源管理器一致）", () => {
    expect(resolvePaneDragEffect({ ...base, ctrlKey: true, shiftKey: true })).toBe("copy");
  });
});

describe("destinationInsideDraggedEntries（#207 拖进自身子目录拒绝）", () => {
  const payload = {
    source: USERS,
    entries: [
      { id: "dir-docs", name: "docs" },
      { id: "file-a", name: "a.txt" },
    ],
  };

  it("目标在被拖目录的子树内 → true", () => {
    expect(
      destinationInsideDraggedEntries(
        { rootId: "drive-c", segments: ["Users", "docs", "deep"] },
        payload,
      ),
    ).toBe(true);
  });

  it("目标 == 被拖目录本身 → true（与后端 is_destination_inside_source 的 equal 用例同口径）", () => {
    expect(destinationInsideDraggedEntries(USERS_DOCS, payload)).toBe(true);
  });

  it("目标 == 源目录本身 → false（同目录另案静默，不算子树）", () => {
    expect(destinationInsideDraggedEntries(USERS, payload)).toBe(false);
  });

  it("兄弟目录 / 无关目录 → false", () => {
    expect(
      destinationInsideDraggedEntries(
        { rootId: "drive-c", segments: ["Users", "pictures"] },
        payload,
      ),
    ).toBe(false);
    expect(
      destinationInsideDraggedEntries({ rootId: "drive-c", segments: ["Windows"] }, payload),
    ).toBe(false);
  });

  it("跨根（不同卷）→ false（子树防线由后端物理判定兜底）", () => {
    expect(destinationInsideDraggedEntries(UNC_SHARE, payload)).toBe(false);
  });

  it("同名前缀但层级不齐 → false", () => {
    expect(
      destinationInsideDraggedEntries(
        { rootId: "drive-c", segments: ["Users", "docs"] },
        {
          source: { rootId: "drive-c", segments: ["Users", "docs"] },
          entries: [{ id: "x", name: "deep" }],
        },
      ),
    ).toBe(false);
  });
});

describe("paneDragReducer（状态机）", () => {
  const payload = {
    sourceTabId: "tab-1",
    source: USERS,
    entries: [{ id: "file-a", name: "a.txt" }],
    range: null,
  };
  const press = {
    type: "press" as const,
    pointerId: 1,
    payload,
    point: { x: 10, y: 10 },
    modifiers: { ctrlKey: false, shiftKey: false },
  };
  const move = (x: number, y: number, pointerId = 1) => ({
    type: "pointerMove" as const,
    pointerId,
    point: { x, y },
    modifiers: { ctrlKey: false, shiftKey: false },
  });

  it("idle 收指针移动不动；press 后未过阈值保持 pressing", () => {
    expect(paneDragReducer(INITIAL_PANE_DRAG_STATE, move(40, 40))).toBe(INITIAL_PANE_DRAG_STATE);
    const pressed = paneDragReducer(INITIAL_PANE_DRAG_STATE, press);
    expect(pressed.phase).toBe("pressing");
    const nudged = paneDragReducer(pressed, move(10 + PANE_DRAG_THRESHOLD_PX, 10));
    expect(nudged.phase).toBe("pressing");
    expect(nudged.pointer).toEqual({ x: 10 + PANE_DRAG_THRESHOLD_PX, y: 10 });
  });

  it("位移超过阈值进入 dragging，end 归位", () => {
    const pressed = paneDragReducer(INITIAL_PANE_DRAG_STATE, press);
    const dragging = paneDragReducer(pressed, move(30, 11));
    expect(dragging.phase).toBe("dragging");
    expect(paneDragReducer(dragging, { type: "end" })).toBe(INITIAL_PANE_DRAG_STATE);
  });

  it("第二个指针不接管；非本指针的移动被忽略", () => {
    const pressed = paneDragReducer(INITIAL_PANE_DRAG_STATE, press);
    expect(paneDragReducer(pressed, { ...press, pointerId: 2 })).toBe(pressed);
    expect(paneDragReducer(pressed, move(40, 40, 2))).toBe(pressed);
  });

  it("hover 只在拖拽态记账", () => {
    const pressed = paneDragReducer(INITIAL_PANE_DRAG_STATE, press);
    expect(paneDragReducer(pressed, { type: "hover", tabId: "tab-2" })).toBe(pressed);
    const dragging = paneDragReducer(pressed, move(30, 11));
    expect(paneDragReducer(dragging, { type: "hover", tabId: "tab-2" }).hoveredPaneTabId).toBe(
      "tab-2",
    );
  });
});
