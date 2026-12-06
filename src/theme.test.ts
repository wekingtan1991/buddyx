import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// CSS 的 `?raw` 导入在 Vitest 下不返回文本，直接读源码文件。
const appCss = readFileSync(new URL("./App.css", import.meta.url), "utf8");

describe("主题三态令牌（票 #60）", () => {
  it("跟随系统时不写 data-theme，显式浅 / 深覆盖只切明暗", () => {
    expect(appCss).toContain("color-scheme: light dark");
    expect(appCss).toContain(':root[data-theme="light"]');
    expect(appCss).toContain(':root[data-theme="dark"]');
    expect(appCss).toContain("light-dark(");
  });

  it("深色仍按暖纸色相自检，不引入第二套风格令牌", () => {
    expect(appCss).toContain("light-dark(#f3ede3, #141412)");
    expect(appCss).toContain("light-dark(#b4532a, #e28a5c)");
    expect(appCss).not.toMatch(/--theme-(?:mica|swiss|midnight)/);
  });
});
