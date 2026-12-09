import type { ComponentPropsWithRef } from "react";

import { cn } from "../../lib/utils";

export type InputProps = ComponentPropsWithRef<"input">;

/** shadcn 形态的 Input：正文 12px 起步，焦点环走实色令牌，不依赖 alpha。 */
export function Input({ className, type = "text", ...rest }: InputProps) {
  return (
    <input
      {...rest}
      type={type}
      className={cn(
        "min-h-7 rounded-md border border-border bg-surface-2 px-2 text-meta text-text placeholder:text-text-meta focus-visible:border-accent-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-strong motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-40",
        className,
      )}
    />
  );
}
