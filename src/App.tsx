import { AnimateUIProvider } from "@animate-ui/react/provider";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { AddressBar } from "./components/AddressBar";
import { ColumnsView } from "./components/ColumnsView";
import { ConflictDialog } from "./components/ConflictDialog";
import {
  ContextMenu,
  type ContextMenuAction,
  type ContextMenuRequest,
} from "./components/ContextMenu";
import { FileGrid, DEFAULT_GRID_COLUMNS } from "./components/FileGrid";
import { FileList } from "./components/FileList";
import { ExternalLinkConfirmDialog } from "./components/ExternalLinkConfirmDialog";
import { FilterBox } from "./components/FilterBox";
import { PermanentDeleteDialog } from "./components/PermanentDeleteDialog";
import { LanguageSwitcher } from "./components/LanguageSwitcher";
import { QuickLook } from "./components/QuickLook";
import { SettingsDialog } from "./components/SettingsDialog";
import { ShelfPanel } from "./components/ShelfPanel";
import { UpdateDialog } from "./components/UpdateDialog";
import { OperationAutoDismiss, OperationPanel } from "./components/OperationPanel";
import { NotificationStack } from "./components/NotificationStack";
import { Sidebar } from "./components/Sidebar";
import { SplitPanes } from "./components/SplitPanes";
import { StatusBar } from "./components/StatusBar";
import { TabStrip } from "./components/TabStrip";
import { Toast, type ToastTone } from "./components/Toast";
import { Button } from "./components/ui/Button";
import { Toolbar } from "./components/Toolbar";
import {
  isIndexSelected,
  requestEntryCount,
  selectedCount,
  selectionIntent,
} from "./features/browser/browserState";
import { areEntryIconsEnabled } from "./features/browser/entryIconPreference";
import { ownsFileCommands } from "./features/browser/keyboard";
import { useQuickLook } from "./features/browser/quickLook";
import { PaneDragProvider } from "./features/browser/paneDragContext";
import { TAB_PANEL_ID, tabTriggerId } from "./features/browser/tabA11y";
import { useDirectoryBrowser } from "./features/browser/useDirectoryBrowser";
import type { BrowserNotice } from "./features/browser/useDirectoryBrowser";
import { DEFAULT_LANGUAGE } from "./i18n";
import { DEFAULT_VIEW_MODE, type ViewMode } from "./features/browser/viewMode";
import { useAppPreferences } from "./features/settings/useAppPreferences";
import { useExternalTools } from "./features/settings/useExternalTools";
import { updateFailureMessageKey } from "./features/update/updateState";
import { useUpdateFlow } from "./features/update/useUpdateFlow";
import { ipcClient, type IpcClient } from "./ipc/client";
import type {
  AppPreferences,
  IpcError,
  LaunchExternalToolRequest,
  UpdateFailure,
} from "./ipc/contract";
import { fallbackMessageKey, toIpcError } from "./ipc/errors";
import "./App.css";

interface AppProps {
  /** 测试注入的内存实现；生产走 Tauri IPC。 */
  client?: IpcClient;
  /** main 启动期读回的偏好；缺省用默认值（测试无需走启动 IPC）。 */
  initialPreferences?: AppPreferences;
  /** main 启动期读回并清除的更新失败留痕；提示一次即清。 */
  initialUpdateFailure?: UpdateFailure | null;
}

/** 提示条最多列出的条目数，避免一次撤销几十项把界面撑爆。 */
const MAX_NOTICE_ITEMS = 5;

/** 菜单贴边留白，同时用作键盘唤起时相对光标行的偏移。 */
const EDGE_MARGIN = 8;

/** 按标签 id 找该栏列表容器；分屏下同名的行 id 不会串到别的栏。 */
function findPaneList(tabId: string): HTMLElement | null {
  const lists = Array.from(document.querySelectorAll<HTMLElement>("[data-pane-tab-id]"));
  return lists.find((node) => node.dataset.paneTabId === tabId) ?? null;
}

function findPaneRow(tabId: string, index: number): HTMLElement | null {
  return findPaneList(tabId)?.querySelector<HTMLElement>(`[data-entry-index="${index}"]`) ?? null;
}

/**
 * 票 #243：Animate UI 的节拍统一挂在应用根上，库版组件与手写 Motion 共享
 * 同一套 `tempo`（0.8 = 比库默认快两成）。包一层壳而不是把 Provider 塞进
 * App 的返回树：后者会让整棵 JSX 重排缩进，review 只剩噪声。
 */
export default function App(props: AppProps) {
  return (
    <AnimateUIProvider tempo={0.8}>
      <AppShell {...props} />
    </AnimateUIProvider>
  );
}

function AppShell({ client = ipcClient, initialPreferences, initialUpdateFailure }: AppProps) {
  const { t, i18n } = useTranslation();
  const preferencesController = useAppPreferences(client, initialPreferences);
  const preferences = preferencesController.preferences;
  // 票 128 / #126：视图模式会话内三态；「打开文件夹」的语义随列视图切换。
  const [viewMode, setViewMode] = useState<ViewMode>(DEFAULT_VIEW_MODE);
  const browser = useDirectoryBrowser(
    client,
    preferences.defaultSort,
    preferences.showHidden,
    viewMode,
  );
  const { onKeyDown } = browser;
  // 票 #338：Quick Look 挂活动栏选区；浮层键位在窗口 handler 里先于列表消费。
  const activePane = browser.panes.find((pane) => pane.active) ?? browser.panes[0];
  const quickLook = useQuickLook(client, activePane.state);
  // ref 让窗口键盘 handler 保持稳定（不在每次状态变化时重新 addEventListener），
  // 同时总读到最新的 Quick Look 控制器。
  const quickLookRef = useRef(quickLook);
  useEffect(() => {
    quickLookRef.current = quickLook;
  }, [quickLook]);
  // 票 #339 子票 b：window keydown handler 读 controller 的易变字段（对话框
  // prompt / 活动栏 id / 右键键处理）。通过镜像 ref 读取，effect 依赖不必带
  // 整个 browser 对象——否则方向键每次改 state 都会拆装监听。与 quickLookRef
  // 同一范式：键盘事件总发生在渲染之后，读到的始终是最新值。
  const browserRef = useRef(browser);
  useEffect(() => {
    browserRef.current = browser;
  }, [browser]);
  const updateFlow = useUpdateFlow(client);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const externalTools = useExternalTools(client);
  const [startupUpdateFailure, setStartupUpdateFailure] = useState<UpdateFailure | null>(
    initialUpdateFailure ?? null,
  );
  /** 票 #120：启动外部工具失败的错误提示；不暴露后端路径细节。 */
  const [externalToolError, setExternalToolError] = useState<IpcError | null>(null);
  /** 测试或宿主可在偏好读回前切语言；那次显式切换优先于磁盘默认值。 */
  const languageTouchedRef = useRef(false);
  const viewTouchedRef = useRef(false);

  useEffect(() => {
    if (languageTouchedRef.current) {
      return;
    }
    const changedBeforeLoad = (i18n.resolvedLanguage ?? DEFAULT_LANGUAGE) !== DEFAULT_LANGUAGE;
    if (!changedBeforeLoad && i18n.resolvedLanguage !== preferences.language) {
      void i18n.changeLanguage(preferences.language);
    }
  }, [i18n, preferences.language, preferencesController.preferences]);

  /** Ctrl+, 是设置面板的键盘入口；按钮入口保证不记快捷键也能 Tab 到。 */
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === ",") {
        event.preventDefault();
        setSettingsOpen(true);
      }
    };
    window.addEventListener("keydown", handler);
    return () => {
      window.removeEventListener("keydown", handler);
    };
  }, []);

  const [contextMenu, setContextMenu] = useState<ContextMenuRequest | null>(null);
  const menuActivationPendingRef = useRef(false);
  // 票 #14：前端只把不透明 id 交给后端，路径与 Shell 调用都不在渲染层。
  // 票 129：核心分页口径下启动脚本关掉取图；不传回调时列表保持类型映射字形。
  const entryIconsEnabled = areEntryIconsEnabled();
  const getEntryIcon = useCallback((entryId: string) => client.getEntryIcon({ entryId }), [client]);
  // 默认视图是启动偏好；会话内切换（票 128 / #126）由 changeViewMode 独立管理。
  const clearColumns = browser.clearColumns;
  useEffect(() => {
    if (viewTouchedRef.current) {
      return;
    }
    setViewMode(preferences.defaultView);
    if (preferences.defaultView !== "columns") {
      clearColumns();
    }
  }, [preferences.defaultView, clearColumns]);
  const changeViewMode = useCallback(
    (next: ViewMode) => {
      viewTouchedRef.current = true;
      setViewMode(next);
      // 离开列视图：释放非活动列页缓存；活动列仍是当前目录。
      if (next !== "columns") {
        browser.clearColumns();
      }
    },
    [browser],
  );
  /** 各栏网格列数的实时值：全局键盘命令按活动栏的列数做行列导航。 */
  const gridColumnsRef = useRef(new Map<string, number>());
  const handleGridColumnsChange = useCallback((tabId: string, columns: number) => {
    gridColumnsRef.current.set(tabId, columns);
  }, []);

  /** 任一控件改动：立即写盘，并把语言 / 默认视图的「用户已选」标记置位。 */
  const updatePreferences = useCallback(
    (next: typeof preferences) => {
      if (next.language !== preferences.language) {
        languageTouchedRef.current = true;
        void i18n.changeLanguage(next.language);
      }
      if (next.defaultView !== preferences.defaultView) {
        viewTouchedRef.current = false;
      }
      preferencesController.update(next);
    },
    [i18n, preferences, preferencesController],
  );

  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  const openContextMenu = useCallback(
    (request: ContextMenuRequest) => {
      const pane = browser.panes.find((candidate) => candidate.tabId === request.tabId);
      if (!pane) {
        return;
      }
      // 右键未选中的行只选中它；setCursor 不带 reveal，边缘半可见行不会滚走（#73）。
      if (
        request.kind === "row" &&
        request.index !== undefined &&
        !request.preSelected &&
        !isIndexSelected(pane.state, request.index)
      ) {
        pane.selectIndex(request.index, false);
      }
      if (!pane.active) {
        menuActivationPendingRef.current = true;
        pane.activate();
      }
      setContextMenu(request);
    },
    [browser],
  );

  /** 键盘唤起：在光标行附近弹出，Esc 后焦点也回到该行。 */
  const openContextMenuAtCursor = useCallback(() => {
    const index = browser.state.cursor;
    if (index === null) {
      return;
    }
    const row = findPaneRow(browser.activeTabId, index);
    const rect = row?.getBoundingClientRect();
    openContextMenu({
      kind: "row",
      tabId: browser.activeTabId,
      index,
      x: rect ? rect.left + EDGE_MARGIN : 0,
      y: rect ? rect.bottom : 0,
      restoreFocus: row ?? findPaneList(browser.activeTabId),
    });
  }, [browser.activeTabId, browser.state.cursor, openContextMenu]);

  // 键盘命令挂在 window 上：焦点在工具栏/驱动器选择器时，Alt+←/→ 也要生效；
  // 同时先于 WebView2 的内置后退处理 preventDefault。
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      // 票 #338：Quick Look 的键位先于列表命令消费——浮层开着时 Esc 关它、
      // ←/→ 在选区内切换，绝不漏给列表的 clearSelection / moveCursor。
      const look = quickLookRef.current;
      if (look.open) {
        if (event.key === "Escape") {
          event.preventDefault();
          look.close();
          return;
        }
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          look.step(event.key === "ArrowLeft" ? -1 : 1);
          return;
        }
        // 浮层开着时吞掉空格的默认滚动；再按一次 Space 关闭（Explorer 同款）。
        if (event.key === " " && !event.ctrlKey && !event.shiftKey) {
          event.preventDefault();
          look.close();
          return;
        }
      }
      // 对话框与右键菜单各有键盘处理：暂停文件列表的全局快捷键，避免弹窗时
      // Delete 又触发一次删除、菜单打开时方向键又驱动列表（票 #68 评审提示）。
      if (
        settingsOpen ||
        updateFlow.open ||
        browserRef.current.conflictPrompt ||
        browserRef.current.permanentDeletePrompt ||
        browserRef.current.externalConfirmPrompt ||
        contextMenu
      ) {
        return;
      }
      // Space（裸键，焦点在列表）：弹预览。keyboard.ts 刻意不拦裸空格（保留
      // 原生滚动 / 按钮激活），所以这里在列表域内先拦下，其余交回列表命令表。
      if (
        !look.open &&
        event.key === " " &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        !event.repeat &&
        ownsFileCommands(event.target)
      ) {
        if (look.openFromSelection()) {
          event.preventDefault();
          return;
        }
      }
      if (browserRef.current.onContextMenuKeyDown(event)) {
        openContextMenuAtCursor();
        return;
      }
      // 票 128：方向键的步长按当前视图形态解释；列数读各栏上抛的实时值，
      // 测不到宽度时按网格回落列数兜底（列表态忽略列数）。
      onKeyDown(event, {
        mode: viewMode,
        gridColumns:
          gridColumnsRef.current.get(browserRef.current.activeTabId) ?? DEFAULT_GRID_COLUMNS,
      });
    };
    window.addEventListener("keydown", handler);
    return () => {
      window.removeEventListener("keydown", handler);
    };
    // 票 #339 子票 b：易变的 browser 字段走 browserRef 读取，依赖里不再带
    // browser——方向键每次改 state 不再拆装 window 监听。openContextMenuAtCursor /
    // onKeyDown 本身已是稳定 callback，留在依赖里语义不变。
  }, [contextMenu, onKeyDown, openContextMenuAtCursor, settingsOpen, updateFlow.open, viewMode]);

  // 切标签 / 切栏时收起菜单。右键非活动栏会先 activate，那一次不算「切走」。
  useEffect(() => {
    if (!contextMenu) {
      return;
    }
    if (browser.activeTabId === contextMenu.tabId) {
      menuActivationPendingRef.current = false;
      return;
    }
    if (!menuActivationPendingRef.current) {
      closeContextMenu();
    }
  }, [browser, closeContextMenu, contextMenu]);

  const contextMenuActions = useMemo<ContextMenuAction[]>(() => {
    if (!contextMenu) {
      return [];
    }
    const view = browser;
    const pane = view.panes.find((candidate) => candidate.tabId === contextMenu.tabId);
    if (!pane) {
      return [];
    }
    if (contextMenu.kind === "row") {
      const single = selectedCount(pane.state) === 1;
      const hasOtherPane = view.isSplit && view.panes.length > 1;
      // 「打开文件所在位置」（票 200）：根级条目没有父目录，禁用。
      const atRoot = pane.target === null || pane.target.segments.length === 0;
      return [
        { id: "open", labelKey: "browser.contextMenu.open", shortcut: "Enter", disabled: !single },
        { id: "rename", labelKey: "browser.contextMenu.rename", shortcut: "F2", disabled: !single },
        { id: "copy", labelKey: "browser.contextMenu.copy", shortcut: "Ctrl+C" },
        // 票 200 右键基础三项：复制路径（多选可用）/ 属性 / 打开所在位置（均单选）。
        {
          id: "copyPath",
          labelKey: "browser.contextMenu.copyPath",
          shortcut: "Ctrl+Shift+C",
        },
        {
          id: "properties",
          labelKey: "browser.contextMenu.properties",
          disabled: !single,
        },
        {
          id: "reveal",
          labelKey: "browser.contextMenu.reveal",
          disabled: !single || atRoot,
        },
        { id: "cut", labelKey: "browser.contextMenu.cut", shortcut: "Ctrl+X" },
        {
          id: "copyToPane",
          labelKey: "browser.contextMenu.copyToPane",
          shortcut: "F5",
          disabled: !hasOtherPane,
        },
        {
          id: "moveToPane",
          labelKey: "browser.contextMenu.moveToPane",
          shortcut: "F6",
          disabled: !hasOtherPane,
        },
        {
          id: "delete",
          labelKey: "browser.contextMenu.delete",
          shortcut: "Del",
          danger: true,
        },
        // 票 #120：外部工具按配置追加；显示名是用户自配文本，不走 i18n。
        // 没有目录上下文（pane.target=null）时不渲染，避免伪造根 id 给后端。
        ...(pane.target
          ? externalTools.tools.map((tool) => ({
              id: `external:${tool.programRef}`,
              labelKey: "browser.contextMenu.externalTools",
              label: tool.displayName,
            }))
          : []),
      ];
    }
    return [
      {
        id: "paste",
        labelKey: "browser.contextMenu.paste",
        shortcut: "Ctrl+V",
        disabled: !view.hasClipboard,
      },
      { id: "newFolder", labelKey: "browser.contextMenu.newFolder", shortcut: "Ctrl+Shift+N" },
      { id: "refresh", labelKey: "browser.contextMenu.refresh", shortcut: "Ctrl+R" },
      // 票 #120：空白右键也渲染外部工具，此时参数模板的文件占位展开为空；
      // 无目录上下文时不渲染，避免伪造根 id。
      ...(pane.target
        ? externalTools.tools.map((tool) => ({
            id: `external:${tool.programRef}`,
            labelKey: "browser.contextMenu.externalTools",
            label: tool.displayName,
          }))
        : []),
    ];
  }, [browser, contextMenu, externalTools.tools]);

  /** 菜单项只调用既有命令函数，不另写提交路径、不新增 IPC。 */
  const runContextMenuAction = useCallback(
    (id: string) => {
      const request = contextMenu;
      const view = browser;
      if (!request) {
        return;
      }
      const pane = view.panes.find((candidate) => candidate.tabId === request.tabId);
      closeContextMenu();
      if (!pane) {
        return;
      }
      switch (id) {
        case "open":
          pane.openIndex(request.index ?? 0);
          break;
        case "rename":
          view.beginRename();
          break;
        case "copy":
          view.copySelection();
          break;
        case "cut":
          view.cutSelection();
          break;
        case "copyPath":
          view.copySelectionPaths();
          break;
        case "properties":
          view.showEntryProperties();
          break;
        case "reveal":
          view.revealEntry();
          break;
        case "copyToPane":
          void view.copySelectionToOtherPane();
          break;
        case "moveToPane":
          void view.moveSelectionToOtherPane();
          break;
        case "delete":
          void view.deleteSelection();
          break;
        case "paste":
          void view.pasteIntoCurrent();
          break;
        case "newFolder":
          void view.createFolder();
          break;
        case "refresh":
          view.refresh();
          break;
        default:
          if (id.startsWith("external:")) {
            // 票 #120：只传程序引用 + 逻辑标识；选区取当前可见窗口，路径全在 Rust。
            const programRef = id.slice("external:".length);
            if (!pane.target) {
              return;
            }
            const intent = selectionIntent(pane.state);
            const launchRequest: LaunchExternalToolRequest = {
              programRef,
              target: pane.target,
              entries: intent?.entries ?? [],
            };
            void client.launchExternalTool(launchRequest).catch((cause: unknown) => {
              setExternalToolError(toIpcError(cause));
            });
          }
          break;
      }
    },
    [browser, closeContextMenu, contextMenu, client],
  );

  const error = browser.state.bootError ?? browser.state.error;
  const operation = browser.operation;

  /** 通知卡片卸载后焦点落到 body 时，把它还给活动栏列表（票 #178）。 */
  const restoreListFocus = useCallback(() => {
    findPaneList(browser.activeTabId)?.focus();
  }, [browser.activeTabId]);

  return (
    <div
      className={`flex h-full min-h-0 flex-col bg-surface text-body text-text density-${preferences.density}`}
    >
      {/* 分屏态标签条隐藏：全部标签已平铺成栏，标签身份由各栏栏头表达（票 #253）。 */}
      {browser.isSplit ? null : (
        <TabStrip
          tabs={browser.tabs}
          onActivate={browser.activateTab}
          onClose={(id) => browser.closeTab(id)}
          onNew={browser.newTab}
        />
      )}
      <header className="flex shrink-0 items-center gap-3 overflow-hidden border-b border-border bg-surface-raised px-3 py-2 text-body">
        <span className="shrink-0 text-body font-semibold tracking-tight">{t("app.name")}</span>
        <Toolbar
          controller={browser}
          viewMode={viewMode}
          onViewModeChange={changeViewMode}
          onOpenSettings={() => setSettingsOpen(true)}
        />
        <AddressBar controller={browser} />
        <FilterBox controller={browser} />
        <LanguageSwitcher
          value={preferences.language}
          onChange={(language) => updatePreferences({ ...preferences, language })}
        />
      </header>

      {error ? (
        <ErrorBanner
          error={error}
          onAction={browser.state.bootError ? browser.reload : browser.retry}
        />
      ) : null}

      {preferencesController.error ? (
        <ErrorBanner
          error={preferencesController.error}
          onAction={preferencesController.dismissError}
          actionLabel={t("settings.close")}
        />
      ) : null}

      {browser.operationError ? (
        <ErrorBanner
          error={browser.operationError}
          onAction={browser.dismissOperationError}
          actionLabel={t("browser.operation.dismiss")}
        />
      ) : null}

      <NotificationStack onFocusLost={restoreListFocus}>
        {operation ? (
          <OperationPanel
            key={operation.operationId}
            operation={operation}
            operations={browser.operations}
            onSelect={browser.selectOperation}
            onCancel={browser.cancelOperation}
            onDismiss={() => browser.dismissOperation(operation.operationId)}
          />
        ) : null}
        <OperationAutoDismiss
          key="operation-auto-dismiss"
          operations={browser.operations}
          onDismiss={browser.dismissOperation}
        />
        {browser.notice ? (
          <NoticeToast
            key={`notice-${browser.notice.id}`}
            notice={browser.notice}
            onDismiss={browser.dismissNotice}
          />
        ) : null}
        {startupUpdateFailure ? (
          <Toast
            key="startup-update-failure"
            tone="danger"
            title={t(updateFailureMessageKey(startupUpdateFailure.stage))}
            dismissLabel={t("browser.notice.dismiss")}
            onDismiss={() => setStartupUpdateFailure(null)}
          />
        ) : null}
        {externalToolError ? (
          <Toast
            key="external-tool-launch-error"
            tone="danger"
            title={t(externalToolError.messageKey, {
              defaultValue: fallbackMessageKey(externalToolError.code),
              ...externalToolError.params,
            })}
            dismissLabel={t("browser.notice.dismiss")}
            onDismiss={() => setExternalToolError(null)}
          />
        ) : null}
        {externalTools.error ? (
          <Toast
            key="external-tool-settings-error"
            tone="danger"
            title={t(externalTools.error.messageKey, {
              defaultValue: fallbackMessageKey(externalTools.error.code),
              ...externalTools.error.params,
            })}
            dismissLabel={t("browser.notice.dismiss")}
            onDismiss={externalTools.dismissError}
          />
        ) : null}
      </NotificationStack>

      {/* 票 205：PaneDragProvider 提升到主区（栏 + 列表共享）——单栏也能起手，
          拖拽越出窗口边界即交给 Rust 的 OLE 对外拖出；跨栏落点仍在 SplitPanes。 */}
      <div className="flex min-h-0 flex-1">
        <PaneDragProvider controller={browser}>
          {preferences.sidebarVisible ? <Sidebar controller={browser} /> : null}
          <ShelfPanel controller={browser} />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {browser.isSplit ? (
              <SplitPanes
                controller={browser}
                viewMode={viewMode}
                onToggleColumns={handleGridColumnsChange}
                onContextMenuRequest={openContextMenu}
                getEntryIcon={entryIconsEnabled ? getEntryIcon : undefined}
              />
            ) : (
              // 单栏态：一个标签条 + 一个面板（票 #254）。面板的 aria-labelledby
              // 指活动标签的 trigger；换标签只换 pane 内容，面板本身不重挂载。
              <div
                role="tabpanel"
                id={TAB_PANEL_ID}
                aria-labelledby={
                  browser.activeTabId ? tabTriggerId(browser.activeTabId) : undefined
                }
                className="flex min-h-0 flex-1 flex-col"
              >
                {viewMode === "grid" ? (
                  <FileGrid
                    pane={browser.panes[0]}
                    onContextMenuRequest={openContextMenu}
                    getEntryIcon={entryIconsEnabled ? getEntryIcon : undefined}
                    onColumnsChange={handleGridColumnsChange}
                  />
                ) : viewMode === "columns" ? (
                  <ColumnsView
                    pane={browser.panes[0]}
                    onContextMenuRequest={openContextMenu}
                    getEntryIcon={entryIconsEnabled ? getEntryIcon : undefined}
                  />
                ) : (
                  <FileList
                    pane={browser.panes[0]}
                    onContextMenuRequest={openContextMenu}
                    getEntryIcon={entryIconsEnabled ? getEntryIcon : undefined}
                  />
                )}
              </div>
            )}
            <StatusBar controller={browser} />
          </div>
        </PaneDragProvider>
      </div>

      {browser.conflictPrompt ? (
        <ConflictDialog
          conflicts={browser.conflictPrompt.conflicts}
          permanentOverwrite={browser.conflictPrompt.medium === "network"}
          onResolve={(policy, acknowledged) => void browser.resolveConflicts(policy, acknowledged)}
          onCancel={browser.cancelConflicts}
        />
      ) : null}

      {browser.permanentDeletePrompt ? (
        <PermanentDeleteDialog
          count={requestEntryCount(browser.permanentDeletePrompt.request)}
          medium={browser.permanentDeletePrompt.medium}
          onConfirm={() => void browser.confirmPermanentDelete()}
          onCancel={browser.cancelPermanentDelete}
        />
      ) : null}

      {browser.externalConfirmPrompt ? (
        <ExternalLinkConfirmDialog
          url={browser.externalConfirmPrompt.url}
          onConfirm={() => void browser.confirmExternalOpen()}
          onCancel={browser.cancelExternalOpen}
        />
      ) : null}

      {contextMenu ? (
        <ContextMenu
          request={contextMenu}
          actions={contextMenuActions}
          onAction={runContextMenuAction}
          onClose={closeContextMenu}
        />
      ) : null}

      <SettingsDialog
        open={settingsOpen}
        preferences={preferences}
        onChange={updatePreferences}
        onClose={() => setSettingsOpen(false)}
        onCheckUpdate={() => {
          setSettingsOpen(false);
          void updateFlow.check();
        }}
        externalTools={externalTools.tools}
        onExternalToolsChange={externalTools.update}
        onPickProgram={() => client.pickExternalProgram()}
      />

      {updateFlow.open ? (
        <UpdateDialog
          state={updateFlow.state}
          installBlocked={browser.operations.some((operation) => operation.canCancel)}
          onClose={updateFlow.close}
          onDownload={() => void updateFlow.download()}
          onCancelDownload={() => void updateFlow.cancel()}
          onInstall={() => void updateFlow.install()}
          onRetry={() => void updateFlow.check()}
        />
      ) : null}

      <QuickLook
        open={quickLook.open}
        name={quickLook.entry?.name ?? ""}
        position={quickLook.position}
        total={quickLook.total}
        preview={quickLook.preview}
        loading={quickLook.loading}
        errorKey={quickLook.errorKey}
        onClose={quickLook.close}
        onStep={quickLook.step}
      />
    </div>
  );
}

function ErrorBanner({
  error,
  onAction,
  actionLabel,
}: {
  error: IpcError;
  onAction: () => void;
  actionLabel?: string;
}) {
  const { t } = useTranslation();
  const fallback = t(fallbackMessageKey(error.code));

  return (
    <div
      role="alert"
      className="flex shrink-0 items-center gap-3 border-b border-danger bg-danger-soft px-3 py-2 text-meta text-danger"
    >
      <span className="min-w-0 truncate font-medium">
        {t(error.messageKey, { defaultValue: fallback })}
      </span>
      <Button variant="secondary" onClick={onAction} className="ml-auto shrink-0">
        {actionLabel ?? t("browser.error.retry")}
      </Button>
    </div>
  );
}

/** 提示语义按类型选：不可撤销 / 有跳过项 = alert，其余成功与告知 = status。 */
function noticeTone(notice: BrowserNotice): ToastTone {
  if (notice.messageKey === "browser.notice.undoDegraded") {
    return "warning";
  }
  if (notice.failures.length > 0) {
    return "danger";
  }
  if (
    notice.messageKey === "browser.notice.undone" ||
    notice.messageKey === "browser.notice.undoRenamed" ||
    notice.messageKey === "browser.notice.trashed"
  ) {
    return "success";
  }
  return "status";
}

/** 变更/撤销后的右下角提示：改名恢复与跳过项必须「明显」，但不抢列表焦点。 */
function NoticeToast({ notice, onDismiss }: { notice: BrowserNotice; onDismiss: () => void }) {
  const { t } = useTranslation();
  const renames = notice.renames.slice(0, MAX_NOTICE_ITEMS);
  const failures = notice.failures.slice(0, MAX_NOTICE_ITEMS);
  const hidden =
    notice.renames.length + notice.failures.length - (renames.length + failures.length);

  return (
    <Toast
      tone={noticeTone(notice)}
      title={t(notice.messageKey)}
      dismissLabel={t("browser.notice.dismiss")}
      onDismiss={onDismiss}
    >
      {renames.length > 0 ? (
        <ul>
          {renames.map((rename) => {
            const text = t("browser.notice.renamedItem", { from: rename.from, to: rename.to });
            return (
              <li key={rename.to} className="truncate" title={text}>
                {text}
              </li>
            );
          })}
        </ul>
      ) : null}
      {failures.length > 0 ? (
        <ul>
          {failures.map((failure) => {
            const text = t("browser.notice.failedItem", {
              name: failure.name,
              reason: t(failure.messageKey, {
                defaultValue: t("browser.notice.failedFallback"),
                holder: failure.holder ?? "",
              }),
            });
            return (
              <li key={`${failure.entryId}-${failure.name}`} className="truncate" title={text}>
                {text}
              </li>
            );
          })}
        </ul>
      ) : null}
      {hidden > 0 ? <div>{t("browser.notice.more", { count: hidden })}</div> : null}
    </Toast>
  );
}
