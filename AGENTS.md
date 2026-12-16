# AGENTS.md

> **owner**：本文件由 **dispatcher（总调度）会话**在关票 / 收口时维护；功能票会话只读，要改先交给 dispatcher。
> **TTL**：`last-verified` 距今 > 30 天即视为可能过时，任何会话开工前先核对「ADR 是否新增 / 红线是否仍成立 / 命令是否可跑」。
> **last-verified**：2026-12-12

Windows 文件管理器（BuddyX）——类 Explorer。Tauri 2 + React 19 + Rust。卖点：大目录即时渲染（分页架构，内存品类第一梯队）、滚动流畅。

## 现在做什么

- 执行序唯一真相源：**Projects 表 `BuddyX Roadmap` 的 Queue 视图**（`Status=Todo` 且 `Phase` 非空，按 `Rank` 升序）。定位本轮票读 Queue，不是读 issue 正文「建议执行序」——母票 #54 已于 v1.0 收口关闭，不再承载执行序（纪律见 `docs/project-management.md`）。
- 阶段范围：当前 Milestone 开工时冻结票集；开发中新票一律进 Backlog（`Phase` 留空），不插当前范围、不直接指定下一批（`docs/project-management.md` 原则 2）。
- 离线快照：`docs/specs/`（活规格在 GitHub，冲突以 issue 为准）。

## 硬红线（违约 = 架构事故，动手前先读）

1. **禁 alpha 依赖**——只用稳定版，升级先开 issue 走 ADR（ADR-0001）。
2. **禁一次性返回整目录 / 禁把过滤与监听搬回前端**——分页、过滤、排序都在后端，前端只持可见窗口（ADR-0005 架构红线，判据见 ADR-0008；监听只声明 `DirTarget`）。
3. **路径只在 Rust 拼**——前端只传逻辑标识 + 操作意图，不传路径字符串（coding-standards §7）。
4. **main 禁直推**——全走 PR，`lint / test / build / perf-smoke` 四道全绿才合（ci-gates §6）。
5. **禁代拍闸门**——「进里程碑 / 改 wedge / 止损」只有用户能拍。
6. **三盏红灯，撞灯即停**——留存反面证据（改 wedge 不堆功能）/ alpha 依赖 / 需改 ADR 或预算。留痕 `docs/reports/闸门B-留存判定.md`。
7. **顺序是状态，不是文档**——执行序只存在于 Projects 表 `Rank` 字段（靠拖拽），禁写散文式「执行序 / 修订 N」。写进 issue 正文或评论即违规（`docs/project-management.md` 原则 1）。
8. **范围冻结**——Milestone 开工时锁定票集，新票一律进 Backlog，当前轮收口前不得开工下一批（`docs/project-management.md` 原则 2）。

## 冷启动 60 秒

读 Projects 表 Queue 视图（`Status=Todo` 且 `Phase` 非空，`Rank` 升序）定位本轮票 → 读对应 ADR / 规格 / 规范 → 核对 git 与开放 PR（确认没人正在做）→ 动手。

## 常用命令

```bash
pnpm install        # 装依赖（包管理只用 pnpm）
pnpm tauri dev      # 桌面应用：Vite(1420) + Rust 重编译
pnpm tauri build    # 出安装包
pnpm dev            # 只起 Vite，调样式用
pnpm build          # tsc --noEmit + vite build
pnpm typecheck      # 类型检查
pnpm test           # Vitest（IPC 契约镜像 vs Rust 快照）
pnpm test:rust      # cargo test
pnpm lint           # ESLint
pnpm lint:rust      # cargo fmt --check + clippy -D warnings
pnpm format:check   # Prettier（写回用 pnpm format）
pnpm perf:fps       # 本地硬门禁：500 项 + 动画全开滚动帧率 p95 ≤ 刷新周期+1ms（自适应，ADR-0008 §9.4；夹具 ≤500 见 §9.5）
pnpm perf:check     # 观测：空闲内存 / 冷启动（对外参考区间，不判门禁）
```

## 索引（要 X 就读 Y）

| 要什么                                                  | 读哪                                                                                  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 术语（Operation / Transaction / Undo Scope / 占位文件） | `GLOSSARY.md`                                                                         |
| 已拍板决策                                              | `docs/adr/`（文件名自带短标题，glob 即见）                                            |
| 编码规范 / 安全与路径红线                               | `docs/coding-standards.md`                                                            |
| IPC 契约与快照测试                                      | `docs/ipc-contract.md`                                                                |
| 门禁与 CI / 四道 checks / 发布链                        | `docs/ci-gates.md`                                                                    |
| 产品决策 / 非目标 / 规格                                | `docs/specs/0001` `0002` `0003`                                                       |
| 项目管理方式（三原则 / 三层分离 / 节奏）                | `docs/project-management.md`                                                          |
| 调度（一票一会话 / 自动收口 / 评审闭环）                | `docs/agents/dispatcher.md` + `dispatcher-buddyx.md`                                  |
| Issue 操作 / P0–P3 定级                                 | `docs/agents/issue-tracker.md`                                                        |
| 视觉基准 / 设计 tokens                                  | `docs/design/` + ADR-0009                                                             |
| UI 布局参考（原型）                                     | `prototype/main-ui` 分支（`git show prototype/main-ui:prototype/main-ui/index.html`） |

## 临时文件纪律

> 唯一真相源就是本节；`.gitignore` / `.prettierignore` / `eslint.config.js` 的注释只做指针，不另立规则。
> 出处：票 #218（2026-12-08 清理回收 10.9 GB / 21 万文件节点后的防复发）。

- **唯一临时区**：`.scratch/<票号或日期>-<用途>/`。**仓库根禁止散落任何文件**——截图、payload、日志、探针一律进 `tools/`（入库）或 `.scratch/`（不入库）。
- **两级制**，混在一起就是灾难（`cdp-build` 与一次性 payload 平铺，导致「全删破坏还原、不删永远不清」）：
  - **一次性产物**（payload / 探针 / 日志 / 截图 / trace）：**收口即删**，不留到下次。
  - **可重建缓存**（`.scratch/ui-e2e/cdp-build`、cargo target）：按龄清理，**运行中禁止清**（先确认没有 `buddyx.exe` / `msedge` / cargo 在跑）。
- **夹具路径只走脚本默认路径**（`%LOCALAPPDATA%\BuddyX\perf-fixtures`），或 `-Path` 指到同一根下；**禁止在盘符根手建**（`D:\perf-fixture-100k` 这类，一次就是 10 万文件）。
- **生产者自清**：造临时物的脚本必须登记路径并在 `finally` 删（范式见 `tools/release/verify-release-artifacts.ps1`）；手工冒烟必须在报告里列**全路径清单**并逐条核销——凭记忆逐处删就是留下 6 GB 的原因。
- **忽略清单三处同步**：新增任何临时目录，`.gitignore` / `.prettierignore` / `eslint.config.js` 同时改，缺一处就会长出不一致。
- **工具**：`tools/dev/clean-temp.ps1`（默认 dry-run，`-Apply` 才删，`-OlderThanDays N` 按龄）。收口时跑一遍 `-DryRun` 核销，比人记靠谱。
- **自查**：`git status --porcelain` 应当干净。出现未跟踪条目先问「这是不是我这次造的」——是就收口删掉，不是就查来源，别让它躺成下次的 10 GB。

## 本机坑（速查）

- `gh` 用完整路径 `C:\Program Files\GitHub CLI\gh.exe`。
- `.scratch/` 是一次性脚本（已 gitignore），不是事实来源——纪律见上「临时文件纪律」。

## 防腐自检（新增内容前先问）

- 这句话的**唯一真相源**是不是在别处？是 → 不写，只留指针。
- 这句话会不会随一票完成而过期？会 → 不写，进度归 issue。
