import { useRef, type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode } from "react";

export interface MenuProps extends HTMLAttributes<HTMLDivElement> {
  label: string;
  onClose?: () => void;
  children: ReactNode;
}

/** 自绘菜单容器：方向键 / Home / End 在可用项间移动，Escape 关闭。 */
export function Menu({ label, onClose, className = "", children, ...rest }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null);

  const items = () =>
    Array.from(
      ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? [],
    );

  const move = (delta: 1 | -1, toEdge = false) => {
    const list = items();
    if (list.length === 0) {
      return;
    }
    const current = list.indexOf(document.activeElement as HTMLButtonElement);
    const next = toEdge
      ? delta === 1
        ? list.length - 1
        : 0
      : current === -1
        ? delta === 1
          ? 0
          : list.length - 1
        : (current + delta + list.length) % list.length;
    list[next]?.focus();
  };

  return (
    <div
      {...rest}
      ref={ref}
      role="menu"
      aria-label={label}
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          move(1);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          move(-1);
        } else if (event.key === "Home") {
          event.preventDefault();
          move(-1, true);
        } else if (event.key === "End") {
          event.preventDefault();
          move(1, true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          onClose?.();
        }
      }}
      className={`z-40 min-w-40 rounded-md border border-border bg-surface-2 p-1 shadow-md ${className}`}
    >
      {children}
    </div>
  );
}

export interface MenuItemProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  danger?: boolean;
  children: ReactNode;
}

/** 菜单项：禁用项自动跳过键盘导航，危险项用 danger 令牌而非通用红色。 */
export function MenuItem({ danger = false, className = "", children, ...rest }: MenuItemProps) {
  return (
    <button
      {...rest}
      type="button"
      role="menuitem"
      tabIndex={-1}
      className={`flex min-h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-meta hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-40 ${
        danger ? "text-danger" : "text-text"
      } ${className}`}
    >
      {children}
    </button>
  );
}
