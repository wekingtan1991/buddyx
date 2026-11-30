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
  isPlaceholder: false,
};

describe("文件操作剪贴板", () => {
  it("复制只保留条目 id 与名称，不带路径字段", () => {
    const state = clipboardReducer(initialClipboardState, {
      type: "copy",
      source,
      entries: toOperationEntries([entry]),
    });

    expect(state.payload).toEqual({
      kind: "copy",
      source,
      entries: [{ id: "handle-1", name: "报告.txt" }],
    });
    expect(JSON.stringify(state.payload)).not.toContain("path");
  });

  it("剪切记录 move 类型，粘贴后据此清空剪贴板", () => {
    const state = clipboardReducer(initialClipboardState, {
      type: "cut",
      source,
      entries: toOperationEntries([entry]),
    });

    expect(state.payload?.kind).toBe("move");
    const cleared = clipboardReducer(state, { type: "clear" });
    expect(cleared.payload).toBeNull();
  });

  it("每次变更递增 nonce，供 UI 感知剪贴板更新", () => {
    const once = clipboardReducer(initialClipboardState, {
      type: "copy",
      source,
      entries: [],
    });
    const twice = clipboardReducer(once, { type: "clear" });

    expect(once.nonce).toBe(1);
    expect(twice.nonce).toBe(2);
  });

  it("只在源与目标逻辑相同时报告同目录", () => {
    const payload = clipboardReducer(initialClipboardState, {
      type: "copy",
      source,
      entries: [],
    }).payload;

    expect(clipboardMatchesTarget(payload, source)).toBe(true);
    expect(clipboardMatchesTarget(payload, destination)).toBe(false);
    expect(clipboardMatchesTarget(null, source)).toBe(false);
  });
});
