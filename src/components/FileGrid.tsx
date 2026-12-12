import { useVirtualizer } from "@tanstack/react-virtual";
import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";

import type { EntryIcon, EntrySummary, EntryThumbnail } from "../ipc/contract";
import { entryAt, isIndexSelected, PAGE_SIZE, targetKey } from "../features/browser/browserState";
import { useEntryEntrance } from "../features/browser/useEntryEntrance";
import { usePaneDrag } from "../features/browser/paneDragContext";
import type { PaneController, RenameTarget } from "../features/browser/useDirectoryBrowser";
import { CSS_GRID_ROW_HEIGHT, readGridRowHeight } from "../lib/rowHeight";
import type { ContextMenuRequest } from "./ContextMenu";
import { EntryGlyph, EntryNameCell } from "./fileView/EntryNameCell";
import {
  PageFailedBanner,
  STATUS_PANEL,
  hasFailedPage,
  listboxProps,
  resolveStatus,
  rowId,
} from "./fileView/listbox";
import { useContainerWidth } from "./fileView/useContainerWidth";
import { useFocusOnReady, useScrollRestore } from "./fileView/useScrollRestore";
import { makePaneContextMenu, makePressStart } from "./fileView/paneInteractions";
import { useMarquee } from "./fileView/useMarquee";
import { useVisibleMedia } from "./fileView/useVisibleMedia";
import { Badge } from "./ui/Badge";

/** 网格单格最小宽度（CSS px）：列数 = floor(容器内宽 / 该值)，至少 1 列。 */
export const GRID_CELL_MIN_PX = 112;

/**
 * 测不到容器宽度时的回落列数（jsdom 无 ResizeObserver / 首帧未回调）。
 * 同时是网格测试的确定性契约：测试替身不触发测量，列数恒为该值。
 */
export const DEFAULT_GRID_COLUMNS = 4;

/** 由容器内宽解析列数；非正宽度（含 0）至少给 1 列。 */
export function columnsForWidth(width: number): number {
  return Math.max(1, Math.floor(width / GRID_CELL_MIN_PX));
}

/**
 * 网格行高令牌读给 TanStack Virtual；CSS 是唯一真相源，JS 只读不算。
 * 网格行高不随密度档位变化，读取一次即可，无需观测 class。
 */
function useGridRowHeight(ref: RefObject<HTMLElement | null>): number {
  const [height, setHeight] = useState(CSS_GRID_ROW_HEIGHT);

  useEffect(() => {
    const element = ref.current;
    if (!element) {
      return;
    }
    setHeight(readGridRowHeight(element));
  }, [ref]);

  return height;
}

/**
 * FileGrid 渲染一个分屏栏的网格视图（票 128）：第二套虚拟化与键盘模型。
 *
 * 虚拟化按「网格行」切窗：每行渲染 columns 个格，虚拟器只持可见行（ADR-0005
 * 可见窗口语义与列表一致，前端不持全量、10 万项仍走分页枚举）。缩略图只为
 * 可见条目请求，复用 #58 的取图命令与 LRU/像素预算，不新增 IPC。
 *
 * 键盘行列导航的 delta 在 useDirectoryBrowser 按本组件上抛的列数换算；
 * 选区 / 打开 / 重命名 / 复制粘贴 / 删除全部走 PaneController 同一套语义。
 *
 * 与列表共用的状态码、宽度观测、取图、滚动/焦点落位、失败页横幅、
 * listbox 属性、指针起手与右键装配收在 `fileView/`（票 #273）；
 * 本文件只保留网格独有的列数解析、行高读取与行列虚拟化。
 */
export function FileGrid({
  pane,
  onContextMenuRequest,
  getEntryIcon,
  getEntryThumbnail,
  thumbnailClearNonce = 0,
  thumbnailReloadNonce = 0,
  onColumnsChange,
}: {
  pane: PaneController;
  onContextMenuRequest?: (request: ContextMenuRequest) => void;
  /** 票 #14：按条目 id 取 Shell 图标；不传时名称行保持类型映射字形。 */
  getEntryIcon?: (entryId: string) => Promise<EntryIcon>;
  /** 票 #59/#128：按条目 id 取 Shell 缩略图；不传时大图区显示类型映射字形。 */
  getEntryThumbnail?: (entryId: string) => Promise<EntryThumbnail>;
  /** 最小化 / 持续失焦后像素清空的自增序号。 */
  thumbnailClearNonce?: number;
  /** 恢复前台后重新取图的自增序号。 */
  thumbnailReloadNonce?: number;
  /** 列数解析结果上抛：全局键盘命令按活动栏的列数做行列导航。 */
  onColumnsChange?: (tabId: string, columns: number) => void;
}) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const containerWidth = useContainerWidth(sectionRef);
  const gridRowHeight = useGridRowHeight(sectionRef);
  const columns = containerWidth === null ? DEFAULT_GRID_COLUMNS : columnsForWidth(containerWidth);
  const { state, tabId, trackScroll } = pane;
  const drag = usePaneDrag();
  // pane 对象每次渲染都是新引用；effect 里经 ref 取最新回调（与列表同机制）。
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const status = resolveStatus(state);
  const paneTargetKey = pane.target ? targetKey(pane.target) : "";
  /** 票 #243：本栏已挂载过的条目 id；滚动复用卡片据此不重播进场动画。 */
  const seenEntriesRef = useRef(new Set<string>());

  // 列数上抛：App 的全局键盘命令按活动栏的列数做行列导航（票 128）。
  // 回调经 ref 取最新值，依赖数组只留真正触发上报的稳定值。
  const onColumnsChangeRef = useRef(onColumnsChange);
  onColumnsChangeRef.current = onColumnsChange;
  useEffect(() => {
    onColumnsChangeRef.current?.(tabId, columns);
  }, [tabId, columns]);

  // 虚拟列表靠 hook 自身的订阅驱动重渲染，不依赖本组件被记忆化，因此豁免
  // incompatible-library 规则（与列表同一豁免理由）。
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: Math.ceil(state.total / columns),
    getScrollElement: () => scrollRef.current,
    estimateSize: () => gridRowHeight,
    overscan: 4,
    getItemKey: (index) => entryAt(state.pages, index * columns)?.id ?? `grid-row-${index}`,
  });

  const virtualItems = virtualizer.getVirtualItems();
  // 票 #14 / #59：只为可见窗口取图；离屏格不请求、不占前端位图展示表。
  const visibleIds: string[] = [];
  for (const item of virtualItems) {
    const first = item.index * columns;
    const last = Math.min(state.total, first + columns);
    for (let index = first; index < last; index += 1) {
      const id = entryAt(state.pages, index)?.id;
      if (id !== undefined) {
        visibleIds.push(id);
      }
    }
  }
  const { iconUrls, thumbnailUrls } = useVisibleMedia({
    getEntryIcon,
    getEntryThumbnail,
    visibleIds,
    // 网格大图区是否取图：给了取图命令才启用（列表的可选缩略图列语义不同）。
    thumbnailsEnabled: getEntryThumbnail !== undefined,
    thumbnailClearNonce,
    thumbnailReloadNonce,
  });
  const firstVisible = virtualItems.length > 0 ? virtualItems[0].index * columns : 0;
  const lastVisible =
    virtualItems.length > 0
      ? Math.min(state.total - 1, (virtualItems[virtualItems.length - 1].index + 1) * columns - 1)
      : 0;
  const { ensurePages, retryNonce } = pane;
  // 可见格覆盖的页里有没有拉不回来的页（与列表同口径，票 #34 第 9 项）。
  const visiblePageFailed = hasFailedPage(
    state.failedPages,
    Math.floor(firstVisible / PAGE_SIZE),
    Math.floor(lastVisible / PAGE_SIZE),
  );

  useEffect(() => {
    ensurePages(firstVisible, lastVisible, state.generation);
    // generation 变化（含同目录刷新）会让旧页过期：不重跑 effect 的话，
    // 可见窗口会一直显示旧页，直到用户滚到别的页才触发重取（票 #74）。
  }, [ensurePages, firstVisible, lastVisible, retryNonce, state.generation]);

  // 只有键盘导航发来的意图才滚动：选区/鼠标选中只改选区，不挪视口（票 #73）。
  // 网格按「行」滚动：光标所在格的行号 = floor(格序号 / 列数)。
  const revealRef = useRef({ tabId, nonce: state.scrollToCursorNonce });
  useEffect(() => {
    if (revealRef.current.tabId !== tabId) {
      revealRef.current = { tabId, nonce: state.scrollToCursorNonce };
      return;
    }
    if (revealRef.current.nonce === state.scrollToCursorNonce) {
      return;
    }
    revealRef.current.nonce = state.scrollToCursorNonce;
    if (state.cursor !== null) {
      virtualizer.scrollToIndex(Math.floor(state.cursor / columns), { align: "auto" });
    }
  }, [state.scrollToCursorNonce, state.cursor, tabId, columns, virtualizer]);

  // 滚动落位收在共享 useScrollRestore（票 #74 / 181 号票 / #273），与列表同一份。
  // 视图模式切换视为换布局：FileGrid 全新挂载，initialTargetKey 传 ""，
  // 首跑即「布局已变」落回顶部；选区与光标保持不变（票 128）。
  useScrollRestore({
    status,
    tabId,
    targetKey: paneTargetKey,
    initialTargetKey: "",
    sortKey: state.sort.key,
    sortDirection: state.sort.direction,
    filterApplied: state.filter.applied,
    rowHeight: gridRowHeight,
    scrollRef,
    paneRef,
    virtualizer,
  });

  // 首次出现 / 切目录的抢焦点与过滤框「焦点交还列表」的接焦，收在共享
  // useFocusOnReady（181 号票 / 2026-12-02 评审），与列表同一组守卫。
  const exitNonce = state.filter.exitNonce;
  useFocusOnReady({
    status,
    active: pane.active,
    exitNonce,
    targetKey: paneTargetKey,
    scrollRef,
  });

  /** 指针拖拽起手（票 203 D 路线）：共享工厂装配，列表与网格同一份守卫。 */
  const handlePressStart = makePressStart({
    drag,
    target: pane.target,
    renaming: pane.renaming,
    state,
    tabId,
  });

  // 空白框选（票 #237）：与拖拽共用阈值，条目/空白落点分支互斥。
  const { seedPointerDown, overlayRef } = useMarquee({ pane, scrollRef });

  /** 右键只挂在网格容器上：未渲染的格没有监听，也不触发分页加载。 */
  const handleContextMenu = makePaneContextMenu({
    onContextMenuRequest,
    tabId: pane.tabId,
    scrollRef,
  });

  return (
    <section
      ref={sectionRef}
      data-view="grid"
      data-grid-columns={columns}
      className="density-comfortable flex min-h-0 flex-1 flex-col"
    >
      {status ? (
        <div className="grid min-h-0 flex-1 place-items-center px-6 py-4">
          <div
            data-status={status}
            className={`inline-flex max-w-full items-center gap-2 rounded-md border px-3 py-2 text-meta ${STATUS_PANEL[status]}`}
          >
            <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-current" />
            <span className="min-w-0 text-center">{t(`browser.state.${status}`)}</span>
          </div>
        </div>
      ) : (
        <>
          {visiblePageFailed ? <PageFailedBanner onRetry={pane.retryPages} /> : null}
          <div
            ref={scrollRef}
            onPointerDown={seedPointerDown}
            onScroll={(event) => trackScroll(event.currentTarget.scrollTop / gridRowHeight)}
            className={`list-scroll min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-strong ${
              pane.dragOver ? "ring-2 ring-inset ring-accent-strong bg-accent-soft/40" : ""
            }`}
            {...listboxProps({
              label: t("browser.list.label"),
              tabId: pane.tabId,
              cursor: state.cursor,
              dragOver: pane.dragOver,
              onContextMenu: handleContextMenu,
            })}
          >
            <div
              style={{
                height: virtualizer.getTotalSize(),
                position: "relative",
                width: "100%",
              }}
            >
              {virtualItems.map((item) => {
                const first = item.index * columns;
                const last = Math.min(state.total, first + columns);
                return (
                  <div
                    key={item.key}
                    role="presentation"
                    className="grid items-stretch gap-1 px-1 py-1"
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: item.size,
                      transform: `translateY(${item.start}px)`,
                      gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                    }}
                  >
                    {Array.from({ length: last - first }, (_, cellOffset) => {
                      const index = first + cellOffset;
                      const entry = entryAt(state.pages, index);
                      if (!entry) {
                        return (
                          <div
                            key={`skeleton-${index}`}
                            aria-hidden="true"
                            data-skeleton="true"
                            className="flex flex-col items-center gap-1 rounded-md px-1.5 py-1.5"
                          >
                            <div className="skeleton size-14 rounded" />
                            <div className="skeleton h-3 w-4/5 rounded" />
                          </div>
                        );
                      }
                      return (
                        <EntryCell
                          key={entry.id}
                          entry={entry}
                          iconUrl={iconUrls.get(entry.id)}
                          thumbnailUrl={thumbnailUrls.get(entry.id)}
                          index={index}
                          total={state.total}
                          selected={isIndexSelected(state, index)}
                          seenEntries={seenEntriesRef.current}
                          renaming={pane.renaming}
                          onRenameCommit={pane.commitRename}
                          onRenameCancel={pane.cancelRename}
                          onPressCell={(event) => handlePressStart(index, entry, event)}
                          onSelect={(extend, toggle) => {
                            // Ctrl+点击逐项增删（票 #229）；Shift 同按仍走区段扩展。
                            if (toggle && !extend) {
                              pane.toggleIndex(index);
                            } else {
                              pane.selectIndex(index, extend);
                            }
                            scrollRef.current?.focus();
                          }}
                          onOpen={() => pane.openIndex(index)}
                        />
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
          {/* 框选矩形（票 #237）：坐标由 useMarquee 直写，React 不参与逐帧更新。 */}
          <div
            ref={overlayRef}
            aria-hidden="true"
            data-marquee="true"
            className="pointer-events-none fixed z-40 hidden rounded-sm border border-accent-strong bg-accent-soft/40"
          />
        </>
      )}
    </section>
  );
}

/**
 * 网格单格：大图区（缩略图或类型字形）+ 名称行 + 徽标。
 *
 * 选区 / 打开 / 重命名 / 拖拽的语义与列表行逐项一致（票 128 验收）；
 * 无缩略图 / 取图失败一律显示类型映射字形，绝不闪空块（票 #59 红线）。
 */
function EntryCell({
  entry,
  iconUrl,
  thumbnailUrl,
  index,
  total,
  selected,
  seenEntries,
  renaming,
  onRenameCommit,
  onRenameCancel,
  onPressCell,
  onSelect,
  onOpen,
}: {
  entry: EntrySummary;
  /** Shell 图标 data URL；缺省 / 降级时名称行渲染类型映射字形。 */
  iconUrl: string | undefined;
  /** Shell 缩略图 data URL；缺省 / 降级时大图区渲染类型映射字形（不空块）。 */
  thumbnailUrl: string | undefined;
  index: number;
  total: number;
  selected: boolean;
  /** 票 #243：本栏已挂载过的条目 id 集合，决定这一格是否播进场动画。 */
  seenEntries: Set<string>;
  renaming: RenameTarget | null;
  onRenameCommit: (name: string) => Promise<void>;
  onRenameCancel: () => void;
  onPressCell: (event: ReactPointerEvent) => void;
  /** `toggle` = Ctrl+点击：逐项增删离散选区（票 #229）；Shift 同按时优先区段扩展。 */
  onSelect: (extend: boolean, toggle: boolean) => void;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const editing = renaming?.id === entry.id;
  const entering = useEntryEntrance(entry.id, seenEntries);

  return (
    <div
      id={rowId(index)}
      role="option"
      aria-selected={selected}
      aria-posinset={index + 1}
      aria-setsize={total}
      data-entry-index={index}
      tabIndex={-1}
      onPointerDown={(event) => {
        // 编辑态里的按下属于输入框：不起手拖拽、也不抢焦点。
        if (!editing) {
          onPressCell(event);
        }
      }}
      onClick={(event) => {
        // 编辑态里的点击属于输入框：不抢焦点、也不改选区。
        if (editing) {
          return;
        }
        onSelect(event.shiftKey, event.ctrlKey || event.metaKey);
      }}
      onDoubleClick={() => {
        if (!editing) {
          onOpen();
        }
      }}
      className={`flex min-w-0 cursor-default flex-col items-center gap-1 overflow-hidden rounded-md border border-transparent px-1.5 py-1.5 text-meta transition-[background-color,border-color,color] duration-[var(--motion-fast)] hover:bg-surface-hover aria-selected:border-accent aria-selected:bg-selection aria-selected:text-accent-strong [&[data-marquee-hit]]:border-accent [&[data-marquee-hit]]:bg-selection [&[data-marquee-hit]]:text-accent-strong motion-reduce:transition-none ${
        entering ? "row-enter" : undefined
      }`}
    >
      {/* 大图区：缩略图按原始比例居中；字形放大到同一区域，不闪空块。 */}
      {editing ? null : (
        <div className="flex h-14 w-full shrink-0 items-center justify-center">
          {thumbnailUrl ? (
            <img
              data-shell-thumbnail="true"
              src={thumbnailUrl}
              alt=""
              aria-hidden="true"
              draggable={false}
              className="max-h-14 max-w-full rounded object-contain"
            />
          ) : (
            <EntryGlyph
              kind={entry.kind}
              className={
                entry.kind === "directory"
                  ? "h-14 w-14 text-accent-strong"
                  : "h-14 w-14 text-text-muted"
              }
            />
          )}
        </div>
      )}
      <div className="flex min-w-0 w-full items-center gap-1">
        <EntryNameCell
          entry={entry}
          iconUrl={iconUrl}
          editing={editing}
          onRenameCommit={onRenameCommit}
          onRenameCancel={onRenameCancel}
        />
      </div>
      {/* 占位文件保留标识（GLOSSARY）；徽标独立成行，窄格下不与名称抢宽。 */}
      {!editing && (entry.isSymlink || entry.isPlaceholder) ? (
        <div className="flex w-full shrink-0 justify-center gap-1">
          {entry.isSymlink ? <Badge tone="neutral">{t("browser.symlinkBadge")}</Badge> : null}
          {entry.isPlaceholder ? (
            <Badge tone="accent">{t("browser.placeholderBadge")}</Badge>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
