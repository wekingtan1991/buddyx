import { cva, type VariantProps } from "class-variance-authority";
import { motion, type HTMLMotionProps } from "motion/react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { HOVER_SCALE, usePressTransition, useShouldReduceMotion } from "./motion";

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
  extends Omit<HTMLMotionProps<"span">, "ref">, VariantProps<typeof badgeVariants> {
  children: ReactNode;
}

/**
 * 票 #243：Badge 手写 `motion.span`（库里没有对应组件）。徽标本身不接收点击，
 * 但它挂在可 hover 的行/卡片里，跟随容器做一档放大与 spring 回落，让「整行在
 * 动」有连续感；reduce 语义与库版 Button 同一套判断。
 */
export function Badge({ tone = "neutral", className, children, ...rest }: BadgeProps) {
  const reduce = useShouldReduceMotion();
  const press = usePressTransition();

  return (
    <motion.span
      {...rest}
      data-tone={tone}
      whileHover={reduce ? undefined : { scale: HOVER_SCALE }}
      transition={press}
      className={cn(badgeVariants({ tone }), className)}
    >
      {children}
    </motion.span>
  );
}
