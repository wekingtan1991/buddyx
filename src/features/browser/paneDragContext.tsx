import { createContext, useContext, useEffect, useReducer, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import {
  INITIAL_PANE_DRAG_STATE,
  paneDragReducer,
  resolvePaneDragEffect,
  type PaneDragState,
} from "./paneDrag";
import type { BrowserController, PaneDropPayload } from "./useDirectoryBrowser";

/**
 * 跨栏指针拖拽的装配层（票 203，票 208 拍板 D 路线）：状态机在 `paneDrag.ts`，
 * 这里负责 document 级指针监听、落点判定与自绘拖影。落点栏由各栏容器
 * `onPointerEnter/Leave` 记账（栏头与列表都在栏容器内，命中即整栏）。
 */

interface PaneDragController {
  state: PaneDragState;
  /** 行/格 pointerdown 起手；编辑态与非主键由调用方挡掉。 */
  press(
    pointerId: number,
    payload: PaneDropPayload,
    point: { x: number; y: number },
    modifiers: { ctrlKey: boolean; shiftKey: boolean },
  ): void;
  /** 栏容器指针进出：仅拖拽态记账落点栏（paneDrag.ts 内已挡非拖拽态）。 */
  hoverPane(tabId: string | null): void;
}

const PaneDragContext = createContext<PaneDragController | null>(null);

/**
 * provider 自票 205 起提升到 App 主区（单栏也能起手、越界即对外拖出），
 * 应用内正常都非 null；保留可空出口给无 provider 的独立挂载场景。分屏
 * 内部（SplitPanes / PaneSurface）用 `usePaneDragStrict`。
 */
export function usePaneDrag(): PaneDragController | null {
  return useContext(PaneDragContext);
}

export function usePaneDragStrict(): PaneDragController {
  const drag = useContext(PaneDragContext);
  if (!drag) {
    throw new Error("usePaneDragStrict 必须在 <PaneDragProvider> 内使用");
  }
  return drag;
}

export function PaneDragProvider({
  controller,
  children,
}: {
  controller: BrowserController;
  children: ReactNode;
}) {
  const [state, dispatch] = useReducer(paneDragReducer, INITIAL_PANE_DRAG_STATE);
  // document 监听器闭包里读最新状态：镜像 ref（非渲染输入），事件只在渲染后发生。
  const stateRef = useRef(state);
  // eslint-disable-next-line react-hooks/refs -- 最新值镜像，非渲染输入；仅此一处写入。
  stateRef.current = state;
  const controllerRef = useRef(controller);
  // eslint-disable-next-line react-hooks/refs -- 最新值镜像，非渲染输入；仅此一处写入。
  controllerRef.current = controller;
  const { t } = useTranslation();

  const active = state.phase !== "idle";

  useEffect(() => {
    if (!active) {
      return;
    }
    const onPointerMove = (event: PointerEvent) => {
      const current = stateRef.current;
      // 票 205：拖拽中指针越出窗口边界 = 对外拖出。按住左键期间窗口隐式捕获
      // 鼠标，出界后仍会收到 pointermove（坐标落在视口外）；落点栏都在窗口内，
      // 越界只可能是把条目拖去外部应用。结束内部拖拽态并交给 Rust 的 OLE 拖出。
      if (
        current.phase === "dragging" &&
        current.pointerId === event.pointerId &&
        (event.clientX < 0 ||
          event.clientY < 0 ||
          event.clientX >= window.innerWidth ||
          event.clientY >= window.innerHeight)
      ) {
        const payload = current.payload;
        dispatch({ type: "end" });
        if (payload) {
          controllerRef.current.startExternalDrag(payload);
        }
        return;
      }
      dispatch({
        type: "pointerMove",
        pointerId: event.pointerId,
        point: { x: event.clientX, y: event.clientY },
        modifiers: { ctrlKey: event.ctrlKey, shiftKey: event.shiftKey },
      });
    };
    const onPointerUp = (event: PointerEvent) => {
      const current = stateRef.current;
      if (current.pointerId !== event.pointerId || current.phase === "idle") {
        return;
      }
      const { hoveredPaneTabId: hovered, payload } = current;
      dispatch({ type: "end" });
      // 按下未过阈值：这是普通点击，交还行自身的 onClick 选区逻辑。
      if (current.phase === "pressing") {
        return;
      }
      // 没有落点栏，或拖回自己栏：静默取消，不产生任何操作（票 207）。
      if (!hovered || !payload || hovered === payload.sourceTabId) {
        return;
      }
      const destPane = controllerRef.current.panes.find((pane) => pane.tabId === hovered);
      // 不可达栏（列表失败态没有 target）：禁止落盘（票 207 只读/UNC 不可达条款）。
      if (!destPane?.target) {
        return;
      }
      const effect = resolvePaneDragEffect({
        sourceRootId: payload.source.rootId,
        destRootId: destPane.target.rootId,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
      });
      controllerRef.current.dropIntoPane(hovered, payload, effect);
    };
    const onPointerCancel = () => {
      dispatch({ type: "end" });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        dispatch({ type: "end" });
      }
    };
    document.addEventListener("pointermove", onPointerMove);
    document.addEventListener("pointerup", onPointerUp);
    document.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("keydown", onKeyDown);
    // 按下起即禁文本选择：拖拽位移不该把行名拖蓝（行本身没有 select-none）。
    document.documentElement.style.userSelect = "none";
    return () => {
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("keydown", onKeyDown);
      document.documentElement.style.userSelect = "";
    };
  }, [active]);

  const drag: PaneDragController = {
    state,
    press: (pointerId, payload, point, modifiers) =>
      dispatch({ type: "press", pointerId, payload, point, modifiers }),
    hoverPane: (tabId) => dispatch({ type: "hover", tabId }),
  };

  return (
    <PaneDragContext.Provider value={drag}>
      {children}
      {state.phase === "dragging" && state.pointer !== null ? (
        // 自绘拖影（票 208：前端自绘范围 = 拖影/光标/落点高亮）：跟随指针的小卡片。
        <div
          aria-hidden="true"
          data-pane-drag-ghost="true"
          className="pointer-events-none fixed z-50 rounded-md border border-accent bg-surface-raised px-2 py-1 text-meta text-text shadow-sm"
          style={{ left: state.pointer.x + 12, top: state.pointer.y + 12 }}
        >
          {t("browser.panes.dragItems", { items: state.payload?.entries.length ?? 0 })}
        </div>
      ) : null}
    </PaneDragContext.Provider>
  );
}
