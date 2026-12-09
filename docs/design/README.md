# BuddyX 设计规格摘录（票 #56）

> **⚠️ 已废弃（2026-12-09）**：本文件是票 #56「暖纸工作室」时代的历史归档，**不再是现行设计基准**。
> 现行基准见 [规格 0003](../specs/0003-Linear视觉基准与shadcn迁移.md) 与 [ADR-0009](../adr/0009-视觉基准与交互技术栈.md)（Linear 暗色单一主题 + shadcn/ui + Animate UI）。
> 下方「四件套」表、令牌用途与实现入口仅作历史追溯，**不要按本文件实现**。
> 尤其是 `tokens.md` 与 `shots/` 中的暖纸排版（含 50px 行高）已被 36/38/40px 三档取代。

D1 已拍板（#56 评论）：**只取 design-lab 的「暖纸工作室」**，深色按暖纸色相自建并跟随系统
（`prefers-color-scheme`），云母 / 瑞士网格 / 午夜指挥不进 M2。

这里只入库规格摘录，**design-lab 源码继续不入库**（`.gitignore`）。四件套：

| 文件            | 内容                                                      | 维护方式                                |
| --------------- | --------------------------------------------------------- | --------------------------------------- |
| `README.md`     | 本文件：规格来源、重新生成命令、实现入口                  | 手写                                    |
| `tokens.md`     | 令牌用途表、design-lab → Tailwind `@theme` 映射、三档行高 | **脚本生成**，不手抄                    |
| `deviations.md` | 对 design-lab 的采纳 / 偏离清单与理由                     | 手写                                    |
| `shots/`        | 暖纸稿的应用界面与设计系统截图                            | CDP 截图，脚本在 `.scratch/` 一次性使用 |

配套产出（不在 `docs/design/` 内）：`tools/design/tokens.generated.json`（行高 / 令牌快照，
脚本生成、**放在 `src/` 外**，避免源码里出现第二份行高像素）、
`docs/reports/对比度实测-票12.md`（36 对前景 / 背景实测，脚本生成）。

## 规格来源与重新生成

> **⚠️ 生成链已断，勿执行**：`tools/design/ingest.mjs` 依赖不入库的 `design-lab/src/styles.css`
> 的 `[data-theme="paper"]` 块，且 `src/App.css` 已切换到 Linear 暗色单一主题（无 `light-dark()` /
> `data-theme` 三态）。当前工作区虽仍有本机 design-lab 源码，但生成物的口径与现行基准冲突——
> 除非专门维护旧稿，否则不要重跑。现行令牌真相源是 `src/App.css` 与规格 0003 §2。

```bash
# 历史命令（票 #56 时代，现已不适用）
# node tools/design/ingest.mjs
```

脚本读取 `design-lab/src/styles.css` 的 `[data-theme="paper"]` 块与 `src/App.css` 的
`@theme` / 深色媒体查询块，生成 `tokens.md`、令牌快照与对比度报告；生成物统一过 Prettier，
重跑后 `pnpm format:check` 仍绿。**令牌只改 CSS，再跑脚本**，不要直接改生成物。

设计稿本体在本机 `design-lab/` 预览：

```bash
./node_modules/.bin/vite --config design-lab/vite.config.ts   # http://127.0.0.1:4321
# 或直接打开 design-lab/buddyx-design-lab.html（构建产物，不手改）
```

`shots/` 的截图取自该单文件的「暖纸工作室」主题（应用界面 + 设计系统两页），
用 Edge headless + CDP 点击主题按钮后捕获；截的是设计稿，不是正式应用。

## 只看本目录如何实现一屏

1. 颜色 / 字号 / 间距 / 圆角 / 阴影 / 动效一律用 `tokens.md` 的 Tailwind 令牌，
   例如 `bg-surface-2`、`text-text-muted`、`text-meta`、`rounded-md`、`shadow-md`；
   深色不需要分支判断，媒体查询在 `src/App.css` 中统一覆盖。
2. 正文 14px、元数据 12px；任何文字对背景的实测见对比度报告（AA ≥4.5:1），
   前景 / 背景成对使用，不用 alpha 叠加去「凑」对比度。
3. 列表行高只认 `--row-height`：容器挂 `.density-*`，行盒挂 `.row-height-token`，
   虚拟器经 `src/lib/useRowHeight.ts` 读取；`src/` 不得出现第二份行高像素。
4. 基元在 `src/components/primitives/`：Button / Input / Dialog / Toolbar / Menu /
   Badge（另有 IconButton / Kbd / Progress）。Dialog 与 Menu 自带键盘闭环。
5. 路径只在 Rust 端拼；`Ctrl+C/X/V` 保持「复制→粘贴」语义（#10），换肤不改交互。

## 未在本票决定的事项

- 「主题是否允许手动覆盖浅 / 深色」留给票16 #60 拍板；本票只做跟随系统。
- 浮动选择操作栏（原型 C `.selection-bar`）经票13c #67 拍板留作 M2+ 候选，不在 M2 实现；网格视图与命令面板移出 M2（#54 Out of Scope）。
- 10 万项滚动 60fps 的 WPA/ETW 人工跟踪与解锁前台会话下的 `pnpm perf:check`
  属于人工项，结论留痕 `docs/reports/`，本目录不代填。
