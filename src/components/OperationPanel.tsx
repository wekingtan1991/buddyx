import { X } from "lucide-react";
import { motion } from "motion/react";
import { useTranslation } from "react-i18next";

import type { OperationView } from "../features/browser/useDirectoryBrowser";
import { NOTIFICATION_TRANSITION_MS, useNotificationPaused } from "./NotificationStack";
import { Button, IconButton } from "./ui/Button";
import { useShouldReduceMotion } from "./ui/motion";
import { useAutoDismiss } from "./useAutoDismiss";

/** 面板最多渲染的失败明细条数；与后端 MAX_PROGRESS_FAILURES 对齐（票 #140）。 */
const MAX_VISIBLE_FAILURES = 200;

/** 失败明细区自身的高度上限：明细再长也不把同栈的其他通知顶出视口。 */
const MAX_FAILURES_HEIGHT = "max-h-32";

const ENTER_OFFSET = 6;

/**
 * 文件操作进度卡片（票 #178）：右下角浮层，不占文档流、不推挤列表。
 *
 * 并发 Operation 各有自己的进度（#54 用户故事 11）：卡片默认展示最新提交的
 * 那个，多于一个时在上方列出全部，点一下即可切换查看并取消（票 #34）。
 * 标题始终带操作类型——单操作时「已完成 1/1」脱离上下文就没意义了。
 */
export function OperationPanel({
  operation,
  operations,
  onSelect,
  onCancel,
  onDismiss,
}: {
  operation: OperationView;
  operations: OperationView[];
  onSelect: (operationId: string) => void;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const reduce = useShouldReduceMotion();
  // 票 #138：目录复制的子项级失败逐条计入 failed，completed + failed 可能
  // 超过 total，百分比夹持在 100 以内。
  const percent =
    operation.total > 0
      ? Math.min(
          100,
          Math.round(((operation.completed + operation.failed) / operation.total) * 100),
        )
      : 0;
  const finished = !operation.canCancel;
  const visibleFailures = operation.failures.slice(0, MAX_VISIBLE_FAILURES);
  // failed 是后端全量计数，明细可能被截断；差额就是没渲染出来的条目数。
  const hiddenFailures = Math.max(0, operation.failed - visibleFailures.length);
  // 取消≠失败：后端只把失败记进 failed，取消跳过的条目按差额派生（票 #290，
  // 零契约变更）。只在取消终态展示——Running 态的差额只是「还没处理到」。
  const cancelledCount = Math.max(0, operation.total - operation.completed - operation.failed);

  return (
    <motion.div
      role="status"
      aria-live="polite"
      initial={reduce ? false : { opacity: 0, y: ENTER_OFFSET }}
      animate={reduce ? undefined : { opacity: 1, y: 0 }}
      exit={reduce ? undefined : { opacity: 0, y: ENTER_OFFSET }}
      transition={{ duration: NOTIFICATION_TRANSITION_MS / 1000 }}
      className="pointer-events-auto flex w-full flex-col gap-1 rounded-md border border-border bg-surface-raised px-3 py-2 text-meta shadow-md"
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 truncate font-medium text-accent-strong">
          {t("browser.operation.title", {
            kind: t(`browser.operation.kind.${operation.kind}`),
            state: t(`browser.operation.state.${operation.state}`),
          })}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {operation.canCancel ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={onCancel}
              aria-label={t("browser.operation.cancelHint")}
            >
              {t("browser.operation.cancel")}
            </Button>
          ) : (
            <IconButton
              label={t("browser.operation.dismiss")}
              onClick={onDismiss}
              className="size-6"
            >
              <X size={14} strokeWidth={2} />
            </IconButton>
          )}
        </span>
      </div>

      {operations.length > 1 ? (
        <div
          role="tablist"
          aria-label={t("browser.operation.listLabel")}
          className="flex flex-wrap items-center gap-1"
        >
          {operations.map((item) => {
            const selected = item.operationId === operation.operationId;
            return (
              <button
                key={item.operationId}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => onSelect(item.operationId)}
                className={`rounded border px-2 py-0.5 tabular-nums transition-colors duration-[var(--motion-fast)] motion-reduce:transition-none ${
                  selected
                    ? "border-border-strong bg-accent-soft text-accent-strong"
                    : "border-border text-text-muted hover:bg-surface-hover"
                }`}
              >
                {t(`browser.operation.kind.${item.kind}`)} {item.completed + item.failed}/
                {item.total}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="flex min-w-0 items-center gap-2">
        <div
          className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-surface-hover"
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-[var(--motion-fast)] motion-reduce:transition-none"
            style={{ width: `${percent}%` }}
          />
        </div>
        <span className="shrink-0 tabular-nums text-text-muted">
          {operation.completed + operation.failed}/{operation.total}
        </span>
        {operation.failed > 0 ? (
          <span className="shrink-0 text-danger">
            {t("browser.operation.skipped", { count: operation.failed })}
          </span>
        ) : null}
        {operation.state === "cancelled" && cancelledCount > 0 ? (
          <span className="shrink-0 text-text-muted">
            {t("browser.operation.cancelledCount", { count: cancelledCount })}
          </span>
        ) : null}
      </div>

      {operation.currentName ? (
        <div className="min-w-0 truncate text-text-muted" title={operation.currentName}>
          {operation.currentName}
        </div>
      ) : null}

      {visibleFailures.length > 0 || hiddenFailures > 0 ? (
        <ul
          className={`flex min-w-0 flex-col gap-0.5 overflow-y-auto border-t border-border pt-1 text-meta text-text-muted ${MAX_FAILURES_HEIGHT}`}
        >
          {visibleFailures.map((failure) => (
            <li key={failure.entryId} className="flex min-w-0 gap-2">
              <span className="min-w-0 truncate" title={failure.name}>
                {failure.name}
              </span>
              <span className="shrink-0 text-danger">
                {t(failure.messageKey)}
                {failure.holder
                  ? ` — ${t("browser.operation.heldBy", { holder: failure.holder })}`
                  : ""}
              </span>
            </li>
          ))}
          {hiddenFailures > 0 ? (
            <li className="text-text-muted">
              {t("browser.notice.more", { count: hiddenFailures })}
            </li>
          ) : null}
        </ul>
      ) : null}

      <span className="sr-only">{finished ? t("browser.operation.finished") : ""}</span>
    </motion.div>
  );
}

/**
 * 每个 Operation 各自的自动关闭计时（票 #178）。
 *
 * 计时按 operationId 独立进行：切换卡片当前展示项不会重置其他项的倒计时。
 * 运行中常驻；终态干净（无失败、未降级撤销）才 5s 后关闭，失败明细与降级
 * 信息留在卡片上等用户关闭。
 */
export function OperationAutoDismiss({
  operations,
  onDismiss,
}: {
  operations: OperationView[];
  onDismiss: (operationId: string) => void;
}) {
  const paused = useNotificationPaused();
  return operations.map((item) => (
    <OperationDismissTimer
      key={item.operationId}
      operation={item}
      paused={paused}
      onDismiss={onDismiss}
    />
  ));
}

function OperationDismissTimer({
  operation,
  paused,
  onDismiss,
}: {
  operation: OperationView;
  paused: boolean;
  onDismiss: (operationId: string) => void;
}) {
  const terminal = !operation.canCancel;
  const clean = operation.failed === 0 && !operation.undoDegraded;
  useAutoDismiss(terminal && clean, paused, () => onDismiss(operation.operationId));
  return null;
}
