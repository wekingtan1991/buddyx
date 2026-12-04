import { useEffect, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { addressBarReducer, initialAddressBarState } from "../features/browser/addressBarState";
import type { BrowserController } from "../features/browser/useDirectoryBrowser";
import { fallbackMessageKey } from "../ipc/errors";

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

  if (address.mode === "editing") {
    return (
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-1 rounded-md border border-accent bg-surface-raised px-1">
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
            className="min-w-0 flex-1 bg-transparent px-2 py-1 text-body text-text outline-none"
          />
          <button
            type="button"
            aria-label={t("browser.address.submit")}
            title={t("browser.address.submit")}
            disabled={submitting}
            onClick={() => void submit()}
            className="rounded px-2 py-1 text-meta text-accent-strong hover:bg-accent-soft disabled:opacity-40"
          >
            ↵
          </button>
          <button
            type="button"
            aria-label={t("browser.address.cancel")}
            title={t("browser.address.cancel")}
            onClick={() => dispatch({ type: "cancel", text: controller.addressText })}
            className="rounded px-1.5 py-1 text-xs text-text-muted hover:bg-surface-hover"
          >
            ✕
          </button>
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

  return (
    <div
      onClick={beginEdit}
      className="flex min-w-0 flex-1 items-center gap-1 rounded-md border border-border bg-surface-raised px-1"
    >
      <nav
        aria-label={t("browser.address.label")}
        className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden"
      >
        {crumbs.length === 0 ? (
          <span className="px-2 text-body text-text-muted">{t("browser.roots.empty")}</span>
        ) : (
          crumbs.map((crumb, index) => (
            <span key={crumb.key} className="flex min-w-0 shrink-0 items-center gap-0.5">
              {index > 0 ? (
                <span aria-hidden="true" className="px-0.5 text-text-muted">
                  ›
                </span>
              ) : null}
              <button
                type="button"
                aria-current={index === crumbs.length - 1 ? "location" : undefined}
                title={t("browser.address.jump", { label: crumb.label })}
                onClick={(event) => {
                  event.stopPropagation();
                  controller.navigateTo(crumb.target);
                }}
                className={`max-w-40 truncate rounded px-2 py-1 text-body hover:bg-accent-soft ${
                  index === crumbs.length - 1 ? "font-medium text-accent-strong" : "text-text"
                }`}
              >
                {crumb.label}
              </button>
            </span>
          ))
        )}
      </nav>
      <button
        type="button"
        aria-label={t("browser.address.edit")}
        title={t("browser.address.edit")}
        onClick={(event) => {
          event.stopPropagation();
          beginEdit();
        }}
        className="shrink-0 rounded px-1.5 py-1 text-xs text-text-muted hover:bg-surface-hover hover:text-text"
      >
        ✎
      </button>
    </div>
  );
}
