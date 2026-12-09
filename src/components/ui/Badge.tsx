import { cva, type VariantProps } from "class-variance-authority";
import type { HTMLAttributes, ReactNode } from "react";

import { cn } from "../../lib/utils";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

/**
 * 状态徽标：前景/背景成对取自 *-soft 令牌，避免靠 alpha 在暗底上挣扎对比度。
 * 形状与排版对齐 shadcn Badge，变体名沿用旧基元的 tone。
 */
export const badgeVariants = cva(
  "inline-flex min-h-5 shrink-0 items-center rounded border px-1.5 text-meta leading-4 font-medium",
  {
    variants: {
      tone: {
        neutral: "border-border bg-surface-3 text-text",
        accent: "border-border-strong bg-accent-soft text-accent-strong",
        success: "border-border-strong bg-success-soft text-success",
        warning: "border-border-strong bg-warning-soft text-warning",
        danger: "border-border-strong bg-danger-soft text-danger",
      },
    },
    defaultVariants: {
      tone: "neutral",
    },
  },
);

export interface BadgeProps
  extends HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {
  children: ReactNode;
}

export function Badge({ tone = "neutral", className, children, ...rest }: BadgeProps) {
  return (
    <span {...rest} data-tone={tone} className={cn(badgeVariants({ tone }), className)}>
      {children}
    </span>
  );
}
