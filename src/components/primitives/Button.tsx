import type { ButtonHTMLAttributes, ReactNode } from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "quiet" | "danger";

/** 暖纸按钮：所有颜色只引用语义令牌，状态色成对实测见 docs/reports/。 */
const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "border-accent bg-accent text-on-accent hover:border-accent-strong hover:bg-accent-strong",
  secondary: "border-border bg-surface-2 text-text hover:border-border-strong hover:bg-surface-3",
  ghost: "border-transparent bg-transparent text-text hover:bg-surface-3",
  quiet: "border-transparent bg-transparent text-text-muted hover:bg-surface-3 hover:text-text",
  danger: "border-danger bg-danger text-on-accent hover:bg-danger-soft hover:text-danger",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  children?: ReactNode;
}

export function Button({
  variant = "secondary",
  className = "",
  type = "button",
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      className={`inline-flex min-h-7 items-center justify-center gap-1 rounded-md border px-2 text-meta font-medium transition-colors duration-[var(--motion-fast)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-strong motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-40 ${VARIANT_CLASSES[variant]} ${className}`}
    >
      {children}
    </button>
  );
}
