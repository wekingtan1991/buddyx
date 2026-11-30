# IPC 契约

> 一句话：**Rust 结构是权威，TS 是镜像，快照是锁**。三者不一致就有测试红，别靠自觉。

## 谁在哪里

| 位置                                   | 角色                                                  |
| -------------------------------------- | ----------------------------------------------------- |
| `src-tauri/src/contract/mod.rs`        | 权威定义：DTO、错误码、分页上限、请求校验             |
| `src-tauri/src/commands/`              | 命令层：把契约请求转成后端行为，错误一律用 `IpcError` |
| `src/ipc/contract.ts`                  | TS 镜像：类型 + 常量，不引入独立语义                  |
| `src/ipc/client.ts`                    | 前端调用封装（typed `invoke`）                        |
| `src-tauri/tests/fixtures/*.json`      | 契约快照：Rust 序列化结果与 TS 样例共用的唯一对照物   |
| `src-tauri/tests/contract_snapshot.rs` | Rust 侧：序列化结果 == 快照                           |
| `src/ipc/contract.test.ts`             | TS 侧：镜像样例 == 同一份快照                         |

## 改契约的流程

1. 先改 Rust 权威定义（结构、字段、枚举、上限）。
2. 跑 `pnpm test:rust`——快照测试会红，把 fixture 按新形状对齐（这是**主动决策**，不是「让测试变绿」）。
3. 同步 `src/ipc/contract.ts`。
4. `pnpm test` 必须绿；漏改 TS 镜像时它会红，这是这道锁的意义。
5. 顺手看一眼 i18n：`IpcError.messageKey` 用的 key 要在 `src/i18n/locales/*.json` 里有对应文案。

## 红线

- **请求只描述意图**：`DirTarget { rootId, segments }`——后端发放的根标识 + 相对名称片段。任何完整路径字段（`path` / `fullName` / `absolutePath`）都禁止出现；`contract_snapshot.rs` 有测试专门守这条。
- **前端不拼路径、不假设分隔符**：片段里出现 `/`、`\`、`:`、`..` 一律被 `DirListingRequest::validate()` 判为契约违规。
- **分页是硬约束**：`limit` 上限 `MAX_PAGE_SIZE`（500），没有「一次拉全目录」的 API（ADR-0005 架构红线）。
- **错误不带路径**：`IpcError` 只有 `code` + `messageKey` + 非路径类 `params`；原始系统错误与绝对路径只进本地日志。
- **条目只有不透明 id**：`EntrySummary.id` 是后端铸造的，后续操作前端回传 id，不回传路径。
