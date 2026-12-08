/**
 * 更新对话框的状态机（票 #198）。
 *
 * `idle → checking → available → downloading → downloaded → installing → failed`；
 * 无更新落到 `upToDate`。这里是纯函数，测试可以直接钉每一条转移。
 */

import type {
  UpdateCheckResult,
  UpdateDownloadEvent,
  UpdateFailureStage,
} from "../../ipc/contract";

export type UpdatePhase =
  | "idle"
  | "checking"
  | "upToDate"
  | "available"
  | "downloading"
  | "downloaded"
  | "installing"
  | "failed";

export interface UpdateState {
  phase: UpdatePhase;
  info: UpdateCheckResult | null;
  downloaded: number;
  total: number | null;
  /** i18n key；失败原因只显示文案，不直接渲染后端原始错误。 */
  failureMessageKey: string | null;
}

export const idleUpdateState: UpdateState = {
  phase: "idle",
  info: null,
  downloaded: 0,
  total: null,
  failureMessageKey: null,
};

const UPDATE_FAILURE_KEYS: Record<UpdateFailureStage, string> = {
  check: "update.failure.check",
  download: "update.failure.download",
  install: "update.failure.install",
  operationActive: "update.failure.operationActive",
};

/** 失败留痕的阶段 → 双语 i18n key（启动期提示一次用）。 */
export function updateFailureMessageKey(stage: UpdateFailureStage): string {
  return UPDATE_FAILURE_KEYS[stage];
}

export function beginCheck(): UpdateState {
  return { ...idleUpdateState, phase: "checking" };
}

export function checkResolved(result: UpdateCheckResult): UpdateState {
  if (result.status === "upToDate") {
    return { ...idleUpdateState, phase: "upToDate" };
  }
  return { ...idleUpdateState, phase: "available", info: result };
}

/** 进入下载但保留检查结果（notes / 版本号要在后续阶段继续显示）。 */
export function downloadStarted(state: UpdateState): UpdateState {
  return {
    ...state,
    phase: "downloading",
    downloaded: 0,
    total: null,
    failureMessageKey: null,
  };
}

/** 应用 Channel 事件；忽略乱序或过期事件，不让进度倒退。 */
export function applyDownloadEvent(state: UpdateState, event: UpdateDownloadEvent): UpdateState {
  if (event.kind === "started") {
    return { ...state, phase: "downloading", downloaded: 0, total: event.total ?? null };
  }
  if (state.phase !== "downloading") {
    return state;
  }
  if (event.kind === "progress") {
    return {
      ...state,
      downloaded: Math.max(state.downloaded, event.downloaded),
      total: event.total ?? state.total,
    };
  }
  return {
    ...state,
    phase: "downloaded",
    downloaded: Math.max(state.downloaded, event.downloaded),
    total: event.total ?? state.total,
  };
}

/** 下载命令已 resolve 但 Finished 事件因故未到达时，仍进 downloaded。 */
export function downloadResolved(state: UpdateState): UpdateState {
  return state.phase === "downloading" ? { ...state, phase: "downloaded" } : state;
}

export function installStarted(state: UpdateState): UpdateState {
  return { ...state, phase: "installing", failureMessageKey: null };
}

export function updateFailed(messageKey: string): UpdateState {
  return { ...idleUpdateState, phase: "failed", failureMessageKey: messageKey };
}

export function downloadProgressPercent(state: UpdateState): number {
  if (!state.total || state.total <= 0) {
    return 0;
  }
  return Math.min(100, Math.round((state.downloaded / state.total) * 100));
}
