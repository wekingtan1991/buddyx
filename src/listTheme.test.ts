import { describe, expect, it } from "vitest";

import appCss from "./App.css?raw";
import fileListSource from "./components/FileList.tsx?raw";

const STATUS_CODES = [
  "loading",
  "bootFailed",
  "noRoots",
  "loadFailed",
  "empty",
  "noMatches",
] as const;

describe("列表层暖纸令牌（票 #66）", () => {
  it("不写死字号、颜色、行高像素或第二套输入控件", () => {
    expect(fileListSource).not.toMatch(/text-\[(?:10|11)px\]/);
    expect(fileListSource).not.toMatch(/\btext-xs\b/);
    expect(fileListSource).not.toMatch(/\btext-sm\b/);
    expect(fileListSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(fileListSource).not.toMatch(/ROW_HEIGHT\s*=\s*\d+/);
    expect(fileListSource).not.toMatch(/<input\b/);
    expect(fileListSource).toContain("Input");
  });

  it("滚动位置读写两端按行高换算，六个状态码都挂在 data-status 上", () => {
    expect(fileListSource).toContain("readScroll() * rowHeight");
    expect(fileListSource).toContain("scrollTop / rowHeight");
    expect(fileListSource).toContain("data-status={status}");
    expect(fileListSource).toContain("focus-visible:ring-accent-strong");
    for (const code of STATUS_CODES) {
      expect(fileListSource, code).toContain(`"${code}"`);
    }
  });

  it("三态只改背景与文字色，不引入滚动容器模糊、阴影或长动效", () => {
    for (const pattern of [
      /backdrop-(?:blur|filter)/,
      /hover:shadow/,
      /hover:scale/,
      /transition-transform/,
      /animate-/,
      /duration-(?:\[[^\]]*\]|\d+)/,
    ]) {
      expect(fileListSource, String(pattern)).not.toMatch(pattern);
    }
    expect(appCss).not.toMatch(/backdrop-filter/);
    expect(appCss).not.toMatch(/buddyx-skeleton-pulse/);
  });
});
