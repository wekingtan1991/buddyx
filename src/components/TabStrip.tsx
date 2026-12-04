import { useTranslation } from "react-i18next";

import type { TabSummary } from "../features/browser/useDirectoryBrowser";
import { IconButton } from "./primitives";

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
      className="flex min-w-0 shrink-0 items-end gap-1 overflow-hidden border-b border-border bg-surface-2 px-2 pt-1"
    >
      {tabs.map((tab) => {
        const label = tab.label || t("browser.tabs.empty");
        return (
          <div
            key={tab.id}
            className={`flex min-w-0 max-w-64 items-center rounded-t-md border border-b-0 ${
              tab.active ? "border-accent bg-surface" : "border-transparent bg-surface-raised"
            }`}
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab.active}
              title={t("browser.tabs.switch", { label })}
              onClick={() => onActivate(tab.id)}
              className={`min-w-0 flex-1 truncate rounded-t-sm px-3 py-1 text-meta transition-colors duration-[var(--motion-fast)] motion-reduce:transition-none ${
                tab.active
                  ? "font-medium text-accent-strong"
                  : "text-text-muted hover:bg-surface-hover hover:text-text"
              }`}
            >
              {label}
            </button>
            <IconButton
              label={t("browser.tabs.close", { label })}
              onClick={() => onClose(tab.id)}
              className="rounded-sm"
            >
              ✕
            </IconButton>
          </div>
        );
      })}
      <IconButton label={t("browser.tabs.new")} onClick={onNew} className="mb-1">
        +
      </IconButton>
    </div>
  );
}
