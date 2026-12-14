import { Folder } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";

import type { EntryIcon } from "../ipc/contract";
import type { ColumnView, PaneController } from "../features/browser/useDirectoryBrowser";
import type { ContextMenuRequest } from "./ContextMenu";
import { FileList } from "./FileList";

/** 列宽默认值与边界（CSS px）：168 = 名称列 9rem 下限 + 左右 padding。 */
export const DEFAULT_COLUMN_WIDTH = 300;
export const MIN_COLUMN_WIDTH = 168;
export const MAX_COLUMN_WIDTH = 640;
const RESIZE_STEP = 16;

function clampWidth(width: number): number {
  return Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, width));
}

/**
 * 列视图（票 #126）：每个 pane 内一条水平列链。
 *
 * 活动列始终挂载（键盘焦点 + P0 缓存）；非活动列按 IntersectionObserver
 * 挂载，视口外只留列头 + 骨架。列宽拖拽与 ColumnTier 由 FileList 自己按
 * 实际宽度解析，这里只负责包装与作用域。
 */
export function ColumnsView({
  pane,
  onContextMenuRequest,
  getEntryIcon,
}: {
  pane: PaneController;
  onContextMenuRequest?: (request: ContextMenuRequest) => void;
  getEntryIcon?: (entryId: string) => Promise<EntryIcon>;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const columnRefs = useRef(new Map<string, HTMLDivElement>());
  const [widths, setWidths] = useState<Map<string, number>>(() => new Map());
  const pendingFocusRef = useRef(false);
  const activeIndex = pane.columns.activeIndex;
  const activeKey = pane.columns.items[activeIndex]?.key ?? "";

  // 切列 / 新列：先把目标列滚进视口，再等它的 listbox 挂载后接焦。
  useEffect(() => {
    if (activeKey === "") {
      return;
    }
    columnRefs.current.get(activeKey)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    pendingFocusRef.current = true;
  }, [activeKey]);

  // 加载态没有 listbox：每次渲染重试，直到接上焦点；文本控件 / 弹窗不抢。
  useEffect(() => {
    if (!pendingFocusRef.current) {
      return;
    }
    const key = pane.columns.items[activeIndex]?.key;
    const node = key
      ? columnRefs.current.get(key)?.querySelector<HTMLElement>('[role="listbox"]')
      : null;
    if (!node) {
      return;
    }
    const current = document.activeElement;
    if (
      current instanceof HTMLElement &&
      (current.tagName === "INPUT" ||
        current.tagName === "TEXTAREA" ||
        current.tagName === "SELECT" ||
        current.isContentEditable ||
        current.closest('[role="dialog"], [role="alertdialog"]') !== null ||
        current.closest('[data-view="columns"]') === null)
    ) {
      pendingFocusRef.current = false;
      return;
    }
    node.focus({ preventScroll: true });
    pendingFocusRef.current = false;
  });

  const setVisibleRef = useRef(pane.setColumnVisible);
  useEffect(() => {
    setVisibleRef.current = pane.setColumnVisible;
  }, [pane.setColumnVisible]);
  const handleVisible = useCallback((key: string, visible: boolean) => {
    setVisibleRef.current(key, visible);
  }, []);

  const registerColumn = useCallback((key: string, node: HTMLDivElement | null) => {
    if (node) {
      columnRefs.current.set(key, node);
    } else {
      columnRefs.current.delete(key);
    }
  }, []);

  const setWidth = useCallback((key: string, width: number) => {
    setWidths((previous) => {
      const next = new Map(previous);
      next.set(key, clampWidth(width));
      return next;
    });
  }, []);

  return (
    <div data-view="columns" className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollerRef}
        className="flex min-h-0 flex-1 items-stretch gap-1 overflow-x-auto overflow-y-hidden px-1 pb-1"
      >
        {pane.columns.items.map((column) => (
          <ColumnSurface
            key={column.key}
            column={column}
            scrollRoot={scrollerRef}
            width={widths.get(column.key) ?? DEFAULT_COLUMN_WIDTH}
            onWidthChange={(width) => setWidth(column.key, width)}
            onVisible={handleVisible}
            registerColumn={registerColumn}
            onPrepareContextMenu={(index, row) => pane.prepareColumnContextMenu(index, row)}
            onContextMenuRequest={onContextMenuRequest}
            getEntryIcon={getEntryIcon}
          />
        ))}
      </div>
    </div>
  );
}

function ColumnSurface({
  column,
  scrollRoot,
  width,
  onWidthChange,
  onVisible,
  registerColumn,
  onPrepareContextMenu,
  onContextMenuRequest,
  getEntryIcon,
}: {
  column: ColumnView;
  scrollRoot: RefObject<HTMLDivElement | null>;
  width: number;
  onWidthChange: (width: number) => void;
  onVisible: (key: string, visible: boolean) => void;
  registerColumn: (key: string, node: HTMLDivElement | null) => void;
  onPrepareContextMenu: (index: number, row: number | undefined) => void;
  onContextMenuRequest?: (request: ContextMenuRequest) => void;
  getEntryIcon?: (entryId: string) => Promise<EntryIcon>;
}) {
  const { t } = useTranslation();
  const wrapperRef = useRef<HTMLDivElement>(null);
  // 先挂载再让 IO 纠正：避免首帧骨架闪烁；活动列永远挂载。
  const [visible, setVisible] = useState(true);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
  } | null>(null);

  useEffect(() => {
    registerColumn(column.key, wrapperRef.current);
    return () => registerColumn(column.key, null);
  }, [column.key, registerColumn]);

  // 可见性：活动列恒挂载；非活动列先乐观可见，IO 再纠正。
  useEffect(() => {
    if (column.active) {
      return;
    }
    const node = wrapperRef.current;
    const root = scrollRoot.current;
    onVisible(column.key, true);
    if (!node || typeof IntersectionObserver === "undefined") {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) {
          return;
        }
        setVisible(entry.isIntersecting);
        onVisible(column.key, entry.isIntersecting);
      },
      { root, rootMargin: "0px 120px", threshold: 0 },
    );
    observer.observe(node);
    return () => {
      // 卸载/转活动列不报 false：链变化会裁剪 visibleKeys，活动列恒 P0；
      // 报 false 反而会在「转活动」瞬间把刚接管的页清掉。
      observer.disconnect();
    };
  }, [column.active, column.index, column.key, onVisible, scrollRoot]);

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: width,
    };
  };

  const moveResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag?.pointerId !== event.pointerId) {
      return;
    }
    onWidthChange(drag.startWidth + (event.clientX - drag.startX));
  };

  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) {
      return;
    }
    dragRef.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const resizeByKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      onWidthChange(width - RESIZE_STEP);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      onWidthChange(width + RESIZE_STEP);
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      onWidthChange(DEFAULT_COLUMN_WIDTH);
    }
  };

  return (
    <div
      ref={wrapperRef}
      data-column-index={column.index}
      data-column-key={column.key}
      data-column-active={column.active ? "true" : undefined}
      style={{ width }}
      onMouseDownCapture={(event) => {
        if (event.target instanceof Element && event.target.closest('[role="separator"]')) {
          return;
        }
        column.pane.activate();
      }}
      onFocusCapture={() => column.pane.activate()}
      className={`relative flex h-full min-h-0 shrink-0 flex-col rounded-md border bg-surface ${
        column.active ? "border-accent/60" : "border-border"
      }`}
    >
      <div
        className={`flex h-8 shrink-0 items-center gap-1.5 border-b border-border px-2 text-meta ${
          column.active
            ? "bg-accent-soft/50 text-accent-strong"
            : "bg-surface-raised/70 text-text-muted"
        }`}
      >
        <Folder size={13} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0 truncate" title={column.title}>
          {column.title}
        </span>
      </div>
      {visible || column.active ? (
        <FileList
          pane={column.pane}
          scopeId={column.active ? undefined : `${column.pane.tabId}-col-${column.index}`}
          listLabel={t("browser.columns.listLabel", { name: column.title })}
          listTabIndex={column.active ? 0 : -1}
          highlightIndex={column.expandedIndex}
          viewKind="columns"
          getEntryIcon={getEntryIcon}
          onContextMenuRequest={(request) => {
            if (!column.active) {
              onPrepareContextMenu(column.index, request.index);
              onContextMenuRequest?.({ ...request, preSelected: true });
              return;
            }
            onContextMenuRequest?.(request);
          }}
        />
      ) : (
        <ColumnSkeleton />
      )}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("browser.columns.resize")}
        aria-valuenow={Math.round(width)}
        aria-valuemin={MIN_COLUMN_WIDTH}
        aria-valuemax={MAX_COLUMN_WIDTH}
        tabIndex={column.active ? 0 : -1}
        onMouseDown={(event) => event.stopPropagation()}
        onPointerDown={startResize}
        onPointerMove={moveResize}
        onPointerUp={endResize}
        onPointerCancel={endResize}
        onKeyDown={resizeByKey}
        className="absolute inset-y-0 right-0 w-1 cursor-col-resize rounded-r-md bg-transparent transition-colors duration-[var(--motion-fast)] hover:bg-accent/50 focus-visible:bg-accent-strong focus-visible:outline-none motion-reduce:transition-none"
      />
    </div>
  );
}

function ColumnSkeleton() {
  return (
    <div aria-hidden="true" className="min-h-0 flex-1 space-y-2 p-3">
      {Array.from({ length: 8 }, (_, index) => (
        <div key={index} className="skeleton h-3 rounded" style={{ width: `${70 - index * 6}%` }} />
      ))}
    </div>
  );
}
