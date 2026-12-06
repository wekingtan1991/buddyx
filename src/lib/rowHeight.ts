import tokenSnapshot from "../../tools/design/tokens.generated.json";

/**
 * 行高令牌名；CSS 是唯一真相源，这里只读不算。
 * 首帧 / jsdom 回退值由 tools/design/ingest.mjs 从 App.css 生成到 src/ 外的 JSON 快照。
 */
const ROW_HEIGHT_PROPERTY = "--row-height";
/** 网格行高令牌名（票 #128）；同样由 App.css 生成、ingest 落快照。 */
const GRID_ROW_HEIGHT_PROPERTY = "--grid-row-height";

export const CSS_ROW_HEIGHT = tokenSnapshot.rowHeight;
export const CSS_GRID_ROW_HEIGHT = tokenSnapshot.gridRowHeight;

/** 从元素计算样式读取行高；读不到时回落到从 CSS 生成的默认值。 */
export function readRowHeight(element: Element | null): number {
  const raw = element ? getComputedStyle(element).getPropertyValue(ROW_HEIGHT_PROPERTY) : "";
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : CSS_ROW_HEIGHT;
}

/** 从元素计算样式读取网格行高；读不到时回落到从 CSS 生成的默认值。 */
export function readGridRowHeight(element: Element | null): number {
  const raw = element ? getComputedStyle(element).getPropertyValue(GRID_ROW_HEIGHT_PROPERTY) : "";
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : CSS_GRID_ROW_HEIGHT;
}
