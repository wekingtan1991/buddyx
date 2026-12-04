import { useEffect } from "react";
import { useTranslation } from "react-i18next";

import { AddressBar } from "./components/AddressBar";
import { ConflictDialog } from "./components/ConflictDialog";
import { FileList } from "./components/FileList";
import { FilterBox } from "./components/FilterBox";
import { PermanentDeleteDialog } from "./components/PermanentDeleteDialog";
import { LanguageSwitcher } from "./components/LanguageSwitcher";
import { OperationPanel } from "./components/OperationPanel";
import { Sidebar } from "./components/Sidebar";
import { SplitPanes } from "./components/SplitPanes";
import { StatusBar } from "./components/StatusBar";
import { TabStrip } from "./components/TabStrip";
import { Toast, type ToastTone } from "./components/Toast";
import { Button } from "./components/primitives";
import { Toolbar } from "./components/Toolbar";
import { requestEntryCount } from "./features/browser/browserState";
import { useDirectoryBrowser } from "./features/browser/useDirectoryBrowser";
import type { BrowserNotice } from "./features/browser/useDirectoryBrowser";
import { ipcClient, type IpcClient } from "./ipc/client";
import type { IpcError } from "./ipc/contract";
import { fallbackMessageKey } from "./ipc/errors";
import "./App.css";

interface AppProps {
  /** 测试注入的内存实现；生产走 Tauri IPC。 */
  client?: IpcClient;
}

/** 提示条最多列出的条目数，避免一次撤销几十项把界面撑爆。 */
const MAX_NOTICE_ITEMS = 5;

function App({ client = ipcClient }: AppProps) {
  const { t } = useTranslation();
  const browser = useDirectoryBrowser(client);
  const { onKeyDown } = browser;

  // 键盘命令挂在 window 上：焦点在工具栏/驱动器选择器时，Alt+←/→ 也要生效；
  // 同时先于 WebView2 的内置后退处理 preventDefault。
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      // 对话框有自己的键盘处理：暂停文件列表的全局快捷键，避免弹窗时 Delete
      // 又触发一次删除、Ctrl+V 又提交一次粘贴。
      if (browser.conflictPrompt || browser.permanentDeletePrompt) {
        return;
      }
      onKeyDown(event);
    };
    window.addEventListener("keydown", handler);
    return () => {
      window.removeEventListener("keydown", handler);
    };
  }, [browser.conflictPrompt, browser.permanentDeletePrompt, onKeyDown]);

  const error = browser.state.bootError ?? browser.state.error;
  const operation = browser.operation;

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface text-body text-text">
      <TabStrip
        tabs={browser.tabs}
        onActivate={browser.activateTab}
        onClose={(id) => browser.closeTab(id)}
        onNew={browser.newTab}
      />
      <header className="flex shrink-0 items-center gap-3 overflow-hidden border-b border-border bg-surface-raised px-3 py-2 text-body">
        <span className="shrink-0 text-body font-semibold tracking-tight">{t("app.name")}</span>
        <Toolbar controller={browser} />
        <AddressBar controller={browser} />
        <FilterBox controller={browser} />
        <LanguageSwitcher />
      </header>

      {error ? (
        <ErrorBanner
          error={error}
          onAction={browser.state.bootError ? browser.reload : browser.retry}
        />
      ) : null}

      {browser.operationError ? (
        <ErrorBanner
          error={browser.operationError}
          onAction={browser.dismissOperationError}
          actionLabel={t("browser.operation.dismiss")}
        />
      ) : null}

      {browser.notice ? (
        <NoticeToast notice={browser.notice} onDismiss={browser.dismissNotice} />
      ) : null}

      {operation ? (
        <OperationPanel
          operation={operation}
          operations={browser.operations}
          onSelect={browser.selectOperation}
          onCancel={browser.cancelOperation}
          onDismiss={() => browser.dismissOperation(operation.operationId)}
        />
      ) : null}

      <div className="flex min-h-0 flex-1">
        <Sidebar controller={browser} />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {browser.isSplit ? (
            <SplitPanes controller={browser} />
          ) : (
            <FileList pane={browser.panes[0]} />
          )}
          <StatusBar controller={browser} />
        </div>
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
          {renames.map((rename) => (
            <li key={rename.to} className="truncate">
              {t("browser.notice.renamedItem", { from: rename.from, to: rename.to })}
            </li>
          ))}
        </ul>
      ) : null}
      {failures.length > 0 ? (
        <ul>
          {failures.map((failure) => (
            <li key={`${failure.entryId}-${failure.name}`} className="truncate">
              {t("browser.notice.failedItem", {
                name: failure.name,
                reason: t(failure.messageKey, {
                  defaultValue: t("browser.notice.failedFallback"),
                  holder: failure.holder ?? "",
                }),
              })}
            </li>
          ))}
        </ul>
      ) : null}
      {hidden > 0 ? <div>{t("browser.notice.more", { count: hidden })}</div> : null}
    </Toast>
  );
}

export default App;
