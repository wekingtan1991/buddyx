import { useTranslation } from "react-i18next";

import type { StorageMedium } from "../ipc/contract";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";

/**
 * 不可回收介质（U 盘 / 网络盘）的删除强确认（票 #12）。
 *
 * 必须显式告知「不可恢复」且只能通过点击确认按钮继续；Esc 取消。
 * 没有「下次不再提示」——数据不可恢复，每次都要用户重新做决定。
 * 强确认计数来自 #64 统一的 requestEntryCount（range 选区显示实际条目数）。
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

  return (
    <Dialog
      open
      role="alertdialog"
      onClose={onCancel}
      title={t("browser.permanentDelete.title")}
      className="border-danger"
      footer={
        <>
          <Button variant="secondary" onClick={onCancel}>
            {t("browser.permanentDelete.cancel")}
          </Button>
          <Button variant="danger" onClick={onConfirm}>
            {t("browser.permanentDelete.confirm")}
          </Button>
        </>
      }
    >
      <p className="mb-1">{t("browser.permanentDelete.warning", { count })}</p>
      <p className="text-meta text-danger">
        {t(`browser.permanentDelete.medium.${medium}`)} —{" "}
        {t("browser.permanentDelete.irreversible")}
      </p>
    </Dialog>
  );
}
