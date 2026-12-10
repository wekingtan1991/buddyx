# 规格 0003 — Linear 视觉基准与 shadcn/ui 迁移

- **状态**：已拍板（2026-12-09），待按执行序开票实施。
- **Parent**：M2 规格母票 #54。
- **关联**：ADR-0001（技术栈/禁 alpha）、ADR-0005/0008（性能口径）、ADR-0009（视觉基准与交互技术栈）、`docs/ci-gates.md`、`GLOSSARY.md`。
- **规格来源**：`design-md/linear.app/DESIGN.md`（第三方分析，非 Linear 官方）、`animate-ui.com`、`lucide.dev`、shadcn/ui 官方文档。

> 本文件是执行规格，不是产品方向讨论。产品优先级由用户 2026-12-09 拍板：**美观 + 流畅优先，10 万项极限规模不再作为验收线**。

## 1. 已锁定口径

| 维度     | 决定                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------ |
| 视觉基准 | Linear 设计语言：近黑画布 `#010102`、四级 surface 阶梯、发丝边框、无阴影堆层级                   |
| 主题     | **单一暗色**，暖纸主题与 `data-theme` 三态彻底删除                                               |
| 组件库   | shadcn/ui（Radix 变体）**全量替换** `src/components/primitives/`                                 |
| 动画     | 所有可交互元素都有动画；Button 用 Animate UI 库版，Input/Badge/Toolbar 手写 Motion 模仿库 spring |
| 图标     | lucide-react 全量替换文本符号图标                                                                |
| 字体     | Inter + JetBrains Mono 本地打包（`@fontsource-variable/*`）                                      |
| 性能     | **只守 ≤1000 项 + 动画全开 + 60fps**；10 万项门禁与大批量增删压测从验收线摘除                    |
| 依赖版本 | `@animate-ui/react@2.4.6`、`motion@14.x`（peer `^14`）、`lucide-react@1.89.0`，精确锁版本        |

## 2. 设计令牌（重写 `src/App.css`）

| 旧令牌                  | 新值                     | 旧令牌                     | 新值                  |
| ----------------------- | ------------------------ | -------------------------- | --------------------- |
| `--color-bg`            | `#010102`                | `--color-text`             | `#f7f8f8`             |
| `--color-surface`       | `#0f1011`                | `--color-text-muted/meta`  | `#8a8f98`             |
| `--color-surface-2`     | `#141516`                | `--color-border / strong`  | `#23252a` / `#34343a` |
| `--color-surface-3`     | `#18191a`                | `--color-accent`           | `#5e6ad2`（仅填充）   |
| `--color-accent-strong` | `#828fff`（链接/焦点环） | `--color-danger / success` | `#ff6b6b` / `#27a644` |

- **对比度实算**（四级暗底 1k/2k/3k/4k）：`#f7f8f8` 16.5–19.6、`#8a8f98` 5.4–6.4、`#828fff` 6.1–7.3；`#5e6ad2` 作暗底文字仅 3.75–4.44，**禁作正文/链接**；Linear 原生 `#62666d` 3.0–3.6 直接禁用。
- **保留 JS 读取的令牌名**：`--row-height`、`--grid-row-height`、`--list-gutter`、`--spacing`、`--motion-*` 只换值不换名；`tools/design/tokens.generated.json` 的 `densities` 必须保持 36/38/40（否则 `rowHeight.test.tsx` 红）。
- `<html class="dark">` 固定暗色，删 `light-dark()` 与 `data-theme` 三态。
- `--font-display` 从 Georgia 改 Inter。字体本地打包，不依赖 Google Fonts 在线加载。

## 3. 组件与动画映射

| 旧                      | 新                                                               | 动画落点                                       |
| ----------------------- | ---------------------------------------------------------------- | ---------------------------------------------- |
| Button / IconButton     | shadcn `Button` → Animate UI 库版 Button + lucide 图标           | 库版 `hoverScale/tapScale` spring              |
| Input / Badge / Toolbar | shadcn 原版 + `motion.input` / `motion.span` / `motion.div` 包裹 | **手写 Motion**，模仿库 spring 参数            |
| Dialog                  | `Dialog` + `DialogContent`（Radix）                              | 进出场 spring                                  |
| Menu / ContextMenu      | `DropdownMenu` + `ContextMenu`                                   | 展开/收起 + portal                             |
| Toolbar / TabStrip      | `Toolbar` / `Tabs`                                               | 切换过渡                                       |
| Kbd                     | 自绘 span                                                        | 无等价                                         |
| **列表行 / 网格卡片**   | 保留自绘                                                         | hover/tap/focus 微交互 + 首次挂载/新增进入动画 |

**图标迁移**：`aria-label` 留在按钮上，SVG 自身 `aria-hidden`；`size={14|16}`、`strokeWidth={1.5–2}`。

## 4. 动画规范（全覆盖但不卡）

| 层  | 对象                                                | 做法                                                                             | 时长      |
| --- | --------------------------------------------------- | -------------------------------------------------------------------------------- | --------- |
| L1  | 每行/卡片、按钮、图标、输入框、菜单项、选中态       | CSS `transition`：`transform`/`opacity`/`background-color`，hover 缩放 1.01–1.02 | 120–180ms |
| L2  | Dialog、Menu、Toast、Tabs 内容                      | Animate UI spring，只动透明度/位移                                               | 200–300ms |
| L3  | Progress、Checkbox、SlidingNumber、计数、重命名反馈 | Animate UI 组件                                                                  | 150–250ms |

- `AnimatePresence initial={false}` + 稳定 `key`：**滚动复用行不重播进入动画**，仅首次挂载/新增才播。
- **禁**：`layoutId`/`layout` 动画、`backdrop-filter`/`filter`/`box-shadow` 动画、无限循环动画（等待态除外）、滚动监听驱动的动画。
- `AnimateUIProvider tempo={0.8}`；`prefers-reduced-motion` 下 Motion 用 `useReducedMotion()` 关闭动画。
- **`animate all` 覆盖范围**：dialog / dropdown-menu / context-menu / tabs / progress / checkbox / select；**不支持** button / input / badge / toolbar（CLI `NOT_ANIMATED` 清单）。Button 改直接 import 库版，其余三者手写 Motion。
- CLI 先 `pnpm dlx @animate-ui/cli@latest animate all --dry-run`，审 diff 后执行；`animate` 无备份/回滚，靠 git 兜底。

## 5. 主题契约删除与迁移

- 删 `AppPreferences.theme` / `ThemePreference`：Rust `src-tauri/src/contract/mod.rs`、TS 镜像 `src/ipc/contract.ts`、`src-tauri/tests/fixtures/app_preferences.json` + `enum_tags.json`、`src-tauri/src/settings.rs` 单测、`src/features/settings/preferences.ts`、`SettingsDialog` 主题 select、双语 i18n `settings.theme.*`、`src/App.tsx` 的 `data-theme` effect。
- **迁移必做**：`AppPreferences::from_store_value` 反序列化前剔除旧 JSON 的 `theme` 键；否则 `deny_unknown_fields` 会让老用户整份偏好回默认值（密度/语言/侧栏全丢）。加测试：旧 JSON 带 `theme` 时其余字段仍保留。
- `GLOSSARY.md` 全文 25 行无「主题/暖纸/data-theme」条目，**不动术语表**。

## 6. 工程配置

```bash
pnpm add @animate-ui/react@2.4.6 motion@14.x lucide-react@1.89.0
pnpm dlx shadcn@latest init
```

- `components.json` 的 `tailwind.css` 写 **`src/App.css`**（官方允许任意路径）；`init` 会追加 `@import "shadcn/tailwind.css"`，生成后 diff 一遍，不会整份覆盖。
- `tsconfig.json` / `vite.config.ts` 补 `@/*` 别名。
- `src/test/setup.ts` 补 polyfill：`ResizeObserver`、`hasPointerCapture`、`scrollIntoView`、`PointerEvent`。
- shadcn 生成后立刻 `pnpm format`。

## 7. 测试清单

**必改 12 个**：`primitives.test.tsx`（删，用例迁走）、`theme.test.ts`、`listTheme.test.ts`、`shellTheme.test.ts`、`tokens.test.ts`、`contract.test.ts`、`App.settings.test.tsx`、`App.update.test.tsx`、`App.overlayA11y.test.tsx`、`ConflictDialog.test.tsx`、`preferences.test.ts`、`i18n/completeness.test.tsx`（回归确认）。
**快照同步**：`rowHeight.test.tsx` 断言不动，`tokens.generated.json` 保留 `densities: 36/38/40`。
**Rust 3 处**：`settings.rs` 4 个用例改 + 新增迁移用例；2 个 fixture；`contract_snapshot.rs` 回归。
**新增 2 组真测试**：reduced-motion 行为断言；行级动画不重播（用 `tools/ui-e2e/harness.mjs` 的 CDP 探针，jsdom 测不了真滚动）。
**新增 1 条机器断言**：源码扫描禁 `layoutId`/`layout`/`backdrop-filter` 动画（照 `listTheme.test.ts` 写法）。
**移除**：`perf:check:large`、10 万项夹具、`listing_perf.rs`/`undo_perf.rs` 大批量基准、规模无关性判定——**从验收线摘除，脚本与历史报告不删**。
**其余 40+ 文件原样绿**，不许借迁移改断言放水。

## 8. 验收口径

**≤1000 项 + 动画全开**：滚动帧率 p95 帧间隔 ≤ 刷新周期+1ms（刷新率自适应预算，本地 rAF 采样，ADR-0008 §9.4）、交互跟手；冷启动与内存 MB 仅观测不判门禁。CI 帧率先非阻塞观测，稳定后再升 required。

## 9. 执行序（1 母 7 子 + 1 前置阻塞票）

> **2026-12-09 修订**：设计稿升级为验收基准，重截稿 #247 从「并行支线」改为**前置阻塞票**，必须先于 Stage 2–6 完成。原「1 母 7 子严格串行」已废弃，以本版为准。

| Stage | 票   | 内容                                                            | 依赖                      |
| ----- | ---- | --------------------------------------------------------------- | ------------------------- |
| 前置  | #247 | 重截 Linear 暗色设计稿（验收基准视觉源）                        | #239                      |
| 0     | #239 | ADR-0009 与 ADR-0008 修订落地（文档票）                         | —                         |
| 1     | #240 | 依赖 / 别名 / polyfill / shadcn init                            | #239                      |
| 2     | #241 | Linear 暗色令牌与本地字体                                       | #240 + **#247**           |
| 3     | #242 | primitives 全量替换 + lucide 图标（#231 关票；#230 改票面留着） | **#247**                  |
| 4     | #243 | 全元素动画接线                                                  | **#247**（hover/选中态）  |
| 5     | #244 | 主题契约删除 + 旧配置迁移                                       | #243                      |
| 6     | #245 | 测试收口与 1000 项帧率验收                                      | #244 + **#247**（基准图） |

## 10. 明确不动

Rust 文件操作逻辑、撤销事务语义、其他 IPC 契约、路径红线、虚拟化与后端分页架构、`GLOSSARY.md`、历史性能报告、ADR-0005/0006/0007 正文、design-lab（未被 git 跟踪）。

## 11. 布局参数表（设计稿验收基准）

> 来源：`docs/design/shots/` 的排版骨架（票 #56 暖纸稿）+ Linear 基准优化。设计稿由「参考资料」升级为**验收基准**：实现必须与本表逐条对照，偏差按 `docs/design/deviations.md` 的「Linear 基准下的偏差登记制度」登记。
> **不重新设计结构**——沿用 shots 已拍板的区块，只优化视觉与参数。

| 区块        | shots 骨架                           | Linear 目标                                | 验收参数                         |
| ----------- | ------------------------------------ | ------------------------------------------ | -------------------------------- |
| 标签栏      | 顶部标签条，带 ✕                     | 发丝边框 + surface-1；补溢出滚动（#231-5） | 高 36px                          |
| 地址/工具栏 | 面包屑输入 + 搜索 + 命令按钮行       | input 8px 圆角，按钮 8px，Ctrl+L 聚焦保持  | 高 36px，间距 8px                |
| 侧栏        | 固定宽 234px，分组 + 磁盘用量 + 设置 | 宽度收至 220px，发丝分隔线替代暖色块       | `--sidebar-width: 220px`         |
| 列表表头    | 名称/修改日期/类型/大小 + 排序箭头   | 表头 muted 文字、发丝底线                  | 高 32px                          |
| 列表行      | shots 50px；应用 36–40px             | **保留应用三档**（50px 不采纳，密度红线）  | `--row-height` 36/38/40          |
| 状态栏      | 底部条目数/选中/大小 + 视图切换      | 12px muted 文字                            | 高 24px                          |
| 对话框      | 居中卡片，暖纸圆角                   | 12px 圆角、发丝边框、surface-2 填充        | `rounded-lg` / `border-hairline` |

### 验收机制

1. **参数对照**：每张 Stage 票的 PR 描述贴「本票实现的布局参数 vs 本表」对照；偏差需登记「参数 / 稿子值 / 实现值 / 原因 / 拍板人」。
2. **截图对照**：Stage 6 用 CDP 截正式应用对应界面，与 `docs/design/shots/` 基准图人工比对，不做像素级自动 diff。
3. **红线不可登记绕过**：36/38/40 行高、禁滚动区 blur、reduced-motion 降级属硬红线，偏差一律视为缺陷。

### 与旧稿的关系

- `docs/design/README.md` 与 `deviations.md` 已标记失效 / 归档，历史表仅作追溯。
- `shots/` 两张暖纸截图保留作骨架对照；**Linear 优化稿待重截后覆盖**（未落地前，本表参数优先于截图配色）。
- design-lab 源码继续留本地不入库；本表即布局真相源，不依赖其生成链。
