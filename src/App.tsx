import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { AddressBar } from "./components/AddressBar";
import { FileList } from "./components/FileList";
import { LanguageSwitcher } from "./components/LanguageSwitcher";
import { OperationPanel } from "./components/OperationPanel";
import { Sidebar } from "./components/Sidebar";
import { StatusBar } from "./components/StatusBar";
import { TabStrip } from "./components/TabStrip";
import { Toolbar } from "./components/Toolbar";
import { useDirectoryBrowser } from "./features/browser/useDirectoryBrowser";
import { ipcClient, type IpcClient } from "./ipc/client";
import type { IpcError } from "./ipc/contract";
import { fallbackMessageKey } from "./ipc/errors";
import "./App.css";

interface AppProps {
  /** 测试注入的内存实现；生产走 Tauri IPC。 */
  client?: IpcClient;
}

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
      onKeyDown(event);
    };
    window.addEventListener("keydown", handler);
    return () => {
      window.removeEventListener("keydown", handler);
    };
  }, [onKeyDown]);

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
          <FileList controller={browser} />
          <StatusBar controller={browser} />
        </div>
      </div>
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

export default App;
