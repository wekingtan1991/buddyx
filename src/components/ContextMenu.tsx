import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Kbd, Menu, MenuItem } from "./primitives";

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
}

/** 菜单项展示模型；命令绑定由 App 持有，这里只负责渲染。 */
export interface ContextMenuAction {
  id: string;
  labelKey: string;
  /** 键盘等价项；无快捷键的命令（如属性对话框）缺省时不渲染 Kbd（票 200）。 */
  shortcut?: string;
  disabled?: boolean;
  danger?: boolean;
}

const EDGE_MARGIN = 8;

/** 贴边翻转按实际尺寸算：先量 DOM，再夹进视口，不写死菜单宽高。 */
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
  const containerRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: request.x, top: request.y });

  useLayoutEffect(() => {
    const node = containerRef.current;
    if (!node) {
      return;
    }
    const rect = node.getBoundingClientRect();
    const maxLeft = Math.max(EDGE_MARGIN, window.innerWidth - rect.width - EDGE_MARGIN);
    const maxTop = Math.max(EDGE_MARGIN, window.innerHeight - rect.height - EDGE_MARGIN);
    setPosition({
      left: Math.min(Math.max(request.x, EDGE_MARGIN), maxLeft),
      top: Math.min(Math.max(request.y, EDGE_MARGIN), maxTop),
    });
  }, [request.x, request.y]);

  // Shift+F10 唤起后直接停在第一个可用项，方向键 / Enter 就能继续走。
  useEffect(() => {
    const first = containerRef.current?.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not([disabled])',
    );
    first?.focus();
  }, [actions.length, request]);

  // 只在菜单打开期间挂一份文档级监听：外部按下与任意滚动都收起菜单。
  useEffect(() => {
    const handleMouseDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        onClose();
      }
    };
    const handleScroll = () => onClose();
    document.addEventListener("mousedown", handleMouseDown, true);
    document.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown, true);
      document.removeEventListener("scroll", handleScroll, true);
    };
  }, [onClose]);

  return (
    <div
      ref={containerRef}
      data-context-menu={request.kind}
      className="fixed"
      style={{ left: position.left, top: position.top }}
    >
      <Menu
        label={t(
          request.kind === "row"
            ? "browser.contextMenu.rowLabel"
            : "browser.contextMenu.blankLabel",
        )}
        onClose={() => {
          // Esc 关菜单后焦点回到原行；外部点击与执行命令不抢焦点。
          request.restoreFocus?.focus();
          onClose();
        }}
      >
        {actions.map((action) => (
          <MenuItem
            key={action.id}
            disabled={action.disabled}
            danger={action.danger}
            data-context-action={action.id}
            onClick={() => onAction(action.id)}
          >
            <span className="min-w-0 flex-1 truncate">{t(action.labelKey)}</span>
            {action.shortcut ? <Kbd className="shrink-0">{action.shortcut}</Kbd> : null}
          </MenuItem>
        ))}
      </Menu>
    </div>
  );
}
