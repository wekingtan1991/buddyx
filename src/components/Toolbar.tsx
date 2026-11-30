import { useTranslation } from "react-i18next";

import type { BrowserController } from "../features/browser/useDirectoryBrowser";

/** 前进/后退/上级导航按钮；位置展示与编辑交给 AddressBar，根切换交给 Sidebar。 */
export function Toolbar({ controller }: { controller: BrowserController }) {
  const { t } = useTranslation();

  return (
    <div
      className="flex shrink-0 items-center gap-0.5"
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
  );
}

function NavButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="grid h-7 w-7 place-items-center rounded-md text-[15px] leading-none text-text hover:bg-surface-hover disabled:opacity-35 disabled:hover:bg-transparent"
    >
      <span aria-hidden="true">{children}</span>
    </button>
  );
}
