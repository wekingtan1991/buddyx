import { Folder, Plus, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { EntryIcon, EntryThumbnail } from "../ipc/contract";
import { resolvePaneDragEffect, type PaneDragEffect } from "../features/browser/paneDrag";
import { usePaneDragStrict } from "../features/browser/paneDragContext";
import { paneHeaderId } from "../features/browser/tabA11y";
import type { BrowserController, PaneController } from "../features/browser/useDirectoryBrowser";
import { DEFAULT_VIEW_MODE, type ViewMode } from "../features/browser/viewMode";
import { ColumnsView } from "./ColumnsView";
import type { ContextMenuRequest } from "./ContextMenu";
import { FileGrid } from "./FileGrid";
import { FileList } from "./FileList";
import { Badge } from "./ui/Badge";
import { IconButton } from "./ui/Button";
import { useCrumbPlan } from "./useCrumbPlan";

/**
 * 分屏 = 标签的排列状态（票 #13 / #253）。
 *
 * 全部标签按顺序平铺成栏，栏与标签一一对应：栏头显示后端格式化的路径与
 * 活动标记（路径尾段就是标签名——分屏态没有标签条，栏头即标签身份），
 * ✕ 关闭该标签、栏随之消失。点击任意处激活该栏，活动栏驱动顶部的
 * 地址栏/工具栏/侧栏。跨栏拖拽默认移动、按住 Ctrl 复制，与 F5/F6 一致。
 *
 * 跨栏拖拽（票 203，票 208 拍板 D 路线）：内部拖拽走前端指针（状态机在
 * paneDrag.ts；provider 自票 205 起提升到 App 主区，单栏也能起手拖出），
 * 不再用 HTML5 dataTransfer——Windows 上 `dragDropEnabled` 时 wry 会换掉
 * WebView2 的 drop target，页面的 dragover/drop 根本收不到（票 203 根因）。
 * 落点高亮与禁止/复制/移动光标在本组件自绘，效果判定只走
 * `resolvePaneDragEffect` 一处。
 */
export function SplitPanes({
  controller,
  viewMode = DEFAULT_VIEW_MODE,
  onToggleColumns,
  onContextMenuRequest,
  getEntryIcon,
  getEntryThumbnail,
  thumbnailsEnabled = false,
  thumbnailClearNonce = 0,
  thumbnailReloadNonce = 0,
}: {
  controller: BrowserController;
  /** 票 128：列表 / 网格两态，会话内切换，对每栏生效。 */
  viewMode?: ViewMode;
  /** 票 128：网格列数解析结果上抛，全局键盘命令按它做行列导航。 */
  onToggleColumns?: (tabId: string, columns: number) => void;
  onContextMenuRequest?: (request: ContextMenuRequest) => void;
  /** 票 #14：转交给每栏的 FileList / FileGrid，只传不透明 id。 */
  getEntryIcon?: (entryId: string) => Promise<EntryIcon>;
  /** 票 #59：缩略图取图与列开关，转交给每栏的 FileList / FileGrid。 */
  getEntryThumbnail?: (entryId: string) => Promise<EntryThumbnail>;
  thumbnailsEnabled?: boolean;
  thumbnailClearNonce?: number;
  thumbnailReloadNonce?: number;
}) {
  const { t } = useTranslation();
  const drag = usePaneDragStrict();
  const dragging = drag.state.phase === "dragging";

  return (
    <div
      role="group"
      aria-label={t("browser.panes.group")}
      // 栏数不设上限：每栏保底 320px（min-w-80），放不下就横向滚动。
      className="flex min-h-0 flex-1 items-stretch gap-1 overflow-x-auto px-1 pt-1"
    >
      {controller.panes.map((pane, index) => (
        <PaneSurface
          key={pane.tabId}
          pane={pane}
          index={index + 1}
          controller={controller}
          dragging={dragging}
          viewMode={viewMode}
          onToggleColumns={onToggleColumns}
          onContextMenuRequest={onContextMenuRequest}
          getEntryIcon={getEntryIcon}
          getEntryThumbnail={getEntryThumbnail}
          thumbnailsEnabled={thumbnailsEnabled}
          thumbnailClearNonce={thumbnailClearNonce}
          thumbnailReloadNonce={thumbnailReloadNonce}
        />
      ))}
      <IconButton
        label={t("browser.panes.addAtEnd")}
        onClick={controller.addPane}
        className="self-start"
      >
        <Plus size={16} strokeWidth={2} aria-hidden="true" />
      </IconButton>
    </div>
  );
}

/** 单栏容器：落点记账 + 拖拽态的自绘反馈（高亮与光标，票 208 自绘范围）。 */
function PaneSurface({
  pane,
  index,
  controller,
  dragging,
  viewMode,
  onToggleColumns,
  onContextMenuRequest,
  getEntryIcon,
  getEntryThumbnail,
  thumbnailsEnabled,
  thumbnailClearNonce,
  thumbnailReloadNonce,
}: {
  pane: PaneController;
  index: number;
  controller: BrowserController;
  dragging: boolean;
  viewMode: ViewMode;
  onToggleColumns?: (tabId: string, columns: number) => void;
  onContextMenuRequest?: (request: ContextMenuRequest) => void;
  getEntryIcon?: (entryId: string) => Promise<EntryIcon>;
  getEntryThumbnail?: (entryId: string) => Promise<EntryThumbnail>;
  thumbnailsEnabled: boolean;
  thumbnailClearNonce: number;
  thumbnailReloadNonce: number;
}) {
  const drag = usePaneDragStrict();
  const payload = dragging ? drag.state.payload : null;
  const isSource = dragging && payload?.sourceTabId === pane.tabId;
  const isHovered = dragging && drag.state.hoveredPaneTabId === pane.tabId;
  // 不可达栏（列表失败态没有 target）不作为落点：显示禁止光标、不进落盘流程。
  const destTarget = isHovered && !isSource ? pane.target : null;
  let effect: PaneDragEffect | null = null;
  if (destTarget !== null && payload !== null && drag.state.modifiers !== null) {
    effect = resolvePaneDragEffect({
      sourceRootId: payload.source.rootId,
      destRootId: destTarget.rootId,
      ctrlKey: drag.state.modifiers.ctrlKey,
      shiftKey: drag.state.modifiers.shiftKey,
    });
  }
  const canDrop = destTarget !== null && effect !== null;
  const dropCursor = canDrop
    ? effect === "copy"
      ? "cursor-copy"
      : "cursor-move"
    : isHovered
      ? "cursor-not-allowed"
      : "";

  return (
    <div
      role="tabpanel"
      aria-labelledby={paneHeaderId(pane.tabId)}
      onMouseDown={() => pane.activate()}
      // Tab 进栏时走同一激活路径；onFocus 冒泡覆盖列表与栏头控件（票 137）。
      onFocus={() => pane.activate()}
      // 拖拽落点记账：栏容器命中即整栏（栏头与列表都在容器内，票 207 拖到
      // 文件上落到其所在目录 = 该栏当前目录，高亮落栏不落行）。
      onPointerEnter={() => drag.hoverPane(pane.tabId)}
      onPointerLeave={() => drag.hoverPane(null)}
      className={`flex min-h-0 min-w-80 flex-1 flex-col rounded-md border ${
        pane.active ? "border-accent" : "border-border"
      } ${canDrop ? "ring-1 ring-accent" : ""} ${dropCursor}`}
    >
      <PaneHeader pane={pane} index={index} controller={controller} />
      {viewMode === "grid" ? (
        <FileGrid
          pane={pane}
          onContextMenuRequest={onContextMenuRequest}
          getEntryIcon={getEntryIcon}
          getEntryThumbnail={getEntryThumbnail}
          thumbnailClearNonce={thumbnailClearNonce}
          thumbnailReloadNonce={thumbnailReloadNonce}
          onColumnsChange={onToggleColumns}
        />
      ) : viewMode === "columns" ? (
        <ColumnsView
          pane={pane}
          onContextMenuRequest={onContextMenuRequest}
          getEntryIcon={getEntryIcon}
        />
      ) : (
        <FileList
          pane={pane}
          onContextMenuRequest={onContextMenuRequest}
          getEntryIcon={getEntryIcon}
          getEntryThumbnail={getEntryThumbnail}
          thumbnailsEnabled={thumbnailsEnabled}
          thumbnailClearNonce={thumbnailClearNonce}
          thumbnailReloadNonce={thumbnailReloadNonce}
        />
      )}
    </div>
  );
}

function PaneHeader({
  pane,
  index,
  controller,
}: {
  pane: PaneController;
  index: number;
  controller: BrowserController;
}) {
  const { t } = useTranslation();

  return (
    <div
      id={paneHeaderId(pane.tabId)}
      // 栏头与标签条同高（36px，规格 0003 §11）：分屏态栏头就是标签身份，
      // 两者高度不一致会在进出分屏时「跳一下」（票 #254）。
      className={`flex h-9 shrink-0 items-center gap-2 rounded-t-md border-b border-border px-2 text-meta ${
        pane.active ? "bg-accent-soft text-accent-strong" : "bg-surface-raised text-text-muted"
      }`}
    >
      <Folder size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
      <PaneTrail pane={pane} />
      <Badge tone={pane.active ? "accent" : "neutral"} className="shrink-0">
        {t("browser.panes.ordinal", { index })}
        {pane.active ? ` · ${t("browser.panes.active")}` : ""}
      </Badge>
      <IconButton
        label={t("browser.panes.close")}
        onMouseDown={(event) => {
          // mousedown 冒泡会先激活本栏再关闭（票 #235 第 9 条）；拦掉即可。
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.stopPropagation();
          controller.closeTab(pane.tabId);
        }}
        className="ml-auto"
      >
        <X size={14} strokeWidth={2} aria-hidden="true" />
      </IconButton>
    </div>
  );
}

/**
 * 栏头路径尾段优先（票 177）。
 *
 * 与地址栏同一套结算（useCrumbPlan）：窄栏下先折叠祖先为 `…`，仍放不下
 * 才截断当前段，不再整段丢尾。栏头只展示不可交互，`…` 为纯文本；
 * 全路径 title 保留。段来自逻辑 `DirTarget`，无前端路径解析。
 */
function PaneTrail({ pane }: { pane: PaneController }) {
  const { t } = useTranslation();
  const root = pane.state.roots.find((candidate) => candidate.id === pane.target?.rootId);
  const labels = pane.target
    ? [
        root
          ? t(root.kind === "unc" ? "browser.root.unc" : "browser.root.drive", {
              label: root.label,
            })
          : pane.target.rootId,
        ...pane.target.segments,
      ]
    : [];

  const { containerRef, measureRow, plan } = useCrumbPlan(labels, {
    overflowLabel: "…",
    itemClass: "text-meta",
    separator: "›",
    separatorClass: "px-0.5",
    gapPx: 4,
  });

  if (labels.length === 0) {
    return (
      <span className="min-w-0 truncate" title={pane.addressText || t("browser.tabs.empty")}>
        {pane.addressText || t("browser.tabs.empty")}
      </span>
    );
  }

  const visibleAncestors = plan
    ? labels.slice(plan.visibleFrom, Math.max(plan.visibleFrom, labels.length - 1))
    : labels.slice(0, Math.max(0, labels.length - 1));

  return (
    <span
      ref={containerRef}
      data-testid="pane-trail"
      className="flex min-w-0 items-center gap-0.5 overflow-hidden"
      title={pane.addressText}
    >
      {plan?.showMenu ? (
        <span aria-hidden="true" className="shrink-0">
          …
        </span>
      ) : null}
      {visibleAncestors.map((segment, index) => (
        <span key={`${index}-${segment}`} className="flex shrink-0 items-center gap-0.5">
          <span aria-hidden="true" className="px-0.5">
            ›
          </span>
          <span className="shrink-0">{segment}</span>
        </span>
      ))}
      <span aria-hidden="true" className="shrink-0 px-0.5">
        ›
      </span>
      <span className={`min-w-0 truncate ${plan?.currentTruncated ? "flex-1" : "shrink-0"}`}>
        {labels[labels.length - 1]}
      </span>
      {measureRow}
    </span>
  );
}
