import { CircleAlert, CircleCheck, CircleX, Info, X } from "lucide-react";
import type { ReactNode } from "react";

export type ToastTone = "status" | "success" | "warning" | "danger";

/** 语义与配色成对绑定：status/success 走 polite，warning/danger 走 alert。 */
const TONE_STYLES: Record<ToastTone, { role: "status" | "alert"; shell: string; icon: string }> = {
  status: {
    role: "status",
    shell: "border-border-strong bg-surface-2 text-text",
    icon: "text-text-muted",
  },
  success: {
    role: "status",
    shell: "border-success bg-success-soft text-success",
    icon: "text-success",
  },
  warning: {
    role: "alert",
    shell: "border-warning bg-warning-soft text-warning",
    icon: "text-warning",
  },
  danger: {
    role: "alert",
    shell: "border-danger bg-danger-soft text-danger",
    icon: "text-danger",
  },
};

/**
 * 右下角轻提示（票 #67）。
 *
 * 只做一次性告知：插入即被屏幕阅读器播报，不抢焦点、不自动消失。关闭按钮可
 * Tab 到达；位置避开底部状态栏，窄窗下收进视口。动效遵守 prefers-reduced-motion。
 */
export function Toast({
  tone,
  title,
  children,
  onDismiss,
  dismissLabel,
}: {
  tone: ToastTone;
  title: ReactNode;
  children?: ReactNode;
  onDismiss: () => void;
  dismissLabel: string;
}) {
  const style = TONE_STYLES[tone];

  return (
    <div
      role={style.role}
      aria-live={style.role === "alert" ? "assertive" : "polite"}
      data-tone={tone}
      className={`toast-enter fixed bottom-10 right-4 z-[60] w-[min(24rem,calc(100vw-2rem))] rounded-md border px-3 py-2 text-meta shadow-md ${style.shell}`}
    >
      <div className="flex items-start gap-2">
        <span aria-hidden="true" className={`mt-0.5 shrink-0 ${style.icon}`}>
          {tone === "success" ? (
            <CircleCheck size={14} strokeWidth={2} aria-hidden="true" />
          ) : tone === "warning" ? (
            <CircleAlert size={14} strokeWidth={2} aria-hidden="true" />
          ) : tone === "danger" ? (
            <CircleX size={14} strokeWidth={2} aria-hidden="true" />
          ) : (
            <Info size={14} strokeWidth={2} aria-hidden="true" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-medium">{title}</div>
          {children ? <div className="mt-1 space-y-0.5 text-text">{children}</div> : null}
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label={dismissLabel}
          className="shrink-0 rounded px-1 py-0.5 transition-colors duration-[var(--motion-fast)] hover:underline motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-strong"
        >
          <X size={14} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
