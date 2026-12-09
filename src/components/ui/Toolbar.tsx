import { motion } from "motion/react";
import { Separator as SeparatorPrimitive, Toolbar as ToolbarPrimitive } from "radix-ui";
import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";
import { useEntranceTransition, useShouldReduceMotion } from "./motion";

/**
 * 票 #243：Toolbar 库里没有对应组件（CLI 的 `NOT_ANIMATED` 明列 toolbar），
 * 按规格 0003 §4 的写法手写 `motion.div` 包裹，spring 参数取库的 entrance 一档。
 *
 * 动效只做整条栏的挂载进场（透明度 + 2px 上移）：整栏 hover 缩放没有交互含义。
 * 按钮级的 hover/tap 由库版 Button 自己负责，这里不重复。
 *
 * Radix `Toolbar.Root` 留在内层承载 `role=toolbar` 与方向语义，外层 motion.div
 * 承担布局与位置——多一层 div 换来的是不用把 Radix 的 DOM 事件签名逐个从
 * Motion 的类型里剔掉（`onAnimationStart` / `onDragStart` 两边同名不同签名）。
 */
export function Toolbar({ className, ...rest }: ComponentProps<typeof ToolbarPrimitive.Root>) {
  const reduce = useShouldReduceMotion();
  const enter = useEntranceTransition();

  return (
    <motion.div
      initial={reduce ? false : { opacity: 0, y: -2 }}
      animate={reduce ? undefined : { opacity: 1, y: 0 }}
      transition={enter}
      className={cn("flex min-w-0 items-center", className)}
    >
      <ToolbarPrimitive.Root {...rest} className="flex min-w-0 items-center gap-0.5" />
    </motion.div>
  );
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
