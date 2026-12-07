import { useTranslation } from "react-i18next";

import type { BrowserController } from "../features/browser/useDirectoryBrowser";
import { DEFAULT_VIEW_MODE, type ViewMode } from "../features/browser/viewMode";
import { IconButton, ToolbarPrimitive, ToolbarSeparator } from "./primitives";

/** 前进/后退/上级导航按钮 + 新建/删除/撤销的可见入口（快捷键之外的可发现性）。 */
export function Toolbar({
  controller,
  viewMode = DEFAULT_VIEW_MODE,
  onToggleView,
  thumbnailsEnabled = false,
  onToggleThumbnails,
  onOpenSettings,
}: {
  controller: BrowserController;
  /** 票 128：列表 / 网格两态，会话内切换；持久化归票 #60。 */
  viewMode?: ViewMode;
  onToggleView?: () => void;
  /** 票 #59：列表可选缩略图列，默认关闭。 */
  thumbnailsEnabled?: boolean;
  onToggleThumbnails?: () => void;
  /** 票 #60：键盘可达的设置入口。 */
  onOpenSettings?: () => void;
}) {
  const { t } = useTranslation();
  const busy = controller.busy !== null;
  const hasTarget = controller.target !== null;

  return (
    <ToolbarPrimitive className="min-w-0 shrink-0">
      <div
        className="flex items-center gap-0.5 rounded-md border border-border bg-surface px-0.5"
        role="group"
        aria-label={t("browser.nav.group")}
      >
        <NavButton
          label={t("browser.nav.back")}
          disabled={!controller.canGoBack}
          onClick={controller.goBack}
        >
          ←
        </NavButton>
        <NavButton
          label={t("browser.nav.forward")}
          disabled={!controller.canGoForward}
          onClick={controller.goForward}
        >
          →
        </NavButton>
        <NavButton
          label={t("browser.nav.up")}
          disabled={!controller.canGoUp}
          onClick={controller.goUp}
        >
          ↑
        </NavButton>
      </div>
      <ToolbarSeparator />
      <div
        className="flex items-center gap-0.5 rounded-md border border-border bg-surface px-0.5"
        role="group"
        aria-label={t("browser.actions.group")}
      >
        <NavButton
          label={t("browser.panes.toggle")}
          onClick={controller.toggleSplit}
          pressed={controller.isSplit}
        >
          ◫
        </NavButton>
        <NavButton label={t("browser.panes.add")} onClick={controller.addPane}>
          ◫+
        </NavButton>
        <NavButton
          label={t("browser.actions.newFolder")}
          disabled={!hasTarget || busy}
          onClick={() => void controller.createFolder()}
        >
          ＋
        </NavButton>
        <NavButton
          label={t("browser.actions.delete")}
          disabled={!hasTarget || busy || controller.selected === 0}
          onClick={() => void controller.deleteSelection()}
        >
          ␡
        </NavButton>
        <NavButton
          label={t("browser.actions.undo")}
          disabled={!controller.canUndo || busy}
          onClick={() => void controller.undoLast()}
        >
          ↶
        </NavButton>
        {onToggleView ? (
          <NavButton
            label={t("browser.view.toggle")}
            pressed={viewMode === "grid"}
            onClick={onToggleView}
          >
            ⊞
          </NavButton>
        ) : null}
        {onToggleThumbnails ? (
          <NavButton
            label={t("browser.actions.thumbnails")}
            pressed={thumbnailsEnabled}
            onClick={onToggleThumbnails}
          >
            ▦
          </NavButton>
        ) : null}
        {onOpenSettings ? (
          <NavButton label={t("settings.open")} onClick={onOpenSettings}>
            ⚙
          </NavButton>
        ) : null}
      </div>
    </ToolbarPrimitive>
  );
}

function NavButton({
  label,
  disabled = false,
  pressed = false,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  /** 开关型按钮（分屏）用 aria-pressed 标记当前状态。 */
  pressed?: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <IconButton label={label} disabled={disabled} pressed={pressed} onClick={onClick}>
      {children}
    </IconButton>
  );
}
