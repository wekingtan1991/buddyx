import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type KeyboardEventHandler,
  type ReactNode,
} from "react";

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

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** 模态对话框：打开即聚焦首个控件，Escape 关闭，Tab 在面板内循环。 */
export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  className = "",
  role = "dialog",
  onPanelKeyDown,
}: DialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  // 打开即聚焦首个控件，关闭后把焦点还给触发前的元素（票 #67）。
  // 用 layout effect：异步查询看到对话框时焦点必须已经在面板里。
  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    const previous = document.activeElement;
    panelRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) {
        previous.focus();
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const panel = panelRef.current;
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== "Tab" || !panel) {
        return;
      }
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) {
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4">
      <div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={onPanelKeyDown}
        className={`w-[min(30rem,100%)] rounded-lg border border-border bg-surface-2 p-4 text-text shadow-lg ${className}`}
      >
        <h2 id={titleId} className="mb-2 text-sm font-semibold">
          {title}
        </h2>
        {description ? <p className="mb-3 text-meta text-text-muted">{description}</p> : null}
        {children}
        {footer ? <div className="mt-4 flex justify-end gap-2">{footer}</div> : null}
      </div>
    </div>
  );
}
