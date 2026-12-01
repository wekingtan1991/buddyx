import { useTranslation } from "react-i18next";

import type { BrowserController } from "../features/browser/useDirectoryBrowser";
import { formatCount } from "../lib/format";

/** 状态栏：项目总数 / 选中数（票 #6 验收项）。 */
export function StatusBar({ controller }: { controller: BrowserController }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? "zh-CN";

  return (
    <footer className="flex h-7 shrink-0 items-center gap-4 border-t border-border bg-surface-raised px-3 text-xs text-text-muted">
      <span>
        {t("browser.status.total", {
          total: formatCount(controller.state.total, locale),
        })}
      </span>
      <span>
        {t("browser.status.selected", {
          selected: formatCount(controller.selected, locale),
        })}
      </span>
      {controller.busy ? <span className="text-accent">{t("browser.status.busy")}</span> : null}
      <span>{t("browser.status.undo", { depth: formatCount(controller.undoDepth, locale) })}</span>
      <span className="ml-auto hidden sm:inline">{t("browser.status.mode")}</span>
    </footer>
  );
}
