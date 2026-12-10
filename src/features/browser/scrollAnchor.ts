import { PAGE_SIZE, type CachedPage } from "./browserState";

/**
 * 视口锚点：刷新前视口顶部那条可见行对应的条目 id（票 #158）。
 *
 * 行号在插行后会整体后移，拿行号做锚点会让同一像素位置显示另一条目；
 * id 才是用户眼中「停在原地」的那一项。`intraRowPx` 保留半行滚动量，
 * 让同一像素位置对应的条目完全不漂移。
 */
export interface ScrollAnchor {
  entryId: string;
  row: number;
  intraRowPx: number;
}

/** 从当前滚动位置取锚点；行未加载（骨架屏）时不建立锚点。 */
export function captureScrollAnchor(
  pages: ReadonlyMap<number, CachedPage>,
  scrollTop: number,
  rowHeight: number,
): ScrollAnchor | null {
  if (!Number.isFinite(scrollTop) || !Number.isFinite(rowHeight) || rowHeight <= 0) {
    return null;
  }
  const row = Math.max(0, Math.floor(scrollTop / rowHeight));
  const page = pages.get(Math.floor(row / PAGE_SIZE));
  const entry = page?.entries[row % PAGE_SIZE];
  if (!entry) {
    return null;
  }
  return {
    entryId: entry.id,
    row,
    intraRowPx: Math.max(0, Math.min(rowHeight - 1, Math.round(scrollTop - row * rowHeight))),
  };
}

/**
 * 在新快照里找回锚点条目，返回它应处的 scrollTop。
 *
 * 找不到（被删掉 / 未加载）返回 null：调用方保持原滚动位置，不猜一个新位置。
 */
export function resolveAnchoredScroll(
  pages: ReadonlyMap<number, CachedPage>,
  anchor: ScrollAnchor,
  rowHeight: number,
): number | null {
  for (const [pageIndex, page] of pages) {
    const base = pageIndex * PAGE_SIZE;
    for (let index = 0; index < page.entries.length; index += 1) {
      if (page.entries[index]?.id === anchor.entryId) {
        return (base + index) * rowHeight + anchor.intraRowPx;
      }
    }
  }
  return null;
}
