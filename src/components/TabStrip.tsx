import { Plus, X } from "lucide-react";
import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import type { TabSummary } from "../features/browser/useDirectoryBrowser";
import { IconButton } from "./ui/Button";

/**
 * 顶部标签条：新建、关闭、点击切换与方向键切换全部可键盘完成。
 *
 * 这里不用 Radix Tabs：Radix Tabs 绑定「标签 + 同组件内的 TabsContent」模型，
 * 而文件管理器的标签内容在组件树另一侧（分屏栏），实测把 tablist 当组入口后
 * 焦点会从标签条直接跳进内容区、打断整条 Tab 序。标签条自己实现 roving
 * tabindex（除活动标签外不可 Tab 到、左右键 / Home / End 切换并接管焦点），
 * 语义与 Radix Tabs 一致，行为与迁移前逐位相同。
 */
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
  const listRef = useRef<HTMLDivElement>(null);
  const activeId = tabs.find((tab) => tab.active)?.id ?? "";

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (tabs.length === 0) {
      return;
    }
    const index = Math.max(
      0,
      tabs.findIndex((tab) => tab.id === activeId),
    );
    let next = -1;
    if (event.key === "ArrowRight") {
      next = (index + 1) % tabs.length;
    } else if (event.key === "ArrowLeft") {
      next = (index - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = tabs.length - 1;
    }
    if (next < 0 || !tabs[next]) {
      return;
    }
    event.preventDefault();
    const target = tabs[next].id;
    onActivate(target);
    listRef.current?.querySelector<HTMLElement>(`[data-tab-id="${target}"]`)?.focus();
  };

  return (
    <div className="flex min-w-0 shrink-0 items-end gap-1 overflow-x-auto border-b border-border bg-surface-2 px-2 pt-1">
      <div
        ref={listRef}
        role="tablist"
        aria-label={t("browser.tabs.group")}
        aria-orientation="horizontal"
        onKeyDown={onKeyDown}
        className="flex min-w-0 items-end gap-1"
      >
        {tabs.map((tab) => {
          const label = tab.label || t("browser.tabs.empty");
          return (
            <div
              key={tab.id}
              onClick={() => onActivate(tab.id)}
              className={`flex min-w-0 max-w-64 items-center rounded-t-md border border-b-0 ${
                tab.active ? "border-accent bg-surface" : "border-transparent bg-surface-raised"
              }`}
            >
              <button
                type="button"
                role="tab"
                data-tab-id={tab.id}
                aria-selected={tab.active}
                tabIndex={tab.active ? 0 : -1}
                title={t("browser.tabs.switch", { label })}
                onClick={(event) => {
                  event.stopPropagation();
                  onActivate(tab.id);
                }}
                className="min-w-0 truncate rounded-t-sm px-3 py-1 text-meta text-text outline-none select-none hover:text-text focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-strong aria-selected:font-medium aria-selected:text-accent-strong"
              >
                {label}
              </button>
              <IconButton
                label={t("browser.tabs.close", { label })}
                onClick={(event) => {
                  event.stopPropagation();
                  onClose(tab.id);
                }}
                className="rounded-sm"
              >
                <X size={14} strokeWidth={2} aria-hidden="true" />
              </IconButton>
            </div>
          );
        })}
      </div>
      <IconButton label={t("browser.tabs.new")} onClick={onNew} className="mb-1">
        <Plus size={16} strokeWidth={2} aria-hidden="true" />
      </IconButton>
    </div>
  );
}
