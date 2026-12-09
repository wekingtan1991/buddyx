import { Dialog as DialogPrimitive } from "radix-ui";
import { useRef, type KeyboardEventHandler, type ReactNode } from "react";

import { cn } from "../../lib/utils";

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

/**
 * shadcn 形态的模态对话框（Radix Dialog）。
 *
 * Radix 负责整套键盘语义：打开聚焦首个可聚焦控件、Tab 在面板内循环、Esc 关闭
 * （DismissableLayer 栈顶只关最上层）、关闭后焦点还给触发元素（FocusScope）。
 * 这里只做三件事：把角色固定成 dialog / alertdialog、把遮罩点击挡掉（数据安全
 * 对话框不因误点遮罩取消）、把 title / description 接到 aria-labelledby /
 * aria-describedby。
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
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-overlay/70" />
        <DialogPrimitive.Content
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
          className={cn(
            "fixed top-1/2 left-1/2 z-50 max-h-[85vh] w-[min(30rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-lg border border-border bg-surface-2 p-4 text-body text-text",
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
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
