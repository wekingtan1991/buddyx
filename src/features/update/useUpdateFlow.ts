/**
 * 更新流程 hook：把三段 IPC 命令与对话框状态机接起来（票 #198）。
 *
 * `download()` 与 `install()` 是两个独立的异步动作：下载完成只进
 * `downloaded`，绝不自动安装。取消经后端 `cancel_update_download` 中断
 * HTTP 流，并用 generation 守卫丢弃迟到的 Channel 事件。
 */

import { useCallback, useRef, useState } from "react";

import type { IpcClient } from "../../ipc/client";
import { toIpcError } from "../../ipc/errors";
import {
  applyDownloadEvent,
  beginCheck,
  checkResolved,
  downloadResolved,
  downloadStarted,
  idleUpdateState,
  installStarted,
  updateFailed,
  type UpdateState,
} from "./updateState";

export interface UpdateFlow {
  state: UpdateState;
  open: boolean;
  check: () => Promise<void>;
  download: () => Promise<void>;
  cancel: () => Promise<void>;
  install: () => Promise<void>;
  close: () => void;
}

export function useUpdateFlow(client: IpcClient): UpdateFlow {
  const [state, setState] = useState<UpdateState>(idleUpdateState);
  const [open, setOpen] = useState(false);
  /** 每次放弃流程都自增：迟到的 Channel 事件与失败都不能改新流程的状态。 */
  const generation = useRef(0);

  const check = useCallback(async () => {
    const token = ++generation.current;
    setOpen(true);
    setState(beginCheck());
    try {
      const result = await client.checkUpdate();
      if (token !== generation.current) return;
      setState(checkResolved(result));
    } catch (error) {
      if (token !== generation.current) return;
      setState(updateFailed(toIpcError(error).messageKey));
    }
  }, [client]);

  const download = useCallback(async () => {
    const token = generation.current;
    setState(downloadStarted);
    try {
      await client.downloadUpdate((event) => {
        if (token !== generation.current) return;
        setState((current) => applyDownloadEvent(current, event));
      });
      if (token === generation.current) {
        setState(downloadResolved);
      }
    } catch (error) {
      if (token !== generation.current) return;
      const messageKey = toIpcError(error).messageKey;
      // 取消是用户主动选择：回 idle，而不是显示成一次失败。
      setState(
        messageKey === "ipc.error.updateCancelled" ? idleUpdateState : updateFailed(messageKey),
      );
    }
  }, [client]);

  const cancel = useCallback(async () => {
    generation.current += 1;
    setOpen(false);
    setState(idleUpdateState);
    try {
      await client.cancelUpdateDownload();
    } catch (error) {
      const messageKey = toIpcError(error).messageKey;
      if (messageKey !== "ipc.error.updateCancelled") {
        setOpen(true);
        setState(updateFailed(messageKey));
      }
    }
  }, [client]);

  const install = useCallback(async () => {
    const token = generation.current;
    setState((current) => installStarted(current));
    try {
      await client.installUpdate();
      // Windows 上 install() 成功即退出进程；不会走到这里。
    } catch (error) {
      if (token !== generation.current) return;
      setState(updateFailed(toIpcError(error).messageKey));
    }
  }, [client]);

  const close = useCallback(() => {
    generation.current += 1;
    setOpen(false);
    setState(idleUpdateState);
  }, []);

  return { state, open, check, download, cancel, install, close };
}
