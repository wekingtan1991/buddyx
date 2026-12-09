import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// CSS 的 `?raw` 导入在 Vitest 下不返回文本，直接读源码文件。
const appCss = readFileSync(new URL("./App.css", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");

describe("单一暗色令牌（票 #241）", () => {
  it("只保留 dark 色方案，双态色函数与主题属性三态全部移除", () => {
    expect(appCss).toContain("color-scheme: dark");
    expect(appCss).not.toContain("light-dark(");
    expect(appCss).not.toContain("data-theme=");
    expect(appCss).not.toContain("color-scheme: light");
    expect(appCss).not.toMatch(/prefers-color-scheme/);
  });

  it("html 固定 dark class，与 CSS 单一暗色一致", () => {
    expect(indexHtml).toContain('<html lang="zh-CN" class="dark">');
  });

  it("Linear 暗色令牌值逐条落位", () => {
    expect(appCss).toContain("--color-bg: #010102");
    expect(appCss).toContain("--color-surface: #0f1011");
    expect(appCss).toContain("--color-surface-2: #141516");
    expect(appCss).toContain("--color-surface-3: #18191a");
    expect(appCss).toContain("--color-text: #f7f8f8");
    expect(appCss).toContain("--color-text-muted: #8a8f98");
    expect(appCss).toContain("--color-border: #23252a");
    expect(appCss).toContain("--color-border-strong: #34343a");
    expect(appCss).toContain("--color-accent: #5e6ad2");
    expect(appCss).toContain("--color-accent-strong: #828fff");
    expect(appCss).toContain("--color-danger: #ff6b6b");
    expect(appCss).toContain("--color-success: #27a644");
  });

  it("字体改 Inter / JetBrains Mono 且本地打包，不走在线字体", () => {
    expect(appCss).toContain('@import "@fontsource-variable/inter"');
    expect(appCss).toContain('@import "@fontsource-variable/jetbrains-mono"');
    expect(appCss).toContain('"Inter Variable"');
    expect(appCss).toContain('"JetBrains Mono Variable"');
    expect(appCss).not.toContain("Georgia");
    expect(appCss).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com/);
  });

  it("JS 读取的令牌名保持原名，密度三档仍为 36/38/40", () => {
    for (const token of [
      "--row-height: 38px",
      "--grid-row-height: 112px",
      "--list-gutter: 12px",
      "--spacing: 4px",
      "--motion-fast: 120ms",
      "--motion-base: 200ms",
      "--motion-slow: 320ms",
      "--sidebar-width: 220px",
    ]) {
      expect(appCss).toContain(token);
    }
    expect(appCss).toContain("--row-height: 36px");
    expect(appCss).toContain("--row-height: 40px");
  });
});
