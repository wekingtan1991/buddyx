import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Columns2,
  Columns3,
  FolderPlus,
  Images,
  Inbox,
  LayoutGrid,
  List,
  Settings,
  SquarePlus,
  Trash2,
  Undo2,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import type { BrowserController } from "../features/browser/useDirectoryBrowser";
import { DEFAULT_VIEW_MODE, type ViewMode } from "../features/browser/viewMode";
import { IconButton } from "./ui/Button";
import { Toolbar as ToolbarPrimitive, ToolbarSeparator } from "./ui/Toolbar";

/** 三态视图切换（票 #128 / #126）：每项一个 aria-pressed 开关，不藏在下拉里。 */
const VIEW_OPTIONS: readonly { mode: ViewMode; labelKey: string; icon: ReactNode }[] = [
  {
    mode: "list",
    labelKey: "browser.view.list",
    icon: <List size={14} strokeWidth={2} aria-hidden="true" />,
  },
  {
    mode: "grid",
    labelKey: "browser.view.grid",
    icon: <LayoutGrid size={14} strokeWidth={2} aria-hidden="true" />,
  },
  {
    mode: "columns",
    labelKey: "browser.view.columns",
    icon: <Columns3 size={14} strokeWidth={2} aria-hidden="true" />,
  },
];

/** 前进/后退/上级导航按钮 + 新建/删除/撤销的可见入口（快捷键之外的可发现性）。 */
export function Toolbar({
  controller,
  viewMode = DEFAULT_VIEW_MODE,
  onViewModeChange,
  thumbnailsEnabled = false,
  onToggleThumbnails,
  onOpenSettings,
}: {
  controller: BrowserController;
  /** 票 128 / #126：列表 / 网格 / 列视图三态，会话内切换；持久化归票 #60。 */
  viewMode?: ViewMode;
  onViewModeChange?: (mode: ViewMode) => void;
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
        className="flex items-center gap-0.5 rounded-lg border border-border/70 bg-surface/90 px-0.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.015)]"
        role="group"
        aria-label={t("browser.nav.group")}
      >
        <NavButton
          label={t("browser.nav.back")}
          disabled={!controller.canGoBack}
          onClick={controller.goBack}
          icon={<ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />}
        />
        <NavButton
          label={t("browser.nav.forward")}
          disabled={!controller.canGoForward}
          onClick={controller.goForward}
          icon={<ArrowRight size={14} strokeWidth={2} aria-hidden="true" />}
        />
        <NavButton
          label={t("browser.nav.up")}
          disabled={!controller.canGoUp}
          onClick={controller.goUp}
          icon={<ArrowUp size={14} strokeWidth={2} aria-hidden="true" />}
        />
      </div>
      <ToolbarSeparator />
      <div
        className="flex items-center gap-0.5 rounded-lg border border-border/70 bg-surface/90 px-0.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.015)]"
        role="group"
        aria-label={t("browser.actions.group")}
      >
        <NavButton
          label={t("browser.panes.toggle")}
          onClick={controller.toggleSplit}
          pressed={controller.isSplit}
          icon={<Columns2 size={14} strokeWidth={2} aria-hidden="true" />}
        />
        <NavButton
          label={t("browser.panes.add")}
          onClick={controller.addPane}
          icon={<SquarePlus size={14} strokeWidth={2} aria-hidden="true" />}
        />
        <NavButton
          label={t("browser.actions.newFolder")}
          disabled={!hasTarget || busy}
          onClick={() => void controller.createFolder()}
          icon={<FolderPlus size={14} strokeWidth={2} aria-hidden="true" />}
        />
        <NavButton
          label={t("browser.actions.delete")}
          disabled={!hasTarget || busy || controller.selected === 0}
          onClick={() => void controller.deleteSelection()}
          icon={<Trash2 size={14} strokeWidth={2} aria-hidden="true" />}
        />
        <NavButton
          label={t("browser.actions.undo")}
          disabled={!controller.canUndo || busy}
          onClick={() => void controller.undoLast()}
          icon={<Undo2 size={14} strokeWidth={2} aria-hidden="true" />}
        />
        <NavButton
          label={t("browser.shelf.add")}
          disabled={!hasTarget || busy || controller.selected === 0}
          onClick={controller.addSelectionToShelf}
          icon={<Inbox size={14} strokeWidth={2} aria-hidden="true" />}
        />
        {onViewModeChange
          ? VIEW_OPTIONS.map((option) => (
              <NavButton
                key={option.mode}
                label={t(option.labelKey)}
                pressed={viewMode === option.mode}
                onClick={() => onViewModeChange(option.mode)}
                icon={option.icon}
              />
            ))
          : null}
        {onToggleThumbnails && viewMode !== "columns" ? (
          <NavButton
            label={t("browser.actions.thumbnails")}
            pressed={thumbnailsEnabled}
            onClick={onToggleThumbnails}
            icon={<Images size={14} strokeWidth={2} aria-hidden="true" />}
          />
        ) : null}
        {onOpenSettings ? (
          <NavButton
            label={t("settings.open")}
            onClick={onOpenSettings}
            icon={<Settings size={16} strokeWidth={1.75} aria-hidden="true" />}
          />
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
  icon,
}: {
  label: string;
  disabled?: boolean;
  /** 开关型按钮（分屏 / 视图）用 aria-pressed 标记当前状态。 */
  pressed?: boolean;
  onClick: () => void;
  icon: ReactNode;
}) {
  return (
    <IconButton label={label} disabled={disabled} pressed={pressed} onClick={onClick}>
      {icon}
    </IconButton>
  );
}
