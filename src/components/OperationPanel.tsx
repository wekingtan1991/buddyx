import { useTranslation } from "react-i18next";

import type { OperationView } from "../features/browser/useDirectoryBrowser";
import { Button } from "./ui/Button";

/** 面板最多渲染的失败明细条数；与后端 MAX_PROGRESS_FAILURES 对齐（票 #140）。 */
const MAX_VISIBLE_FAILURES = 200;

/**
 * 文件操作进度面板：显示当前 Transaction 的完成/跳过计数与当前条目名。
 *
 * 并发 Operation 各有自己的进度（#54 用户故事 11）：面板默认展示最新提交的
 * 那个，多于一个时在上方列出全部，点一下即可切换查看并取消（票 #34）。
 * 终态保留在面板上，让「部分完成」的汇总被看见；用户按 Esc 或点关闭清除。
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
  const percent =
    operation.total > 0
      ? Math.round(((operation.completed + operation.failed) / operation.total) * 100)
      : 0;
  const finished = !operation.canCancel;
  const visibleFailures = operation.failures.slice(0, MAX_VISIBLE_FAILURES);
  // failed 是后端全量计数，明细可能被截断；差额就是没渲染出来的条目数。
  const hiddenFailures = Math.max(0, operation.failed - visibleFailures.length);

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex shrink-0 flex-col border-b border-border bg-surface-raised px-3 py-1.5 text-meta"
    >
      {operations.length > 1 ? (
        <div
          role="tablist"
          aria-label={t("browser.operation.listLabel")}
          className="mb-1 flex flex-wrap items-center gap-1"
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

      <div className="flex items-center gap-3">
        <span className="shrink-0 font-medium text-accent-strong">
          {t(`browser.operation.state.${operation.state}`)}
        </span>

        <div className="flex min-w-0 flex-1 items-center gap-2">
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
          {operation.currentName ? (
            <span className="min-w-0 truncate text-text-muted" title={operation.currentName}>
              {operation.currentName}
            </span>
          ) : null}
        </div>

        {operation.canCancel ? (
          <Button
            variant="secondary"
            onClick={onCancel}
            aria-label={t("browser.operation.cancelHint")}
            className="shrink-0 px-2 py-0.5"
          >
            {t("browser.operation.cancel")}
          </Button>
        ) : (
          <Button variant="ghost" onClick={onDismiss} className="shrink-0 px-2 py-0.5">
            {t("browser.operation.dismiss")}
          </Button>
        )}
        <span className="sr-only">{finished ? t("browser.operation.finished") : ""}</span>
      </div>

      {visibleFailures.length > 0 || hiddenFailures > 0 ? (
        <ul className="mt-1 flex min-w-0 flex-col gap-0.5 border-t border-border pt-1 text-meta text-text-muted">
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
    </div>
  );
}
