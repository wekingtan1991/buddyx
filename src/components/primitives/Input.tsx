import type { InputHTMLAttributes } from "react";

export type InputProps = InputHTMLAttributes<HTMLInputElement>;

/** 文本输入：正文 12px 起步，聚焦环用实色令牌，不依赖 alpha。 */
export function Input({ className = "", ...rest }: InputProps) {
  return (
    <input
      {...rest}
      className={`min-h-7 rounded-md border border-border bg-surface-2 px-2 text-meta text-text placeholder:text-text-meta focus:border-accent-strong focus:outline-none focus:ring-2 focus:ring-accent-soft disabled:cursor-not-allowed disabled:opacity-40 ${className}`}
    />
  );
}
