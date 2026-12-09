import { DropdownMenu as DropdownMenuPrimitive } from "@animate-ui/react/primitives/radix-ui";
import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";
import { focusFirstItemOnOpen } from "./menuFocus";

/**
 * shadcn 形态的 DropdownMenu（Radix）：portal 到 body、显式 z 序、方向键 /
 * Home / End / Esc 与焦点归还全部由 Radix 处理。
 *
 * `modal={false}`：下拉不把背景从可访问树里摘掉，菜单外内容仍可被读屏感知。
 */
export function DropdownMenu({
  modal = false,
  ...rest
}: ComponentProps<typeof DropdownMenuPrimitive.Root>) {
  return <DropdownMenuPrimitive.Root {...rest} modal={modal} />;
}
export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;
export const DropdownMenuGroup = DropdownMenuPrimitive.Group;

export function DropdownMenuContent({
  className,
  sideOffset = 4,
  align = "start",
  ...rest
}: ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        {...focusFirstItemOnOpen()}
        {...rest}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={8}
        className={cn(
          "z-50 max-h-80 min-w-40 overflow-auto rounded-md border border-border bg-surface-2 p-1 text-text outline-none",
          className,
        )}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

export function DropdownMenuItem({
  className,
  danger = false,
  ...rest
}: ComponentProps<typeof DropdownMenuPrimitive.Item> & { danger?: boolean }) {
  return (
    <DropdownMenuPrimitive.Item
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

export function DropdownMenuSeparator({
  className,
  ...rest
}: ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator {...rest} className={cn("my-1 h-px bg-border", className)} />
  );
}
