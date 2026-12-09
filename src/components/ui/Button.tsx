import { cva, type VariantProps } from "class-variance-authority";
import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";

import { cn } from "../../lib/utils";

/**
 * shadcn 形态的 Button（Radix 无关，纯语义按钮；Stage 4 再换 Animate UI 库版）。
 *
 * 变体名沿用旧基元（primary / secondary / ghost / quiet / danger），颜色只引用
 * Linear 令牌；焦点环与 reduced-motion 降级在这里统一，消费方不再各写一份。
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
  extends ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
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
    <button
      {...rest}
      ref={ref}
      type={type}
      className={cn(buttonVariants({ variant, size }), className)}
    >
      {children}
    </button>
  );
}

export interface IconButtonProps extends Omit<ButtonProps, "children" | "aria-label"> {
  /** 纯图标按钮的可访问名称，同时用作缺省 title。 */
  label: string;
  /** 开关型按钮：aria-pressed 标记当前状态并回显选中底色。 */
  pressed?: boolean;
  children: ReactNode;
}

/** 纯图标按钮 = shadcn Button 的 icon 尺寸 + 必填可访问名称。 */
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
