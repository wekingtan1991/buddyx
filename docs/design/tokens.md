# 暖纸主题令牌（入库摘录）

> **⚠️ 已废弃（2026-12-09）**：暖纸基准已被 [规格 0003](../specs/0003-Linear视觉基准与shadcn迁移.md) 与
> [ADR-0009](../adr/0009-视觉基准与交互技术栈.md)（Linear 暗色单一主题）取代，本文件仅作历史追溯，
> **不要按本文件实现**；现行令牌见 `src/App.css` 的 `@theme` 块（Linear 基准，票 #241）。
> 本文件由 `node tools/design/ingest.mjs` 从 `design-lab/src/styles.css` 的 `[data-theme="paper"]` 块
> 与 `src/App.css` 的 `@theme` / `@media (prefers-color-scheme: dark)` 块生成。
> **不要手改本文件**；design-lab 源码不入库，改稿后重跑脚本。

应用只取暖纸一套；深色按暖纸色相自建、跟随系统（`prefers-color-scheme`），不套用午夜主题的绿色强调。
样式只引用令牌，不写死颜色/字号/间距；行高由 CSS 令牌经 `getComputedStyle` 喂给 TanStack Virtual。

## 设计稿 → 应用令牌映射

| design-lab 令牌   | 设计稿值                                                                                                                                                   | 应用 Tailwind 令牌      | 应用值                                                                                                           | 用途 / 采纳说明                          |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `--bg`            | #f3ede3                                                                                                                                                    | `--color-bg`            | #f3ede3                                                                                                          | 页面底层底色                             |
| `--surface`       | #fffaf2                                                                                                                                                    | `--color-surface`       | #fffaf2                                                                                                          | 主内容表面                               |
| `--surface-solid` | #fffaf2                                                                                                                                                    | `--color-surface`       | #fffaf2                                                                                                          | 不透明表面（应用统一用实色）             |
| `--surface-2`     | #f8f1e7                                                                                                                                                    | `--color-surface-2`     | #f8f1e7                                                                                                          | 次级表面 / 标题栏                        |
| `--surface-3`     | #eee4d6                                                                                                                                                    | `--color-surface-3`     | #f2ebe0                                                                                                          | 悬浮态表面                               |
| `--sidebar`       | #eee5d8                                                                                                                                                    | `--color-sidebar`       | #f2e9dc                                                                                                          | 侧栏底                                   |
| `--text`          | #2d2a26                                                                                                                                                    | `--color-text`          | #2d2a26                                                                                                          | 正文                                     |
| `--muted`         | #746c62                                                                                                                                                    | `--color-text-muted`    | #6a6862                                                                                                          | 元数据与次要文字                         |
| `--muted-2`       | #6a6357                                                                                                                                                    | `--color-text-meta`     | #6a6862                                                                                                          | 元信息文字                               |
| `--border`        | #ddd2c2                                                                                                                                                    | `--color-border`        | #ddd2c2                                                                                                          | 分隔线                                   |
| `--border-strong` | #c8b9a5                                                                                                                                                    | `--color-border-strong` | #c8b9a5                                                                                                          | 强调分隔线                               |
| `--accent`        | #b4532a                                                                                                                                                    | `--color-accent`        | #b4532a                                                                                                          | 主动作 / 图标强调                        |
| `--accent-strong` | #8f3f1f                                                                                                                                                    | `--color-accent-strong` | #8f3f1f                                                                                                          | 选中态文字                               |
| `--accent-soft`   | rgba(180, 83, 42, 0.12)                                                                                                                                    | `--color-accent-soft`   | #f8e9e0                                                                                                          | 选中 / 提示底                            |
| `--on-accent`     | #ffffff                                                                                                                                                    | `--color-on-accent`     | #ffffff                                                                                                          | 强调底上的文字                           |
| `--danger`        | #a63d32                                                                                                                                                    | `--color-danger`        | #a63d32                                                                                                          | 危险操作                                 |
| `--danger-soft`   | #fbe9e4                                                                                                                                                    | `--color-danger-soft`   | #fbe9e4                                                                                                          | 危险提示底                               |
| `--success`       | #2f6f62                                                                                                                                                    | `--color-success`       | #2f6f62                                                                                                          | 成功状态                                 |
| `--success-soft`  | #e5f1ec                                                                                                                                                    | `--color-success-soft`  | #e5f1ec                                                                                                          | 成功状态底                               |
| `--warning`       | #9a6200                                                                                                                                                    | `--color-warning`       | #9a6200                                                                                                          | 警告状态                                 |
| `--warning-soft`  | #fbefd5                                                                                                                                                    | `--color-warning-soft`  | #fdf3e2                                                                                                          | 警告状态底                               |
| `--selection`     | rgba(180, 83, 42, 0.14)                                                                                                                                    | `--color-selection`     | #f4e7dd                                                                                                          | 列表选中底                               |
| `--shadow-sm`     | 0 2px 6px rgba(78, 58, 36, 0.06), 0 10px 28px rgba(78, 58, 36, 0.05)                                                                                       | `--shadow-sm`           | 0 2px 6px rgba(78, 58, 36, 0.06), 0 10px 28px rgba(78, 58, 36, 0.05)                                             | 轻阴影                                   |
| `--shadow-md`     | 0 18px 46px rgba(78, 58, 36, 0.12)                                                                                                                         | `--shadow-md`           | 0 18px 46px rgba(78, 58, 36, 0.12)                                                                               | 浮层阴影                                 |
| `--shadow-lg`     | 0 32px 80px rgba(78, 58, 36, 0.18)                                                                                                                         | `--shadow-lg`           | 0 32px 80px rgba(78, 58, 36, 0.18)                                                                               | 对话框阴影                               |
| `--radius-sm`     | 8px                                                                                                                                                        | `--radius-sm`           | 8px                                                                                                              | 控件圆角                                 |
| `--radius-md`     | 12px                                                                                                                                                       | `--radius-md`           | 12px                                                                                                             | 卡片圆角                                 |
| `--radius-lg`     | 18px                                                                                                                                                       | `--radius-lg`           | 18px                                                                                                             | 面板圆角                                 |
| `--radius-xl`     | 26px                                                                                                                                                       | `--radius-xl`           | 26px                                                                                                             | 大圆角                                   |
| `--font-ui`       | "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", sans-serif                                                                                     | `--font-sans`           | "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, "Noto Sans SC", "Microsoft YaHei UI", sans-serif | 界面字体                                 |
| `--font-display`  | "Georgia", "Noto Serif SC", "Songti SC", "SimSun", serif                                                                                                   | `--font-display`        | "Georgia", "Noto Serif SC", "Songti SC", serif                                                                   | 标题字体                                 |
| `--font-mono`     | "Cascadia Code", "Consolas", monospace                                                                                                                     | `--font-mono`           | "Cascadia Code", "Consolas", "SFMono-Regular", monospace                                                         | 路径 / 数字等宽字体                      |
| `--row-height`    | 50px                                                                                                                                                       | `--row-height`          | 38px                                                                                                             | 列表行高（占用偏离值，见 deviations.md） |
| `--motion-fast`   | 160ms                                                                                                                                                      | `--motion-fast`         | 160ms                                                                                                            | 快动效 160ms                             |
| `--motion-base`   | 260ms                                                                                                                                                      | `--motion-base`         | 260ms                                                                                                            | 主动效 260ms                             |
| `--motion-slow`   | 420ms                                                                                                                                                      | `--motion-slow`         | 420ms                                                                                                            | 慢动效 420ms                             |
| `--ease`          | cubic-bezier(0.16, 1, 0.3, 1)                                                                                                                              | `--ease`                | cubic-bezier(0.16, 1, 0.3, 1)                                                                                    | 缓动曲线                                 |
| `--blur`          | 16px                                                                                                                                                       | —                       | —                                                                                                                | 不采纳：仅侧栏/浮层按需，滚动容器禁用    |
| `--app-bg-image`  | radial-gradient(circle at 10% 10%, rgba(180, 83, 42, 0.08), transparent 30%), radial-gradient(circle at 90% 90%, rgba(47, 111, 98, 0.07), transparent 32%) | —                       | —                                                                                                                | 不采纳：应用视口不需要径向渐变底纹       |

## 应用专有令牌（深色由系统驱动）

| 应用专有令牌               | 浅色           | 深色           | 用途                                        |
| -------------------------- | -------------- | -------------- | ------------------------------------------- |
| `--color-surface-raised`   | surface-2 别名 | surface-2 别名 | 抬起表面                                    |
| `--color-surface-hover`    | surface-3 别名 | surface-3 别名 | 悬浮表面                                    |
| `--color-text-meta`        | #6a6862        | #a3a098        | 12px 元信息色                               |
| `--color-overlay`          | #5a5148        | #080807        | 模态遮罩                                    |
| `--text-body`              | 14px           | 同浅色         | 正文 14px                                   |
| `--text-meta`              | 12px           | 同浅色         | 元数据 12px（可读性下限）                   |
| `--spacing / --space-1..8` | 4px            | 同浅色         | 4px 基础节奏                                |
| `--grid-row-height`        | 112px          | 同浅色         | 网格行高（票 #128：大图区 + 名称行 + 徽标） |

## 行高三档密度

| 档位                                | 行高令牌值 | 说明                    |
| ----------------------------------- | ---------- | ----------------------- |
| 紧凑 `.density-compact`             | 36px       | 10 万项目录的高密度浏览 |
| 舒适 `.density-comfortable`（默认） | 38px       | 正文 14px，元数据 12px  |
| 宽松 `.density-spacious`            | 40px       | 长时间阅读更松的节奏    |

行高唯一真相源是 `--row-height`；应用侧 `src/lib/rowHeight.ts` 只读不算，
`src/lib/useRowHeight.ts` 观测密度 class 变化后重新读取。
`src/` 不得出现第二份行高像素；虚拟化替身也复用同一份解析值。

## Tailwind v4 使用示例

```css
/* @theme 里定义后即可直接生成工具类 */
.badge {
  @apply rounded-md border-border bg-accent-soft text-accent-strong text-meta;
}
```

- 颜色：`bg-surface` / `bg-surface-2` / `bg-sidebar` / `text-text-muted` / `border-border-strong`
- 状态：`bg-danger-soft text-danger`、`bg-success-soft text-success`、`bg-accent-soft text-accent-strong`
- 字号：`text-body`（14px）/ `text-meta`（12px）
- 圆角与阴影：`rounded-md` / `shadow-md`（映射到 `--radius-*` / `--shadow-*`）
- 动效：`duration-[var(--motion-fast)]`，缓动 `var(--ease)`
- 行高：容器加 `.density-*`；行盒加 `.row-height-token`，虚拟器读 `--row-height`

## 重新生成

```bash
node tools/design/ingest.mjs
```

生成物：本文件、`tools/design/tokens.generated.json`、`docs/reports/对比度实测-票12.md`。
