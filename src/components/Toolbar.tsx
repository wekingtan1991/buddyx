import { useTranslation } from "react-i18next";

import type { BrowserController } from "../features/browser/useDirectoryBrowser";

/** 导航按钮 + 根切换 + 只读位置标签（可编辑地址栏属票 #7）。 */
export function Toolbar({ controller }: { controller: BrowserController }) {
  const { t } = useTranslation();
  const { state, target } = controller;
  const root = state.roots.find((candidate) => candidate.id === target?.rootId);
  const location = root
    ? [t("browser.root.drive", { label: root.label }), ...(target?.segments ?? [])].join(" › ")
    : "";

  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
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

      <label className="flex shrink-0 items-center gap-1.5 text-xs text-text-muted">
        <span className="sr-only">{t("browser.roots.label")}</span>
        <select
          value={target?.rootId ?? ""}
          onChange={(event) => controller.openRoot(event.currentTarget.value)}
          className="rounded-md border border-border bg-surface px-2 py-1 text-xs text-text"
        >
          {target ? null : <option value="">{t("browser.roots.empty")}</option>}
          {state.roots.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {t("browser.root.drive", { label: candidate.label })}
            </option>
          ))}
        </select>
      </label>

      <div className="min-w-0 flex-1 truncate text-[13px] text-text-muted" title={location}>
        {location}
      </div>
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
