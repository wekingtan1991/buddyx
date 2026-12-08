// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  applyDownloadEvent,
  beginCheck,
  checkResolved,
  downloadProgressPercent,
  downloadResolved,
  downloadStarted,
  idleUpdateState,
  installStarted,
  updateFailed,
  updateFailureMessageKey,
} from "./updateState";

describe("更新对话框状态机（票 #198）", () => {
  it("检查结果区分无更新与有更新", () => {
    expect(beginCheck().phase).toBe("checking");
    expect(checkResolved({ status: "upToDate" }).phase).toBe("upToDate");
    const available = checkResolved({
      status: "available",
      version: "0.2.0",
      notes: "新功能",
    });
    expect(available.phase).toBe("available");
    expect(available.info?.notes).toBe("新功能");
  });

  it("下载事件按 Started → Progress → Finished 推进，且进度不倒退", () => {
    let state = downloadStarted({
      ...idleUpdateState,
      info: { status: "available", version: "0.2.0" },
    });
    state = applyDownloadEvent(state, {
      kind: "started",
      downloaded: 0,
      total: 1000,
    });
    expect(state.phase).toBe("downloading");
    state = applyDownloadEvent(state, {
      kind: "progress",
      downloaded: 400,
      total: 1000,
    });
    expect(downloadProgressPercent(state)).toBe(40);
    state = applyDownloadEvent(state, {
      kind: "progress",
      downloaded: 300,
      total: 1000,
    });
    expect(state.downloaded).toBe(400);
    state = applyDownloadEvent(state, {
      kind: "finished",
      downloaded: 1000,
      total: 1000,
    });
    expect(state.phase).toBe("downloaded");
  });

  it("下载完成后迟到的进度事件不再改变状态", () => {
    const done = applyDownloadEvent(downloadStarted(idleUpdateState), {
      kind: "finished",
      downloaded: 10,
      total: 10,
    });
    expect(applyDownloadEvent(done, { kind: "progress", downloaded: 2, total: 10 })).toBe(done);
  });

  it("命令 resolve 但 Finished 事件丢失时仍进入 downloaded", () => {
    expect(downloadResolved(downloadStarted(idleUpdateState)).phase).toBe("downloaded");
  });

  it("install 阶段清空失败原因，失败阶段记录 i18n key", () => {
    const installing = installStarted(updateFailed("ipc.error.updateCheckFailed"));
    expect(installing.phase).toBe("installing");
    expect(installing.failureMessageKey).toBeNull();
    expect(updateFailureMessageKey("operationActive")).toBe("update.failure.operationActive");
  });

  it("空闲是稳定初态", () => {
    expect(idleUpdateState.phase).toBe("idle");
    expect(downloadProgressPercent(idleUpdateState)).toBe(0);
  });
});
