import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";

import { sameTarget } from "../features/browser/browserState";
import type { BrowserController } from "../features/browser/useDirectoryBrowser";
import { IconButton } from "./ui/Button";

/**
 * 快速访问 + 根列表；点击只传逻辑目标，高亮由当前目标比较得出。
 *
 * 根文案按 `kind` 取模板（票 #55）：盘符根加「本地磁盘」前缀，UNC 共享根
 * 本身就是完整地址，不再套壳。「此电脑」标题旁的手动入口重拉后端根清单
 * （票 #143）：运行期插拔的盘符只有刷新后才会出现。
 */
export function Sidebar({ controller }: { controller: BrowserController }) {
  const { t } = useTranslation();
  const { state, target } = controller;

  return (
    <nav
      aria-label={t("browser.sidebar.label")}
      className="w-52 shrink-0 overflow-auto border-r border-border/70 bg-sidebar px-2 py-2.5"
    >
      <h2 className="px-2 pt-2.5 pb-1.5 text-meta font-semibold tracking-[0.08em] text-text-muted/80 uppercase">
        {t("browser.sidebar.quickAccess")}
      </h2>
      {state.quickAccess.length === 0 ? (
        <p className="px-2 py-1 text-meta text-text-muted">{t("browser.sidebar.empty")}</p>
      ) : (
        state.quickAccess.map((entry) => (
          <SidebarItem
            key={entry.id}
            label={t(entry.labelKey)}
            active={sameTarget(target, entry.target)}
            onClick={() => controller.navigateTo(entry.target)}
          />
        ))
      )}

      <div className="flex items-center justify-between px-2 pt-4 pb-1">
        <h2 className="text-meta font-semibold tracking-[0.08em] text-text-muted/80 uppercase">
          {t("browser.sidebar.thisComputer")}
        </h2>
        <IconButton label={t("browser.sidebar.refreshRoots")} onClick={controller.refreshRoots}>
          <RefreshCw size={14} strokeWidth={2} aria-hidden="true" />
        </IconButton>
      </div>
      {state.roots.length === 0 ? (
        <p className="px-2 py-1 text-meta text-text-muted">{t("browser.roots.empty")}</p>
      ) : (
        state.roots.map((root) => (
          <SidebarItem
            key={root.id}
            label={t(root.kind === "unc" ? "browser.root.unc" : "browser.root.drive", {
              label: root.label,
            })}
            active={target?.rootId === root.id}
            indented
            onClick={() => controller.openRoot(root.id)}
          />
        ))
      )}
    </nav>
  );
}

function SidebarItem({
  label,
  active,
  indented,
  onClick,
}: {
  label: string;
  active: boolean;
  indented?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={active ? "location" : undefined}
      title={label}
      onClick={onClick}
      className={`block min-h-7 w-full truncate rounded-md py-1.5 text-left text-body transition-colors duration-[var(--motion-fast)] hover:bg-surface-hover motion-reduce:transition-none ${
        indented ? "pl-6 pr-2" : "px-2.5"
      } ${active ? "bg-surface-2 font-medium text-accent-strong shadow-[inset_1px_0_0_var(--color-accent)]" : "text-text/90"}`}
    >
      {label}
    </button>
  );
}
