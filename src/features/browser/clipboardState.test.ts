import { describe, expect, it } from "vitest";

import type { EntrySummary } from "../../ipc/contract";
import {
  clipboardMatchesTarget,
  clipboardReducer,
  initialClipboardState,
  toOperationEntries,
} from "./clipboardState";

const source = { rootId: "drive-c", segments: ["Users"] };
const destination = { rootId: "drive-c", segments: ["Users", "归档"] };

const entry: EntrySummary = {
  id: "handle-1",
  name: "报告.txt",
  kind: "file",
  sizeBytes: 12,
  modifiedAtMs: 0,
  label: null,
  isPlaceholder: false,
  isSymlink: false,
};

describe("文件操作剪贴板", () => {
  it("复制只保留条目 id 与名称，不带路径字段", () => {
    const state = clipboardReducer(initialClipboardState, {
      type: "copy",
      source,
      selection: { entries: toOperationEntries([entry]), range: null },
    });

    expect(state.payload).toEqual({
      kind: "copy",
      source,
      entries: [{ id: "handle-1", name: "报告.txt" }],
      range: null,
    });
    expect(JSON.stringify(state.payload)).not.toContain("path");
  });

  it("剪切记录 move 类型，粘贴后据此清空剪贴板", () => {
    const state = clipboardReducer(initialClipboardState, {
      type: "cut",
      source,
      selection: { entries: toOperationEntries([entry]), range: null },
    });

    expect(state.payload?.kind).toBe("move");
    const cleared = clipboardReducer(state, { type: "clear" });
    expect(cleared.payload).toBeNull();
  });

  it("跨未加载页时记住视图行号区间而不是条目", () => {
    const range = {
      start: 0,
      end: 99_999,
      expectedTotal: 100_000,
      expectedRevision: "a1a1a1a1a1a1a1a1",
      sort: { key: "name" as const, direction: "asc" as const },
      filter: null,
    };
    const state = clipboardReducer(initialClipboardState, {
      type: "copy",
      source,
      selection: { entries: [], range },
    });

    expect(state.payload?.entries).toEqual([]);
    expect(state.payload?.range).toEqual(range);
  });

  it("每次变更递增 nonce，供 UI 感知剪贴板更新", () => {
    const once = clipboardReducer(initialClipboardState, {
      type: "copy",
      source,
      selection: { entries: [], range: null },
    });
    const twice = clipboardReducer(once, { type: "clear" });

    expect(once.nonce).toBe(1);
    expect(twice.nonce).toBe(2);
  });

  it("只在源与目标逻辑相同时报告同目录", () => {
    const payload = clipboardReducer(initialClipboardState, {
      type: "copy",
      source,
      selection: { entries: [], range: null },
    }).payload;

    expect(clipboardMatchesTarget(payload, source)).toBe(true);
    expect(clipboardMatchesTarget(payload, destination)).toBe(false);
    expect(clipboardMatchesTarget(null, source)).toBe(false);
  });
});
