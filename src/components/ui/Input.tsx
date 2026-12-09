import { motion, type HTMLMotionProps } from "motion/react";
import type { Ref } from "react";

import { cn } from "../../lib/utils";
import { usePressTransition, useShouldReduceMotion } from "./motion";

export type InputProps = Omit<HTMLMotionProps<"input">, "ref"> & {
  ref?: Ref<HTMLInputElement>;
};

/** 按下时输入框缩一档：文本载体不能像按钮那样缩 3%，只取 1/3 幅度。 */
const INPUT_TAP_SCALE = 0.997;

/**
 * 票 #243：Input 手写 `motion.input`（Animate UI 库里没有 Input，CLI 的
 * `NOT_ANIMATED` 明列它）。spring 参数取库的 press 一档，`prefers-reduced-motion`
 * 下 `whileTap` 置空——库版 Button 用的就是同一套判断，手写件不另立口径。
 *
 * hover 反馈走边框色过渡（CSS，120ms），不再叠 transform：输入框在列表行里
 * 是 flex-1，缩放会让文字发虚。
 */
export function Input({ className, type = "text", ...rest }: InputProps) {
  const reduce = useShouldReduceMotion();
  const press = usePressTransition();

  return (
    <motion.input
      {...rest}
      type={type}
      whileTap={reduce ? undefined : { scale: INPUT_TAP_SCALE }}
      transition={press}
      className={cn(
        "min-h-7 rounded-md border border-border bg-surface-2 px-2 text-meta text-text transition-[border-color,background-color] duration-[var(--motion-fast)] placeholder:text-text-meta hover:border-border-strong focus-visible:border-accent-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-strong motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-40",
        className,
      )}
    />
  );
}
