import { useTranslation } from "react-i18next";

import { parsePaneDragPayload, PANE_DRAG_TYPE } from "../features/browser/paneTransfer";
import type { BrowserController, PaneController } from "../features/browser/useDirectoryBrowser";
import { FileList } from "./FileList";

/**
 * 分屏 = 标签的排列状态（票 #13）。
 *
 * 每栏一个被钉标签：栏头显示后端格式化的路径与活动标记，✕ 隐藏该栏；
 * 点击任意处激活该栏，活动栏驱动顶部的地址栏/工具栏/侧栏。跨栏拖拽
 * 默认移动、按住 Ctrl 复制，与 F5/F6 一致。
 */
export function SplitPanes({ controller }: { controller: BrowserController }) {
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
          <FileList pane={pane} />
        </div>
      ))}
      <button
        type="button"
        aria-label={t("browser.panes.add")}
        title={t("browser.panes.add")}
        onClick={controller.addPane}
        className="grid w-6 shrink-0 place-items-center self-start rounded-md text-[15px] leading-none text-text-muted hover:bg-surface-hover hover:text-text"
      >
        +
      </button>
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
      className={`flex shrink-0 items-center gap-2 rounded-t-md border-b border-border px-2 py-1 text-xs ${
        pane.active ? "bg-accent/10 text-accent-strong" : "bg-surface-raised text-text-muted"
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
      <span className="shrink-0 rounded bg-surface-hover px-1 text-[10px] leading-4">
        {t("browser.panes.ordinal", { index })}
        {pane.active ? ` · ${t("browser.panes.active")}` : ""}
      </span>
      <button
        type="button"
        aria-label={t("browser.panes.hide")}
        title={t("browser.panes.hide")}
        onClick={(event) => {
          event.stopPropagation();
          controller.hidePane(pane.tabId);
        }}
        className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-[11px] hover:bg-surface-hover hover:text-text"
      >
        ✕
      </button>
    </div>
  );
}
