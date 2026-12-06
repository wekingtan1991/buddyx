// 票 #56：把 design-lab 暖纸稿摘录进 docs/design/，并生成对比度实测留痕。
// 用法：node tools/design/ingest.mjs
// design-lab 源码不入库；本脚本只读取本机 design-lab/ 与 src/App.css 的令牌块。
/* global URL, console, process */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as prettier from "prettier";

/** 生成物统一过 Prettier，保证重跑脚本后 format:check 仍绿。 */
async function writeFormatted(fileUrl, content) {
  const filepath = fileURLToPath(fileUrl);
  const options = (await prettier.resolveConfig(filepath)) ?? {};
  const formatted = await prettier.format(content, { ...options, filepath });
  writeFileSync(fileUrl, formatted, "utf8");
}

const LAB_CSS_PATH = new URL("../../design-lab/src/styles.css", import.meta.url);
const APP_CSS_PATH = new URL("../../src/App.css", import.meta.url);
const TOKENS_DOC_PATH = new URL("../../docs/design/tokens.md", import.meta.url);
const CONTRAST_DOC_PATH = new URL("../../docs/reports/对比度实测-票12.md", import.meta.url);
const GENERATED_JSON_PATH = new URL("../../tools/design/tokens.generated.json", import.meta.url);

/** 取选择器（含嵌套）对应的最外层声明块文本。 */
function extractBlock(css, needle) {
  const at = css.indexOf(needle);
  if (at < 0) {
    throw new Error(`找不到 CSS 块：${needle}`);
  }
  const open = css.indexOf("{", at + needle.length);
  if (open < 0) {
    throw new Error(`CSS 块缺少左花括号：${needle}`);
  }
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") {
      depth += 1;
    } else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return css.slice(open + 1, index);
      }
    }
  }
  throw new Error(`CSS 块未闭合：${needle}`);
}

/** 解析 `--name: value;` 声明。 */
function parseVars(block) {
  const result = {};
  for (const match of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    const name = match[1];
    const value = match[2]?.replace(/\s+/g, " ").trim();
    if (name && value) {
      result[name] = value;
    }
  }
  return result;
}

const labCss = readFileSync(LAB_CSS_PATH, "utf8");
const appCss = readFileSync(APP_CSS_PATH, "utf8");
const labPaper = parseVars(extractBlock(labCss, '[data-theme="paper"]'));
const appTheme = parseVars(extractBlock(appCss, "@theme"));
const darkMedia = extractBlock(appCss, "@media (prefers-color-scheme: dark)");
const appDark = parseVars(extractBlock(darkMedia, ":root"));
const appLight = { ...appTheme, ...appDark /* 先用 dark 键集合占位，下面覆盖 */ };
for (const key of Object.keys(appDark)) {
  const lightMatch = appCss.match(new RegExp(`${key}\\s*:\\s*([^;]+);`));
  if (lightMatch?.[1]) {
    appLight[key] = lightMatch[1].trim();
  }
}

/** design-lab 暖纸令牌 → 应用 Tailwind @theme 令牌；null 表示刻意不采纳。 */
const MAPPING = [
  ["--bg", "--color-bg", "页面底层底色"],
  ["--surface", "--color-surface", "主内容表面"],
  ["--surface-solid", "--color-surface", "不透明表面（应用统一用实色）"],
  ["--surface-2", "--color-surface-2", "次级表面 / 标题栏"],
  ["--surface-3", "--color-surface-3", "悬浮态表面"],
  ["--sidebar", "--color-sidebar", "侧栏底"],
  ["--text", "--color-text", "正文"],
  ["--muted", "--color-text-muted", "元数据与次要文字"],
  ["--muted-2", "--color-text-meta", "元信息文字"],
  ["--border", "--color-border", "分隔线"],
  ["--border-strong", "--color-border-strong", "强调分隔线"],
  ["--accent", "--color-accent", "主动作 / 图标强调"],
  ["--accent-strong", "--color-accent-strong", "选中态文字"],
  ["--accent-soft", "--color-accent-soft", "选中 / 提示底"],
  ["--on-accent", "--color-on-accent", "强调底上的文字"],
  ["--danger", "--color-danger", "危险操作"],
  ["--danger-soft", "--color-danger-soft", "危险提示底"],
  ["--success", "--color-success", "成功状态"],
  ["--success-soft", "--color-success-soft", "成功状态底"],
  ["--warning", "--color-warning", "警告状态"],
  ["--warning-soft", "--color-warning-soft", "警告状态底"],
  ["--selection", "--color-selection", "列表选中底"],
  ["--shadow-sm", "--shadow-sm", "轻阴影"],
  ["--shadow-md", "--shadow-md", "浮层阴影"],
  ["--shadow-lg", "--shadow-lg", "对话框阴影"],
  ["--radius-sm", "--radius-sm", "控件圆角"],
  ["--radius-md", "--radius-md", "卡片圆角"],
  ["--radius-lg", "--radius-lg", "面板圆角"],
  ["--radius-xl", "--radius-xl", "大圆角"],
  ["--font-ui", "--font-sans", "界面字体"],
  ["--font-display", "--font-display", "标题字体"],
  ["--font-mono", "--font-mono", "路径 / 数字等宽字体"],
  ["--row-height", "--row-height", "列表行高（占用偏离值，见 deviations.md）"],
  ["--motion-fast", "--motion-fast", "快动效 160ms"],
  ["--motion-base", "--motion-base", "主动效 260ms"],
  ["--motion-slow", "--motion-slow", "慢动效 420ms"],
  ["--ease", "--ease", "缓动曲线"],
  ["--blur", null, "不采纳：仅侧栏/浮层按需，滚动容器禁用"],
  ["--app-bg-image", null, "不采纳：应用视口不需要径向渐变底纹"],
];

function table(rows) {
  const head = rows[0];
  const divider = head.map(() => "---");
  return [head, divider, ...rows.slice(1)].map((row) => `| ${row.join(" | ")} |`).join("\n");
}

const mappingRows = [
  ["design-lab 令牌", "设计稿值", "应用 Tailwind 令牌", "应用值", "用途 / 采纳说明"],
  ...MAPPING.map(([labKey, appKey, purpose]) => [
    `\`${labKey}\``,
    labPaper[labKey] ?? "—",
    appKey ? `\`${appKey}\`` : "—",
    appKey ? (appTheme[appKey] ?? "—") : "—",
    purpose,
  ]),
];

const appOnlyRows = [
  ["应用专有令牌", "浅色", "深色", "用途"],
  ...[
    ["--color-surface-raised", "surface-2 别名", "surface-2 别名", "抬起表面"],
    ["--color-surface-hover", "surface-3 别名", "surface-3 别名", "悬浮表面"],
    [
      "--color-text-meta",
      appLight["--color-text-meta"],
      appDark["--color-text-meta"],
      "12px 元信息色",
    ],
    ["--color-overlay", appLight["--color-overlay"], appDark["--color-overlay"], "模态遮罩"],
    ["--text-body", appTheme["--text-body"], "同浅色", "正文 14px"],
    ["--text-meta", appTheme["--text-meta"], "同浅色", "元数据 12px（可读性下限）"],
    ["--spacing / --space-1..8", appTheme["--spacing"], "同浅色", "4px 基础节奏"],
    [
      "--grid-row-height",
      appTheme["--grid-row-height"],
      "同浅色",
      "网格行高（票 #128：大图区 + 名称行 + 徽标）",
    ],
  ].map(([key, light, dark, purpose]) => [`\`${key}\``, light, dark, purpose]),
];

const densityRows = [
  ["档位", "行高令牌值", "说明"],
  ["紧凑 `.density-compact`", "36px", "10 万项目录的高密度浏览"],
  ["舒适 `.density-comfortable`（默认）", "38px", "正文 14px，元数据 12px"],
  ["宽松 `.density-spacious`", "40px", "长时间阅读更松的节奏"],
];

const tokensDoc = `# 暖纸主题令牌（入库摘录）

> 本文件由 \`node tools/design/ingest.mjs\` 从 \`design-lab/src/styles.css\` 的 \`[data-theme="paper"]\` 块
> 与 \`src/App.css\` 的 \`@theme\` / \`@media (prefers-color-scheme: dark)\` 块生成。
> **不要手改本文件**；design-lab 源码不入库，改稿后重跑脚本。

应用只取暖纸一套；深色按暖纸色相自建、跟随系统（\`prefers-color-scheme\`），不套用午夜主题的绿色强调。
样式只引用令牌，不写死颜色/字号/间距；行高由 CSS 令牌经 \`getComputedStyle\` 喂给 TanStack Virtual。

## 设计稿 → 应用令牌映射

${table(mappingRows)}

## 应用专有令牌（深色由系统驱动）

${table(appOnlyRows)}

## 行高三档密度

${table(densityRows)}

行高唯一真相源是 \`--row-height\`；应用侧 \`src/lib/rowHeight.ts\` 只读不算，
\`src/lib/useRowHeight.ts\` 观测密度 class 变化后重新读取。
\`src/\` 不得出现第二份行高像素；虚拟化替身也复用同一份解析值。

## Tailwind v4 使用示例

\`\`\`css
/* @theme 里定义后即可直接生成工具类 */
.badge { @apply rounded-md border-border bg-accent-soft text-accent-strong text-meta; }
\`\`\`

- 颜色：\`bg-surface\` / \`bg-surface-2\` / \`bg-sidebar\` / \`text-text-muted\` / \`border-border-strong\`
- 状态：\`bg-danger-soft text-danger\`、\`bg-success-soft text-success\`、\`bg-accent-soft text-accent-strong\`
- 字号：\`text-body\`（14px）/ \`text-meta\`（12px）
- 圆角与阴影：\`rounded-md\` / \`shadow-md\`（映射到 \`--radius-*\` / \`--shadow-*\`）
- 动效：\`duration-[var(--motion-fast)]\`，缓动 \`var(--ease)\`
- 行高：容器加 \`.density-*\`；行盒加 \`.row-height-token\`，虚拟器读 \`--row-height\`

## 重新生成

\`\`\`bash
node tools/design/ingest.mjs
\`\`\`

生成物：本文件、\`tools/design/tokens.generated.json\`、\`docs/reports/对比度实测-票12.md\`。
`;

mkdirSync(new URL("../../docs/design/", import.meta.url), { recursive: true });
mkdirSync(new URL("../../src/styles/", import.meta.url), { recursive: true });
await writeFormatted(TOKENS_DOC_PATH, tokensDoc);

/** 应用令牌快照：给 jsdom 首帧与对比度脚本用，仍由 App.css 生成，不是第二份手抄真值。 */
const rowHeightMatch = appCss.match(/--row-height:\s*(\d+(?:\.\d+)?)px/);
if (!rowHeightMatch?.[1]) {
  throw new Error("App.css 缺少 --row-height 令牌");
}
const gridRowHeightMatch = appCss.match(/--grid-row-height:\s*(\d+(?:\.\d+)?)px/);
if (!gridRowHeightMatch?.[1]) {
  throw new Error("App.css 缺少 --grid-row-height 令牌");
}
const densityValue = (name) => {
  const match = extractBlock(appCss, `.density-${name}`).match(/--row-height:\s*(\d+(?:\.\d+)?)px/);
  if (!match?.[1]) {
    throw new Error(`.density-${name} 缺少 --row-height`);
  }
  return Number(match[1]);
};
const generatedJson = JSON.stringify(
  {
    rowHeight: Number(rowHeightMatch[1]),
    gridRowHeight: Number(gridRowHeightMatch[1]),
    densities: {
      compact: densityValue("compact"),
      comfortable: densityValue("comfortable"),
      spacious: densityValue("spacious"),
    },
    light: appLight,
    dark: appDark,
  },
  null,
  2,
);
await writeFormatted(GENERATED_JSON_PATH, `${generatedJson}\n`);

/** WCAG 2.1 相对亮度与对比度（令牌均为 6 位十六进制实色）。 */
function luminance(hex) {
  const channels = hex
    .replace("#", "")
    .match(/../g)
    ?.map((part) => parseInt(part, 16) / 255);
  if (!channels || channels.length !== 3) {
    throw new Error(`无法解析颜色：${hex}`);
  }
  const linear = channels.map((value) =>
    value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(foreground, background) {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const PAIRS = [
  ["正文 / 主表面（默认）", "--color-text", "--color-surface"],
  ["正文 / 次级表面", "--color-text", "--color-surface-2"],
  ["正文 / 悬浮表面（hover）", "--color-text", "--color-surface-3"],
  ["正文 / 侧栏", "--color-text", "--color-sidebar"],
  ["正文 / 选中行（selected）", "--color-text", "--color-selection"],
  ["元数据 / 主表面", "--color-text-muted", "--color-surface"],
  ["元数据 / 次级表面", "--color-text-muted", "--color-surface-2"],
  ["元数据 / 悬浮表面（hover）", "--color-text-muted", "--color-surface-3"],
  ["元数据 / 侧栏", "--color-text-muted", "--color-sidebar"],
  ["元数据 / 选中行（selected）", "--color-text-muted", "--color-selection"],
  ["元数据 / 强调软底", "--color-text-muted", "--color-accent-soft"],
  ["选中态文字 / 选中底", "--color-accent-strong", "--color-selection"],
  ["徽标文字 / 强调软底", "--color-accent-strong", "--color-accent-soft"],
  ["主动作文字 / 强调底", "--color-on-accent", "--color-accent"],
  ["主动作 hover 文字 / 强调深底", "--color-on-accent", "--color-accent-strong"],
  ["危险文字 / 危险软底", "--color-danger", "--color-danger-soft"],
  ["成功文字 / 成功软底", "--color-success", "--color-success-soft"],
  ["警告文字 / 警告软底", "--color-warning", "--color-warning-soft"],
];

const results = [];
for (const [mode, tokens] of [
  ["浅色", appLight],
  ["深色（跟随系统）", appDark],
]) {
  for (const [scene, fgKey, bgKey] of PAIRS) {
    const fg = tokens[fgKey];
    const bg = tokens[bgKey];
    if (!fg || !bg) {
      throw new Error(`${mode}缺少令牌 ${fgKey} / ${bgKey}`);
    }
    const ratio = contrast(fg, bg);
    results.push({ mode, scene, fgKey, fg, bgKey, bg, ratio });
  }
}

const failures = results.filter((row) => row.ratio < 4.5);
const contrastDoc = `# 对比度实测（票 #56）

> 由 \`node tools/design/ingest.mjs\` 从 \`src/App.css\` 令牌实色计算 WCAG 2.1 对比度。
> 前台 / 背景成对列出，包含 hover 与 selected 态，不只测 muted。
> 判定线：正文与元数据均 ≥4.5:1；共 ${results.length} 对，未达标 ${failures.length} 对。

| 模式 | 场景 | 前景令牌 | 前景色 | 背景令牌 | 背景色 | 对比度 | 判定 |
| --- | --- | --- | --- | --- | --- | --- | --- |
${results
  .map(
    (row) =>
      `| ${row.mode} | ${row.scene} | \`${row.fgKey}\` | ${row.fg} | \`${row.bgKey}\` | ${row.bg} | ${row.ratio.toFixed(2)}:1 | ${row.ratio >= 4.5 ? "通过" : "未达标"} |`,
  )
  .join("\n")}

${failures.length === 0 ? "全部成对实测通过 AA 正文线。" : "存在未达标对，需调整令牌后重跑脚本。"}
`;
await writeFormatted(CONTRAST_DOC_PATH, contrastDoc);

console.log(
  `已生成 docs/design/tokens.md、tools/design/tokens.generated.json、docs/reports/对比度实测-票12.md（${results.length} 对，未达标 ${failures.length} 对）`,
);
if (failures.length > 0) {
  process.exitCode = 1;
}
