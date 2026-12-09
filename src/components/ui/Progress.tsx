import { Progress as ProgressPrimitive } from "radix-ui";

import { cn } from "../../lib/utils";

const BAR_CLASSES = {
  accent: "bg-accent",
  success: "bg-success",
  danger: "bg-danger",
} as const;

export interface ProgressProps {
  /** 0–100；越界值夹取后交给 Radix。 */
  value: number;
  label: string;
  tone?: keyof typeof BAR_CLASSES;
}

/**
 * shadcn 形态的进度条：Radix Progress 提供 role=progressbar 与 aria-value*，
 * 轨道走 surface-3，前景色走状态令牌。
 */
export function Progress({ value, label, tone = "accent" }: ProgressProps) {
  const clamped = Math.max(0, Math.min(100, value));

  return (
    <ProgressPrimitive.Root
      value={clamped}
      aria-label={label}
      className="h-1.5 w-full overflow-hidden rounded border border-border bg-surface-3"
    >
      <ProgressPrimitive.Indicator
        className={cn(
          "h-full w-full transition-transform duration-[var(--motion-fast)]",
          BAR_CLASSES[tone],
        )}
        style={{ transform: `translateX(-${100 - clamped}%)` }}
      />
    </ProgressPrimitive.Root>
  );
}
