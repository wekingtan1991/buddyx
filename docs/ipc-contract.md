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

## 命令

| 命令                  | 作用                                                     |
| --------------------- | -------------------------------------------------------- |
| `get_browser_home`    | 返回可用根（M0 为 `drive-x` 盘符根）与默认打开的目录意图 |
| `list_directory_page` | 按页枚举：后端扫描 + 排序 + 分页，返回 `DirListingPage`  |

## 枚举语义（票 #6）

- **排序在后端**：名称（自然序、忽略大小写）/ 修改时间 / 类型（扩展名）/ 大小。目录永远排在文件之前，升降序只作用于组内；缺失值（无时间戳、目录无大小）恒排末尾。
- **分页**：`offset + limit`（上限 `MAX_PAGE_SIZE`）；`nextOffset` 为 `null` 表示已到末尾。前端只按可见窗口请求，最多缓存 8 页（1600 条）。
- **缓存**：后端按「根 + 片段 + 排序」保留最近 4 个完整排序结果，以目录 mtime 失效；前端翻页与返回上级不重复扫描。
- **条目 id**：M0 是「根 + 片段 + 名称」的稳定哈希，目录内唯一且不可解析；前端只把它当选择键，不还原路径。
- **导航**：进入子目录时前端只把 `EntrySummary.name` 追加为片段（M0 尚无 `.lnk` 显示名与磁盘名分离）；将来做显示名解析时必须新增独立的片段字段。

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
