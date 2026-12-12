# IPC 契约

> 一句话：**Rust 结构是权威，TS 是镜像，快照是锁**。三者不一致就有测试红，别靠自觉。

## 谁在哪里

| 位置                                         | 角色                                                                                               |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `src-tauri/src/contract/mod.rs`              | 权威定义：DTO、错误码、分页上限、请求校验                                                          |
| `src-tauri/src/commands/`                    | 命令层：把契约请求转成后端行为，错误一律用 `IpcError`                                              |
| `src-tauri/src/lib.rs`                       | `define_ipc_surface!`：命令名/参数键/handler 单一真相源（票 #71）                                  |
| `src/ipc/contract.ts`                        | TS 镜像：类型 + 常量，不引入独立语义（纯前端状态类型放 `src/features/**` 或 `src/lib/**`，票 #38） |
| `src/ipc/surface.ts`                         | TS 传输表面：命令名/参数键/事件名常量表（票 #71）                                                  |
| `src/ipc/client.ts`                          | 前端调用封装（typed `invoke`），只引用 `surface.ts` 常量                                           |
| `src-tauri/tests/fixtures/*.json`            | 契约快照：Rust 序列化结果与 TS 样例共用的唯一对照物                                                |
| `src-tauri/tests/fixtures/ipc_commands.json` | 命令名→参数键 + 事件名夹具（票 #71）                                                               |
| `src-tauri/tests/fixtures/enum_tags.json`    | 全枚举变体→serde tag 夹具（票 #71）                                                                |
| `src-tauri/tests/contract_snapshot.rs`       | Rust 侧：序列化结果 == 快照；命令/事件/枚举全变体断言                                              |
| `src/ipc/contract.test.ts`                   | TS 侧：镜像样例 == 同一份快照；传输表面 == 同一份夹具                                              |

**两侧锁的边界**（票 #71；穷举护栏修于票 #145）：DTO 形状靠现有快照；**命令名、参数键、事件名和每个枚举的全部变体**靠 `ipc_commands.json` / `enum_tags.json`。新增命令或枚举变体时，Rust 的 `enum_tags!` 穷举守卫（宏内对枚举的真穷举 match）与 TS 的 `Record<Union, true>` 会先编译红，提示补两份夹具；只改一侧的 tag / 名字则对应测试的断言红。改契约仍是主动决策：两处代码 + 夹具同步改，不能为了让测试变绿而单方面改夹具。

## 命令

| 命令                         | 作用                                                                                                |
| ---------------------------- | --------------------------------------------------------------------------------------------------- |
| `get_browser_home`           | 返回可用根（M0 为 `drive-x` 盘符根）、默认目标与快速访问项（`--open` 指定了目录则优先用它，票 #72） |
| `list_directory_page`        | 按页枚举：后端扫描 + 排序 + 分页，返回 `DirListingPage`                                             |
| `resolve_navigation_target`  | 解析地址栏里用户原样输入的文本，返回 `NavigationTargetView`                                         |
| `describe_navigation_target` | 把逻辑目标格式化为地址栏显示文本，不访问磁盘                                                        |
| `get_entry_icon`             | 按条目 id 取一张 Shell 图标（票 #14）；请求只有不透明 id                                            |
| `get_entry_thumbnail`        | 按条目 id 取一张 Shell 缩略图（票 #59）；列表可选列默认关闭，只服务可见窗口                         |
| `probe_conflicts`            | 提交前只读探测同名冲突 + 目标介质，返回 `ConflictProbe`                                             |
| `start_file_operation`       | 提交带冲突策略的复制/移动 Transaction，后台执行，立即回执                                           |
| `cancel_file_operation`      | 按 operationId 置取消标志，在下一个条目边界生效                                                     |
| `get_operation_progress`     | 查询最近一次进度快照；终态保留 30s 供事件丢失对账，超期或未知 id 返回 `null`                        |
| `drop_paths`                 | 拖入落盘（票 #206）：句柄清单在 Rust 反查回真实路径后走既有复制/移动管线，立即回执                  |
| `start_drag`                 | 对外拖出（票 #205）：源选择交给 Rust 的 OLE 拖出（独立 STA 线程，恒声明 COPY），立即回执            |
| `copy_entries_to_clipboard`  | 源选择写 OS 剪贴板（票 #205，Ctrl+C 键盘等价）；`osClipboard=false` 表示系统剪贴板写入失败          |
| `open_entry`                 | 打开文件（票 #188）：双击/Enter/右键共用；`.url` 走两阶段确认，占位回需下载，目录不走本命令         |
| `copy_entry_paths`           | 复制路径（票 #200）：后端按 id 解析真实路径写 OS 剪贴板文本，回执只带回条目名（不带路径，§7）       |
| `show_entry_properties`      | 属性（票 #200）：SHObjectProperties 在 Rust 独立 STA 线程打开，立即回执；条目过期回结构化错误       |
| `probe_delete_target`        | 删除前探测介质：不可回收时前端必须强确认                                                            |
| `delete_entries`             | 提交删除 Transaction，立即回执；进度走事件（票 #44）                                                |
| `rename_entry`               | 重命名单个条目（单名称片段）                                                                        |
| `create_folder`              | 新建文件夹；同名自动加序号，实际名称回传                                                            |
| `undo_last`                  | 撤销当前窗口最近一步，返回结果与新的栈状态                                                          |
| `get_undo_state`             | 查询当前窗口撤销栈深度/容量，前端据此禁用 Ctrl+Z                                                    |
| `set_watched_directories`    | 声明当前关心的目录（替换语义）；订阅与去抖在 Rust（票 #14）                                         |
| `get_app_preferences`        | 读取六项应用级偏好；文件缺失 / 损坏时后端回默认值（票 #60）                                         |
| `update_app_preferences`     | 整份写盘六项偏好，控件改动即存；失败回结构化 i18n 错误（票 #60）                                    |
| `check_update`               | 查询最新发布（票 #198）：无更新明确回 `upToDate`；有更新回版本、日期与纯文本 notes                  |
| `download_update`            | 只下载并验签；进度经 `Channel<UpdateDownloadEvent>` 推 Started / Progress / Finished，不安装        |
| `cancel_update_download`     | 中断进行中的下载（oneshot → 丢弃下载 future），没有下载在跑时回结构化错误                           |
| `install_update`             | 用户显式确认后消费已下载字节；有进行中 Operation 时拒绝；Windows 安装成功即退出应用                 |
| `take_update_failure`        | 启动期读回并清除一次失败留痕；无留痕回 `null`                                                       |

## 应用级偏好（票 #60）

`AppPreferences` 只有七项：密度、默认排序（键 + 方向）、语言（zh-CN / en-US）、侧栏状态、默认视图（列表 / 网格）、并行复制（票 #161）与「显示隐藏文件」（票 #232；主题偏好已随单一暗色基准删除，票 #244）。存储走 Rust 侧 `tauri-plugin-store` 稳定版（ADR-0001 禁 alpha），文件位置与 JSON 形状不跨 IPC；读写只经上面两条契约命令。文件缺失或内容损坏时保留 `AppPreferences::default()`，应用照常启动；新增字段带 `serde(default)`，旧版本写盘的偏好原样升级。标签页 / 分屏 / 选区 / 撤销栈属于会话态（ADR-0003），结构里没有这些字段，两侧测试都锁死。

## 更新器三段命令（票 #198）

- **download / install 分离**：`download_update` 只取字节并验签，回 `downloaded` 状态；`install_update` 必须由用户再点一次才调用。禁止 `downloadAndInstall()`——它会跳过「下载完成后由用户点安装」这一步。
- **进度**：`download_update(onEvent)` 的参数键是 `onEvent`，对应 Rust `tauri::ipc::Channel<UpdateDownloadEvent>`。事件只有 `kind` / `downloaded` / `total`，没有下载物路径（§7）。
- **取消**：`cancel_update_download` 发 oneshot 信号，Rust 的 `tokio::select!` 丢弃下载 future 以中断 HTTP 流；前端用 generation 守卫丢弃迟到的事件。取消回 `ipc.error.updateCancelled`，前端回 idle 而不是 failed。
- **安装前的数据安全闸门**：Windows 安装器会强制退出进程，撤销栈与覆盖暂存区会话内有效、重启即清（ADR-0003）。`install_update` 检测到进行中的 Operation 时返回 `ipc.error.updateOperationActive`，前端禁用安装按钮并说明原因；进入 installing 后前端禁用取消。
- **失败留痕**：失败阶段写 `settings.json` 的 `updateFailure` 键（复用 `tauri-plugin-store`），下次启动由 `take_update_failure` 读一次并清除，前端用双语文案提示一次。原始系统错误与路径只进本地日志。
- **notes 是纯文本**：前端以 `<pre>` 渲染，不按 HTML 注入；CSP 不放开 `img-src`。网络请求全在 Rust 侧，不受 WebView CSP 约束。
- **签名**：updater 的 minisign 签名不可关闭，与 ADR-0004 暂缓的 Windows Authenticode 代码签名是两件事；私钥不入库、不进日志。

## 枚举语义（票 #6）

- **排序在后端**：名称（自然序、忽略大小写）/ 修改时间 / 类型（扩展名）/ 大小。目录永远排在文件之前，升降序只作用于组内；缺失值（无时间戳、目录无大小）恒排末尾。
- **分页**：`offset + limit`（上限 `MAX_PAGE_SIZE`）；`nextOffset` 为 `null` 表示已到末尾。前端只按可见窗口请求，最多缓存 8 页（1600 条）。
- **快照指纹**（票 #70）：`DirListingPage.revision` 是这份排序快照的内容指纹（按序的条目 id + 种类，64 位哈希、16 位十六进制）。同一份快照的每一页相同，目录内容真的变了才变；前端据此拒绝「同一 generation 内不同源」的页，避免 `total` 抖动（#34 第 5 项）。
- **缓存**：后端按「根 + 片段 + 排序」保留最近 4 个完整排序结果（连指纹一起），以目录 mtime 失效；前端翻页与返回上级不重复扫描。
- **条目 id**：M0 是「根 + 片段 + 名称」的稳定哈希，目录内唯一且不可解析；前端只把它当选择键，不还原路径。
- **链接条目**（票 #132）：`EntrySummary.isSymlink` 是独立标记；`kind` 按链接**指向的目标**决定，junction / 目录符号链接因此是 `directory`，双击进入目标目录。删除只作用于链接本身（链接可进回收站、可撤销），复制跟随目标内容并用 canonicalize 环检测自引用。
- **导航**：进入子目录时前端只把 `EntrySummary.name` 追加为片段（M0 尚无 `.lnk` 显示名与磁盘名分离）；将来做显示名解析时必须新增独立的片段字段。
- **面包屑 / 侧栏**：点击层级或快速访问项时只截取/透传已有的 `DirTarget`，不构造新路径；快速访问项由 `BrowserHome.quickAccess` 下发，前端只做 i18n 与高亮。
- **地址栏**（票 #7 / #55）：`resolve_navigation_target` 是唯一接收用户输入文本的入口——输入原样转发，解析、盘符/UNC 判定与目录存在性检查都在 Rust；返回的仍是 `DirTarget`，显示文本 `displayPath` 也由后端生成（`describe_navigation_target` 同理）。这不是「前端拼路径」：前端不构造、不假设分隔符，只展示后端给的字符串。相对路径不支持。
- **UNC 是一等根**（票 #55）：`\\server\share\...`（含 `\\?\UNC\server\share\...`）解析成 `unc-<十六进制>` 根标识 + 相对片段；标识由 `server\share` 小写归一后逐字节编码而来，纯 ASCII、可逆，同一共享只有一份标识（大小写不敏感）。`\` 与 `:` 不会出现在标识里——标识仍然不是路径。
- **根描述符**：`RootDescriptor` 带 `kind`（`drive` / `unc`），前端按 kind 选文案模板，不解析 `id`。UNC 根是用户临时敲进来的，启动根清单里没有它，所以 `NavigationTargetView.root` 会随每次导航结果下发根描述符，前端据此登记（会话内有效；跨重启的「最近 UNC 根」属持久化票 #73）。
- **启动参数**（票 #72 / #129）：`--open <path>` 与地址栏同一性质——Rust 用同一条 `roots::resolve_input` 解析出 `DirTarget`，经 `get_browser_home.initialTarget` 交给前端；参数写错只降级回默认首页并留诊断，不让应用打不开。多目录启动随 N 栏形态（#61）再做，当前只取第一个。`--no-entry-icons` 是性能度量开关（核心分页口径）：经 `AppState` 变成 WebView 初始化脚本，让前端不请求图标；它**不新增 IPC 命令、不改命令名 / 参数键 / DTO**，类型映射字形照常显示（ADR-0007）。

## 缩略图管线（票 #59）

- **请求只有不透明 id**：`EntryThumbnailRequest { entryId }`；没有路径、目录目标、名称片段，也没有扩展名 / MIME 字段——Shell 支持面（jpg / png / webp / gif / heic 等）由 Shell 决定，前端不判断。结果 `EntryThumbnail { entryId, width, height, rgba, isFallback }` 与图标同形但像素预算单列（ADR-0007）。
- **可见窗口按需**：`list_directory_page` 下发一页时，后端同时为页内非占位文件登记 id → 路径；前端只把虚拟器可见 id 交给 `get_entry_thumbnail`。滚出视口的 id 不再请求、不渲染；列表缩略图列默认关闭，核心分页口径（`--no-entry-icons`）下即便用户开启也不取图。
- **护栏复用**：与图标共用 `fs::image_support` 的可见登记表、按像素 LRU 与 #156 排队 / 执行分段超时 + 连续 3 次熔断；取图前用 `fs::paths::is_placeholder()` 二次核验，占位文件永不发起内容读取型取图。
- **无缩略图负结果**：Shell 明确没给位图时记负结果；`isFallback` 的条目前端渲染类型映射字形，不空块。负结果与像素分离：最小化 / 持续失焦只丢像素，回前台也不重试已知失败项。
- **事件**：`buddyx://thumbnails-invalidated` 下发 `"cleared"`（像素已清空，前端只丢展示表）或 `"restored"`（回到前台，前端按当前可见窗口重新取图）。不新增取图命令，事件不带路径。触发条件与 ADR-0006 有效度量会话（解锁 + 窗口可见 + 前台）互斥。

## 撤销与变更（票 #11）

- **删除进回收站**：`delete_entries` 走 `trash` crate；提交后立即返回 `OperationAccepted`，进度经 `buddyx://operation-progress` 推送，可用 `cancel_file_operation` 取消（票 #44）。回收站删除按 `DELETE_CHUNK_SIZE` 分批提交 Shell，取消在批边界生效、已删的不回滚。成功的条目登记为**一步**撤销，失败的跳过并汇总在进度快照里，部分完成仍可整体回滚。
- **撤销栈归属**：每窗口一个栈（窗口标签为键），同一窗口内标签页与分屏栏共享；默认 20 步、会话内有效、不跨重启（ADR-0003 补充决策）。超出容量丢弃最旧步骤。
- **可撤销的四类**：删除（回收站还原）、移动（反向移动）、重命名（改回原名）、新建文件夹（仅当仍为空时删除）。复制不产生撤销（ADR-0003）。
- **还原冲突**：原路径被占用时自动改名 `原名 (冲突恢复).扩展名`（仍撞则递增序号），并在 `UndoOutcome.renames` 回传改名清单，前端必须给出明显提示；绝不覆盖占用者。
- **撤销结果**：`{ kind, completed, skipped, failures, renames, state }`；`state` 是撤销后的栈状态，前端不必再单独查询。
- **失败分类**：`NOT_IN_TRASH`（回收站条目已被清空/手动删除）、`DIRECTORY_NOT_EMPTY`（撤销新建时目录里已有用户内容）新增于 `FailureKind`。
- **不夹带路径**：变更/撤销结果只有名称片段、计数与 i18n key；`contract_snapshot.rs` 有专门测试守这条。

## 同名冲突与覆盖暂存（票 #12）

- **探测先行**：粘贴前调 `probe_conflicts`，后端按真实路径逐个检查目标是否同名；前端只展示结果并收集用户决策（跳过 / 覆盖 / 保留两者 + 应用到全部），不接触路径。
- **冲突策略随请求提交**：`FileOperationRequest.conflictPolicy` 带 `default`（应用到全部）与 `overrides`（按条目 id）；缺省按 `skip`，兼容旧前端。
- **覆盖**：旧文件先 move 进磁盘暂存区（`%LOCALAPPDATA%\buddyx\staging`），再写新文件；写入失败时旧文件自动移回原位，绝不悬空。
- **网络目的地不暂存**（票 #55）：目的地介质是网络盘 / UNC 时，覆盖不搬旧文件进暂存区（跨卷备份 = 整份下载再上传），旧文件直接删除、该步撤销降级为不可撤销。这类提交必须带 `allowPermanentOverwrite: true`，否则后端拒绝并返回 `ipc.error.operation.needsPermanentConfirmation`；前端在冲突对话框里明示「旧文件不可恢复」并要求勾选确认后才置该位。判定按**目的地**介质，与删除的强确认口径一致（ADR-0003 介质例外）。
- **暂存预算前置**（票 #69）：`stage()` 之前按条目大小预估。单项超 512 MiB，或本次 Operation 累计将超 100 项 / 512 MiB 时**不暂存**，照常覆盖并把整步标记为不可撤销（终态 `undoDegraded=true`），本步已暂存的备份一并丢弃。绝不出现「登记后又被上限淘汰、旧文件先于新文件被删」。
- **暂存区参数**：100 项 / 512 MiB 双上限（FIFO 淘汰最旧）、30 天兜底清理、会话内有效（重启即清）。撤销步被挤出栈时同步丢弃对应备份；反过来，备份被暂存区淘汰时同步摘除/降级引用它的撤销步，保证 `canUndo` 不虚报、撤销不会报 `NOT_IN_STAGING`。
- **取消与失败**：覆盖过程中取消，已落地的条目先计数并登记撤销；未落地的条目若已暂存则把旧文件移回原位。写入失败时先清掉本次留下的半截目标文件再还原，还原失败至少留本地诊断，不静默吞错。
- **暂存区不可用**（`%LOCALAPPDATA%` 不可写）：应用正常启动，覆盖照常执行但整步 `undoDegraded=true`，启动不再 panic。
- **子树防线**：把目录复制/移动到它自己的子目录（含相等）在 `begin` 前整单拒绝，`CONTRACT_VIOLATION` / `ipc.error.operationDestinationInsideSource`。后端是唯一拼路径的一方，不能指望前端挡。
- **覆盖撤销**：`UndoKind = overwrite`；旧文件从暂存区移回，原位被占用则改名 `原名 (冲突恢复).ext` 并回传 `renames`，**新文件保留**。移动+覆盖合成一步撤销。
- **保留两者**：目标改名 `原名 (2).ext`（序号插在扩展名前），不碰暂存区。
- **不可回收介质**：`probe_delete_target` 返回 `permanent=true` 时前端弹强确认并明示「不可恢复」；确认后 `delete_entries` 带 `allowPermanent=true` 永久删除，不进回收站、不进撤销栈。未确认就提交 `allowPermanent=false` 会被后端以契约违规拒绝，绝不「先删了再说」。

## 大批量删除与撤销（票 #44）

- **删除与复制/移动同构**：`DeleteRequest.operation_id` 是必填的 Transaction 标识；提交后立即返回 `OperationAccepted { operationId, total }`，长耗时动作不占 IPC 线程。前端用同一个 `OperationPanel` 展示进度与取消入口，Esc 与面板按钮都走 `cancel_file_operation`。
- **取消粒度**：回收站删除按批提交 Shell（`DELETE_CHUNK_SIZE = 128`），取消在批边界生效——当前批删完即停，已删部分不回滚（GLOSSARY：失败条目跳过、不改变回滚粒度）。不可回收介质的永久删除逐条处理，取消粒度更细。
- **终态快照只推一次**：中间进度由执行器逐批 emit；终态等撤销步登记完（含降级判定）后由命令层统一 emit 一份带 `undoDegraded` 的快照。前端据此刷新撤销栈、列表与提示，避免「先看到完成再看到降级」的两份状态。
- **单步撤销内存上限**：`UNDO_STEP_MAX_BYTES = 4 MiB` / `UNDO_STEP_MAX_ITEMS = 20000`（谁先触发谁生效）。超限的撤销步**不入栈**，终态快照标 `undoDegraded=true`，前端提示「本次操作无法撤销」。上限适用于删除/移动/覆盖所有撤销步，不挤掉栈里已有步骤（GLOSSARY：一个 Operation 一步撤销的语义不变，只是超限那步不可撤销）。
- **大批量撤销实测**：1k / 10k / 100k 三档真实 IO 数据见 `docs/reports/大规模删除与撤销性能.md`；测试入口 `src-tauri/tests/undo_perf.rs`（ignored，本地手动跑）。

## 当前目录过滤与文件监听（票 #14）

- **过滤在后端**：`DirListingRequest.filter` 只是「要在名称里找的文本」，不是路径、不是索引。后端在当前目录的已排序结果上单趟匹配：大小写不敏感、空白分隔的多个词按「全部命中」，`total` 随之变成命中数；`None` / 空白等同于不过滤。
- **过滤不进缓存键**：目录内容与排序结果按「根 + 片段 + 排序」缓存，过滤只作用于下发前的这一页——否则每敲一个字符都会把 10 万条重扫一遍。过滤是 `O(n)` 但发生在后端、在阻塞线程池里，前端只拿一页。
- **长度上限**：`MAX_FILTER_LEN = 256`（字符数）；超限 `CONTRACT_VIOLATION` / `ipc.error.filterTooLong`，含 `\0` 判 `ipc.error.filterInvalid`。
- **只监听可见目录**：前端按可见栏（未分屏 = 活动栏）调 `set_watched_directories(targets)`，后端子线程用 `notify` 非递归订阅；清单外的订阅会被摘掉。同目录多栏去重后只订阅一次。
- **去抖**：一次突发（复制 100 个文件会打出成百上千个事件）在 250ms 窗口内按目录合并，前端最多收一次刷新；不重试、不轮询。
- **同目录最小间隔**（票 #74）：工作循环按目录记上次发出时刻；距上次不足 1000ms 的变化压到满 1000ms 再合并发一次，首次变化仍只等 250ms 去抖。持续写入（如下载进当前目录）不会每秒触发多次全量重扫。
- **事件**：`buddyx://directory-changed` 下发 `DirectoryChange { changed, degraded }`——只有逻辑目标，没有路径、没有事件明细。前端按目标匹配标签刷新，保留过滤词与滚动位置；同目录刷新只换代重拉可见窗口，不清缓存页、不显示加载态（票 #74）。
- **断连降级**：网络盘断连、路径打不开时订阅失败只进 `degraded`，前端状态栏提示「自动刷新已暂停」，列表与手动操作照常；重新进入目录或按 Ctrl+R（手动刷新，票 #34）才会再次尝试订阅。命令是异步 + `spawn_blocking`，订阅阻塞不会冻结 UI。
- **上限**：同时监听 ≤ `MAX_WATCH_TARGETS`（8）个目录，超限 `ipc.error.watchTargetLimit`。

## 隐藏 / 系统条目（票 #232）

- **默认对齐 Explorer**：`DirListingRequest.showHidden=false`（缺省）时 hidden 与 system 属性条目都不列出；`true` 只放行 hidden——「隐藏受保护的操作系统文件」二级开关属 #299，system 恒隐藏。
- **过滤在扫描期、排序前**：被隐藏条目根本不进快照，`total` / `revision` / 行号都只描述用户看得到的清单。可见性进缓存键（同一目录的两种口径是两份快照），名字级补丁按各自口径逐份判定。
- **视图口径随请求走**：`showHidden` 由前端按应用偏好在每次枚举与 `ViewRange` 里显式下发，后端不读全局设置；开关变化走 setSort 同款换代重拉，选区与分页窗口一起作废。
- **preferences**：`AppPreferences.showHidden` 默认 `false`，`serde(default)` 保证旧配置平滑升级。

## 选区意图（票 #33）

- **为什么需要**：前端只持可见窗口（ADR-0005），Ctrl+A、Shift+End、跨页 Shift 点击产生的选区绝大多数行**根本没加载**；逐条回传 `OperationEntry` 等于静默丢掉它们，用户看到「全选 10 万条」，实际只删了几个。这时前端改为描述「当前视图的第几行到第几行」。
- **两种表达，二选一**：`FileOperationRequest` / `DeleteRequest` 的条目要么是显式 `entries`，要么是 `range: ViewRange { start, end, expectedTotal, expectedRevision, sort, filter? }`。两者都不给是 `ipc.error.operationEmpty`，都给是 `ipc.error.rangeInvalid`。
- **前端规则**：选区覆盖的页全在缓存里 → 照旧发 `entries`（行为零变化）；跨未加载页 → 只发 `range`。剪贴板与跨栏拖拽载荷同样是二选一（`entries` 为空、`range` 有值）。
- **行号只在同一视图下有意义**：`range.sort` / `range.filter` 是选区所依据的排序与过滤词，后端用它们取**同一份**排序结果；`start`/`end` 在命中集上计数（有过滤词时不是全量位置）。
- **乐观并发守卫**：`expectedTotal` 与 `expectedRevision` 都要对得上（票 #70）。后端提交时**跳过缓存、强制重扫**，用新快照的指纹比对；不符即整单拒绝，`NOT_FOUND` / `ipc.error.selectionExpired`；前端刷新列表（连带清空选区）并提示重选。**绝不按过期行号动手**。
  - 只比条目数挡不住「删一个、建一个」：数量不变、行号整体错位，会静默删掉错误的文件。指纹只在内容真的变了才变，缓存淘汰后重扫不会误拒。
  - 一次 Operation 多一次目录扫描（10 万项 ≤150ms）远小于操作本身；这条路径也不再受「缓存只看目录 mtime」影响（#39 P2-3）。
- **前端页的同源性**：同一 generation 内首个到达的页决定 `revision`，此后不同源的页一律丢弃（监听事件触发的刷新收口；监听已 `degraded` 时前端直接 dispatch refresh）。
- **红线未变**：`ViewRange` 只有行号、排序、过滤词与指纹，没有路径字段；解析在 Rust 侧用 `fs::listing` 的完整排序快照完成（`ListingService::resolve_range`），整目录清单不过 IPC。`contract_snapshot.rs` 有专门测试守「区间请求不带 path 字段」。
- **i18n**：新增 `ipc.error.selectionExpired`、`ipc.error.rangeInvalid`，前端提示 `browser.notice.selectionExpired`。

## 拖拽句柄（票 #206）

- **路径只在 Rust 出现一次**：外部拖入由 `WindowEvent::DragDrop` 在 Rust 侧接住（lib.rs 挂窗口事件），`fs::drag::DragPathRegistry` 把路径立即换成不透明句柄 `d<序号>:<8 位十六进制>`；前端只见 `buddyx://drag-in-summary` 摘要事件（句柄清单 + 数量 + 展示名 + 含目录 / 跨卷 + 落点 + 建议效果）。展示名由 Rust 取 `file_name` 生成（上限 `DRAG_SUMMARY_NAME_LIMIT`），前端不做字符串切割——这是 §7 的既有口径（同 `NavigationTargetView.displayPath`），不需要规范豁免（票 #201 决策点 3）。
- **注册表语义**：按窗口标签隔离（句柄不得跨窗口使用）；单窗口容量 `DRAG_REGISTRY_CAPACITY`（4096），LRU 淘汰最久未用；每个句柄带注册时的种类 / 大小 / 修改时间指纹。反查时逐条复核指纹：路径被改名 / 替换 / 删除的旧句柄判 `NOT_FOUND` / `ipc.error.dragHandleExpired`，绝不指向错误文件；形状非法（路径样式字符串混进清单）在契约层判 `CONTRACT_VIOLATION` / `ipc.error.dragHandleInvalid`。
- **落盘管线**：`DropPathsRequest { operationId, destination, handles, effect }`；反查在阻塞线程池逐个 stat，落点必须是真实目录（否则 `ipc.error.dropTargetInvalid`）。反查成功后走与 F5 完全相同的 `launch_operation` 共用管线——进度 / 取消 / 撤销行为与复制/移动一致。冲突策略按 #207 拍板固定「跳过并汇总」，没有逐项对话框，也因此没有冲突策略与网络强确认字段。
- **整单拒绝的两种防线**：落点落在任一拖入目录之内（含相等；junction 物理包含也算）判 `ipc.error.operationDestinationInsideSource`（同复制管线的子树防线）；拖到来源目录本身（Explorer → 同一目录）按拍板**静默忽略**——回执 `total: 0`，不产生任何 Step。
- **语义口径**（票 #207 拍板）：拖入默认复制、`Ctrl` 反转为移动；跨卷时 `Ctrl`+移动仍按复制处理；`DragEffect` 只有 `copy` / `move` 两个变体。对外拖出的 `start_drag`（OLE `CF_HDROP`，只声明 COPY）属于票 #205，将复用同一注册表。
- **前端接线（票 #225）**：Rust 在 `DragDropEvent::Over` / `Leave` 旁转发 `buddyx://drag-over`（`DragOverNotice { position: 物理像素 | null }`，null=离开）；前端换算逻辑坐标后按 `[data-pane-tab-id]` 矩形命中测试——命中栏做落点高亮，`drag-in-summary` 落点未命中任何栏即忽略不调 `drop_paths`。`Ctrl` 按下态由前端全局跟踪（keydown/keyup + blur 清零），drop 时刻判定 effect；跨卷归一仍由 `drop_paths` 管线处理。

## 改契约的流程

1. 先改 Rust 权威定义（结构、字段、枚举、上限）。
2. 跑 `pnpm test:rust`——快照测试会红，把 fixture 按新形状对齐（这是**主动决策**，不是「让测试变绿」）。
3. 同步 `src/ipc/contract.ts`。
4. `pnpm test` 必须绿；漏改 TS 镜像时它会红，这是这道锁的意义。
5. 顺手看一眼 i18n：`IpcError.messageKey` 用的 key 要在 `src/i18n/locales/*.json` 里有对应文案。票 #37 起 `pnpm test` 机器守这条：Rust 源码与契约 fixture 里的 `ipc.error.*` 必须同时有 zh-CN / en-US 文案，漏一边就红。

## 红线

- **请求只描述意图**：`DirTarget { rootId, segments }`——后端发放的根标识 + 相对名称片段。任何完整路径字段（`path` / `fullName` / `absolutePath`）都禁止出现；`contract_snapshot.rs` 有测试专门守这条。
- **前端不拼路径、不假设分隔符**：片段里出现 `/`、`\`、`:`、`..` 一律被 `DirListingRequest::validate()` 判为契约违规。
- **分页是硬约束**：`limit` 上限 `MAX_PAGE_SIZE`（500），没有「一次拉全目录」的 API（ADR-0005 架构红线）。过滤同理：筛选也在后端，前端不为了「输入即筛」把整目录拿下来。
- **错误不带路径**：`IpcError` 只有 `code` + `messageKey` + 非路径类 `params`；原始系统错误与绝对路径只进本地日志。
- **条目只有不透明 id**：`EntrySummary.id` 是后端铸造的，后续操作前端回传 id，不回传路径。
- **文件操作只传逻辑目标**：`FileOperationRequest` 带 source / destination 两个 `DirTarget` 与条目 `{id, name}`（或等价的视图行号区间，见「选区意图（票 #33）」）。`name` 是后端下发的**单个名称片段**（不是路径），后端用 `validate_segment` 校验后拼路径；前端不知道文件在哪。
- **条目 id 验伪（无会话状态）**：id 是「根 + 片段 + 名称 + 种类」的确定性哈希（`fs/listing.rs::mint_entry_id`）。变更请求由后端按**磁盘真实种类**重算 id 比对：与重算值不符判 `CONTRACT_VIOLATION`（`ipc.error.entryMismatch`），条目已不在盘上判 `NOT_FOUND`（`ipc.error.entryHandleExpired`），前端重新枚举即可。原「句柄注册表」（FIFO 容量 2 万）已于 2026-11-30 退役——10 万目录的全量扫描会把注册表冲到只剩尾部，前段条目永远不可操作。
- **进度事件**：`buddyx://operation-progress` 下发 `OperationProgress`；与 `get_operation_progress` 共用同一形状。错误分类 `FailureKind` 与 i18n key 都在契约里，失败记录**不带路径**（占用进程只给可执行文件名）。
- **失败明细有界**（票 #140）：`OperationProgress.failures` 最多 `MAX_PROGRESS_FAILURES = 200` 条，
  `failed` 仍是全部失败条目数；前端用 `failed - failures.length` 显示「另有 N 项」，面板自身也按
  同一上限截断渲染。契约形状未变，快照夹具无需改动。
- **目录子项失败汇总**（票 #138）：目录复制的子项级失败逐条计入 `failed` 与明细，名称带目录
  层级（`目录\子文件` 形态）；部分成功的目录仍按完成计数，因此 `completed + failed` 可能超过
  `total`（前端百分比与差额展示已夹持非负）。全部子项失败才升级为条目失败；移动没有子项级
  语义（跳过会在源删除里丢数据），仍按条目级失败收场。
- **降级覆盖原子替换**（票 #139）：无备份覆盖的文件先写同目录 `<名称>.buddyx-tmp` 再 rename
  原子替换，失败清 tmp、旧文件不动；移动覆盖文件→文件为单步 rename 替换。目录保持先删后写
  （强确认不可恢复语义，票 #55）。跨盘移动「复制成功、源删除失败」改报成功 +
  `ipc.error.operation.sourceLeftBehind` 残留明细（completed +1、failed +1），不再整条报假失败。
- **终态事件丢失兜底**（票 #140）：终态快照在后端登记表保留 30s（下次登记/查询时清理过期的），
  前端订阅正常时也每 10s 对账一次进行中的操作。事件丢一条不会让指纹永久占用；超期后
  `get_operation_progress` 才返回 `null`。
- **监听事件**：`buddyx://directory-changed` 下发 `DirectoryChange`，同样只有逻辑目标；`contract_snapshot.rs` 有测试守「不带 path / 不带盘符」。
- **Transaction 状态**：部分成功+部分跳过为 `partiallyCompleted`（ADR-0003）；撤销栈归属与语义见「撤销与变更（票 #11）」，事件只承担进度与终态。
