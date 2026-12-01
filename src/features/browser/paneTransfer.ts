import type { PaneDropPayload } from "./useDirectoryBrowser";

/**
 * 跨栏拖拽的自定义 MIME 类型：载荷只有逻辑标识（源目录 + 条目 id），
 * 不夹带路径字符串（coding-standards §7）。
 */
export const PANE_DRAG_TYPE = "application/x-buddyx-pane-transfer";

export function encodePaneDragPayload(payload: PaneDropPayload): string {
  return JSON.stringify(payload);
}

/** 解析拖放载荷；非本应用的拖放或损坏数据一律按「无可拖内容」处理。 */
export function parsePaneDragPayload(raw: string | null): PaneDropPayload | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as PaneDropPayload;
    if (parsed?.source && typeof parsed.sourceTabId === "string" && Array.isArray(parsed.entries)) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}
