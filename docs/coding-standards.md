# BuddyX 编码规范

> 本文件是 code-review「Standards 轴」的唯一依据。
> 适用范围：本仓库全部 Rust（`src-tauri/`）与 TypeScript/React（`src/`）源码。
> 来源：Rust 官方 Style Guide、TypeScript 官方 Do's and Don'ts、Git Style Guide，以及本仓库 ADR-0001~0005 与票图约束。

## 1. 总则

- **清晰优先于简短**：命名和结构的明确性比少写代码重要。
- **机器能判的交给机器**：格式与惯用法由 rustfmt / clippy / ESLint / Prettier 裁决，人工不重复劳动（见 §5）。
- **与 ADR 冲突时以 ADR 为准**：本文不重新拍板已关闭的决策；发现冲突应先在 issue 提出，再改本文。
- **术语对齐 `GLOSSARY.md`**：使用 Operation / Transaction / Undo Scope / 占位文件，避免同义漂移。

## 2. 通用约定

- 源码文件统一 UTF-8 无 BOM、LF 换行（提交内容为 LF；Windows 下 checkout 行尾由 Git 配置决定，代码内不做行尾假设），文件末尾保留一个换行。
- 禁止行尾空白、禁止无意义的空提交、禁止提交调试打印（`println!` / `console.log`）进主路径。
- 每个提交是单一逻辑变更；提交信息遵循 Conventional Commits（见 §9）。
- **临时产物不进仓库**：`.scratch/` 一次性产物、TEMP 残留、仓库根散落文件的判定与清理口径见 `AGENTS.md`「临时文件纪律」（唯一真相源，本文不重复规则）；收口时跑 `tools/dev/clean-temp.ps1` 核销。
- 禁碰 alpha：Tauri 3、Vite 预览版一律不引入（ADR-0001）。

## 3. Rust 规范

### 3.1 命名

| 条目                                     | 约定                   | 示例                             |
| ---------------------------------------- | ---------------------- | -------------------------------- |
| 类型 / 枚举变体                          | `UpperCamelCase`       | `FileEntry`, `UndoScope`         |
| 结构体字段 / 函数 / 方法 / 局部变量 / 宏 | `snake_case`           | `entry_id`, `read_dir_entries()` |
| 常量 / 不可变 static                     | `SCREAMING_SNAKE_CASE` | `MAX_PAGE_SIZE`                  |
| 模块文件名                               | `snake_case`           | `file_ops.rs`                    |

- 保留字冲突用原始标识符 `r#type` 或尾随下划线 `type_`，**禁止拼错绕过**（如 `krate`）。
- 避免 `#[path]` 注解，按模块自然布局组织。

### 3.2 格式化（rustfmt 强制，见 §5）

- 4 空格缩进，单行上限 100 字符；优先块缩进而非视觉对齐。
- 多行逗号分隔列表末尾加 trailing comma；项与语句之间留 0 或 1 个空行。
- 单一 `#[derive(...)]` 属性，不拆成多行重复 derive。
- 不手写字面量对齐来「美化」——`cargo fmt` 说了算。

### 3.3 错误处理

- 用 `Result<T, E>` 与 `?` 显式传播；**库代码禁 `unwrap()` / `expect()`**，例外仅限：测试代码、启动期不可恢复失败、已证明的不变量（需就近注释说明）。此条属人工评审项：`clippy::unwrap_used` / `expect_used` 是 restriction lint，票 0d 的 `-D warnings` 默认不覆盖，不由机器免审。
- 可预期的用户输入 / 文件系统错误不得用 `panic!`；IPC 命令对前端返回结构化错误，不暴露绝对路径细节。
- `match` 的 `Err` 分支必须处理或显式转换，禁止静默吞错。
- 错误类型：领域内部用 `thiserror` 定义枚举，跨层聚合用 `anyhow`。
- 文件操作失败须保留足够上下文（后端错误对象内部记录路径 + 操作名 + 错误源）供本地诊断，但路径不得回传前端、不得进入遥测（见 §6）。

### 3.4 注释密度

- 优先行注释 `//`，`//` 后一个空格，注释是完整句子（首字母大写、句末句号）。
- 公共 API（pub 函数 / 类型 / 模块）必须有 `///` doc comment：说明目的、参数含义、返回与错误语义；模块 / crate 级用 `//!`。
- 注释解释 **why**（非显然的决策、权衡、坑），不复述代码在做什么。
- 纯注释行 ≤80 字符（或该缩进下 100 字符上限，取较小者）。
- 标签统一：`TODO:` / `FIXME:` / `NOTE:`，不带作者名和日期。

### 3.5 测试组织

- 单元测试用 `#[cfg(test)]` 就近写在同文件 `mod tests`；跨模块 / 端到端用 `tests/` 目录。
- 测试名描述行为：`deleting_to_recycle_bin_is_undoable_when_target_exists`。
- 文件系统相关测试使用真实临时目录，禁止用合成 mock 替代真实 IO 行为（ADR-0003 的四个 Transaction 场景须各有覆盖）。
- 测试不依赖执行顺序、不共享可变全局状态。

## 4. TypeScript / React 规范

### 4.1 命名与类型

| 条目                      | 约定                                                          | 示例                             |
| ------------------------- | ------------------------------------------------------------- | -------------------------------- |
| 变量 / 函数               | `camelCase`                                                   | `entryList`, `openEntry()`       |
| 组件 / 类型 / 接口 / 枚举 | `PascalCase`                                                  | `BreadcrumbBar`, `EntryKind`     |
| 常量                      | `UPPER_SNAKE_CASE`                                            | `DEFAULT_PAGE_SIZE`              |
| 文件                      | 组件 `PascalCase.tsx`，hooks `useXxx.ts`，工具 `camelCase.ts` | `TabStrip.tsx`, `useDaemonWs.ts` |

- 使用 `number` / `string` / `boolean` / `symbol` / `object`，**禁用包装类型** `Number` / `String` / `Boolean` / `Symbol` / `Object`。
- **禁用 `any`**（迁移期除外），未知类型用 `unknown` 并收窄；回调忽略返回值用 `() => void`；能用联合类型就不写重载堆叠。
- 泛型参数必须被使用；`strict` 模式全开，禁止 `@ts-ignore` 作为常规手段。

### 4.2 格式化（Prettier + ESLint 强制，见 §5）

- 2 空格缩进（以 Prettier 配置为准），禁止手工对抗格式化结果。
- react-hooks 与 react-compiler 插件报错即修，不靠 `eslint-disable` 绕过（确有必要须注释说明理由）。

### 4.3 错误处理

- `async` 调用必须 `await` 或显式 `.catch`，禁止悬空 Promise；禁止空 `catch {}`。
- IPC 调用统一经过错误边界，向用户展示 i18n 文案，不直接渲染后端的原始错误消息。
- 组件级错误用 ErrorBoundary 兜底，避免整窗白屏。

### 4.4 注释密度

- 公共函数 / 自定义 hook 用简短 JSDoc 说明契约；组件内部只对非显然行为写注释。
- 标签与 Rust 一致：`TODO:` / `FIXME:` / `NOTE:`。
- 禁止被类型系统或 lint 覆盖的废话注释（如 `// 设置 count`）。

### 4.5 测试组织

- Vitest + React Testing Library；测试文件就近 `*.test.ts(x)` 或 `__tests__/`。
- `describe` / `it` 描述可观察行为，不测实现细节。
- 涉及 IPC 契约的测试以 Rust 端真实行为为准，禁止用合成 mock 冒充后端来「通过」测试。

## 5. lint 已覆盖项免人工评审（避免双头标准）

**人工评审只看机器管不了的**：语义正确性、架构与 ADR 一致性、边界条件、命名意图、注释密度（§3.4）、安全红线（§6/§7）、依赖选择（`unwrap` 等 restriction lint）、测试是否覆盖真实行为。

| 工具                 | 覆盖项（人工免审）                                                                                                                                     | 门禁                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `cargo fmt`          | Rust 缩进 / 列宽 / 换行 / trailing comma / 属性格式                                                                                                    | `cargo fmt --check`                               |
| `cargo clippy`       | Rust 惯用法 / 常见逻辑错误 / 性能陷阱                                                                                                                  | `cargo clippy --all-targets -- -D warnings`       |
| ESLint 9 flat config | TS/React 代码规则、react-hooks、React Compiler 规则（`eslint-plugin-react-hooks` v7 内置；`eslint-plugin-react-compiler` 仍是 RC，按 ADR-0001 不引入） | pre-commit（staged）+ PR CI lint job              |
| Prettier             | TS/TSX/JS/JSON/CSS/MD 排版                                                                                                                             | pre-commit（staged，自动写回）+ CI `format:check` |
| `tsc --noEmit`       | 类型错误                                                                                                                                               | pre-push + PR CI lint job                         |
| `perf-check.ps1`     | 空闲内存 ≤130MB（预警 120MB，ADR-0006）/ 冷启动 ≤1.5s（ADR-0005 口径）                                                                                 | 本地 `pnpm perf:check`；CI 只跑宽松冒烟           |

- 上表覆盖项由票 #5（0d，lint/CI 基线）统一维护；**表中条目即人工免审边界**，§3.2 / §4.2 的格式条款只是对同一规则的意图说明，不构成第二套标准。
- **警告即错误**：clippy 用 `-D warnings`，ESLint 用 `--max-warnings=0`，且未使用的 `eslint-disable` 指令直接报错。警告债不滚雪球。
- 明确不在机器覆盖内的条款（如 §3.3 的 restriction lint、§3.4 的注释密度）才进入人工评审，不存在「既非机器判、又不人工判」的悬空规则。
- 若人工规范与 lint 配置冲突，**以 lint 实际配置为准**，并同步修订本文（防止规范与 CI 自相矛盾）。
- 修改 lint 配置需在 PR 中说明并同步更新本文对应条目。

## 6. React 安全红线

- **禁 `dangerouslySetInnerHTML`**：任何情况下不把字符串当 HTML 注入渲染。
- **`.lnk` / `.url` 解析目标后再展示**：快捷方式的文件名与目标分离；前端只展示后端已解析、已校验的显示名与跳转目标，禁止直接把原始文件名当可点击链接或路径渲染。解析在 Rust 后端完成。
- **外链跳转前确认**：调用 `shell.open` 打开外部 URL / 文件前弹出明确确认（含目标预览），禁止静默跳转。**文件管理器例外（票 #188）**：双击 / Enter / 右键「打开」是用户对单个条目的显式意图，文件条目直接交给系统默认动作（`ShellExecuteW`，不二次确认）；`.url` 外链与「无关联程序时改选程序」仍需确认。
- URL scheme 采用白名单（至少 `http` / `https`），禁止把用户输入或后端未净化字符串直接拼为 URL。
- 文件路径与文件内容不得进入遥测、日志上报或错误文案；后端错误对象内部可记录路径用于本地诊断（§3.3）。错误信息按 §4.3 脱敏。
- **例外（票 #7）**：地址栏的规范化路径文本由 Rust 后端生成（`NavigationTargetView.displayPath`），只用于地址栏展示、用户复制与输入往返；不进入遥测或错误文案，前端不自行拼接（见 `docs/ipc-contract.md`）。

## 7. 路径红线（前端不拼路径）

- **前端不拼接任何完整路径**：只向 IPC 传逻辑标识（条目 id / 相对片段 + 根目录 id）与操作意图。
- 路径处理（join / normalize / 扩展名 / 盘符 / UNC / 占位文件判定）全部在 Rust 后端，用 `std::path::Path` / `PathBuf`，禁止字符串拼接路径。
- 前端不假设分隔符（`/` 与 `\`），不对路径做「看起来是相对路径」的推断。
- IPC 命令接收的是意图，不是路径字符串；后端负责越界（`..`）、非法盘符、UNC 与占位文件（ADR-0002）的校验。
- 路径相关逻辑必须有 Windows 真实路径测试（含 UNC 与中文路径）。

## 8. 架构红线（与 ADR 一致）

- **10 万条目不得全量进前端内存 / 过 IPC**：后端分页枚举，前端只持可见窗口（ADR-0001 / ADR-0005）。写代码时不得引入一次性 `list_dir` 全量返回的 API。
- 撤销语义遵循 GLOSSARY 与 ADR-0003：**Transaction 是撤销的最小回滚粒度**（一次撤销回到该 Transaction 开始前的状态）；一个 Operation 可含多个条目，Transaction 边界四场景按 ADR 处理；Undo Scope 会话内、每窗口独立、默认 20 步。
- 不建任何索引数据库；全盘搜索 v1 不做。
- 右键菜单全自绘，不消费第三方 Shell 扩展（ADR-0002）。
- 性能预算口径见 ADR-0005；硬门禁只在本地固定环境度量，CI 只跑宽松冒烟。

## 9. Commit 规范

- Conventional Commits：`type(scope): 简短描述`，例如 `feat(ipc): add paginated directory listing`。
- 常用 type：`feat` / `fix` / `docs` / `refactor` / `test` / `chore` / `perf`；scope 建议 `ipc` / `ui` / `fs` / `undo` / `ci` / `docs`。
- CHANGELOG 由 git-cliff 自动生成（`cliff.toml` 按 scope 分节；tag 推送触发 `release.yml`，产物挂 Release 资产），不手写，也不把 CHANGELOG.md 提交进仓库。
- 一票一 PR，squash merge；PR 标题遵循同一格式。

## 10. 本文的维护

- 规范随 lint 配置、ADR 与票图演进而更新；任何改动走 PR 并在描述中说明来源。
- 发现本文与代码或 ADR 不一致时，先提 issue 再改，不在评审中口头放宽。

---

_来源：Rust 官方 Style Guide（格式化 + advice.md 命名约定）、TypeScript 官方 Do's and Don'ts、Git Style Guide；项目特定红线取自 ADR-0001~0005、GLOSSARY 与票 #2 / #5 验收标准。_
