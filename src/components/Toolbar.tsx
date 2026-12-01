import { useTranslation } from "react-i18next";

import type { BrowserController } from "../features/browser/useDirectoryBrowser";

/** 前进/后退/上级导航按钮 + 新建/删除/撤销的可见入口（快捷键之外的可发现性）。 */
export function Toolbar({ controller }: { controller: BrowserController }) {
  const { t } = useTranslation();
  const busy = controller.busy !== null;
  const hasTarget = controller.target !== null;

  return (
    <div className="flex shrink-0 items-center gap-0.5">
      <div className="flex items-center gap-0.5" role="group" aria-label={t("browser.nav.group")}>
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
      <div
        className="ml-1 flex items-center gap-0.5"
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
      </div>
    </div>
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
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      aria-pressed={pressed || undefined}
      onClick={onClick}
      className={`grid h-7 w-7 place-items-center rounded-md text-[15px] leading-none text-text hover:bg-surface-hover disabled:opacity-35 disabled:hover:bg-transparent ${
        pressed ? "bg-selection text-accent-strong" : ""
      }`}
    >
      <span aria-hidden="true">{children}</span>
    </button>
  );
}
