import {
  useEffect,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { addressBarReducer, initialAddressBarState } from "../features/browser/addressBarState";
import type { BrowserController } from "../features/browser/useDirectoryBrowser";
import { fallbackMessageKey } from "../ipc/errors";
import { IconButton } from "./primitives";
import { useCrumbPlan } from "./useCrumbPlan";

/** 面包屑只读态 ↔ 地址栏编辑态；显示文本始终来自后端。 */
export function AddressBar({ controller }: { controller: BrowserController }) {
  const { t } = useTranslation();
  const [address, dispatch] = useReducer(addressBarReducer, initialAddressBarState);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastFocusNonce = useRef(0);
  const { target, state } = controller;
  const root = state.roots.find((candidate) => candidate.id === target?.rootId);

  useEffect(() => {
    const request = controller.addressFocusRequest;
    if (!request || request.nonce === lastFocusNonce.current) {
      return;
    }
    lastFocusNonce.current = request.nonce;
    if (address.mode === "editing") {
      // 编辑态里重复按 Ctrl+L 只重新聚焦，不能用旧文本覆盖未提交草稿。
      inputRef.current?.focus();
      inputRef.current?.select();
    } else {
      dispatch({ type: "beginEdit", text: request.text });
    }
  }, [controller.addressFocusRequest, address.mode]);

  useEffect(() => {
    if (address.mode === "editing") {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [address.mode]);

  useEffect(() => {
    dispatch({ type: "targetChanged", text: controller.addressText });
  }, [controller.addressText]);

  const beginEdit = () => {
    dispatch({ type: "beginEdit", text: controller.addressText });
  };

  const submit = async () => {
    if (submitting) {
      return;
    }
    setSubmitting(true);
    try {
      const result = await controller.navigateFromAddress(address.draft);
      if (result.ok) {
        dispatch({ type: "submitSucceeded", text: result.view.displayPath });
      } else {
        dispatch({ type: "submitFailed", error: result.error });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const crumbs = target
    ? [
        {
          key: "root",
          // 根描述符由后端随导航结果带回；拿不到时退回裸标识（不解析、不拼路径）。
          label: root
            ? t(root.kind === "unc" ? "browser.root.unc" : "browser.root.drive", {
                label: root.label,
              })
            : target.rootId,
          target: { rootId: target.rootId, segments: [] },
        },
        ...target.segments.map((segment, index) => ({
          key: `${index}-${segment}`,
          label: segment,
          target: { rootId: target.rootId, segments: target.segments.slice(0, index + 1) },
        })),
      ]
    : [];

  // 宽度 → 可见段数结算（票 177）：当前目录永远优先，先折叠祖先。
  // 钩子必须在编辑态 early return 之前调用（rules-of-hooks）。
  const { containerRef, measureRow, plan } = useCrumbPlan(
    crumbs.map((crumb) => crumb.label),
    {
      overflowLabel: "…",
      itemClass: "px-2 py-1 text-body",
      separator: "›",
      separatorClass: "px-0.5 text-text-muted",
      gapPx: 4,
    },
  );

  if (address.mode === "editing") {
    return (
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-1 rounded-md border border-accent bg-surface px-1">
          <input
            ref={inputRef}
            aria-label={t("browser.address.edit")}
            value={address.draft}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => dispatch({ type: "changeDraft", text: event.currentTarget.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void submit();
              } else if (event.key === "Escape") {
                event.preventDefault();
                dispatch({ type: "cancel", text: controller.addressText });
              }
            }}
            className="min-w-0 flex-1 bg-transparent px-2 py-1 text-body text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-strong"
          />
          <IconButton
            label={t("browser.address.submit")}
            disabled={submitting}
            onClick={() => void submit()}
            className="text-accent-strong hover:bg-accent-soft"
          >
            ↵
          </IconButton>
          <IconButton
            label={t("browser.address.cancel")}
            onClick={() => dispatch({ type: "cancel", text: controller.addressText })}
          >
            ✕
          </IconButton>
        </div>
        {address.error ? (
          <span role="alert" className="px-1 text-meta text-danger">
            {t(address.error.messageKey, {
              defaultValue: t(fallbackMessageKey(address.error.code)),
            })}
          </span>
        ) : null}
      </div>
    );
  }

  const current = crumbs.length > 0 ? crumbs[crumbs.length - 1] : null;
  const visibleAncestors = plan
    ? crumbs.slice(plan.visibleFrom, Math.max(plan.visibleFrom, crumbs.length - 1))
    : crumbs.slice(0, Math.max(0, crumbs.length - 1));
  const collapsedCrumbs = plan ? crumbs.slice(0, plan.visibleFrom) : [];
  const separator = (
    <span aria-hidden="true" className="shrink-0 px-0.5 text-text-muted">
      ›
    </span>
  );

  return (
    <div
      onClick={beginEdit}
      className="relative flex min-w-0 flex-1 items-center gap-1 rounded-md border border-border bg-surface px-1"
    >
      <nav
        ref={containerRef}
        aria-label={t("browser.address.label")}
        className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden"
      >
        {crumbs.length === 0 ? (
          <span className="px-2 text-body text-text-muted">{t("browser.roots.empty")}</span>
        ) : (
          <>
            {plan?.showMenu ? (
              <OverflowMenu
                crumbs={collapsedCrumbs}
                onNavigate={controller.navigateTo}
                label={t("browser.address.overflow", { count: collapsedCrumbs.length })}
                menuLabel={t("browser.address.overflowMenu")}
              />
            ) : null}
            {visibleAncestors.map((crumb) => (
              <span key={crumb.key} className="flex shrink-0 items-center gap-0.5">
                {separator}
                <button
                  type="button"
                  title={t("browser.address.jump", { label: crumb.label })}
                  onClick={(event) => {
                    event.stopPropagation();
                    controller.navigateTo(crumb.target);
                  }}
                  className="shrink-0 rounded px-2 py-1 text-body text-text hover:bg-accent-soft"
                >
                  {crumb.label}
                </button>
              </span>
            ))}
            {current ? (
              <span
                className={`flex items-center gap-0.5 ${
                  plan?.currentTruncated ? "min-w-0 flex-1" : "shrink-0"
                }`}
              >
                {separator}
                {/* 当前段不做「跳转到自己」的按钮：文本呈现 + 完整路径 tooltip（票 177）。 */}
                <span
                  aria-current="location"
                  title={controller.addressText}
                  className="min-w-0 truncate rounded px-2 py-1 text-body font-medium text-accent-strong"
                >
                  {current.label}
                </span>
              </span>
            ) : null}
          </>
        )}
      </nav>
      {measureRow}
      <IconButton
        label={t("browser.address.edit")}
        onClick={(event) => {
          event.stopPropagation();
          beginEdit();
        }}
        className="shrink-0"
      >
        ✎
      </IconButton>
    </div>
  );
}

/**
 * 被折叠层级的 `…` 菜单（票 177）。
 *
 * 根 → 上级顺序列出全部被折叠层级；键盘可达（Enter/Space 开、方向键移动、
 * Esc 关并归还焦点、点击外部关），点击不会误入地址栏编辑态。菜单经
 * portal 挂到 body，避免被面包屑容器的 overflow-hidden 裁掉。
 */
function OverflowMenu({
  crumbs,
  onNavigate,
  label,
  menuLabel,
}: {
  crumbs: { key: string; label: string; target: { rootId: string; segments: string[] } }[];
  onNavigate: (target: { rootId: string; segments: string[] }) => void;
  label: string;
  menuLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);

  const openMenu = () => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (rect) {
      setPosition({ top: rect.bottom + 4, left: rect.left });
    }
    setOpen(true);
  };
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) {
      buttonRef.current?.focus();
    }
  };

  useEffect(() => {
    if (!open) {
      return;
    }
    // 打开后焦点进菜单首项，方向键即可移动。
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const onMouseDown = (event: MouseEvent) => {
      const targetNode = event.target as Node;
      if (!menuRef.current?.contains(targetNode) && !buttonRef.current?.contains(targetNode)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [open]);

  const moveFocus = (step: number) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);
    const index = items.findIndex((item) => item === document.activeElement);
    if (items.length === 0) {
      return;
    }
    const next = (index + step + items.length) % items.length;
    items[next].focus();
  };

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      // 阻断到原生事件，避免窗口级快捷键（controller.onKeyDown）同时响应。
      event.nativeEvent.stopPropagation();
      close(true);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.nativeEvent.stopPropagation();
      moveFocus(event.key === "ArrowDown" ? 1 : -1);
    }
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        onClick={(event) => {
          event.stopPropagation();
          if (open) {
            close(true);
          } else {
            openMenu();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            event.stopPropagation();
            if (!open) {
              openMenu();
            }
          }
        }}
        className={`shrink-0 rounded px-2 py-1 text-body hover:bg-accent-soft ${
          open ? "bg-accent-soft text-accent-strong" : "text-text"
        }`}
      >
        …
      </button>
      {open && position
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              aria-label={menuLabel}
              onKeyDown={onKeyDown}
              style={{ position: "fixed", top: position.top, left: position.left }}
              className="z-50 max-h-64 min-w-48 overflow-auto rounded-md border border-border bg-surface py-1 shadow-lg"
            >
              {crumbs.map((crumb) => (
                <button
                  key={crumb.key}
                  type="button"
                  role="menuitem"
                  title={crumb.label}
                  onClick={(event) => {
                    event.stopPropagation();
                    close(false);
                    onNavigate(crumb.target);
                  }}
                  className="flex w-full items-center truncate px-2 py-1 text-left text-body text-text hover:bg-accent-soft"
                >
                  {crumb.label}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
