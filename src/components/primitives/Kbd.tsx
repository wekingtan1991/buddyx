import type { HTMLAttributes } from "react";

/** 键位提示：等宽字体 + 实色描边，字号 12px 下限。 */
export function Kbd({ className = "", ...rest }: HTMLAttributes<HTMLElement>) {
  return (
    <kbd
      {...rest}
      className={`inline-flex min-h-5 min-w-5 items-center justify-center rounded-sm border border-border bg-surface px-1 font-mono text-meta text-text-muted ${className}`}
    />
  );
}
