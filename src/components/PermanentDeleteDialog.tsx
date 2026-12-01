import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

import type { StorageMedium } from "../ipc/contract";

/**
 * 不可回收介质（U 盘 / 网络盘）的删除强确认（票 #12）。
 *
 * 必须显式告知「不可恢复」且只能通过点击确认按钮或 Enter 继续；Esc 取消。
 * 没有「下次不再提示」——数据不可恢复，每次都要用户重新做决定。
 */
export function PermanentDeleteDialog({
  count,
  medium,
  onConfirm,
  onCancel,
}: {
  count: number;
  medium: StorageMedium;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const titleId = "permanent-delete-title";

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          }
        }}
        className="w-[min(26rem,90vw)] rounded-lg border border-danger/60 bg-surface-raised p-4 text-sm text-text shadow-xl focus:outline-none"
      >
        <h2 id={titleId} className="mb-2 font-semibold text-danger">
          {t("browser.permanentDelete.title")}
        </h2>
        <p className="mb-1">{t("browser.permanentDelete.warning", { count })}</p>
        <p className="mb-4 text-xs text-danger">
          {t(`browser.permanentDelete.medium.${medium}`)} —{" "}
          {t("browser.permanentDelete.irreversible")}
        </p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            autoFocus
            onClick={onCancel}
            className="rounded border border-border px-3 py-1 text-xs hover:bg-surface-hover"
          >
            {t("browser.permanentDelete.cancel")}
          </button>
          <button
            ref={confirmRef}
            type="button"
            onClick={onConfirm}
            className="rounded border border-danger bg-danger px-3 py-1 text-xs text-white hover:opacity-90"
          >
            {t("browser.permanentDelete.confirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
