import type { HTMLAttributes } from "react";

import { cn } from "../../lib/utils";

/**
 * 键位提示：shadcn 无等价物，保留自绘 kbd。
 * 等宽字体 + 实色描边，最小字号 12px（可读性红线）。
 */
export function Kbd({ className, ...rest }: HTMLAttributes<HTMLElement>) {
  return (
    <kbd
      {...rest}
      className={cn(
        "inline-flex min-h-5 min-w-5 items-center justify-center rounded-sm border border-border bg-surface px-1 font-mono text-meta text-text-muted",
        className,
      )}
    />
  );
}
