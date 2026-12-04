import type { ButtonHTMLAttributes, ReactNode } from "react";

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  label: string;
  pressed?: boolean;
  children: ReactNode;
}

/** 纯图标按钮：必须有可访问名称，尺寸固定 28px，颜色全部走令牌。 */
export function IconButton({
  label,
  pressed,
  className = "",
  type = "button",
  children,
  ...rest
}: IconButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      aria-label={label}
      title={rest.title ?? label}
      aria-pressed={pressed ? true : undefined}
      className={`grid h-7 w-7 shrink-0 place-items-center rounded-md border border-transparent text-text transition-colors duration-[var(--motion-fast)] hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-strong motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent ${
        pressed ? "bg-accent-soft text-accent-strong" : ""
      } ${className}`}
    >
      <span aria-hidden="true" className="text-[15px] leading-none">
        {children}
      </span>
    </button>
  );
}
