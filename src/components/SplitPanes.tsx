import { useTranslation } from "react-i18next";

import type { EntryIcon, EntryThumbnail } from "../ipc/contract";
import { parsePaneDragPayload, PANE_DRAG_TYPE } from "../features/browser/paneTransfer";
import type { BrowserController, PaneController } from "../features/browser/useDirectoryBrowser";
import { DEFAULT_VIEW_MODE, type ViewMode } from "../features/browser/viewMode";
import type { ContextMenuRequest } from "./ContextMenu";
import { FileGrid } from "./FileGrid";
import { FileList } from "./FileList";
import { Badge, IconButton } from "./primitives";

/**
 * 分屏 = 标签的排列状态（票 #13）。
 *
 * 每栏一个被钉标签：栏头显示后端格式化的路径与活动标记，✕ 隐藏该栏；
 * 点击任意处激活该栏，活动栏驱动顶部的地址栏/工具栏/侧栏。跨栏拖拽
 * 默认移动、按住 Ctrl 复制，与 F5/F6 一致。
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

  return (
    <div
      role="group"
      aria-label={t("browser.panes.group")}
      className="flex min-h-0 flex-1 items-stretch gap-1 px-1 pt-1"
    >
      {controller.panes.map((pane, index) => (
        <div
          key={pane.tabId}
          onMouseDown={() => pane.activate()}
          // Tab 进栏时走同一激活路径；onFocus 冒泡覆盖列表与栏头控件（票 137）。
          onFocus={() => pane.activate()}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes(PANE_DRAG_TYPE)) {
              return;
            }
            event.preventDefault();
            // Ctrl+拖拽 = 复制，默认移动（与 F5/F6 语义一致）。
            event.dataTransfer.dropEffect = event.ctrlKey ? "copy" : "move";
          }}
          onDrop={(event) => {
            const payload = parsePaneDragPayload(event.dataTransfer.getData(PANE_DRAG_TYPE));
            if (!payload) {
              return;
            }
            event.preventDefault();
            controller.dropIntoPane(pane.tabId, payload, event.ctrlKey);
          }}
          className={`flex min-h-0 min-w-0 flex-1 flex-col rounded-md border ${
            pane.active ? "border-accent" : "border-border"
          }`}
        >
          <PaneHeader pane={pane} index={index + 1} controller={controller} />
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
      ))}
      <IconButton
        label={t("browser.panes.addAtEnd")}
        onClick={controller.addPane}
        className="self-start"
      >
        +
      </IconButton>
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
  const label = pane.addressText || t("browser.tabs.empty");

  return (
    <div
      className={`flex min-h-8 shrink-0 items-center gap-2 rounded-t-md border-b border-border px-2 py-1 text-meta ${
        pane.active ? "bg-accent-soft text-accent-strong" : "bg-surface-raised text-text-muted"
      }`}
    >
      <svg aria-hidden="true" viewBox="0 0 20 16" className="h-3 w-3.5 shrink-0">
        <path
          fill="currentColor"
          d="M1.5 3A1.5 1.5 0 0 1 3 1.5h4.1l1.6 2H17A1.5 1.5 0 0 1 18.5 5v8A1.5 1.5 0 0 1 17 14.5H3A1.5 1.5 0 0 1 1.5 13z"
        />
      </svg>
      <span className="min-w-0 truncate" title={label}>
        {label}
      </span>
      <Badge tone={pane.active ? "accent" : "neutral"} className="shrink-0">
        {t("browser.panes.ordinal", { index })}
        {pane.active ? ` · ${t("browser.panes.active")}` : ""}
      </Badge>
      <IconButton
        label={t("browser.panes.hide")}
        onClick={(event) => {
          event.stopPropagation();
          controller.hidePane(pane.tabId);
        }}
        className="ml-auto"
      >
        ✕
      </IconButton>
    </div>
  );
}
