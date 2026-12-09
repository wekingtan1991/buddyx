import { ContextMenu as ContextMenuPrimitive } from "@animate-ui/react/primitives/radix-ui";
import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";
import { focusFirstItemOnOpen } from "./menuFocus";

/**
 * shadcn 形态的 ContextMenu（Radix）：portal + 显式 z 序 + 栈顶 Esc。
 * 业务侧仍以受控 open 驱动（右键请求带逻辑标识，不带路径）。
 *
 * `modal={false}`：菜单不是模态层，打开期间列表仍留在可访问树里（读屏可继续
 * 感知当前行），与资源管理器原生的非阻塞右键菜单一致。
 */
export function ContextMenuRoot({
  modal = false,
  ...rest
}: ComponentProps<typeof ContextMenuPrimitive.Root>) {
  return <ContextMenuPrimitive.Root {...rest} modal={modal} />;
}
export const ContextMenuTrigger = ContextMenuPrimitive.Trigger;

export function ContextMenuContent({
  className,
  align = "start",
  sideOffset = 0,
  ...rest
}: ComponentProps<typeof ContextMenuPrimitive.Content>) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Content
        // 菜单项是 tabIndex=-1，FocusScope 找不到可聚焦控件会把焦点放在面板
        // 本身；这里按 Radix 的一贯口径直接把焦点放到首个可用项。
        {...focusFirstItemOnOpen()}
        {...rest}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={8}
        className={cn(
          "z-40 max-h-[min(70vh,20rem)] min-w-40 overflow-auto rounded-md border border-border bg-surface-2 p-1 text-text outline-none",
          className,
        )}
      />
    </ContextMenuPrimitive.Portal>
  );
}

export function ContextMenuItem({
  className,
  danger = false,
  ...rest
}: ComponentProps<typeof ContextMenuPrimitive.Item> & { danger?: boolean }) {
  return (
    <ContextMenuPrimitive.Item
      {...rest}
      className={cn(
        "flex min-h-7 w-full cursor-default items-center gap-2 rounded-sm px-2 text-left text-meta outline-none select-none",
        danger ? "text-danger" : "text-text",
        "data-[highlighted]:bg-accent-soft data-[disabled]:pointer-events-none data-[disabled]:opacity-40",
        className,
      )}
    />
  );
}
