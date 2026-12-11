import { useVirtualizer } from "@tanstack/react-virtual";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";

import type { EntryIcon, EntryKind, EntrySummary, EntryThumbnail, SortKey } from "../ipc/contract";
import { useEntryIcons } from "../features/browser/useEntryIcons";
import { useEntryThumbnails } from "../features/browser/useEntryThumbnails";
import {
  entryAt,
  isIndexSelected,
  PAGE_SIZE,
  targetKey,
  type BrowserState,
} from "../features/browser/browserState";
import { paneDragSelection } from "../features/browser/paneDrag";
import { captureScrollAnchor, resolveAnchoredScroll } from "../features/browser/scrollAnchor";
import { usePaneDrag } from "../features/browser/paneDragContext";
import { useEntryEntrance } from "../features/browser/useEntryEntrance";
import type { PaneController, RenameTarget } from "../features/browser/useDirectoryBrowser";
import { ArrowDown, ArrowUp } from "lucide-react";

import { extensionOf, formatModified, formatSize } from "../lib/format";
import { useRowHeight } from "../lib/useRowHeight";
import type { ContextMenuRequest } from "./ContextMenu";
import { Badge } from "./ui/Badge";
import { Input } from "./ui/Input";

/**
 * 窄栏档位（票 #93）：按单栏内容宽度收列，顺序固定 类型 → 大小 → 修改日期，
 * 名称列永不隐藏。栅格模板表头与数据行共用，保证两者对齐。
 */
type ColumnTier = "full" | "hide-kind" | "hide-kind-size" | "name-only";

/** 档位阈值（单栏内容宽度，CSS px）：≥560 全显；420–560 收类型；360–420 再收大小；<360 只留名称。 */
const TIER_FULL_MIN = 560;
const TIER_NO_KIND_MIN = 420;
const TIER_NO_SIZE_MIN = 360;

export function tierForWidth(width: number): ColumnTier {
  if (width >= TIER_FULL_MIN) {
    return "full";
  }
  if (width >= TIER_NO_KIND_MIN) {
    return "hide-kind";
  }
  if (width >= TIER_NO_SIZE_MIN) {
    return "hide-kind-size";
  }
  return "name-only";
}

/** 每个档位下各列是否可见；表头与行都读这同一份记录，禁止两套条件渲染。 */
const TIER_VISIBILITY: Record<ColumnTier, Record<SortKey, boolean>> = {
  full: { name: true, modified: true, kind: true, size: true },
  "hide-kind": { name: true, modified: true, kind: false, size: true },
  "hide-kind-size": { name: true, modified: true, kind: false, size: false },
  "name-only": { name: true, modified: false, kind: false, size: false },
};

/**
 * 名称列保 9rem 下限的最窄栏宽（CSS px）：9rem=144px + 左右 px-3 共 24px = 168px。
 * ≥168px 各档名称列不低于 144px；<168px 为拍板③极窄档：放开下限到 0，名称以 truncate
 * 省略号缩略（图标 + 部分文字 + 省略号仍可见），不做横向滚动、不隐藏名称。
 */
const NAME_FLOOR_MIN_PX = 168;

/** 各档固定列轨道（名称轨道由 floorName 决定下限，排在首位）。 */
const TIER_TRACKS: Record<ColumnTier, string[]> = {
  full: ["9.5rem", "6.5rem", "5.5rem"],
  "hide-kind": ["9.5rem", "5.5rem"],
  "hide-kind-size": ["9.5rem"],
  "name-only": [],
};

/** 表头 / 骨架 / 行共用的同一份栅格解析结果（票 103）。 */
export interface GridTracks {
  /**
   * 保留 #93 既有结构断言读取的任意值类形态；Tailwind v4 JIT 抓不到运行时拼接，
   * 它不生成 CSS、也不参与布局，真实轨道只认下面的 style。
   */
  className: string;
  style: CSSProperties;
}

/**
 * 由档位和名称下限解析轨道（票 103）。
 * 运行时拼接的 `grid-cols-[...]` 不会被 Tailwind 生成，必须以内联
 * gridTemplateColumns 落地，否则 computed 值为单列、列标签竖排。
 */
export function gridTracks(
  tier: ColumnTier,
  floorName: boolean,
  thumbnailsEnabled = false,
): GridTracks {
  const nameTrack = floorName ? "minmax(9rem,1fr)" : "minmax(0,1fr)";
  // 缩略图列默认关闭；开启时前置固定轨道，表头 / 行 / 骨架共用同一份解析结果。
  const tracks = [...(thumbnailsEnabled ? ["2.5rem"] : []), nameTrack, ...TIER_TRACKS[tier]];
  return {
    className: `grid grid-cols-[${tracks.join("_")}] items-center gap-3`,
    style: { gridTemplateColumns: tracks.join(" ") },
  };
}

const COLUMNS: { key: SortKey; labelKey: string; alignRight?: boolean }[] = [
  { key: "name", labelKey: "browser.columns.name" },
  { key: "modified", labelKey: "browser.columns.modified" },
  { key: "kind", labelKey: "browser.columns.kind" },
  { key: "size", labelKey: "browser.columns.size", alignRight: true },
];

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

/**
 * 观察容器内宽；jsdom 无 ResizeObserver 时返回 null，档位回落全显（既有测试形态）。
 * 与下列几个纯渲染辅助件一并导出给网格视图复用（票 128）：第二套虚拟化
 * 与列表共用同一份状态码、字形与焦点守卫，避免两套口径漂移。
 */
export function useContainerWidth(ref: RefObject<HTMLElement | null>): number | null {
  const [width, setWidth] = useState<number | null>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        setWidth(entry.contentRect.width);
      }
    });
    observer.observe(node);
    setWidth(node.clientWidth);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/**
 * FileList 渲染一个分屏栏：状态与动作都来自该栏的 PaneController。
 * 右键请求上抛给 App 统一绑定命令，FileList 只负责从已渲染行取逻辑标识。
 */
export function FileList({
  pane,
  onContextMenuRequest,
  getEntryIcon,
  getEntryThumbnail,
  thumbnailsEnabled = false,
  thumbnailClearNonce = 0,
  thumbnailReloadNonce = 0,
}: {
  pane: PaneController;
  onContextMenuRequest?: (request: ContextMenuRequest) => void;
  /** 票 #14：按条目 id 取 Shell 图标；不传时保持类型映射字形（测试/无图标环境）。 */
  getEntryIcon?: (entryId: string) => Promise<EntryIcon>;
  /** 票 #59：按条目 id 取 Shell 缩略图；可选列关闭时不传。 */
  getEntryThumbnail?: (entryId: string) => Promise<EntryThumbnail>;
  /** 票 #59：列表可选缩略图列，默认关闭（用户拍板）。 */
  thumbnailsEnabled?: boolean;
  /** 最小化 / 持续失焦后像素清空的自增序号。 */
  thumbnailClearNonce?: number;
  /** 恢复前台后重新取图的自增序号。 */
  thumbnailReloadNonce?: number;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? "zh-CN";
  const scrollRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const containerWidth = useContainerWidth(sectionRef);
  const rowHeight = useRowHeight(sectionRef);
  // 滚动位置在 scrollTopMapRef 里存「行单位」而非像素：密度切换前后同一个数
  // 落到同一行，换标签还原时才不会漂到无关行（票 #66）。下面读写两端换算。
  // 测不到宽度（jsdom / 观测未回调）时回落全显，避免一上来就收列。
  const tier: ColumnTier = containerWidth === null ? "full" : tierForWidth(containerWidth);
  const visibility = TIER_VISIBILITY[tier];
  // 极窄档（<168px）放开名称下限；其余档保 9rem。
  const floorName = containerWidth === null || containerWidth >= NAME_FLOOR_MIN_PX;
  const grid = gridTracks(tier, floorName, thumbnailsEnabled);
  const { state, tabId, trackScroll } = pane;
  const drag = usePaneDrag();
  // pane 对象每次渲染都是新引用；effect 里经 ref 取最新回调，
  // 依赖数组只留真正触发还原的稳定值。
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const status = resolveStatus(state);
  const paneTargetKey = pane.target ? targetKey(pane.target) : "";
  /** 票 #243：本栏已挂载过的条目 id；滚动复用行据此不重播进场动画。 */
  const seenEntriesRef = useRef(new Set<string>());

  // 虚拟列表靠 hook 自身的订阅驱动重渲染，不依赖本组件被记忆化（React Compiler
  // 尚未接线），因此豁免 incompatible-library 规则。
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: state.total,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 16,
    getItemKey: (index) => entryAt(state.pages, index)?.id ?? `placeholder-${index}`,
  });

  const virtualItems = virtualizer.getVirtualItems();
  // 票 #14：只为可见窗口取图；离屏行不请求、不占前端位图展示表。
  const visibleIds = virtualItems
    .map((item) => entryAt(state.pages, item.index)?.id)
    .filter((id): id is string => id !== undefined);
  const iconUrls = useEntryIcons(getEntryIcon, visibleIds);
  const thumbnailUrls = useEntryThumbnails(
    getEntryThumbnail,
    visibleIds,
    thumbnailsEnabled,
    thumbnailClearNonce,
    thumbnailReloadNonce,
  );
  const firstVisible = virtualItems.length > 0 ? virtualItems[0].index : 0;
  const lastVisible = virtualItems.length > 0 ? virtualItems[virtualItems.length - 1].index : 0;
  const { ensurePages, retryNonce } = pane;
  // 可见窗口里有没有拉不回来的页（票 #34 第 9 项）。只按可见行号判断：
  // 屏幕外的失败页等滚到那里再说，不该让每栏天天挂着一条错误。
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

  // 只有键盘导航发来的意图才滚动：全选/鼠标选中只改选区，不该挪动视口（票 #73）。
  // nonce 随标签各自计数；换标签时只更新基线，不把另一个标签的请求带进来。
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
      virtualizer.scrollToIndex(state.cursor, { align: "auto" });
    }
  }, [state.scrollToCursorNonce, state.cursor, tabId, virtualizer]);

  /**
   * 同目录刷新的视口锚点（票 #158）：换代瞬间记住视口顶部那条行的条目 id
   * 与行内像素偏移；新页到达后按 id 找回它并重新落位。上方插行时行号会
   * 整体后移，只保留 scrollTop 会让同一像素位置换成另一条目。
   *
   * 导航 / 改排序 / 改过滤 / 换标签的换代不落锚：那些场景本来就该回顶或还原
   * 该标签自己的位置，由下面的 layout effect 负责。
   */
  const anchorViewRef = useRef({
    tabId,
    targetKey: paneTargetKey,
    sortKey: state.sort.key,
    sortDirection: state.sort.direction,
    filter: state.filter.applied,
    generation: state.generation,
  });
  const anchorRef = useRef<{
    tabId: string;
    generation: number;
    anchor: NonNullable<ReturnType<typeof captureScrollAnchor>>;
  } | null>(null);
  useEffect(() => {
    const previous = anchorViewRef.current;
    anchorViewRef.current = {
      tabId,
      targetKey: paneTargetKey,
      sortKey: state.sort.key,
      sortDirection: state.sort.direction,
      filter: state.filter.applied,
      generation: state.generation,
    };
    if (
      previous.generation === state.generation ||
      previous.tabId !== tabId ||
      previous.targetKey !== paneTargetKey ||
      previous.sortKey !== state.sort.key ||
      previous.sortDirection !== state.sort.direction ||
      previous.filter !== state.filter.applied
    ) {
      return;
    }
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    const anchor = captureScrollAnchor(state.pages, node.scrollTop, rowHeight);
    if (anchor) {
      anchorRef.current = { tabId, generation: state.generation, anchor };
    }
  }, [
    paneTargetKey,
    rowHeight,
    state.filter.applied,
    state.generation,
    state.pages,
    state.sort.direction,
    state.sort.key,
    tabId,
  ]);

  // 锚点兑现：只在同代新页里找得到那条 id 时落位，找不到就保持原状。
  useEffect(() => {
    const pending = anchorRef.current;
    if (!pending) {
      return;
    }
    if (pending.tabId !== tabId || pending.generation !== state.generation || status !== null) {
      return;
    }
    // 旧页在换代瞬间还留在原位，先等本代的新页落地再对账，否则会在旧页上
    // 「找到」锚点并把它当成已兑现。
    const anchorPage = state.pages.get(Math.floor(pending.anchor.row / PAGE_SIZE));
    if (anchorPage?.generation !== state.generation) {
      return;
    }
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    const target = resolveAnchoredScroll(state.pages, pending.anchor, rowHeight);
    if (target === null) {
      return;
    }
    anchorRef.current = null;
    if (Math.abs(node.scrollTop - target) < 1) {
      return;
    }
    node.scrollTop = target;
    virtualizer.scrollToOffset(target);
    paneRef.current.trackScroll(target / rowHeight);
  }, [rowHeight, state.generation, state.pages, status, tabId, virtualizer]);

  // 换目录/排序/过滤词回到顶部；同标签的同目录刷新沿用当前滚动位置，换标签
  // 则还原该标签上次离开时的位置。列表只有换目录的加载态才会卸载，所以必须
  // 等新的滚动容器就位（status 为 null）再落位（票 #74）。
  const layoutRef = useRef({
    tabId,
    targetKey: paneTargetKey,
    sortKey: state.sort.key,
    sortDirection: state.sort.direction,
    filter: state.filter.applied,
    rowHeight,
    scrollNode: null as HTMLElement | null,
  });
  useEffect(() => {
    if (status !== null) {
      return;
    }
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    const previous = layoutRef.current;
    const switchedTab = previous.tabId !== tabId;
    const layoutChanged =
      previous.targetKey !== paneTargetKey ||
      previous.sortKey !== state.sort.key ||
      previous.sortDirection !== state.sort.direction ||
      previous.filter !== state.filter.applied;
    layoutRef.current = {
      tabId,
      targetKey: paneTargetKey,
      sortKey: state.sort.key,
      sortDirection: state.sort.direction,
      filter: state.filter.applied,
      rowHeight,
      scrollNode: node,
    };
    // 同目录刷新（票 #74 与 181 号票）：滚动容器还是同一个、位置从未丢过，这里再写
    // 一次落位只会读到「尚未记录的最新 scrollTop」把位置清零；行高（密度）变了
    // 仍要按新行高重算落位，容器被重建时也走落位。
    if (
      !switchedTab &&
      !layoutChanged &&
      previous.rowHeight === rowHeight &&
      previous.scrollNode === node
    ) {
      return;
    }
    // 读端换算后取整：DOM 的 scrollTop 本就是整数，避免行单位往返的浮点漂移。
    const offset =
      switchedTab || !layoutChanged ? Math.round(paneRef.current.readScroll() * rowHeight) : 0;
    node.scrollTop = offset;
    virtualizer.scrollToOffset(offset);
    paneRef.current.trackScroll(offset / rowHeight);
  }, [
    status,
    tabId,
    paneTargetKey,
    state.sort.key,
    state.sort.direction,
    state.filter.applied,
    rowHeight,
    virtualizer,
  ]);

  // 列表首次出现（加载完成）或切目录后把焦点交给活动栏，键盘流不中断。
  // 过滤框里正在打字时不能抢：每次击键都会重拉列表，抢焦点会打断输入。
  // 弹窗开着时后台监听触发的重挂也不能抢：焦点会掉进 aria-modal 背后（2026-12-02 评审）。
  // 焦点已经落在别的控件上时也不能抢（181 号票）：异步加载完成比用户点按钮慢半拍时，
  // 抢焦点会让「Tab 到开关 → Space」变成对着列表按空格，纯键盘路径直接断掉。
  useEffect(() => {
    if (
      status !== null ||
      !pane.active ||
      isTextEntry(document.activeElement) ||
      isInDialog(document.activeElement) ||
      (document.activeElement !== null && document.activeElement !== document.body)
    ) {
      return;
    }
    scrollRef.current?.focus();
  }, [pane.active, status, paneTargetKey]);

  // 过滤框发出「焦点交还列表」请求（Esc / Enter）。这条请求可能在列表
  // 卸载期间发出，所以在这里等列表真正挂载出来再接走焦点。
  const exitNonce = state.filter.exitNonce;
  useEffect(() => {
    if (exitNonce === 0 || status !== null || !pane.active || isInDialog(document.activeElement)) {
      return;
    }
    scrollRef.current?.focus();
  }, [exitNonce, pane.active, status]);

  /** 指针拖拽起手（票 203 D 路线）：拖选中行带走整个选区，拖未选中的行只带该行。 */
  const handlePressStart = (index: number, entry: EntrySummary, event: ReactPointerEvent) => {
    // 单栏（无拖拽 provider）、非主键（右键/中键）与编辑态不起手；
    // 点击选区由行自身的 onClick 处理。
    if (!drag || !pane.target || pane.renaming || event.button !== 0) {
      return;
    }
    const payload = paneDragSelection(state, index, entry, tabId, pane.target);
    if (!payload) {
      return;
    }
    drag.press(
      event.pointerId,
      payload,
      { x: event.clientX, y: event.clientY },
      { ctrlKey: event.ctrlKey, shiftKey: event.shiftKey },
    );
  };

  /** 右键只挂在列表容器上：未渲染的行没有监听，也不触发分页加载。 */
  const handleContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!onContextMenuRequest) {
      return;
    }
    event.preventDefault();
    const row =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-entry-index]")
        : null;
    const entryIndex = row?.dataset.entryIndex;
    onContextMenuRequest({
      kind: row !== null && entryIndex !== undefined ? "row" : "blank",
      tabId: pane.tabId,
      index: row !== null && entryIndex !== undefined ? Number(entryIndex) : undefined,
      x: event.clientX,
      y: event.clientY,
      restoreFocus: row ?? scrollRef.current,
    });
  };

  return (
    <section
      ref={sectionRef}
      data-view="list"
      className="density-comfortable flex min-h-0 flex-1 flex-col"
    >
      <div
        data-list-header="true"
        className={`${grid.className} shrink-0 border-b border-border bg-surface-raised px-3 py-1.5 text-meta text-text-muted`}
        style={{
          ...grid.style,
          // 票 103：listbox 的常驻 gutter 宽度只由 --list-gutter 定义，
          // 表头补同宽 padding，抵消滚动条占位造成的 1fr 名称列收缩。
          paddingRight: "calc(0.75rem + var(--list-gutter))",
        }}
      >
        {thumbnailsEnabled ? (
          <div data-column="thumbnail" className="truncate">
            <span title={t("browser.columns.thumbnail")}>{t("browser.columns.thumbnail")}</span>
          </div>
        ) : null}
        {COLUMNS.map((column) => {
          const active = state.sort.key === column.key;
          return (
            <div
              key={column.key}
              data-column={column.key}
              className={`${visibility[column.key] ? undefined : "hidden"} ${
                column.alignRight ? "text-right" : undefined
              }`}
            >
              <button
                type="button"
                onClick={() => pane.sortBy(column.key)}
                className={`inline-flex min-w-0 items-center gap-1 whitespace-nowrap rounded px-1 py-0.5 transition-colors duration-[var(--motion-fast)] hover:text-text motion-reduce:transition-none ${
                  active ? "font-medium text-text" : ""
                }`}
                title={t("browser.sort.by", { column: t(column.labelKey) })}
              >
                <span className="truncate">{t(column.labelKey)}</span>
                <span
                  aria-hidden="true"
                  className="grid w-4 shrink-0 place-items-center text-accent-strong"
                >
                  {active ? (
                    state.sort.direction === "asc" ? (
                      <ArrowUp size={14} strokeWidth={2} aria-hidden="true" />
                    ) : (
                      <ArrowDown size={14} strokeWidth={2} aria-hidden="true" />
                    )
                  ) : null}
                </span>
              </button>
            </div>
          );
        })}
      </div>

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
          {visiblePageFailed ? (
            // 分屏里非活动栏过去没有任何反馈：失败页被桶挡死，只剩一片骨架屏。
            // 这条错误就在该栏的行上方，重试只作用于本栏（票 #34 第 9 项）。
            <div
              role="alert"
              className="flex shrink-0 items-center gap-3 border-b border-danger bg-danger-soft px-3 py-1.5 text-meta text-danger"
            >
              <span className="min-w-0 truncate">{t("browser.state.pageFailed")}</span>
              <button
                type="button"
                onClick={pane.retryPages}
                className="ml-auto shrink-0 rounded border border-danger px-2 py-0.5 transition-colors duration-[var(--motion-fast)] hover:bg-surface-3 motion-reduce:transition-none"
              >
                {t("browser.error.retry")}
              </button>
            </div>
          ) : null}
          <div
            ref={scrollRef}
            role="listbox"
            aria-label={t("browser.list.label")}
            aria-multiselectable="true"
            aria-activedescendant={state.cursor !== null ? rowId(state.cursor) : undefined}
            data-pane-tab-id={pane.tabId}
            data-drag-over={pane.dragOver || undefined}
            tabIndex={0}
            onContextMenu={handleContextMenu}
            onScroll={(event) => trackScroll(event.currentTarget.scrollTop / rowHeight)}
            className={`list-scroll min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-strong ${
              pane.dragOver ? "ring-2 ring-inset ring-accent-strong bg-accent-soft/40" : ""
            }`}
          >
            <div
              style={{
                height: virtualizer.getTotalSize(),
                position: "relative",
                width: "100%",
              }}
            >
              {virtualItems.map((item) => {
                const entry = entryAt(state.pages, item.index);
                const selected = isIndexSelected(state, item.index);
                return (
                  <div
                    key={item.key}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: item.size,
                      transform: `translateY(${item.start}px)`,
                    }}
                  >
                    {entry ? (
                      <EntryRow
                        entry={entry}
                        iconUrl={iconUrls.get(entry.id)}
                        thumbnailUrl={thumbnailUrls.get(entry.id)}
                        thumbnailsEnabled={thumbnailsEnabled}
                        index={item.index}
                        total={state.total}
                        selected={selected}
                        locale={locale}
                        tier={tier}
                        grid={grid}
                        seenEntries={seenEntriesRef.current}
                        renaming={pane.renaming}
                        onRenameCommit={pane.commitRename}
                        onRenameCancel={pane.cancelRename}
                        onPressRow={(event) => handlePressStart(item.index, entry, event)}
                        onSelect={(extend, toggle) => {
                          // Ctrl+点击逐项增删（票 #229）；Shift 同按仍走区段扩展。
                          if (toggle && !extend) {
                            pane.toggleIndex(item.index);
                          } else {
                            pane.selectIndex(item.index, extend);
                          }
                          scrollRef.current?.focus();
                        }}
                        onOpen={() => pane.openIndex(item.index)}
                      />
                    ) : (
                      <div
                        aria-hidden="true"
                        data-skeleton="true"
                        className={`${grid.className} row-height-token px-3`}
                        style={grid.style}
                      >
                        {thumbnailsEnabled ? <div className="skeleton size-8 rounded" /> : null}
                        <div className="skeleton h-3 w-2/5 rounded" />
                        <div
                          className={`skeleton h-3 w-20 rounded ${
                            visibility.modified ? undefined : "hidden"
                          }`}
                        />
                        <div
                          className={`skeleton h-3 w-14 rounded ${
                            visibility.kind ? undefined : "hidden"
                          }`}
                        />
                        <div
                          className={`skeleton ml-auto h-3 w-12 rounded ${
                            visibility.size ? undefined : "hidden"
                          }`}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
    </section>
  );
}

function EntryRow({
  entry,
  iconUrl,
  thumbnailUrl,
  thumbnailsEnabled,
  index,
  total,
  selected,
  locale,
  tier,
  grid,
  seenEntries,
  renaming,
  onRenameCommit,
  onRenameCancel,
  onPressRow,
  onSelect,
  onOpen,
}: {
  entry: EntrySummary;
  /** Shell 图标 data URL；缺省 / 降级时渲染类型映射字形。 */
  iconUrl: string | undefined;
  /** Shell 缩略图 data URL；缺省 / 降级时渲染类型映射字形（不空块）。 */
  thumbnailUrl: string | undefined;
  /** 可选缩略图列是否开启。 */
  thumbnailsEnabled: boolean;
  index: number;
  total: number;
  selected: boolean;
  locale: string;
  tier: ColumnTier;
  grid: GridTracks;
  /** 票 #243：本栏已挂载过的条目 id 集合，决定这一行是否播进场动画。 */
  seenEntries: Set<string>;
  renaming: RenameTarget | null;
  onRenameCommit: (name: string) => Promise<void>;
  onRenameCancel: () => void;
  onPressRow: (event: ReactPointerEvent) => void;
  /** `toggle` = Ctrl+点击：逐项增删离散选区（票 #229）；Shift 同按时优先区段扩展。 */
  onSelect: (extend: boolean, toggle: boolean) => void;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const visibility = TIER_VISIBILITY[tier];
  const entering = useEntryEntrance(entry.id, seenEntries);
  const extension = entry.kind === "file" ? extensionOf(entry.name) : "";
  const kind =
    entry.kind === "directory"
      ? t("browser.kind.directory")
      : extension
        ? t("browser.kind.file", { ext: extension.toUpperCase() })
        : t("browser.kind.unknownFile");
  const editing = renaming?.id === entry.id;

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
          onPressRow(event);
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
      className={`${grid.className} row-height-token cursor-default px-3 text-body transition-[background-color,color] duration-[var(--motion-fast)] hover:bg-surface-hover aria-selected:bg-selection aria-selected:text-accent-strong motion-reduce:transition-none ${
        entering ? "row-enter" : undefined
      }`}
      style={grid.style}
    >
      {thumbnailsEnabled ? (
        <div data-column="thumbnail" className="flex min-w-0 items-center justify-center">
          {thumbnailUrl ? (
            <img
              data-shell-thumbnail="true"
              src={thumbnailUrl}
              alt=""
              aria-hidden="true"
              draggable={false}
              className="size-8 shrink-0 rounded object-contain"
            />
          ) : (
            // 无缩略图 / 取图失败一律显示类型图标，绝不闪空块（票 #59）。
            <EntryGlyph kind={entry.kind} />
          )}
        </div>
      ) : null}
      <div data-column="name" className="flex min-w-0 items-center gap-2">
        {iconUrl ? (
          <img
            data-shell-icon="true"
            src={iconUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
            className="size-4 shrink-0 object-contain"
          />
        ) : (
          <EntryGlyph kind={entry.kind} />
        )}
        {editing ? (
          <RenameInput
            initial={entry.name}
            label={t("browser.rename.label")}
            hint={t("browser.rename.hint")}
            onCommit={onRenameCommit}
            onCancel={onRenameCancel}
          />
        ) : (
          // 本地化目录显示 desktop.ini 的展示名（#162）；改名输入框仍回真实名。
          <span className="truncate" title={entry.label ?? entry.name}>
            {entry.label ?? entry.name}
          </span>
        )}
        {entry.isSymlink ? (
          <Badge tone="neutral" className="shrink-0">
            {t("browser.symlinkBadge")}
          </Badge>
        ) : null}
        {entry.isPlaceholder ? (
          <Badge tone="accent" className="shrink-0">
            {t("browser.placeholderBadge")}
          </Badge>
        ) : null}
      </div>
      <div
        data-column="modified"
        className={`truncate text-meta tabular-nums text-text-muted ${
          visibility.modified ? undefined : "hidden"
        }`}
      >
        {formatModified(entry.modifiedAtMs, locale)}
      </div>
      <div
        data-column="kind"
        className={`truncate text-meta text-text-muted ${visibility.kind ? undefined : "hidden"}`}
      >
        {kind}
      </div>
      <div
        data-column="size"
        className={`truncate text-right text-meta tabular-nums text-text-muted ${
          visibility.size ? undefined : "hidden"
        }`}
      >
        {formatSize(entry.sizeBytes, locale)}
      </div>
    </div>
  );
}

/**
 * 内联重命名输入。与网格视图共用（票 128）。
 *
 * Enter 提交、Esc 取消、失焦提交（与 Explorer 一致）。`settled` 防止
 * 「Enter 提交后又触发 blur」把同一次改名提交两遍。
 */
export function RenameInput({
  initial,
  label,
  hint,
  onCommit,
  onCancel,
}: {
  initial: string;
  label: string;
  hint: string;
  onCommit: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const settled = useRef(false);

  const commit = (name: string) => {
    if (settled.current) {
      return;
    }
    settled.current = true;
    void onCommit(name);
  };

  return (
    <Input
      // F2 是键盘命令，焦点必须落到输入框才能继续输入；这是有意的自动聚焦。
      autoFocus
      value={value}
      aria-label={label}
      title={hint}
      onChange={(event) => setValue(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={(event) => {
        // 输入框里的按键不再冒泡给列表的全局快捷键。
        event.stopPropagation();
        if (event.key === "Enter") {
          event.preventDefault();
          commit(value);
        } else if (event.key === "Escape") {
          event.preventDefault();
          if (!settled.current) {
            settled.current = true;
            onCancel();
          }
        }
      }}
      onBlur={() => commit(value)}
      className="min-w-0 flex-1"
    />
  );
}

/** 类型映射字形；取图降级 / 未启用时的兜底，与网格视图共用（票 128）。 */
export function EntryGlyph({ kind, className }: { kind: EntryKind; className?: string }) {
  if (kind === "directory") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 20 16"
        className={className ?? "h-3.5 w-4 shrink-0 text-accent-strong"}
      >
        <path
          fill="currentColor"
          d="M1.5 3A1.5 1.5 0 0 1 3 1.5h4.1l1.6 2H17A1.5 1.5 0 0 1 18.5 5v8A1.5 1.5 0 0 1 17 14.5H3A1.5 1.5 0 0 1 1.5 13z"
        />
      </svg>
    );
  }

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 20"
      className={className ?? "h-4 w-3.5 shrink-0 text-text-muted"}
    >
      <path
        fill="currentColor"
        opacity="0.25"
        d="M2 2a1.5 1.5 0 0 1 1.5-1.5h6L14.5 5v13A1.5 1.5 0 0 1 13 19.5H3.5A1.5 1.5 0 0 1 2 18z"
      />
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        d="M3 2a1 1 0 0 1 1-1h5l4.5 4.5V17a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"
      />
    </svg>
  );
}

/** 条目行的 DOM id：aria-activedescendant 与网格视图共用同一套命名（票 128）。 */
export function rowId(index: number): string {
  return `entry-row-${index}`;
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

/** 焦点是否已在模态对话框里；弹窗开着时列表刷新不得把焦点拉到遮罩背后。 */
export function isInDialog(target: Element | null): boolean {
  return (
    target instanceof Element && target.closest('[role="dialog"], [role="alertdialog"]') !== null
  );
}

/** 焦点是否在文本控件里（过滤框、地址栏、重命名输入）。 */
export function isTextEntry(target: Element | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}
