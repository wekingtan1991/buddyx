import { Separator as SeparatorPrimitive, Toolbar as ToolbarPrimitive } from "radix-ui";
import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";

/** shadcn 形态的 Toolbar：Radix Toolbar 提供 role=toolbar 与方向语义。 */
export function Toolbar({ className, ...rest }: ComponentProps<typeof ToolbarPrimitive.Root>) {
  return <ToolbarPrimitive.Root {...rest} className={cn("flex items-center gap-0.5", className)} />;
}

/** 工具栏分隔条：纯装饰，不进可访问树。 */
export function ToolbarSeparator({
  className,
  ...rest
}: Omit<ComponentProps<typeof SeparatorPrimitive.Root>, "orientation" | "decorative">) {
  return (
    <SeparatorPrimitive.Root
      {...rest}
      orientation="vertical"
      decorative
      className={cn("mx-1 h-4 w-px shrink-0 bg-border", className)}
    />
  );
}

export { ToolbarPrimitive };
