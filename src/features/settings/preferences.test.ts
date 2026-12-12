import { describe, expect, it } from "vitest";

import preferencesFixture from "../../../src-tauri/tests/fixtures/app_preferences.json";
import type { AppPreferences } from "../../ipc/contract";
import {
  DEFAULT_PREFERENCES,
  SORT_OPTIONS,
  parseSortOption,
  sortOptionValue,
  withPreference,
} from "./preferences";

describe("应用级偏好（票 #60；主题字段已随 #244 删除）", () => {
  it("默认偏好只有七项应用级字段，会话态一律不在其中", () => {
    expect(Object.keys(DEFAULT_PREFERENCES).sort()).toEqual(
      [
        "density",
        "defaultSort",
        "language",
        "sidebarVisible",
        "defaultView",
        "parallelCopy",
        "showHidden",
      ].sort(),
    );
    for (const sessionKey of ["tabs", "panes", "selection", "undoStack", "clipboard", "theme"]) {
      expect(Object.keys(DEFAULT_PREFERENCES)).not.toContain(sessionKey);
    }
  });

  it("默认偏好与 Rust / 快照的样例字段集合同步", () => {
    expect(Object.keys(DEFAULT_PREFERENCES).sort()).toEqual(Object.keys(preferencesFixture).sort());
  });

  it("改一项偏好不碰其它字段", () => {
    const next = withPreference(DEFAULT_PREFERENCES, "density", "spacious");
    expect(next).toEqual({ ...DEFAULT_PREFERENCES, density: "spacious" });
    expect(DEFAULT_PREFERENCES.density).toBe("comfortable");
  });

  it("八种默认排序选项都能往返，未知值不写坏偏好", () => {
    expect(SORT_OPTIONS).toHaveLength(8);
    for (const option of SORT_OPTIONS) {
      expect(parseSortOption(sortOptionValue(option.sort))).toEqual(option.sort);
    }
    expect(parseSortOption("unknown:asc")).toBeNull();
  });

  it("偏好对象只有纯数据，不夹带标签页等会话字段", () => {
    const sample: AppPreferences = {
      density: "comfortable",
      defaultSort: { key: "name", direction: "asc" },
      language: "zh-CN",
      sidebarVisible: true,
      defaultView: "list",
      parallelCopy: false,
      showHidden: false,
    };
    expect(JSON.stringify(sample)).not.toMatch(/tabs|panes|selection|undoStack|theme/);
  });
});
