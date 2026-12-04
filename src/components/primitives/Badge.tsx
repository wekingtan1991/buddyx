import type { HTMLAttributes, ReactNode } from "react";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

/** 状态徽标：前景/背景成对取自 *-soft 令牌，避免占位文件徽标靠 alpha 挣扎对比度。 */
const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: "border-border bg-surface-3 text-text",
  accent: "border-border-strong bg-accent-soft text-accent-strong",
  success: "border-border-strong bg-success-soft text-success",
  warning: "border-border-strong bg-warning-soft text-warning",
  danger: "border-border-strong bg-danger-soft text-danger",
};

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  children: ReactNode;
}

export function Badge({ tone = "neutral", className = "", children, ...rest }: BadgeProps) {
  return (
    <span
      {...rest}
      className={`inline-flex min-h-5 items-center rounded border px-1.5 text-meta font-medium leading-4 ${TONE_CLASSES[tone]} ${className}`}
    >
      {children}
    </span>
  );
}
