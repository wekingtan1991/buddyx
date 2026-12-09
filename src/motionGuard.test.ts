import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * 票 #243：动画禁项的机器断言（规格 0003 §4 末尾那四条 + reduced-motion 降级）。
 *
 * 照 `src/listTheme.test.ts` 的写法：读源码原文做正则，不跑 DOM。
 * 扫描范围是**自有源码**（`src/**`，排除测试文件本身）；第三方库内部的实现
 * 不在此列——库的行为由它自己的版本锁与 PR 里的偏差登记负责。
 *
 * App.css 用 `node:fs` 直接读而不是 `?raw` 导入：`?raw` 在 CSS 上拿到空串时
 * 负向断言会**假绿**（"没有 backdrop-filter" 在空文本上恒真）。
 */

const SRC_ROOT = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

const APP_CSS = readFileSync(join(SRC_ROOT, "App.css"), "utf8");

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...listSourceFiles(full));
      continue;
    }
    if (!/\.(?:tsx?|css)$/.test(name)) {
      continue;
    }
    // 测试文件自己会写禁词做断言，扫描它们等于自我命中。
    if (/\.test\.tsx?$/.test(name)) {
      continue;
    }
    out.push(full);
  }
  return out;
}

const SOURCES = listSourceFiles(SRC_ROOT).map((full) => ({
  path: relative(SRC_ROOT, full).split(sep).join("/"),
  text: readFileSync(full, "utf8"),
}));

/** 去掉行注释与块注释，避免「文档里说禁 X」被当成「代码里用了 X」。 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

const CODE = SOURCES.filter((file) => file.path.endsWith(".ts") || file.path.endsWith(".tsx")).map(
  (file) => ({ path: file.path, text: stripComments(file.text) }),
);

describe("动效禁项（票 #243）", () => {
  it("不用 layoutId / layout 动画（线性布局动画在列表里等于每帧重排）", () => {
    for (const { path, text } of CODE) {
      expect(text, path).not.toMatch(/\blayoutId\b/);
      expect(text, path).not.toMatch(/\blayout\s*=\s*[{"]/);
    }
  });

  it("不对 backdrop-filter / filter / box-shadow 做动画", () => {
    expect(APP_CSS).not.toMatch(/backdrop-filter/);
    for (const { path, text } of CODE) {
      expect(text, path).not.toMatch(/backdrop-[Bb]lur|backdropFilter/);
      expect(text, path).not.toMatch(/filter\s*:\s*["'`]?blur/);
      expect(text, path).not.toMatch(/boxShadow\s*:\s*["'`]?(?:0|none|inset)/);
    }
    // CSS 过渡属性白名单：只允许 transform / opacity / 颜色系。
    for (const match of APP_CSS.matchAll(/transition(?:-property)?:\s*([^;]+);/g)) {
      expect(match[1], "App.css transition").not.toMatch(/filter|box-shadow|backdrop/);
    }
  });

  it("没有无限循环动画，也没有滚动监听驱动的动画", () => {
    for (const { path, text } of CODE) {
      expect(text, path).not.toMatch(/\binfinite\b/);
      expect(text, path).not.toMatch(/\bwhileInView\b/);
      expect(text, path).not.toMatch(/\buseScroll\b|\bscrollY\b|\buseTransform\b/);
    }
    for (const match of APP_CSS.matchAll(/animation:[^;]+;/g)) {
      expect(match[0], "App.css animation").not.toMatch(/infinite/);
    }
  });

  it("手写 Motion 组件统一读库的 motionTokens，不另抄一套 spring 数字", () => {
    const handWritten = [
      "components/ui/motion.ts",
      "components/ui/Input.tsx",
      "components/ui/Badge.tsx",
      "components/ui/Toolbar.tsx",
      "components/ui/Dialog.tsx",
    ];
    for (const path of handWritten) {
      const file = CODE.find((candidate) => candidate.path === path);
      expect(file, path).toBeDefined();
      // 不允许在组件里裸写 stiffness / damping 常量：参数只能来自 motion.ts 的封装。
      expect(file?.text, path).not.toMatch(/\bstiffness\b|\bdamping\b/);
    }
    // 唯一持有数值的地方必须真的从库导入。
    const motionModule = CODE.find((candidate) => candidate.path === "components/ui/motion.ts");
    expect(motionModule?.text).toContain("@animate-ui/react/utils/motion");
    expect(motionModule?.text).toContain("motionTokens");
  });

  it("每个 CSS 动画都有 reduced-motion 降级", () => {
    // 只认「真的播动画」的类；`animation: none` 是降级块里的覆盖，不算。
    const animatedClasses = new Set(
      [...APP_CSS.matchAll(/^\s*\.([\w-]+)\s*\{\s*animation:\s*(?!none)[^;]+;/gm)].map(
        (match) => match[1],
      ),
    );
    expect(animatedClasses.size).toBeGreaterThan(0);

    const reduceBlock = APP_CSS.slice(APP_CSS.indexOf("prefers-reduced-motion"));
    expect(reduceBlock, "缺少 prefers-reduced-motion 块").not.toBe("");
    expect(reduceBlock).toContain("animation: none");
    for (const className of animatedClasses) {
      expect(reduceBlock, className).toContain(`.${className}`);
    }
  });

  it("手写 Motion 的组件确实挂了 hover / tap / 进场目标，不是只挂了类型", () => {
    const expected: Record<string, RegExp> = {
      "components/ui/Input.tsx": /whileTap=\{reduce \? undefined :/,
      "components/ui/Badge.tsx": /whileHover=\{reduce \? undefined :/,
      "components/ui/Toolbar.tsx": /initial=\{reduce \? false :/,
      "components/ui/Dialog.tsx": /initial=\{reduce \? false :/,
    };
    for (const [path, pattern] of Object.entries(expected)) {
      const file = CODE.find((candidate) => candidate.path === path);
      expect(file?.text, path).toMatch(pattern);
      // 有动画就必须有 reduce 分支，且与库版 Button 同一套 useShouldReduceMotion。
      expect(file?.text, path).toContain("useShouldReduceMotion");
    }
  });
});
