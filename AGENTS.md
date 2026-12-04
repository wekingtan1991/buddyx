# AGENTS.md

Windows 文件管理器（BuddyX）——类 Explorer，卖点是 **10 万文件的大目录打开即渲染、滚动 60fps**，内存占用品类第一梯队。Tauri 2 + React 19 + Rust。

M0/M1 已收口（规格母票 `#1`），M2 进行中（规格母票 `#54`，本轮票按其「建议执行序」定位，不在本文件写死票号）。
`src/`（React + i18n + IPC 契约镜像）、`src-tauri/`（Rust 契约、分页枚举、文件操作与撤销、notify 目录监听）可跑通 `pnpm tauri dev`。
私测分发记录见 `docs/private-test/README.md`。

## 导航：按此顺序取上下文

1. **本轮票**——先确认做什么。GitHub Issues：`#1` 是 M0/M1 规格母票（`#2~#14` 为其子票，已全部收口）；**当前 M2 规格母票是 `#54`**，子票与串行执行序写在票内。定位本轮票按 #54 的「建议执行序」走，别按 issue 更新时间猜（评审补票会刷高时间戳）。离线快照见 `docs/specs/0002-M2-规格快照.md`。用法见下方「Issue tracker」。
2. **`GLOSSARY.md`**——动撤销、文件操作、云占位文件前必读。`Operation` / `Transaction` / `Undo Scope` / `占位文件` 是术语唯一真相源，输出里用这些词，不用它列出的 _Avoid_ 同义词。
3. **`docs/adr/`**——碰到已拍板的决策先读对应 ADR，不重开讨论：
   - `0001` 技术栈与版本 —— `0002` 裸文件系统路线（右键菜单全自绘、永不接第三方 Shell 扩展）—— `0003` 撤销与事务语义 —— `0004` 打包更新（NSIS + updater，代码签名暂缓）—— `0005` 性能预算 v2（**度量口径即验收线**）—— `0006` 典型目录内存预算重设（110→130MB + 120MB 预警线；锁屏会话测量无效）—— `0007` 性能度量口径拆分（核心分页 / 全功能；150MB 只守核心口径）
4. **`docs/specs/0001-阶段2访谈结论.md` + `0002-M2-规格快照.md`**——前者是产品决策一览 + 非目标清单 + 原型定案（做功能票前读它，免得实现一个「v1 明确不做」的东西）；后者是 M2 规格母票 `#54` 的正文+评论快照（**活规格在 GitHub，快照仅供离线查阅，冲突时以 issue 为准**）。
5. **`docs/reports/M(-1)技术栈验证实验报告.md`**——只在碰性能度量、预算校准、CI perf 脚本时读（§6 记着度量脚本与 WMI/CI 噪声的坑）。
6. **`docs/ci-gates.md`**——门禁与 CI 的唯一说明：钩子跑什么、四道 required checks 是什么、性能硬门禁怎么跑、夜间基线怎么刷新。
7. **`prototype/main-ui/index.html`**——仅作 UI 布局参考（变体 A = 默认形态基线，D 的跨栏操作已并入）。**原型在 `prototype/main-ui` 分支，main 里没有这个目录**：`git show prototype/main-ui:prototype/main-ui/index.html`。代码不复用，正式实现是 React + Tailwind 重写。

**写代码前读 `docs/coding-standards.md`**——它是 code-review「Standards 轴」的唯一依据：§1–§2 通用、§3 Rust、§4 TS/React、§5 机器已覆盖项免人工评审、§6 安全红线、§7 路径红线、§8 架构红线。

**碰 IPC 前读 `docs/ipc-contract.md`**——契约归属（Rust 权威、TS 镜像）、快照测试流程、禁止夹带路径的红线。

## 常用命令

```bash
pnpm install        # 装前端依赖（pnpm 12，包管理只用 pnpm）
pnpm tauri dev      # 起桌面应用：Vite（端口 1420）+ Rust 自动重编译
pnpm tauri build    # 出安装包（打包策略见 ADR-0004）
pnpm dev            # 只起 Vite，调前端样式用
pnpm build          # tsc --noEmit + vite build
pnpm typecheck      # 仅类型检查
pnpm test           # Vitest：IPC 契约镜像 vs Rust 快照
pnpm test:rust      # cargo test：契约快照 + 契约校验单测
pnpm lint           # ESLint（含 react-hooks / React Compiler 规则）
pnpm format:check   # Prettier 排版检查（写回用 pnpm format）
pnpm lint:rust      # cargo fmt --check + clippy --all-targets -D warnings
pnpm perf:check        # 本地性能硬门禁（release 构建后跑；典型目录夹具，≤130MB / ≤1.5s）
pnpm perf:check:large  # 10 万项夹具核心分页口径硬上限（≤150MB，脚本加 --no-entry-icons；夹具见 docs/ci-gates.md §3）
```

- **perf 度量只认解锁、窗口可见的前台会话**：锁屏下 WebView2 不加载页面、工作集被裁剪，数字偏小且无效；`perf-check.ps1` 检测到锁屏直接判测量失败（退出码 2）。详见 ADR-0006。
- **150MB 只守核心分页口径**（ADR-0007）：`--no-entry-icons` 关图标取图，仍拦全量过 IPC 的 172MB 形态；图标开启的 157.6MB 实测仅作观测 / 预警、不判门禁。禁止宣称「图标开启下也只有 150MB」。
- **改 IPC 契约要同时改两处**：Rust 权威定义 `src-tauri/src/contract/`，TS 镜像 `src/ipc/contract.ts`，快照在 `src-tauri/tests/fixtures/`。只改一边两侧测试都会红，流程见 `docs/ipc-contract.md`。
- **提交钩子**由 `pnpm install` 自动安装（lefthook）：pre-commit 只做 staged 文件的 prettier + rustfmt（秒级），pre-push 跑 eslint + typecheck + clippy（类型感知 ESLint 启动成本 10s+，放提交前等于逼人绕过钩子）。全量测试留给 CI。钩子规则见 `docs/ci-gates.md`。
- **`gh` 可能不在本机 shell 的 PATH**：用完整路径 `C:\Program Files\GitHub CLI\gh.exe`。
- `.scratch/` 是发布票图用的一次性脚本与 payload（已 gitignore），可弃，不要拿它当事实来源。

## 禁区（硬红线）

**禁碰 alpha 依赖**：只用当前稳定版（ADR-0001）。Tauri 3、Vite 预览版一律不引入；想升级先开 issue 走 ADR，不在代码里顺手升。（与 ADR-0004 的「alpha 发布通道」是两件事，别混。）

**禁 10 万条目全量过 IPC / 进前端内存**：后端分页枚举，前端只持可见窗口。写任何一次性返回整目录的 API 都算架构违规——实测全量形态 172MB，直接冲破 150MB 硬上限；分页形态 132–137MB（ADR-0005 架构红线）。大目录一律「可见窗口即时渲染 + 后台分页」。

**禁把过滤搬回前端 / 禁监听路径**（票 #14）：`DirListingRequest.filter` 由后端在已排序结果上匹配，前端不为了「输入即筛」拉全量；目录监听只声明 `DirTarget`，事件也只回 `DirTarget`，路径不出 `fs` 层。

**禁代拍板闸门**：里程碑闸门只有用户能拍（「进下一里程碑 / 改 wedge / 止损」是人的决定），不自作主张改产品方向。闸门 A 已关闭；闸门 B 已收口、**无需停下待命**——当前判定与红灯条款见「工作纪律 · 三盏红灯」②。

**路径只在 Rust 端拼**：前端只传逻辑标识（条目 id / 相对片段 + 根 id）与操作意图，不传路径字符串、不假设分隔符（coding-standards §7）。join / normalize / 盘符 / UNC / 占位文件判定全在 `std::path`。

## 工作纪律

- **一票一会话**：一张票一个会话；中断或会话变长先 `/handoff` 写交接文档再走。所有票串行推进（执行序见「导航」第 1 条），不并行实现多张。产品功能票严格串行；不动 `src/` / `src-tauri/` 的支线票（docs / 工具 / 流程 / 评审收口）可并行，同时最多 2 条支线 + 1 条主线（规则见 `docs/agents/dispatcher.md`）。
- **main 禁直推**：全部改动走 PR，四道 required checks（`lint` / `test` / `build` / `perf-smoke`）全绿才合。紧急豁免流程见 `docs/ci-gates.md` §6，别用 `--force` 掩盖问题。
- **一票一 PR**，squash merge；Conventional Commits `type(scope): 描述`，scope 用 `ipc` / `ui` / `fs` / `undo` / `ci` / `docs`。CHANGELOG 由 git-cliff 生成（`cliff.toml` 按 scope 分节 + tag 触发 release workflow），不手写；CHANGELOG.md 只挂 Release 资产，不进仓库。
- **三盏红灯**：① M(-1) 超预算——已按 ADR-0005 重校准关闭；② **私测 2 周无留存 → 改 wedge、不堆功能**（闸门 B：2026-11-30 判定进 M1；2026-12-01 用户复核决定不恢复分发、继续开发，接受 n=1 样本偏差。**已收口，无需停下待命**；红灯条款保留，仅当出现「功能堆得多、外部留存仍为零」的留存反面证据时重新拍板）；③ alpha 依赖——未触碰。撞灯即停，不改路线硬推。判定留痕见 `docs/reports/闸门B-留存判定.md`。
- **性能硬门禁只在本地固定环境度量**，CI 只跑宽松冒烟（ADR-0005「CI 度量可靠性」）。预算按「场景 + p95」定义，不用均值——均值掩盖卡顿。
- **评审发现走闭环**：全面评审 → 逐条建跟踪票（标 Parent、定优先级）→ 按执行序在独立会话逐票修 → 关票。评审会话只负责发现、定级、建票，不在现场直接改代码；P0/P1 体现在优先开修，不体现在跳过建票。禁止「评审完就散会」；依赖升级 major 版本一律开票验证，不随 dependabot PR 顺手合。惯例样板见票 #40。
- **自动收口协议（2026-12-03 用户授权）**：用户显式「开始 #N」后按该票实现、开 PR（正文写 `Closes #N`）、观察 CI；四道 required checks 全绿且 `mergeStateStatus: CLEAN`、无新 commit / review 阻塞时，squash merge 并删分支、本地 main ff 同步，随后按 #54 当前「建议执行序」与 blockers 重算下一票并告知用户。下列情况停下待用户拍板，不自主合并：CI pending / 超时，或红且非常规自修可恢复（红状态下不得合并；lint / 类型 / 测试等常规失败自修重推不算停机）；票面有待拍板决策点；撞三盏红灯（闸门 B 留存反面证据、alpha 依赖、预算）；需改 ADR 或预算。

## Agent skills

### Issue tracker

Issues tracked in GitHub Issues (`wekingtan1991/buddyx`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the repo root + `docs/adr/`. See `docs/agents/domain.md`.

### 总调度（dispatcher）

多票串行推进的 PM 会话流程：`docs/agents/dispatcher.md`（机制层，项目无关）+ `docs/agents/dispatcher-buddyx.md`（BuddyX 参数与本机注意事项）。开 PM 会话只需：「按 docs/agents/dispatcher 文档开始总调度」。
