import { useCallback, useState } from "react";

import type { IpcClient } from "../../ipc/client";
import type { AppPreferences, IpcError } from "../../ipc/contract";
import { toIpcError } from "../../ipc/errors";
import { DEFAULT_PREFERENCES } from "./preferences";

/** 偏好写入口；启动偏好由 main 在读盘后作为 prop 注入，不在渲染期异步拉。 */
export interface PreferencesController {
  preferences: AppPreferences;
  /** 控件变化即调用：先更新界面，再整份写盘。 */
  update: (next: AppPreferences) => void;
  error: IpcError | null;
  dismissError: () => void;
}

/**
 * 管理六项应用级偏好。
 *
 * 读取发生在 `main.tsx` 启动阶段：应用带着读到的值（或默认值）首帧渲染，
 * 避免启动 IPC 与首屏键盘操作抢时序；这里只负责改动即存。
 */
export function useAppPreferences(
  client: IpcClient,
  initialPreferences: AppPreferences = DEFAULT_PREFERENCES,
): PreferencesController {
  const [preferences, setPreferences] = useState<AppPreferences>(initialPreferences);
  const [error, setError] = useState<IpcError | null>(null);

  const update = useCallback(
    (next: AppPreferences) => {
      setPreferences(next);
      void client.updateAppPreferences(next).catch((cause: unknown) => {
        setError(toIpcError(cause));
      });
    },
    [client],
  );

  const dismissError = useCallback(() => setError(null), []);

  return { preferences, update, error, dismissError };
}
