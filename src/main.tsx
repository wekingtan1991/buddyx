import React from "react";
import ReactDOM from "react-dom/client";

import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
// i18n 必须在首次渲染前初始化，否则第一帧会闪出空文案。
import "./i18n";
import { ipcClient } from "./ipc/client";
import type { AppPreferences, UpdateFailure } from "./ipc/contract";

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("找不到 #root 挂载点，index.html 与入口脚本不匹配");
}

/** 偏好读回后再首帧渲染：应用启动即带磁盘上的六项偏好，不与首屏交互抢时序。 */
const root: HTMLElement = rootElement;

function renderApp(
  initialPreferences?: AppPreferences,
  initialUpdateFailure?: UpdateFailure | null,
): void {
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <ErrorBoundary>
        <App initialPreferences={initialPreferences} initialUpdateFailure={initialUpdateFailure} />
      </ErrorBoundary>
    </React.StrictMode>,
  );
}

void Promise.all([
  ipcClient.getAppPreferences(),
  // 失败留痕读一次即清；读不到不算启动失败，应用照常打开。
  ipcClient.takeUpdateFailure().catch(() => null),
])
  .then(([preferences, failure]) => renderApp(preferences, failure))
  .catch((cause: unknown) => {
    // 偏好文件缺失 / 损坏由后端回默认值；这里只兜住 IPC 通道故障，不让应用打不开。
    console.error("[buddyx] 读取偏好失败，按默认值启动", cause);
    renderApp();
  });
