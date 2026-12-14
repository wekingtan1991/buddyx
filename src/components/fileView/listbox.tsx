import type { MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";

import type { BrowserState } from "../../features/browser/browserState";

/** 列表状态；六个状态码逐一给视觉，不再用同一张居中灰字糊过去。 */
export type ListStatus =
  "loading" | "bootFailed" | "noRoots" | "loadFailed" | "empty" | "noMatches";

/**
 * 状态面板的前景色 / 背景色成对取自令牌；深浅两色由 App.css 的媒体查询统一覆盖。
 * 对比度逐对实测见 docs/reports/对比度实测-票13b.md。
 */
export const STATUS_PANEL: Record<ListStatus, string> = {
  loading: "border-border bg-surface-2 text-text-muted",
  bootFailed: "border-danger bg-danger-soft text-danger",
  noRoots: "border-border-strong bg-surface-2 text-text-muted",
  loadFailed: "border-danger bg-danger-soft text-danger",
  empty: "border-border bg-surface-2 text-text-muted",
  noMatches: "border-warning bg-warning-soft text-warning",
};

/** 条目行的 DOM id：aria-activedescendant 与列表、网格共用同一套命名（票 128）。 */
export function rowId(index: number, scope?: string): string {
  return scope ? `${scope}-entry-row-${index}` : `entry-row-${index}`;
}

/** 列表区域的状态码；返回 `null` 表示可以渲染行。 */
export function resolveStatus(state: BrowserState): ListStatus | null {
  if (state.boot === "loading") {
    return "loading";
  }
  if (state.boot === "failed") {
    return "bootFailed";
  }
  if (state.history.length === 0) {
    return "noRoots";
  }
  if (state.phase === "loading" && state.total === 0) {
    return "loading";
  }
  if (state.phase === "error" && state.total === 0) {
    return "loadFailed";
  }
  if (state.total === 0) {
    // 有过滤词时空目录另有说法：错说「文件夹为空」会让用户以为找错了地方。
    return state.filter.applied === "" ? "empty" : "noMatches";
  }
  return null;
}

/** 可见行号覆盖的页里有没有失败页（票 #34）。 */
export function hasFailedPage(
  failedPages: ReadonlySet<number>,
  firstPage: number,
  lastPage: number,
): boolean {
  if (failedPages.size === 0) {
    return false;
  }
  for (let page = firstPage; page <= lastPage; page += 1) {
    if (failedPages.has(page)) {
      return true;
    }
  }
  return false;
}

/**
 * 失败页横幅（票 #34 第 9 项，#273 抽共享）：分屏里非活动栏过去没有任何反馈，
 * 失败页被桶挡死只剩骨架屏。这条错误就在该栏内容上方，重试只作用于本栏。
 */
export function PageFailedBanner({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div
      role="alert"
      className="flex shrink-0 items-center gap-3 border-b border-danger bg-danger-soft px-3 py-1.5 text-meta text-danger"
    >
      <span className="min-w-0 truncate">{t("browser.state.pageFailed")}</span>
      <button
        type="button"
        onClick={onRetry}
        className="ml-auto shrink-0 rounded border border-danger px-2 py-0.5 transition-colors duration-[var(--motion-fast)] hover:bg-surface-3 motion-reduce:transition-none"
      >
        {t("browser.error.retry")}
      </button>
    </div>
  );
}

/**
 * 滚动容器的 listbox 语义属性（票 128 / #273）：列表与网格共用同一份。
 * ref / className（焦点环）/ onScroll（行高换算）是两个视图各自的差异，由视图自持。
 */
export function listboxProps({
  label,
  tabId,
  scopeId,
  cursor,
  dragOver,
  tabIndex = 0,
  onContextMenu,
}: {
  /** aria-label 的本地化文案。 */
  label: string;
  tabId: string;
  /** 列视图的非活动列用独立 DOM 作用域，避免行 id / 容器标记串列。 */
  scopeId?: string;
  /** 当前光标行号；非 null 时挂 aria-activedescendant。 */
  cursor: number | null;
  /** 是否正被内部跨栏拖拽悬停。 */
  dragOver: boolean;
  /** 非活动列不可 Tab 到；列表 / 网格保持默认 0。 */
  tabIndex?: number;
  /** 容器级右键监听（由视图经 makePaneContextMenu 装配）。 */
  onContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => void;
}) {
  return {
    role: "listbox" as const,
    "aria-label": label,
    "aria-multiselectable": true,
    "aria-activedescendant": cursor !== null ? rowId(cursor, scopeId) : undefined,
    "data-pane-tab-id": scopeId ?? tabId,
    "data-drag-over": dragOver || undefined,
    tabIndex,
    onContextMenu,
  };
}
