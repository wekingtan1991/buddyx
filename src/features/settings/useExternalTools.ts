import { useCallback, useEffect, useState } from "react";

import type { IpcClient } from "../../ipc/client";
import type { ExternalToolView, IpcError } from "../../ipc/contract";
import { toIpcError } from "../../ipc/errors";

/** 外部工具清单控制器（票 #120）：清单只有视图，真实程序路径留在 Rust。 */
export interface ExternalToolsController {
  tools: ExternalToolView[];
  error: IpcError | null;
  dismissError: () => void;
  /** 整份写盘；上限由后端复核。 */
  update: (tools: ExternalToolView[]) => void;
}

/**
 * 管理用户自配的外部工具清单（票 #120）。
 *
 * 清单在挂载时读一次：右键菜单要靠它渲染分组，不能只在设置面板打开时才
 * 加载。清单最多 5 条，这一读不构成冷启动负担。改动整份写盘，与偏好同口径。
 */
export function useExternalTools(client: IpcClient): ExternalToolsController {
  const [tools, setTools] = useState<ExternalToolView[]>([]);
  const [error, setError] = useState<IpcError | null>(null);

  useEffect(() => {
    let active = true;
    void client.getExternalTools().then(
      (value) => {
        if (active) {
          setTools(value);
        }
      },
      (cause: unknown) => {
        if (active) {
          setError(toIpcError(cause));
        }
      },
    );
    return () => {
      active = false;
    };
  }, [client]);

  const update = useCallback(
    (next: ExternalToolView[]) => {
      setTools(next);
      void client.updateExternalTools(next).catch((cause: unknown) => {
        setError(toIpcError(cause));
      });
    },
    [client],
  );

  const dismissError = useCallback(() => setError(null), []);

  return { tools, error, dismissError, update };
}
