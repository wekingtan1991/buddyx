import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import fileGridSource from "./components/FileGrid.tsx?raw";
import fileListSource from "./components/FileList.tsx?raw";

/**
 * App.css 用 fs 读原文：`?raw` 导入 CSS 在 vitest 下拿到空串，
 * 负向断言会假绿（`toMatch` 在空文本上恒真）。票 #243 顺手修掉。
 */
const appCss = readFileSync(new URL("./App.css", import.meta.url), "utf8");

/** 剥掉注释再查写死的颜色/字号：注释里的票号（`#128`）会被当成十六进制色值。 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

const SOURCES = [fileListSource, fileGridSource].map(stripComments);

const STATUS_CODES = [
  "loading",
  "bootFailed",
  "noRoots",
  "loadFailed",
  "empty",
  "noMatches",
] as const;

describe("列表层令牌与动效预算（票 #66 / #243）", () => {
  it("不写死字号、颜色、行高像素或第二套输入控件", () => {
    for (const source of SOURCES) {
      expect(source).not.toMatch(/text-\[(?:10|11)px\]/);
      expect(source).not.toMatch(/\btext-xs\b/);
      expect(source).not.toMatch(/\btext-sm\b/);
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source).not.toMatch(/ROW_HEIGHT\s*=\s*\d+/);
      expect(source).not.toMatch(/<input\b/);
    }
    expect(fileListSource).toContain("Input");
    expect(fileGridSource).toContain("RenameInput");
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

  it("行 / 卡片的动效只动背景、文字与一次性进场，不碰模糊、阴影或循环动画", () => {
    for (const source of SOURCES) {
      for (const pattern of [
        /backdrop-(?:blur|filter)/,
        /hover:shadow/,
        /hover:scale-/,
        /\binfinite\b/,
        /animate-(?:pulse|bounce|spin)/,
      ]) {
        expect(source, String(pattern)).not.toMatch(pattern);
      }
      // 行只做一次性挂载进场（.row-enter），重播由 useEntryEntrance 的已见集合拦下。
      expect(source).toContain("row-enter");
      expect(source).toContain("useEntryEntrance");
    }

    expect(appCss).not.toMatch(/backdrop-filter/);
    expect(appCss).not.toMatch(/buddyx-skeleton-pulse/);

    // 进场时长必须落在规格 0003 §4 L1 的 120–180ms 窗口内。
    const enterMs = /--motion-enter:\s*(\d+)ms/.exec(appCss)?.[1];
    expect(enterMs).toBeDefined();
    expect(Number(enterMs)).toBeGreaterThanOrEqual(120);
    expect(Number(enterMs)).toBeLessThanOrEqual(180);
  });
});
