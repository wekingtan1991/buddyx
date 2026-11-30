import { useTranslation } from "react-i18next";

import type { TabSummary } from "../features/browser/useDirectoryBrowser";

/** 顶部标签条：新建、关闭、点击切换全部可键盘完成。 */
export function TabStrip({
  tabs,
  onActivate,
  onClose,
  onNew,
}: {
  tabs: TabSummary[];
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onNew: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div
      role="tablist"
      aria-label={t("browser.tabs.group")}
      className="flex shrink-0 items-end gap-1 border-b border-border bg-surface-raised px-2 pt-1"
    >
      {tabs.map((tab) => {
        const label = tab.label || t("browser.tabs.empty");
        return (
          <div
            key={tab.id}
            className="flex max-w-64 items-center rounded-t-md border border-b-0 border-transparent"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab.active}
              title={t("browser.tabs.switch", { label })}
              onClick={() => onActivate(tab.id)}
              className={`min-w-0 flex-1 truncate px-3 py-1 text-[12px] ${
                tab.active
                  ? "border-border bg-surface font-medium text-accent-strong"
                  : "text-text-muted hover:bg-surface-hover hover:text-text"
              }`}
            >
              {label}
            </button>
            <button
              type="button"
              aria-label={t("browser.tabs.close", { label })}
              title={t("browser.tabs.close", { label })}
              onClick={() => onClose(tab.id)}
              className="shrink-0 rounded px-1.5 py-1 text-[11px] text-text-muted hover:bg-surface-hover hover:text-text"
            >
              ✕
            </button>
          </div>
        );
      })}
      <button
        type="button"
        aria-label={t("browser.tabs.new")}
        title={t("browser.tabs.new")}
        onClick={onNew}
        className="mb-1 grid h-6 w-6 shrink-0 place-items-center rounded-md text-[15px] leading-none text-text-muted hover:bg-surface-hover hover:text-text"
      >
        +
      </button>
    </div>
  );
}
