# BuddyX 总调度参数表

`dispatcher.md`（机制层）在本项目的具体值。开 PM 会话：「按 docs/agents/dispatcher 文档开始总调度」。

## 项目参数

- 仓库 `wekingtan1991/buddyx`，工作目录 `D:\wk-codings\ais\buddyx`；规则见 `AGENTS.md` 与 `docs/agents/issue-tracker.md`。
- 规格母票 `#54`；执行序唯一来源 = 其正文「建议执行序」+ 历次修订评论，以最新修订为准，不按 issue 更新时间猜顺序。
- 合并门槛：`lint / test / build / perf-smoke` 四道 required checks 全绿 + `mergeStateStatus: CLEAN`（见 `docs/ci-gates.md`）。
- 红灯条款：`AGENTS.md`「三盏红灯」；需改 ADR / 预算同样停机。
- scope 枚举：`ipc / ui / fs / undo / ci / docs`；PR 标题写成 Conventional Commit 行（squash 后即提交信息）。
- 人工项（agent 不代替用户做，列入汇报待复核）：`pnpm perf:check` 需解锁、窗口可见的前台会话（ADR-0006，锁屏退出码 2 属待人工、不算失败）；60fps WPA/ETW 跟踪。
- 序外不动：`#48`（ESLint 10）+ dependabot PR `#21`；运行期间新冒出的外部 issue / PR 只记录汇报、不插队。
- 支线并行上限：`2`（主线恒为 1）。
- 支线定义：不动 `src/` / `src-tauri/` 的 docs / 工具 / 流程 / 评审收口票。

## 派单模板取值（对应 `dispatcher.md` 模板占位符）

| 占位符         | 取值                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------ |
| `{本地检查集}` | `pnpm lint / typecheck / test / test:rust / lint:rust`，按改动面与 `docs/ci-gates.md` 取舍 |
| `{合并门槛}`   | lint / test / build / perf-smoke 四道全绿 + CLEAN                                          |
| `{人工项}`     | perf:check（解锁前台会话，ADR-0006）；60fps WPA/ETW 跟踪                                   |
| `{scope}`      | ipc / ui / fs / undo / ci / docs                                                           |

UI scope 票（`scope=ui`，动 `src/components` / `src/features` 界面行为）派单时在
「本票特殊注意事项」补一条 DoD：**补 UI E2E 用例**（`tools/ui-e2e/harness.mjs`，
票 #174 起 CI `ui-e2e` job 可跑；纯视觉 / 无法合成输入的交互例外，票面注明原因）。

## 会话级子会话配置（PM 会话开头问一次）

- PM 会话启动、派第一张票之前，按机制层第 0 步**先查当前 agent 的模型列表**（OpenCode 用 `tools.opencode.models`，type=chat；其他环境用其等价 ListModels），把可用 model 的 `providerID/modelID` 列成清单让用户选一个。**不给默认值、不沿用历史固定模型、不替用户挑**；拿到答复前不派票。
- 只问模型这一项。另两项直接顶格，不再询问：**上下文窗口 = 所选模型 / 工具支持的最大值**；**推理强度 = 所选模型的最高档 variant**（按当次列表的 `variants` 取最高，如 `max`；无 variant 则注明无法设置）。环境若把上下文窗口 / 推理强度做成独立字段就按字段名填顶格值；不暴露就在提问里明说设不了，不静默忽略。
- 把「用户选的 model + 两项顶格值」记为「本场会话配置」，本场所有 worker 一律按它创建，不再逐票显式传固定 model。模型 id 与 variant 以当次模型列表输出为准，PM 不硬编码猜测。
- 用户中途要换配置：更新本场会话配置，之后新派的 worker 用新配置；已派出的在途会话不追溯。
- 2026-12-04 定的「worker 统一 GLM-5.3-Flash」策略已废止（2026-12-07 用户改：不同 agent 用不同 model，会话开头从列表选一次、无默认值，上下文 / 推理顶格）。

## 收口清理（每票必做，票 #218）

机制层第 7 条「收口即清理」在本项目的口径。合并后、留 issue comment 前按序跑：

1. `git status --porcelain` 应干净。出现未跟踪条目先判来源：本轮造的就删，不明来源先查，**别留着过夜**。
2. 删本轮 `.scratch/<票号>-*` 与一次性 payload / 日志 / 截图。`.scratch/ui-e2e` 是常驻 CDP 构建缓存（harness 复用 + release exe 备份还原），**不是**一次性产物，别删。
3. 跑 `powershell -NoProfile -ExecutionPolicy Bypass -File tools/dev/clean-temp.ps1`（dry-run）核销仓库外残留：各盘 `BuddyX-update-smoke`、盘根 `perf-fixture-*` / `buddyx-perf-fixtures`、TEMP 下 `buddyx-*`。确认清单无误再加 `-Apply`。
   可重建缓存（`.scratch/cargo-target*`、`%LOCALAPPDATA%\BuddyX\perf-fixtures\*`）默认不动，要清才给 `-OlderThanDays N`；跑着构建 / harness 时它们会被占用检测跳过，属正常。
4. 手工造的临时物（冒烟夹具、评测目录）按报告里列的**全路径清单**逐条核销——凭记忆逐处删就是 2026-12-08 留下 6 GB 的原因。
5. 工具报「删除失败」不许静默放过：人工复核后用文件资源管理器处理，结果写进该票的收口 comment。
6. 口径唯一来源是 `AGENTS.md`「临时文件纪律」；本节只写本项目怎么做，不重复规则。

## 本机注意事项

- gh 用完整路径 `"C:\Program Files\GitHub CLI\gh.exe"`。
- shell 是 cmd：命令行里不放中文和含 `|` 的 jq；中文正文 / 标题走文件 + Node 生成 payload + `gh api --input`（详细做法见项目记忆）。
- 仓库根**不许散落文件**（票 #218 已清空历史截图）。再看到 `*.png` / payload / 日志落在根上，按 `AGENTS.md`「临时文件纪律」处理：先查明是哪次会话造的，再收进 `.scratch/` 或删掉，别留在根上。
- 项目状态记忆按 ⑨⑩⑪ 递增小节由各会话追加自己的记录，不改他人小节；**队列行只有 PM 会话改写**，worker 收口只在自己小节留一行指针。

## ZCode 桌面会话工具机制（换环境替换本节）

- `CreateSession` / `ListSessions` 带 project 参数时必须**原样回放** `ListProjects` 返回的对象（`kind + projectId + sourceServerId` 三字段齐全），漏 `sourceServerId` 会报 "Target is outside the trusted scope"。
- 新会话的 Bash 默认需人工批准，PM 无权代批，按机制层第 4 条处理。
- 轮询用 `WaitSessions`（`timeoutMs: 300000`，多轮）；读会话用 `ReadSession(view: messages)`；拉窗口用 `OpenSession`；**续产品会话用 `SendToSession`**（`SendMessage` 仅用于 Agent 子代理）。
