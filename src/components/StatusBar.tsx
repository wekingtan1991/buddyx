import { useTranslation } from "react-i18next";

import type { BrowserController } from "../features/browser/useDirectoryBrowser";
import { formatCount } from "../lib/format";

/** 状态栏：项目总数 / 选中数（票 #6），过滤与监听降级提示（票 #14）。 */
export function StatusBar({ controller }: { controller: BrowserController }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? "zh-CN";
  const filter = controller.filter.applied;

  return (
    <footer className="flex h-7 shrink-0 items-center gap-3 overflow-x-auto border-t border-border bg-surface-2 px-3 text-meta whitespace-nowrap text-text-muted">
      <span className="shrink-0">
        {t("browser.status.total", {
          total: formatCount(controller.state.total, locale),
        })}
      </span>
      <span className="shrink-0">
        {t("browser.status.selected", {
          selected: formatCount(controller.selected, locale),
        })}
      </span>
      {filter !== "" ? (
        <span className="shrink-0 text-accent" title={t("browser.status.filterHint")}>
          {t("browser.status.filter", { query: filter })}
        </span>
      ) : null}
      {controller.busy ? (
        <span className="shrink-0 text-accent">{t("browser.status.busy")}</span>
      ) : null}
      {controller.undoDepth > 0 ? (
        <span className="shrink-0">
          {t("browser.status.undo", { depth: formatCount(controller.undoDepth, locale) })}
        </span>
      ) : null}
      {controller.watchDegraded ? (
        <span className="shrink-0 text-danger" title={t("browser.watch.hint")}>
          {t("browser.watch.degraded")}
        </span>
      ) : null}
      <span className="ml-auto hidden shrink-0 sm:inline">{t("browser.status.mode")}</span>
    </footer>
  );
}
