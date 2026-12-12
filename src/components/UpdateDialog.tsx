/** 更新对话框（票 #198）：状态机每一阶段都有明确文案与可达按钮。 */

import { useTranslation } from "react-i18next";

import { downloadProgressPercent, type UpdateState } from "../features/update/updateState";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import { Progress } from "./ui/Progress";

export interface UpdateDialogProps {
  state: UpdateState;
  /** 有进行中的 Operation：安装会清掉撤销栈与覆盖暂存，必须先拦住。 */
  installBlocked: boolean;
  onClose: () => void;
  onDownload: () => void;
  onCancelDownload: () => void;
  onInstall: () => void;
  onRetry: () => void;
}

export function UpdateDialog({
  state,
  installBlocked,
  onClose,
  onDownload,
  onCancelDownload,
  onInstall,
  onRetry,
}: UpdateDialogProps) {
  const { t } = useTranslation();
  const version = state.info?.version ?? "";
  const notes = state.info?.notes?.trim();
  // info 缺失时版本为空，不能用带 {{version}} 的模板渲染出「新版本 ，是否更新？」（票 #235 第 16 条）。
  const hasVersion = version !== "";

  const footer = (() => {
    switch (state.phase) {
      case "available":
        return (
          <>
            <Button variant="secondary" onClick={onClose}>
              {t("update.dialog.later")}
            </Button>
            <Button variant="primary" onClick={onDownload}>
              {t("update.dialog.updateNow")}
            </Button>
          </>
        );
      case "downloading":
        return (
          <Button variant="secondary" onClick={onCancelDownload}>
            {t("update.dialog.cancel")}
          </Button>
        );
      case "downloaded":
        return (
          <>
            <Button variant="secondary" onClick={onClose}>
              {t("update.dialog.later")}
            </Button>
            <Button variant="primary" onClick={onInstall} disabled={installBlocked}>
              {t("update.dialog.install")}
            </Button>
          </>
        );
      case "installing":
        // 正文已说明「不可取消」，footer 的禁用按钮换中性文案，不再暗示可取消。
        return (
          <Button variant="secondary" disabled>
            {t("update.dialog.installingFooter")}
          </Button>
        );
      case "failed":
        return (
          <>
            <Button variant="secondary" onClick={onClose}>
              {t("update.dialog.later")}
            </Button>
            <Button variant="primary" onClick={onRetry}>
              {t("update.dialog.retry")}
            </Button>
          </>
        );
      default:
        return (
          <Button variant="secondary" onClick={onClose}>
            {t("update.dialog.close")}
          </Button>
        );
    }
  })();

  return (
    <Dialog open onClose={onClose} title={t("update.dialog.title")} footer={footer}>
      <div className="grid gap-3">
        {state.phase === "checking" ? <p>{t("update.dialog.checking")}</p> : null}

        {state.phase === "upToDate" ? <p>{t("update.dialog.upToDate")}</p> : null}

        {state.phase === "available" ? (
          <>
            <p>
              {t(hasVersion ? "update.dialog.available" : "update.dialog.availableNoVersion", {
                version,
              })}
            </p>
            {notes ? (
              <div className="grid gap-1">
                <span className="text-meta font-medium text-text-muted">
                  {t("update.dialog.notesLabel")}
                </span>
                {/* notes 是纯文本：不注入 HTML，也不放开 CSP img-src。 */}
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-body">
                  {notes}
                </pre>
              </div>
            ) : null}
          </>
        ) : null}

        {state.phase === "downloading" ? (
          <div className="grid gap-2">
            <p>
              {t(hasVersion ? "update.dialog.downloading" : "update.dialog.downloadingNoVersion", {
                version,
              })}
            </p>
            <Progress
              value={downloadProgressPercent(state)}
              label={t("update.dialog.downloadProgress")}
            />
          </div>
        ) : null}

        {state.phase === "downloaded" ? (
          <>
            <p>
              {t(hasVersion ? "update.dialog.downloaded" : "update.dialog.downloadedNoVersion", {
                version,
              })}
            </p>
            {installBlocked ? (
              <p className="text-danger" role="alert">
                {t("update.dialog.blockedByOperation")}
              </p>
            ) : null}
          </>
        ) : null}

        {state.phase === "installing" ? (
          <div className="grid gap-2">
            <p>{t("update.dialog.installing")}</p>
            <p>{t("update.dialog.installingHint")}</p>
            <p className="text-meta text-text-muted">{t("update.dialog.cannotCancel")}</p>
          </div>
        ) : null}

        {state.phase === "failed" ? (
          <p className="text-danger" role="alert">
            {t(state.failureMessageKey ?? "update.dialog.failed", {
              defaultValue: t("update.dialog.failed"),
            })}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
