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

## 会话级子会话配置（PM 会话开头问一次）

- PM 会话启动、派第一张票之前，按机制层第 0 步**先查当前 agent 的模型列表**（OpenCode 用 `tools.opencode.models`，type=chat；其他环境用其等价 ListModels），把可用 model 的 `providerID/modelID` 列成清单让用户选一个。**不给默认值、不沿用历史固定模型、不替用户挑**；拿到答复前不派票。
- 只问模型这一项。另两项直接顶格，不再询问：**上下文窗口 = 所选模型 / 工具支持的最大值**；**推理强度 = 所选模型的最高档 variant**（按当次列表的 `variants` 取最高，如 `max`；无 variant 则注明无法设置）。环境若把上下文窗口 / 推理强度做成独立字段就按字段名填顶格值；不暴露就在提问里明说设不了，不静默忽略。
- 把「用户选的 model + 两项顶格值」记为「本场会话配置」，本场所有 worker 一律按它创建，不再逐票显式传固定 model。模型 id 与 variant 以当次模型列表输出为准，PM 不硬编码猜测。
- 用户中途要换配置：更新本场会话配置，之后新派的 worker 用新配置；已派出的在途会话不追溯。
- 2026-12-04 定的「worker 统一 GLM-5.3-Flash」策略已废止（2026-12-07 用户改：不同 agent 用不同 model，会话开头从列表选一次、无默认值，上下文 / 推理顶格）。

## 本机注意事项

- gh 用完整路径 `"C:\Program Files\GitHub CLI\gh.exe"`。
- shell 是 cmd：命令行里不放中文和含 `|` 的 jq；中文正文 / 标题走文件 + Node 生成 payload + `gh api --input`（详细做法见项目记忆）。
- 根目录散落的 `buddyx-p*.png` / `design-lab-*.png` 是其他会话的私测截图，勿提交勿删。
- 项目状态记忆按 ⑨⑩⑪ 递增小节由各会话追加自己的记录，不改他人小节；**队列行只有 PM 会话改写**，worker 收口只在自己小节留一行指针。

## ZCode 桌面会话工具机制（换环境替换本节）

- `CreateSession` / `ListSessions` 带 project 参数时必须**原样回放** `ListProjects` 返回的对象（`kind + projectId + sourceServerId` 三字段齐全），漏 `sourceServerId` 会报 "Target is outside the trusted scope"。
- 新会话的 Bash 默认需人工批准，PM 无权代批，按机制层第 4 条处理。
- 轮询用 `WaitSessions`（`timeoutMs: 300000`，多轮）；读会话用 `ReadSession(view: messages)`；拉窗口用 `OpenSession`；**续产品会话用 `SendToSession`**（`SendMessage` 仅用于 Agent 子代理）。
