import { useEffect, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRoot,
  ContextMenuTrigger,
} from "./ui/ContextMenu";
import { Kbd } from "./ui/Kbd";

/**
 * 右键菜单请求：只带逻辑标识（标签 id / 视图行号）与操作意图，不带路径。
 * `restoreFocus` 指向唤起菜单的 DOM，Esc 关闭时把焦点还回去。
 */
export interface ContextMenuRequest {
  kind: "row" | "blank";
  tabId: string;
  index?: number;
  x: number;
  y: number;
  restoreFocus: HTMLElement | null;
  /**
   * 列视图的非活动列（票 #126）：调用方已原子地激活列并选中该行，
   * App 不再用旧闭包重复选中，避免选到上一列。
   */
  preSelected?: boolean;
}

/** 菜单项展示模型；命令绑定由 App 持有，这里只负责渲染。 */
export interface ContextMenuAction {
  id: string;
  labelKey: string;
  /**
   * 直接文案（票 #120 外部工具的用户自定义显示名）；给定时优先于 `labelKey`。
   * 只用于用户自配内容，内建命令一律走 `labelKey` 保持 i18n。
   */
  label?: string;
  /** 键盘等价项；无快捷键的命令（如属性对话框）缺省时不渲染 Kbd（票 200）。 */
  shortcut?: string;
  disabled?: boolean;
  danger?: boolean;
}

/**
 * 全自绘右键菜单的 shadcn（Radix ContextMenu）版（票 #68 / #231-3）。
 *
 * 菜单经 Radix portal 到 body、自带显式 z 序与栈顶 Esc 语义；打开即聚焦首个
 * 可用项，方向键 / Home / End / Enter 由 Radix 接管。受控 open 让 App 仍按
 * 「逻辑标识 + 操作意图」驱动菜单，不引入第二套命令路径。滚动与窗口缩放仍
 * 按旧口径收起菜单（Radix 只处理外部指针与 Esc）。
 */
export function ContextMenu({
  request,
  actions,
  onAction,
  onClose,
}: {
  request: ContextMenuRequest;
  actions: ContextMenuAction[];
  onAction: (id: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const anchorRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  // Radix ContextMenu 的锚点是「最后一次 contextmenu 事件的坐标」，受控 open
  // 在挂载时还没有交互，会落到视口左上角。这里把请求里的逻辑坐标回放成一次
  // contextmenu 事件，让 Radix 自己算贴边翻转，业务侧不再手写 clamp。
  useLayoutEffect(() => {
    anchorRef.current?.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: request.x,
        clientY: request.y,
      }),
    );
  }, [request.x, request.y]);

  // 菜单打开期间：外部指针按下、列表滚动、窗口缩放都立即收起。
  // 外部按下仍自己兜一层：Radix 的非模态菜单在 jsdom 里对合成 pointerdown 的
  // 判定不稳，这条监听让「点别处关菜单」在真实输入与测试里走同一条路。
  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (contentRef.current?.contains(target) || anchorRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    const handleScroll = () => onClose();
    const handleResize = () => onClose();
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
    };
  }, [onClose]);

  return (
    <ContextMenuRoot
      open
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
    >
      <ContextMenuTrigger asChild>
        {/* 零尺寸锚点：Radix 以触发元素为基准定位并在贴边时自动翻转。 */}
        <div
          ref={anchorRef}
          data-context-menu={request.kind}
          className="fixed size-0"
          style={{ left: request.x, top: request.y }}
        />
      </ContextMenuTrigger>
      <ContextMenuContent
        ref={contentRef}
        aria-label={t(
          request.kind === "row"
            ? "browser.contextMenu.rowLabel"
            : "browser.contextMenu.blankLabel",
        )}
        // Esc 关闭时同步把焦点还给原行；外部点击与执行命令不抢焦点。
        onEscapeKeyDown={() => request.restoreFocus?.focus()}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        {actions.map((action) => (
          <ContextMenuItem
            key={action.id}
            disabled={action.disabled}
            danger={action.danger}
            data-context-action={action.id}
            onSelect={() => onAction(action.id)}
          >
            <span className="min-w-0 flex-1 truncate">{action.label ?? t(action.labelKey)}</span>
            {action.shortcut ? <Kbd className="shrink-0">{action.shortcut}</Kbd> : null}
          </ContextMenuItem>
        ))}
      </ContextMenuContent>
    </ContextMenuRoot>
  );
}
