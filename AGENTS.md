# AGENTS.md

Windows 文件管理器（BuddyX）——类 Explorer，卖点是 **10 万文件的大目录打开即渲染、滚动 60fps**，内存占用品类第一梯队。Tauri 2 + React 19 + Rust。

**当前状态：阶段 0 · M0 前置**。仓库只有文档，应用代码由票 #4（脚手架）落地——此时看不到 `src/`、`src-tauri/`、`package.json` 是预期状态，不要据此外推「项目缺失」。

## 导航：按此顺序取上下文

1. **本轮票**——先确认做什么。GitHub Issues，`#1` 是规格母票，`#2~#14` 全是它的子票，带原生阻塞边。用法见下方「Issue tracker」。
2. **`GLOSSARY.md`**——动撤销、文件操作、云占位文件前必读。`Operation` / `Transaction` / `Undo Scope` / `占位文件` 是术语唯一真相源，输出里用这些词，不用它列出的 _Avoid_ 同义词。
3. **`docs/adr/`**——碰到已拍板的决策先读对应 ADR，不重开讨论：
   - `0001` 技术栈与版本 —— `0002` 裸文件系统路线（右键菜单全自绘、永不接第三方 Shell 扩展）—— `0003` 撤销与事务语义 —— `0004` 打包更新（NSIS + updater，代码签名暂缓）—— `0005` 性能预算 v2（**度量口径即验收线**）
4. **`docs/specs/0001-阶段2访谈结论.md`**——产品决策一览 + 非目标清单 + 原型定案。做功能票前读它，免得实现一个「v1 明确不做」的东西。
5. **`docs/reports/M(-1)技术栈验证实验报告.md`**——只在碰性能度量、预算校准、CI perf 脚本时读（§6 记着度量脚本与 WMI/CI 噪声的坑）。
6. **`prototype/main-ui/index.html`**——仅作 UI 布局参考（变体 A = 默认形态基线，D 的跨栏操作已并入）。**原型在 `prototype/main-ui` 分支，main 里没有这个目录**：`git show prototype/main-ui:prototype/main-ui/index.html`。代码不复用，正式实现是 React + Tailwind 重写。

**写代码前读 `docs/coding-standards.md`**——它是 code-review「Standards 轴」的唯一依据：§1–§2 通用、§3 Rust、§4 TS/React、§5 机器已覆盖项免人工评审、§6 安全红线、§7 路径红线、§8 架构红线。

## 常用命令

> **占位**：脚手架（票 #4）落地后回填 `pnpm` / `cargo` / 测试命令，lint 与 CI 门禁由票 #5 补齐。此刻不要凭空发明命令去跑。

- `gh` 可能不在本机 shell 的 PATH：用完整路径 `C:\Program Files\GitHub CLI\gh.exe`。
- `.scratch/` 是发布票图用的一次性脚本与 payload（已 gitignore），可弃，不要拿它当事实来源。

## 禁区（硬红线）

**禁碰 alpha 依赖**：只用当前稳定版（ADR-0001）。Tauri 3、Vite 预览版一律不引入；想升级先开 issue 走 ADR，不在代码里顺手升。（与 ADR-0004 的「alpha 发布通道」是两件事，别混。）

**禁 10 万条目全量过 IPC / 进前端内存**：后端分页枚举，前端只持可见窗口。写任何一次性返回整目录的 API 都算架构违规——实测全量形态 172MB，直接冲破 150MB 硬上限；分页形态 132–137MB（ADR-0005 架构红线）。大目录一律「可见窗口即时渲染 + 后台分页」。

**禁代拍板闸门**：闸门 A 已关闭。**闸门 B（私测 ≥2 周留存判定）只有用户能拍**——「进 M1 / 改 wedge / 止损」三选一是人的决定。跑到闸门就停下汇报数据与选项，不自作主张开 M1，也不擅自改产品方向。

**路径只在 Rust 端拼**：前端只传逻辑标识（条目 id / 相对片段 + 根 id）与操作意图，不传路径字符串、不假设分隔符（coding-standards §7）。join / normalize / 盘符 / UNC / 占位文件判定全在 `std::path`。

## 工作纪律

- **一票一会话**：一张票一个会话；中断或会话变长先 `/handoff` 写交接文档再走。**M0/M1 的票串行推进**，不并行实现多张。
- **一票一 PR**，squash merge；Conventional Commits `type(scope): 描述`，scope 用 `ipc` / `ui` / `fs` / `undo` / `ci` / `docs`。CHANGELOG 由 git-cliff 生成，不手写。
- **三盏红灯**：① M(-1) 超预算——已按 ADR-0005 重校准关闭；② **私测 2 周无留存 → 改 wedge、不堆功能**（闸门 B，未过）；③ alpha 依赖——未触碰。撞灯即停，不改路线硬推。
- **性能硬门禁只在本地固定环境度量**，CI 只跑宽松冒烟（ADR-0005「CI 度量可靠性」）。预算按「场景 + p95」定义，不用均值——均值掩盖卡顿。

## Agent skills

### Issue tracker

Issues tracked in GitHub Issues (`wekingtan1991/buddyx`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: `GLOSSARY.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.
