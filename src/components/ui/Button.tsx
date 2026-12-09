import { Button as AnimateButton } from "@animate-ui/react/primitives/buttons/button";
import { cva, type VariantProps } from "class-variance-authority";
import type { HTMLMotionProps } from "motion/react";
import type { ReactNode, Ref } from "react";

import { cn } from "../../lib/utils";
import { HOVER_SCALE, TAP_SCALE } from "./motion";

/**
 * 票 #243：Button 直接用 Animate UI 库版（`@animate-ui/react/primitives/buttons/button`）。
 *
 * 库版只认 `HTMLMotionProps<'button'>`，没有 variant / size——所以视觉仍由本文件的
 * cva 生成 className 传进去，调用点一个字都不用改（票面原写「调用点补 className」，
 * 实际把 cva 留在封装里更省且不会飘；PR 已登记）。库自带 `hoverScale/tapScale`
 * spring 与 `prefers-reduced-motion` 降级，这里只把幅度按规格 0003 §4 校正。
 *
 * **坑**：库版会往元素写 inline `transform`，调用点不能再靠 `-translate-y-1/2`
 * 这类 transform 工具类定位（会打架），改用 margin / 布局居中。
 */
export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1 rounded-md border text-meta font-medium transition-colors duration-[var(--motion-fast)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-strong motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-40",
  {
    variants: {
      variant: {
        primary:
          "border-accent bg-accent text-on-accent hover:border-accent-strong hover:bg-accent-strong",
        secondary:
          "border-border bg-surface-2 text-text hover:border-border-strong hover:bg-surface-3",
        ghost: "border-transparent bg-transparent text-text hover:bg-surface-3",
        quiet:
          "border-transparent bg-transparent text-text-muted hover:bg-surface-3 hover:text-text",
        danger: "border-danger bg-danger text-on-accent hover:bg-danger-soft hover:text-danger",
      },
      size: {
        default: "min-h-7 px-2",
        sm: "min-h-6 px-1.5",
        icon: "size-7 shrink-0 p-0",
      },
    },
    defaultVariants: {
      variant: "secondary",
      size: "default",
    },
  },
);

export interface ButtonProps
  extends Omit<HTMLMotionProps<"button">, "ref">, VariantProps<typeof buttonVariants> {
  children?: ReactNode;
  /** React 19 起 ref 可当普通 prop 透传；标签条按焦点落点聚焦「新建」时用它。 */
  ref?: Ref<HTMLButtonElement>;
}

export function Button({
  variant = "secondary",
  size = "default",
  className,
  type = "button",
  ref,
  children,
  ...rest
}: ButtonProps) {
  return (
    <AnimateButton
      {...rest}
      ref={ref}
      type={type}
      hoverScale={HOVER_SCALE}
      tapScale={TAP_SCALE}
      className={cn(buttonVariants({ variant, size }), className)}
    >
      {children}
    </AnimateButton>
  );
}

export interface IconButtonProps extends Omit<ButtonProps, "children" | "aria-label"> {
  /** 纯图标按钮的可访问名称，同时用作缺省 title。 */
  label: string;
  /** 开关型按钮：aria-pressed 标记当前状态并回显选中底色。 */
  pressed?: boolean;
  children: ReactNode;
}

/** 纯图标按钮 = 库版 Button 的 icon 尺寸 + 必填可访问名称。 */
export function IconButton({
  label,
  pressed,
  className,
  title,
  ref,
  children,
  ...rest
}: IconButtonProps) {
  return (
    <Button
      {...rest}
      ref={ref}
      variant="ghost"
      size="icon"
      aria-label={label}
      title={title ?? label}
      aria-pressed={pressed ?? undefined}
      className={cn(
        "hover:bg-surface-hover disabled:hover:bg-transparent",
        pressed ? "bg-accent-soft text-accent-strong" : undefined,
        className,
      )}
    >
      <span aria-hidden="true" className="grid place-items-center">
        {children}
      </span>
    </Button>
  );
}
