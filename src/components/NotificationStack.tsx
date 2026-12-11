import { AnimatePresence } from "motion/react";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

/** 进 / 退场时长（票 #178）：退出 120–160ms 一档，取中值。 */
export const NOTIFICATION_TRANSITION_MS = 140;

/** 栈内是否有任何倒计时被暂停；Toast 与进度卡片据此暂停各自的自动消失。 */
const PausedContext = createContext(false);

export function useNotificationPaused(): boolean {
  return useContext(PausedContext);
}

/**
 * 右下角通知栈（票 #178）：进度卡片与 Toast 共用同一垂直栈。
 *
 * 层级 z-30 低于菜单（40）与对话框（50）；容器 `pointer-events-none` 让空区域
 * 不拦截点击，只有卡片本身接收事件。悬停、栈内焦点与窗口不可见都会暂停全部
 * 倒计时，恢复后由各卡片重新计时。
 *
 * 卡片退场完成后，如果焦点原本在栈内而现在落到了 body，就回调 `onFocusLost`
 * 让宿主把焦点还回去——元素卸载时浏览器不会派发 blur，只能在退场完成时补。
 */
export function NotificationStack({
  children,
  onFocusLost,
}: {
  children: ReactNode;
  onFocusLost?: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [hidden, setHidden] = useState(() => document.visibilityState === "hidden");
  const focusedRef = useRef(false);
  const onFocusLostRef = useRef(onFocusLost);

  useEffect(() => {
    onFocusLostRef.current = onFocusLost;
  }, [onFocusLost]);

  useEffect(() => {
    const sync = () => setHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);

  const markFocused = (next: boolean) => {
    focusedRef.current = next;
    setFocused(next);
  };

  return (
    <PausedContext.Provider value={hovered || focused || hidden}>
      <div
        data-notification-stack=""
        className="pointer-events-none fixed bottom-10 right-4 z-30 flex max-h-[calc(100vh-5rem)] w-[min(26rem,calc(100vw-2rem))] flex-col gap-2 overflow-y-auto"
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onFocusCapture={() => markFocused(true)}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            markFocused(false);
          }
        }}
      >
        <AnimatePresence
          onExitComplete={() => {
            if (!focusedRef.current) {
              return;
            }
            const active = document.activeElement;
            if (
              active &&
              active !== document.body &&
              !active.closest("[data-notification-stack]")
            ) {
              return;
            }
            onFocusLostRef.current?.();
          }}
        >
          {children}
        </AnimatePresence>
      </div>
    </PausedContext.Provider>
  );
}
