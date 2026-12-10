import type { IpcError, IpcErrorCode } from "./contract";

/** 错误码 → 兜底文案 key；后端 messageKey 缺失时用它。 */
const CODE_FALLBACK_KEYS: Record<IpcErrorCode, string> = {
  CONTRACT_VIOLATION: "ipc.error.contractViolation",
  NOT_IMPLEMENTED: "ipc.error.notImplemented",
  NOT_FOUND: "ipc.error.notFound",
  ACCESS_DENIED: "ipc.error.accessDenied",
  IO_ERROR: "ipc.error.ioError",
  NOT_READY: "ipc.error.notReady",
  SERVER_SILENT: "ipc.error.serverSilent",
};

/** 判断 `invoke` 的拒绝值是否是契约里的结构化错误。 */
export function isIpcError(value: unknown): value is IpcError {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const candidate = value as Partial<IpcError>;
  return (
    typeof candidate.code === "string" &&
    candidate.code in CODE_FALLBACK_KEYS &&
    typeof candidate.messageKey === "string"
  );
}

/**
 * 把任意拒绝值收敛成结构化错误。
 *
 * IPC 通道本身故障（命令未注册、序列化失败）时给通用 IO 错误，
 * 界面上仍然只有 i18n 文案，不渲染原始异常。
 */
export function toIpcError(value: unknown): IpcError {
  if (isIpcError(value)) {
    return value;
  }

  return {
    code: "IO_ERROR",
    messageKey: CODE_FALLBACK_KEYS.IO_ERROR,
    params: {},
  };
}

export function fallbackMessageKey(code: IpcErrorCode): string {
  return CODE_FALLBACK_KEYS[code];
}
