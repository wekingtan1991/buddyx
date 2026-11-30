import { describe, expect, it } from "vitest";

import { extensionOf, formatCount, formatModified, formatSize } from "./format";

describe("展示格式化", () => {
  it("大小按 1024 进位并保留一位小数", () => {
    expect(formatSize(null, "zh-CN")).toBe("");
    expect(formatSize(0, "zh-CN")).toBe("0 B");
    expect(formatSize(1_024, "zh-CN")).toBe("1 KB");
    expect(formatSize(2_483_921, "zh-CN")).toBe("2.4 MB");
  });

  it("计数带千分位", () => {
    expect(formatCount(100_000, "zh-CN")).toBe("100,000");
    expect(formatCount(3, "en-US")).toBe("3");
  });

  it("缺失时间显示占位符，非法时间不抛异常", () => {
    expect(formatModified(null, "zh-CN")).toBe("—");
    expect(formatModified(Number.NaN, "zh-CN")).toBe("—");
    expect(formatModified(1_796_112_000_000, "zh-CN")).toMatch(/2026/);
  });

  it("扩展名跳过点开头文件与末尾点", () => {
    expect(extensionOf("report.pdf")).toBe("pdf");
    expect(extensionOf("archive.tar.gz")).toBe("gz");
    expect(extensionOf(".gitignore")).toBe("");
    expect(extensionOf("trailing.")).toBe("");
    expect(extensionOf("无扩展名")).toBe("");
  });
});
