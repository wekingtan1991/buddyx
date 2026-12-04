import type { HTMLAttributes } from "react";

export type ToolbarProps = HTMLAttributes<HTMLDivElement>;

/** 工具栏容器：role=toolbar，键盘导航分组语义由 aria-label 提供。 */
export function Toolbar({ className = "", role = "toolbar", ...rest }: ToolbarProps) {
  return <div {...rest} role={role} className={`flex items-center gap-0.5 ${className}`} />;
}

/** 工具栏分隔条：纯装饰，不进可访问树。 */
export function ToolbarSeparator() {
  return <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border" />;
}
