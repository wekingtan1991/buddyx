import { describe, expect, it } from "vitest";

import type { DirTarget, OperationEntry } from "../../ipc/contract";
import {
  exceedsShelfLimit,
  freshShelfItems,
  initialShelfState,
  SHELF_MAX_ITEMS,
  shelfReducer,
  type ShelfEntry,
} from "./shelfState";

const target: DirTarget = { rootId: "drive-c", segments: ["Users", "示例"] };
const entry = (id: string, name: string): OperationEntry => ({ id, name });
const shelfItem = (id: string, name: string): ShelfEntry => ({
  source: target,
  entry: entry(id, name),
});

describe("shelfReducer", () => {
  it("appends items to the shelf", () => {
    const next = shelfReducer(initialShelfState, {
      type: "add",
      items: [shelfItem("a", "a.txt")],
    });
    expect(next.entries).toHaveLength(1);
  });

  it("removes an item by index", () => {
    const state = shelfReducer(initialShelfState, {
      type: "add",
      items: [shelfItem("a", "a.txt"), shelfItem("b", "b.txt")],
    });
    const next = shelfReducer(state, { type: "remove", index: 0 });
    expect(next.entries.map((item) => item.entry.name)).toEqual(["b.txt"]);
  });

  it("clears the shelf", () => {
    const state = shelfReducer(initialShelfState, {
      type: "add",
      items: [shelfItem("a", "a.txt")],
    });
    const next = shelfReducer(state, { type: "clear" });
    expect(next.entries).toHaveLength(0);
  });
});

describe("freshShelfItems", () => {
  it("dedupes by entry id", () => {
    const current = [shelfItem("a", "a.txt")];
    const fresh = freshShelfItems(current, target, [entry("a", "a.txt"), entry("b", "b.txt")]);
    expect(fresh.map((item) => item.entry.id)).toEqual(["b"]);
  });

  it("returns nothing when every entry is already collected", () => {
    const current = [shelfItem("a", "a.txt")];
    const fresh = freshShelfItems(current, target, [entry("a", "a.txt")]);
    expect(fresh).toHaveLength(0);
  });
});

describe("exceedsShelfLimit", () => {
  it("enforces the 50-item cap", () => {
    expect(SHELF_MAX_ITEMS).toBe(50);
    expect(exceedsShelfLimit(49, 1)).toBe(false);
    expect(exceedsShelfLimit(49, 2)).toBe(true);
    expect(exceedsShelfLimit(50, 1)).toBe(true);
  });
});
