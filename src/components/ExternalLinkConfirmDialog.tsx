import { useTranslation } from "react-i18next";

import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";

/**
 * `.url` 快捷方式的外链两阶段确认（票 #234，coding-standards §6）。
 *
 * 自绘对话框替代 window.confirm：目标 URL 完整可见（不受系统原生框截断）、
 * Enter 确认 / Esc 取消与其它对话框同一套键盘语汇。确认才带 allowExternal
 * 重发；拒绝停在原地，不碰系统默认动作。
 */
export function ExternalLinkConfirmDialog({
  url,
  onConfirm,
  onCancel,
}: {
  url: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();

  return (
    <Dialog
      open
      onClose={onCancel}
      title={t("ipc.open.externalTitle")}
      description={t("ipc.open.externalBody")}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel}>
            {t("ipc.open.externalCancel")}
          </Button>
          <Button variant="primary" onClick={onConfirm}>
            {t("ipc.open.externalAccept")}
          </Button>
        </>
      }
    >
      <p className="text-meta break-all rounded border border-border bg-surface-3 px-2 py-1 font-mono">
        {url}
      </p>
    </Dialog>
  );
}
