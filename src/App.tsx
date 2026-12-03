import { useEffect, useState } from "react";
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
  const [dismissedOperation, setDismissedOperation] = useState<string | null>(null);

  const visibleOperation =
    browser.operation && browser.operation.operationId !== dismissedOperation
      ? browser.operation
      : null;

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

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface text-text">
      <TabStrip
        tabs={browser.tabs}
        onActivate={browser.activateTab}
        onClose={(id) => browser.closeTab(id)}
        onNew={browser.newTab}
      />
      <header className="flex shrink-0 items-center gap-3 border-b border-border bg-surface-raised px-3 py-2">
        <span className="shrink-0 text-sm font-semibold tracking-tight">{t("app.name")}</span>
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
        <NoticeBanner notice={browser.notice} onDismiss={browser.dismissNotice} />
      ) : null}

      {visibleOperation ? (
        <OperationPanel
          operation={visibleOperation}
          onCancel={browser.cancelOperation}
          onDismiss={() => setDismissedOperation(visibleOperation.operationId)}
        />
      ) : null}

      <div className="flex min-h-0 flex-1">
        <Sidebar controller={browser} />
        <div className="flex min-h-0 flex-1 flex-col">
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
      className="flex shrink-0 items-center gap-3 border-b border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger"
    >
      <span className="min-w-0 truncate font-medium">
        {t(error.messageKey, { defaultValue: fallback })}
      </span>
      <button
        type="button"
        onClick={onAction}
        className="ml-auto shrink-0 rounded border border-danger/40 px-2 py-0.5 hover:bg-danger/10"
      >
        {actionLabel ?? t("browser.error.retry")}
      </button>
    </div>
  );
}

/** 变更/撤销后的提示条：改名恢复与跳过项必须「明显」，不能静默。 */
function NoticeBanner({ notice, onDismiss }: { notice: BrowserNotice; onDismiss: () => void }) {
  const { t } = useTranslation();
  const renames = notice.renames.slice(0, MAX_NOTICE_ITEMS);
  const failures = notice.failures.slice(0, MAX_NOTICE_ITEMS);
  const hidden =
    notice.renames.length + notice.failures.length - (renames.length + failures.length);

  return (
    <div
      role="status"
      className="flex shrink-0 items-start gap-3 border-b border-accent/40 bg-accent/10 px-3 py-2 text-xs text-text"
    >
      <div className="min-w-0 flex-1">
        <div className="font-medium">{t(notice.messageKey)}</div>
        {renames.length > 0 ? (
          <ul className="mt-1 space-y-0.5 text-text-muted">
            {renames.map((rename) => (
              <li key={rename.to} className="truncate">
                {t("browser.notice.renamedItem", { from: rename.from, to: rename.to })}
              </li>
            ))}
          </ul>
        ) : null}
        {failures.length > 0 ? (
          <ul className="mt-1 space-y-0.5 text-text-muted">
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
        {hidden > 0 ? (
          <div className="mt-1 text-text-muted">{t("browser.notice.more", { count: hidden })}</div>
        ) : null}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        className="shrink-0 rounded border border-accent/40 px-2 py-0.5 hover:bg-accent/15"
      >
        {t("browser.notice.dismiss")}
      </button>
    </div>
  );
}

export default App;
