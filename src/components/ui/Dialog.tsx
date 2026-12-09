import { motion } from "motion/react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useRef, type KeyboardEventHandler, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { useDialogTransition, useOverlayTransition, useShouldReduceMotion } from "./motion";

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
  /** 强确认用 alertdialog，其余默认 dialog。 */
  role?: "dialog" | "alertdialog";
  /** 面板自身的键盘处理；提交是否成立由调用方按焦点位置判定。 */
  onPanelKeyDown?: KeyboardEventHandler<HTMLDivElement>;
}

/** 进场起始缩放：Linear 的模态是「几乎就地浮现」，不做 3D 翻转，也不动 filter。 */
const DIALOG_ENTER_SCALE = 0.98;

/**
 * shadcn 形态的模态对话框（Radix Dialog）+ 票 #243 的进场 spring。
 *
 * Radix 负责整套键盘语义：打开聚焦首个可聚焦控件、Tab 在面板内循环、Esc 关闭
 * （DismissableLayer 栈顶只关最上层）、关闭后焦点还给触发元素（FocusScope）。
 *
 * **为什么 Dialog 没走 `animate all`**：CLI 会把 import 换成
 * `@animate-ui/react/primitives/radix-ui`，而库版 Content 的进场是
 * `perspective/rotateX(20deg) + blur(4px)` 的 3D 翻转——既违反规格 0003 §4 的
 * 「禁 filter 动画」，也不是 Linear 基准的模态观感。这里改为自写 opacity + scale
 * 的 spring（参数仍取库的 motionTokens.spring.dialog），并把居中从 `-translate`
 * 换成外层 flex，避免 Motion 写的 inline transform 与定位类打架。
 *
 * 关闭是瞬时卸载：Radix 在 open=false 时立刻撤掉 Portal 节点，没有 exit 相位
 * （要 exit 就得 forceMount 自管安装态，代价与收益不成比例）。PR 已登记。
 */
export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  className,
  role = "dialog",
  onPanelKeyDown,
}: DialogProps) {
  // Radix 的关闭焦点回还在卸载后的宏任务里；这里在打开瞬间记下触发元素，
  // 关闭时同步还回去，避免「关掉对话框后焦点落 body」的中间态被用户察觉。
  const restoreTargetRef = useRef<HTMLElement | null>(null);
  const reduce = useShouldReduceMotion();
  const dialogSpring = useDialogTransition();
  const overlayFade = useOverlayTransition();

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay asChild>
          <motion.div
            initial={reduce ? false : { opacity: 0 }}
            animate={reduce ? undefined : { opacity: 1 }}
            transition={overlayFade}
            className="fixed inset-0 z-50 bg-overlay/70"
          />
        </DialogPrimitive.Overlay>
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center p-4">
          <DialogPrimitive.Content
            asChild
            role={role}
            aria-modal="true"
            onKeyDown={onPanelKeyDown}
            onOpenAutoFocus={() => {
              const active = document.activeElement;
              restoreTargetRef.current = active instanceof HTMLElement ? active : null;
            }}
            onCloseAutoFocus={(event) => {
              const target = restoreTargetRef.current;
              if (target?.isConnected) {
                event.preventDefault();
                target.focus();
              }
            }}
            onInteractOutside={(event) => event.preventDefault()}
          >
            <motion.div
              initial={reduce ? false : { opacity: 0, scale: DIALOG_ENTER_SCALE }}
              animate={reduce ? undefined : { opacity: 1, scale: 1 }}
              transition={dialogSpring}
              className={cn(
                "pointer-events-auto max-h-[85vh] w-[min(30rem,100%)] overflow-auto rounded-lg border border-border bg-surface-2 p-4 text-body text-text",
                role === "alertdialog" ? "border-danger" : undefined,
                className,
              )}
            >
              <DialogPrimitive.Title className="mb-2 text-body font-semibold">
                {title}
              </DialogPrimitive.Title>
              {description ? (
                <DialogPrimitive.Description className="mb-3 text-meta text-text-muted">
                  {description}
                </DialogPrimitive.Description>
              ) : null}
              {children}
              {footer ? <div className="mt-4 flex justify-end gap-2">{footer}</div> : null}
            </motion.div>
          </DialogPrimitive.Content>
        </div>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
