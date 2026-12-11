import { Plus, X } from "lucide-react";
import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { TAB_PANEL_ID, tabTriggerId } from "../features/browser/tabA11y";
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
 *
 * 样式向 shadcn Tabs 的**状态层**对齐（票 #254）：状态一律走
 * `data-state="active|inactive"`，不再用 `aria-selected` 派生样式；外形仍按
 * 规格 0003 §11（高 36px、发丝边框 + surface-1、带 ✕、溢出横向滚动）。
 * 标签没有禁用态，故不落 `disabled:` 变体。
 *
 * ✕ 是 trigger 的兄弟按钮：不进 roving 序列（方向键不碰它），但仍是原生
 * 按钮，Shift+Tab 可以到达。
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
  const newButtonRef = useRef<HTMLButtonElement>(null);
  const activeId = tabs.find((tab) => tab.active)?.id ?? "";

  /**
   * 关闭后的焦点落点：右邻 → 左邻 → 「新建标签」按钮。
   *
   * 关闭是父组件的状态变更，DOM 要等下一次渲染才更新，所以这里只登记目标，
   * 由 `tabs` 变化后的 effect 兑现——直接同步 focus 会打在即将卸载的节点上。
   */
  const pendingFocusRef = useRef<{ id: string } | "new" | null>(null);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null) {
      return;
    }
    pendingFocusRef.current = null;
    if (pending === "new") {
      newButtonRef.current?.focus();
      return;
    }
    // 邻居也可能在同一次变更里消失（连点两下 ✕）：目标不在就放弃，
    // 焦点随节点的默认命运走，不做二次猜测。
    if (!tabs.some((tab) => tab.id === pending.id)) {
      return;
    }
    listRef.current?.querySelector<HTMLElement>(`[data-tab-id="${pending.id}"]`)?.focus();
  }, [tabs]);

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

  /**
   * 关闭并把焦点交给邻居——只接管「关闭动作源自标签条内部」的情形。
   *
   * Ctrl+W 在列表里关标签时焦点本就该留在列表，抢回标签条等于毁掉键盘流；
   * 而点 ✕ / 在 trigger 上回车关闭时，原节点马上卸载，焦点必须先落好。
   */
  const closeAndFocus = (id: string) => {
    const index = tabs.findIndex((tab) => tab.id === id);
    const fromStrip = listRef.current?.contains(document.activeElement) ?? false;
    onClose(id);
    if (!fromStrip || index < 0) {
      return;
    }
    const remaining = tabs.filter((tab) => tab.id !== id);
    const neighbour = remaining[index] ?? remaining[index - 1];
    pendingFocusRef.current = neighbour ? { id: neighbour.id } : "new";
  };

  return (
    <div className="flex h-9 min-w-0 shrink-0 items-end gap-1.5 overflow-x-auto border-b border-border/80 bg-surface-2 px-2.5 pt-1.5">
      <div
        ref={listRef}
        role="tablist"
        aria-label={t("browser.tabs.group")}
        aria-orientation="horizontal"
        onKeyDown={onKeyDown}
        className="flex min-w-0 items-end gap-1.5"
      >
        {tabs.map((tab) => {
          const label = tab.label || t("browser.tabs.empty");
          const state = tab.active ? "active" : "inactive";
          return (
            <div
              key={tab.id}
              data-state={state}
              onClick={() => onActivate(tab.id)}
              className={`flex min-w-0 max-w-64 items-center overflow-hidden rounded-t-lg border border-b-0 shadow-[inset_0_1px_0_rgba(255,255,255,0.02)] transition-colors duration-[var(--motion-fast)] motion-reduce:transition-none ${
                tab.active
                  ? "border-border-strong/60 bg-surface after:absolute after:-bottom-px after:left-2 after:right-2 after:h-px after:bg-accent-strong/80 after:content-['']"
                  : "border-transparent/80"
              } relative`}
            >
              <button
                type="button"
                role="tab"
                id={tabTriggerId(tab.id)}
                data-tab-id={tab.id}
                data-state={state}
                aria-selected={tab.active}
                aria-controls={tab.active ? TAB_PANEL_ID : undefined}
                tabIndex={tab.active ? 0 : -1}
                title={t("browser.tabs.switch", { label })}
                onClick={(event) => {
                  event.stopPropagation();
                  onActivate(tab.id);
                }}
                className="min-w-0 truncate rounded-t-md px-3 py-1.5 text-meta text-text-muted outline-none transition-colors duration-[var(--motion-fast)] select-none data-[state=inactive]:hover:bg-surface-raised data-[state=inactive]:hover:text-text data-[state=active]:font-medium data-[state=active]:text-text focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-strong motion-reduce:transition-none"
              >
                {label}
              </button>
              <IconButton
                label={t("browser.tabs.close", { label })}
                onClick={(event) => {
                  event.stopPropagation();
                  closeAndFocus(tab.id);
                }}
                className="rounded-sm"
              >
                <X size={14} strokeWidth={2} aria-hidden="true" />
              </IconButton>
            </div>
          );
        })}
      </div>
      <IconButton
        ref={newButtonRef}
        label={t("browser.tabs.new")}
        onClick={onNew}
        className="mb-1.5 text-text-muted hover:text-text"
      >
        <Plus size={16} strokeWidth={2} aria-hidden="true" />
      </IconButton>
    </div>
  );
}
