import type { BrowserAction } from "./browserState";
import type { KeyboardCommandEvent, OperationView } from "./controllerTypes";
import type { KeyboardViewContext } from "./viewMode";

/** PageUp/PageDown 的默认跳行数（M0 不按视口高度算）。 */
const PAGE_JUMP = 10;

/** 键盘命令域的注入依赖：命令实现 + 命令表要读的状态切片。 */
export interface KeyboardDeps {
  // 标签与分屏
  newTab: () => void;
  cycleTab: (delta: number) => void;
  addPane: () => void;
  toggleSplit: () => void;
  closeTab: (id?: string) => void;
  // 刷新与过滤
  refreshCurrent: () => void;
  focusFilter: () => void;
  // 剪贴板与文件命令
  copySelection: () => void;
  copySelectionPaths: () => void;
  cutSelection: () => void;
  pasteIntoCurrent: () => Promise<void>;
  deleteSelection: () => Promise<void>;
  // 变更
  undoLast: () => Promise<void>;
  createFolder: () => Promise<void>;
  beginRename: () => void;
  // 跨栏搬运
  copySelectionToOtherPane: () => Promise<void>;
  moveSelectionToOtherPane: () => Promise<void>;
  // 操作面板
  cancelOperation: () => void;
  dismissOperation: (operationId: string) => void;
  currentOperation: OperationView | null;
  // 打开
  openIndex: (index: number) => void;
  // 状态切片与派发
  dispatch: (action: BrowserAction) => void;
  cursor: number | null;
  total: number;
  filterApplied: string;
  filterDraft: string;
}

/**
 * 全局键盘命令表（票 #63 / #128 / #229）：纯工厂，不持有 hooks——装配方
 * 用 useMemo 按「与命令实现相同的依赖」重建，使 onKeyDown 的失效时机与
 * 拆分前逐位一致。
 */
export function createKeyboardController(deps: KeyboardDeps): {
  onKeyDown: (event: KeyboardCommandEvent, view?: KeyboardViewContext) => void;
  onContextMenuKeyDown: (event: KeyboardCommandEvent) => boolean;
} {
  const {
    newTab,
    cycleTab,
    addPane,
    toggleSplit,
    closeTab,
    refreshCurrent,
    focusFilter,
    copySelection,
    copySelectionPaths,
    cutSelection,
    pasteIntoCurrent,
    deleteSelection,
    undoLast,
    createFolder,
    beginRename,
    copySelectionToOtherPane,
    moveSelectionToOtherPane,
    cancelOperation,
    dismissOperation,
    currentOperation,
    openIndex,
    dispatch,
    cursor,
    total,
    filterApplied,
    filterDraft,
  } = deps;

  const onKeyDown = (event: KeyboardCommandEvent, view?: KeyboardViewContext) => {
    // 网格态的方向键按行列移动：列数来自视图上抛的测量结果，至少 1 列兜底。
    // 列表态恒为 1，下面所有 delta 与既有行为逐位一致。
    const gridColumns = view?.mode === "grid" ? Math.max(1, Math.floor(view.gridColumns)) : 1;
    if (event.ctrlKey && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === "t") {
        event.preventDefault();
        newTab();
        return;
      }
      // Ctrl+R = 手动刷新（票 #34）：必须先拦掉 WebView2 的默认重载，
      // 再走「同目录刷新」。长按的自动重复只拦默认行为，不叠加换代。
      if (key === "r") {
        event.preventDefault();
        if (!event.repeat) {
          refreshCurrent();
        }
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        cycleTab(event.shiftKey ? -1 : 1);
        return;
      }
      // 分屏组合键（票 #13 / #61）：输入框里也要能按，因此先于文本控件判断。
      // 用物理键位判断反斜杠：Shift+\ 在多数布局上产出的是「|」。
      if (event.code === "Backslash" || event.key === "\\" || event.key === "|") {
        event.preventDefault();
        // Ctrl+Shift+\ = 追加一栏；Ctrl+\ = 钉栏 / 退出分屏。
        if (event.shiftKey) {
          addPane();
        } else {
          toggleSplit();
        }
        return;
      }
    }

    // Alt+←/→ 必须最先拦：WebView2 自己会把它们当成网页前进后退。
    if (event.altKey && event.key === "ArrowLeft") {
      event.preventDefault();
      dispatch({ type: "goBack" });
      return;
    }
    if (event.altKey && event.key === "ArrowRight") {
      event.preventDefault();
      dispatch({ type: "goForward" });
      return;
    }
    if (event.altKey && event.key === "ArrowUp") {
      event.preventDefault();
      dispatch({ type: "goUp" });
      return;
    }

    // Ctrl+L 在输入框里也要能重新聚焦地址栏，因此先于文本控件判断。
    if (event.ctrlKey && event.key.toLowerCase() === "l") {
      event.preventDefault();
      dispatch({ type: "focusAddress" });
      return;
    }

    // Ctrl+F 同理：在地址栏或过滤框里也要能重新聚焦过滤框（票 #14）。
    if (event.ctrlKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      focusFilter();
      return;
    }

    // F5/F6 跨栏搬运：任何时候都要拦下 WebView2 的刷新默认行为，
    // 未分屏或没有选区时按了等于无事发生。焦点在文本控件里时只拦默认行为，
    // 不搬运动作——地址栏里按 F5 的用户意图是「刷新/重试」（票 #63）。
    // 长按不重复搬运：同一份载荷搬两遍只会撞一堆同名冲突（票 #34 第 8 项）。
    if (event.key === "F5") {
      event.preventDefault();
      if (!isTextEntry(event.target) && !event.repeat) {
        void copySelectionToOtherPane();
      }
      return;
    }
    if (event.key === "F6") {
      event.preventDefault();
      if (!isTextEntry(event.target) && !event.repeat) {
        void moveSelectionToOtherPane();
      }
      return;
    }

    if (isTextEntry(event.target)) {
      return;
    }

    // Ctrl+W 关标签：在地址栏打字时按 Ctrl+W 会连标签带未提交的草稿一起丢，
    // 因此放到文本控件判断之后（Ctrl+T / Ctrl+\ 相反，故意留在前面）。
    if (event.ctrlKey && !event.altKey && event.key.toLowerCase() === "w") {
      event.preventDefault();
      closeTab();
      return;
    }

    // 变更快捷键：撤销优先于输入法/浏览器默认，Del 走回收站（票 #11）。
    if (event.ctrlKey && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === "z") {
        event.preventDefault();
        void undoLast();
        return;
      }
      if (key === "n" && event.shiftKey) {
        event.preventDefault();
        void createFolder();
        return;
      }
    }

    // 文件操作快捷键：复制/剪切只记录逻辑目标 + 条目 id，粘贴时才提交 Transaction。
    if (event.ctrlKey && !event.altKey) {
      const key = event.key.toLowerCase();
      // Ctrl+Shift+C = 复制路径（票 200）：后端解析真实路径写 OS 剪贴板，
      // 与 Ctrl+C 的文件操作剪贴板是两回事；必须先于无 Shift 的复制判断。
      if (key === "c" && event.shiftKey) {
        event.preventDefault();
        copySelectionPaths();
        return;
      }
      if (key === "c") {
        event.preventDefault();
        copySelection();
        return;
      }
      if (key === "x") {
        event.preventDefault();
        cutSelection();
        return;
      }
      if (key === "v") {
        event.preventDefault();
        // 长按 Ctrl+V 不重复提交：粘贴一次就够了（票 #34 第 8 项）。
        if (!event.repeat) {
          void pasteIntoCurrent();
        }
        return;
      }
      if (key === "a") {
        event.preventDefault();
        dispatch({ type: "selectAll" });
        return;
      }
    }

    // 无修饰键的文件命令只属于文件列表；焦点在按钮、标签等控件上时交还原生
    // 行为，否则 Tab 到关闭按钮按 Enter 会变成「打开光标所在条目」，
    // 在工具栏按 Del 会删掉列表选区（票 #63）。上面的 Ctrl / Alt 组合不受影响。
    if (!ownsFileCommands(event.target)) {
      return;
    }

    switch (event.key) {
      case "Delete":
        event.preventDefault();
        void deleteSelection();
        break;
      case "F2":
        event.preventDefault();
        beginRename();
        break;
      case " ":
        // Ctrl+Space 在光标处逐项增删（票 #229）；不带 Ctrl 的空格不拦，
        // 保留原生行为（滚动 / 按钮激活）。
        if (event.ctrlKey && !event.shiftKey && cursor !== null) {
          event.preventDefault();
          dispatch({ type: "togglePicked", index: cursor });
        }
        break;
      case "ArrowDown":
        event.preventDefault();
        dispatch({
          type: "moveCursor",
          delta: gridColumns,
          extend: event.shiftKey,
          reveal: true,
        });
        break;
      case "ArrowUp":
        event.preventDefault();
        dispatch({
          type: "moveCursor",
          delta: -gridColumns,
          extend: event.shiftKey,
          reveal: true,
        });
        break;
      case "ArrowLeft":
        // 左右键只在网格态按列移动；列表态不拦，保留原生横向滚动（既有行为）。
        if (view?.mode === "grid") {
          event.preventDefault();
          dispatch({ type: "moveCursor", delta: -1, extend: event.shiftKey, reveal: true });
        } else if (view?.mode === "columns" && !event.ctrlKey) {
          // 列视图：裸 ←/→ 切列（焦点随列走），不抢 Alt+←/→ 的历史导航。
          event.preventDefault();
          dispatch({ type: "columnMoveFocus", delta: -1 });
        }
        break;
      case "ArrowRight":
        if (view?.mode === "grid") {
          event.preventDefault();
          dispatch({ type: "moveCursor", delta: 1, extend: event.shiftKey, reveal: true });
        } else if (view?.mode === "columns" && !event.ctrlKey) {
          event.preventDefault();
          dispatch({ type: "columnMoveFocus", delta: 1 });
        }
        break;
      case "PageDown":
        event.preventDefault();
        dispatch({
          type: "moveCursor",
          // 网格按行翻页：PAGE_JUMP 行 = 列数 × PAGE_JUMP 格；列表态即 10 行。
          delta: PAGE_JUMP * gridColumns,
          extend: event.shiftKey,
          reveal: true,
        });
        break;
      case "PageUp":
        event.preventDefault();
        dispatch({
          type: "moveCursor",
          delta: -PAGE_JUMP * gridColumns,
          extend: event.shiftKey,
          reveal: true,
        });
        break;
      case "Home":
        event.preventDefault();
        dispatch({ type: "setCursor", index: 0, extend: event.shiftKey, reveal: true });
        break;
      case "End":
        event.preventDefault();
        dispatch({
          type: "setCursor",
          index: total - 1,
          extend: event.shiftKey,
          reveal: true,
        });
        break;
      case "Enter":
        if (cursor !== null) {
          event.preventDefault();
          openIndex(cursor);
        }
        break;
      case "Backspace":
        event.preventDefault();
        // 列视图退列（最左列由 reducer 回落 goUp）；列表/网格保持既有 goUp。
        dispatch(view?.mode === "columns" ? { type: "columnBack" } : { type: "goUp" });
        break;
      case "Escape":
        // 优先级：取消运行中的操作 → 关闭终态卡片（票 #178）→ 清空过滤 → 清空选区。
        if (currentOperation?.canCancel) {
          event.preventDefault();
          cancelOperation();
        } else if (currentOperation) {
          event.preventDefault();
          dismissOperation(currentOperation.operationId);
        } else if (filterApplied !== "" || filterDraft !== "") {
          event.preventDefault();
          dispatch({ type: "filter", action: { type: "clear" } });
        } else {
          dispatch({ type: "clearSelection" });
        }
        break;
      default:
        break;
    }
  };

  const onContextMenuKeyDown = (event: KeyboardCommandEvent) => {
    if (isTextEntry(event.target) || !ownsFileCommands(event.target)) {
      return false;
    }
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      event.preventDefault();
      return true;
    }
    return false;
  };

  return { onKeyDown, onContextMenuKeyDown };
}

function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

/**
 * 无修饰键的文件命令（Del / F2 / Enter / Backspace / 方向键 / Esc …）是否属于列表。
 *
 * 只认两种来源：焦点在列表（`[role="listbox"]`）内，或者没有具体焦点
 * （`window` / `body`，比如刚点过侧栏空白处）。焦点落在别的可交互控件上时
 * 返回 false，把按键交还给该控件的原生行为。
 */
export function ownsFileCommands(target: EventTarget | null): boolean {
  // 非 DOM 目标（window、合成事件）与「没有具体焦点」等价。
  if (target === null || !(target instanceof Element)) {
    return true;
  }
  if (target === document.body || target === document.documentElement) {
    return true;
  }
  return target.closest('[role="listbox"]') !== null;
}
