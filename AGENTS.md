# AGENTS.md

> **owner**：本文件由 **dispatcher（总调度）会话**在关票 / 收口时维护；功能票会话只读，要改先交给 dispatcher。
> **TTL**：`last-verified` 距今 > 30 天即视为可能过时，任何会话开工前先核对「ADR 是否新增 / 红线是否仍成立 / 命令是否可跑」。
> **last-verified**：2026-12-10

Windows 文件管理器（BuddyX）——类 Explorer。Tauri 2 + React 19 + Rust。卖点：大目录即时渲染（分页架构，内存品类第一梯队）、滚动流畅。

## 现在做什么

- 里程碑母票与执行序：GitHub Issues（`wekingtan1991/buddyx`）里带「规格母票」的最新 issue，按其正文「建议执行序」（以最新修订为准）定位本轮票，别按 issue 更新时间猜。
- 离线快照：`docs/specs/`（活规格在 GitHub，冲突以 issue 为准）。

## 硬红线（违约 = 架构事故，动手前先读）

1. **禁 alpha 依赖**——只用稳定版，升级先开 issue 走 ADR（ADR-0001）。
2. **禁一次性返回整目录 / 禁把过滤与监听搬回前端**——分页、过滤、排序都在后端，前端只持可见窗口（ADR-0005 架构红线，判据见 ADR-0008；监听只声明 `DirTarget`）。
3. **路径只在 Rust 拼**——前端只传逻辑标识 + 操作意图，不传路径字符串（coding-standards §7）。
4. **main 禁直推**——全走 PR，`lint / test / build / perf-smoke` 四道全绿才合（ci-gates §6）。
5. **禁代拍闸门**——「进里程碑 / 改 wedge / 止损」只有用户能拍。
6. **三盏红灯，撞灯即停**——留存反面证据（改 wedge 不堆功能）/ alpha 依赖 / 需改 ADR 或预算。留痕 `docs/reports/闸门B-留存判定.md`。

## 冷启动 60 秒

定位本轮票 → 读对应 ADR / 规格 / 规范 → 核对 git 与开放 PR（确认没人正在做）→ 动手。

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
pnpm perf:fps       # 本地硬门禁：1000 项 + 动画全开滚动帧率 p95 ≤ 刷新周期+1ms（自适应，ADR-0008 §9.4）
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
| 调度（一票一会话 / 自动收口 / 评审闭环）                | `docs/agents/dispatcher.md` + `dispatcher-buddyx.md`                                  |
| Issue 操作 / P0–P3 定级                                 | `docs/agents/issue-tracker.md`                                                        |
| 视觉基准 / 设计 tokens                                  | `docs/design/` + ADR-0009                                                             |
| UI 布局参考（原型）                                     | `prototype/main-ui` 分支（`git show prototype/main-ui:prototype/main-ui/index.html`） |

## 本机坑（速查）

- `gh` 用完整路径 `C:\Program Files\GitHub CLI\gh.exe`。
- `.scratch/` 是一次性脚本（已 gitignore），不是事实来源。

## 防腐自检（新增内容前先问）

- 这句话的**唯一真相源**是不是在别处？是 → 不写，只留指针。
- 这句话会不会随一票完成而过期？会 → 不写，进度归 issue。
