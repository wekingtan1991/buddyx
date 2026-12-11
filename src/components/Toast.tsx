import { CircleAlert, CircleCheck, CircleX, Info, X } from "lucide-react";
import { motion, useIsPresent } from "motion/react";
import type { ReactNode } from "react";

import { IconButton } from "./ui/Button";
import { useShouldReduceMotion } from "./ui/motion";
import { NOTIFICATION_TRANSITION_MS, useNotificationPaused } from "./NotificationStack";
import { useAutoDismiss } from "./useAutoDismiss";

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

/** 纯告知类提示 5s 自动消失；带失败或降级信息的必须常驻到用户关闭（票 #178）。 */
const AUTO_DISMISS_TONES: ReadonlySet<ToastTone> = new Set<ToastTone>(["status", "success"]);

const ENTER_OFFSET = 6;

/**
 * 右下角轻提示（票 #67 / #178）。
 *
 * 只做一次性告知：插入即被屏幕阅读器播报，不抢焦点。status / success 在
 * `AUTO_DISMISS_MS` 后自动消失，warning / danger 常驻——失败明细只在这里和
 * 进度卡片有落点，消失就无迹可查。关闭按钮可 Tab 到达；动效遵守
 * prefers-reduced-motion。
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
  const reduce = useShouldReduceMotion();
  const paused = useNotificationPaused();
  // 退场中的旧提示不再计时：否则它到点会把刚顶替它的新提示一起关掉。
  const present = useIsPresent();
  useAutoDismiss(AUTO_DISMISS_TONES.has(tone) && present, paused, onDismiss);

  return (
    <motion.div
      role={style.role}
      aria-live={style.role === "alert" ? "assertive" : "polite"}
      data-tone={tone}
      initial={reduce ? false : { opacity: 0, y: ENTER_OFFSET }}
      animate={reduce ? undefined : { opacity: 1, y: 0 }}
      exit={reduce ? undefined : { opacity: 0, y: ENTER_OFFSET }}
      transition={{ duration: NOTIFICATION_TRANSITION_MS / 1000 }}
      className={`pointer-events-auto w-full rounded-md border px-3 py-2 text-meta shadow-md ${style.shell}`}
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
        <IconButton label={dismissLabel} onClick={onDismiss} className="size-6 shrink-0">
          <X size={14} strokeWidth={2} />
        </IconButton>
      </div>
    </motion.div>
  );
}
