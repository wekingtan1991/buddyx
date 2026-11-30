import { describe, expect, it } from "vitest";

import type { IpcError } from "../../ipc/contract";
import { addressBarReducer, initialAddressBarState } from "./addressBarState";

const invalidAddress: IpcError = {
  code: "CONTRACT_VIOLATION",
  messageKey: "ipc.error.addressInvalid",
  params: {},
};

describe("地址栏状态机", () => {
  it("默认停留在面包屑态", () => {
    expect(initialAddressBarState).toEqual({
      mode: "breadcrumb",
      draft: "",
      error: null,
    });
  });

  it("进入编辑态时用后端下发的显示文本预填", () => {
    const editing = addressBarReducer(initialAddressBarState, {
      type: "beginEdit",
      text: "C:\\Users\\示例 用户",
    });

    expect(editing).toEqual({
      mode: "editing",
      draft: "C:\\Users\\示例 用户",
      error: null,
    });
  });

  it("改草稿清掉上一次错误；只读态忽略草稿变更", () => {
    const failed = addressBarReducer(initialAddressBarState, {
      type: "beginEdit",
      text: "C:\\",
    });
    const withError = addressBarReducer(failed, {
      type: "submitFailed",
      error: invalidAddress,
    });

    expect(withError.error).toEqual(invalidAddress);
    expect(addressBarReducer(withError, { type: "changeDraft", text: "D:\\" })).toEqual({
      mode: "editing",
      draft: "D:\\",
      error: null,
    });
    expect(addressBarReducer(initialAddressBarState, { type: "changeDraft", text: "D:\\" })).toBe(
      initialAddressBarState,
    );
  });

  it("提交失败留在编辑态，成功才回到面包屑态", () => {
    const editing = addressBarReducer(initialAddressBarState, {
      type: "beginEdit",
      text: "旧地址",
    });
    const failed = addressBarReducer(editing, {
      type: "submitFailed",
      error: invalidAddress,
    });
    expect(failed.mode).toBe("editing");
    expect(failed.error).toBe(invalidAddress);

    const succeeded = addressBarReducer(failed, {
      type: "submitSucceeded",
      text: "C:\\Users",
    });
    expect(succeeded).toEqual({ mode: "breadcrumb", draft: "C:\\Users", error: null });
  });

  it("Esc 取消编辑时还原原文，不采纳草稿", () => {
    const editing = addressBarReducer(initialAddressBarState, {
      type: "beginEdit",
      text: "C:\\Users",
    });
    const changed = addressBarReducer(editing, { type: "changeDraft", text: "D:\\" });

    expect(addressBarReducer(changed, { type: "cancel", text: "C:\\Users" })).toEqual({
      mode: "breadcrumb",
      draft: "C:\\Users",
      error: null,
    });
  });

  it("后台文本刷新不覆盖编辑中的草稿，只更新只读态", () => {
    const editing = addressBarReducer(initialAddressBarState, {
      type: "beginEdit",
      text: "C:\\Users",
    });
    const changed = addressBarReducer(editing, { type: "changeDraft", text: "D:\\新建" });

    expect(addressBarReducer(changed, { type: "targetChanged", text: "C:\\Users\\docs" })).toBe(
      changed,
    );
    expect(
      addressBarReducer(initialAddressBarState, {
        type: "targetChanged",
        text: "C:\\Users\\docs",
      }).draft,
    ).toBe("C:\\Users\\docs");
  });
});
