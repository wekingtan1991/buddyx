//! IPC 契约：前端与本机后端之间唯一的类型边界。
//!
//! 权威定义在本模块，`src/ipc/contract.ts` 只是镜像。任何字段增删改都必须
//! 同步三处：本模块、TS 镜像、`tests/fixtures/` 下的契约快照。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// 单页最多下发的条目数。分页是架构红线（ADR-0005）：不允许一次拉全目录。
pub const MAX_PAGE_SIZE: u16 = 500;

/// 前端不带页大小时的缺省值。
pub const DEFAULT_PAGE_SIZE: u16 = 200;

/// 相对层级深度上限，防御异常请求构造超长链。
pub const MAX_SEGMENT_DEPTH: usize = 64;

/// 单个名称片段的字符上限（Windows 单路径组件上限 255）。
const MAX_SEGMENT_LEN: usize = 255;

/// 过滤词的长度上限（字符数，票 #14）。
///
/// 只为防御超长载荷；过滤只在后端当前目录的已排序结果上做子串匹配，
/// 不解析路径、不建索引。
pub const MAX_FILTER_LEN: usize = 256;

/// 根标识的长度上限，仅为防御性约束（正常标识形如 `drive-local`）。
///
/// UNC 根的标识要把 `server\share` 编码进标识本身（见 `fs::roots`）：服务器名
/// 最长 253 字符、共享名最长 80 字符，UTF-8 逐字节十六进制编码后最坏约 670
/// 字符。上限放宽到 1024 只为容纳这一种形态，其余字符集约束不变——标识里
/// 仍然不允许出现任何分隔符。
const MAX_ROOT_ID_LEN: usize = 1024;

/// 覆盖暂存区的条目数上限（票 #12 定稿）。
pub const STAGING_MAX_ITEMS: u32 = 100;

/// 覆盖暂存区的总字节上限（票 #12 定稿，512 MiB）。
pub const STAGING_MAX_BYTES: u64 = 512 * 1024 * 1024;

/// 暂存条目超过多少天未被撤销则清理（长会话兜底，票 #12 定稿）。
pub const STAGING_MAX_AGE_DAYS: u64 = 30;

/// 单步撤销的估算字节上限（票 #44）。
///
/// 一步撤销携带全部反向条目（删除 10 万条 ≈ 20MB），20 步就能把内存打穿。
/// 超过这个上限这一步降级为「不可撤销」，不进撤销栈；估算方法见
/// `undo::stack::UndoStep::estimated_bytes`。
pub const UNDO_STEP_MAX_BYTES: usize = 4 * 1024 * 1024;

/// 单步撤销的条目数上限（票 #44）；与字节上限谁先触发谁生效。
pub const UNDO_STEP_MAX_ITEMS: usize = 20_000;

/// 进度快照携带的失败明细条数上限（票 #140）。
///
/// `failed` 仍是全部失败条目数，明细只留前 200 条：否则 10 万项全失败时
/// 每条目边界都要克隆一份持续增长的清单，终态快照也有数十 MB。
pub const MAX_PROGRESS_FAILURES: usize = 200;

/// 分页列举请求：只承载「哪个根 + 哪些相对片段 + 第几页 + 怎么排 + 过滤词」。
///
/// 契约红线（coding-standards §7）：这里没有、也不允许出现完整路径字段。
/// 前端只描述意图；拼路径、判盘符与 UNC 全由后端完成。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirListingRequest {
    pub target: DirTarget,
    pub page: PageRequest,
    pub sort: SortSpec,
    /// 当前目录的实时过滤词（票 #14）。
    ///
    /// 只是「要在名称里找的文本」，不是路径：后端在已排序结果上做
    /// 大小写不敏感的子串匹配（空白分隔的多个词按「全部命中」处理），
    /// 不建索引、不递归子目录。`None` / 空白表示不过滤，旧前端不带该字段
    /// 时同样按不过滤处理。
    #[serde(default)]
    pub filter: Option<String>,
    /// 「显示隐藏文件」开关（票 #232），属于视图口径而非导航目标。
    ///
    /// `false`（默认）对齐 Explorer 出厂默认：hidden 与 system 属性的条目
    /// 都不列出；`true` 只放行 hidden，受保护的操作系统文件（system）仍不
    /// 列出——放开二级口径属 #299。口径随请求显式传入，后端不读全局设置，
    /// 缓存键因此也不会被别的窗口的设置污染。
    #[serde(default)]
    pub show_hidden: bool,
}

/// 枚举目标：后端发放的根标识 + 相对片段，永远不是拼接好的路径。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirTarget {
    /// 根标识（如 `drive-local`），由后端根注册表解释。
    pub root_id: String,
    /// 相对根的名称片段；逐段拼接由后端完成，前端不假设分隔符。
    pub segments: Vec<String>,
}

/// 后端发放的浏览根（盘符根 / UNC 共享根，票 #55）。
///
/// `label` 是语言无关的技术标签（如 `C:`、`\\nas\share`），界面文案由前端按
/// i18n 模板包装；`kind` 决定用哪条模板——盘符根要加「本地磁盘」前缀，
/// UNC 根本身就是完整地址，不再包装。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootDescriptor {
    /// 根标识，形如 `drive-c` / `unc-<编码>`，是请求里唯一允许出现的根引用。
    pub id: String,
    pub label: String,
    /// 根的种类；前端据此选择展示文案，不解析 `id`。
    pub kind: RootKind,
}

/// 浏览根的种类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RootKind {
    /// 本地盘符根，如 `C:\`。
    Drive,
    /// UNC 共享根，如 `\\server\share`（票 #55）。
    Unc,
}

/// 启动信息：可用根 + 默认打开的目录 + 侧栏快速访问项。
///
/// `initial_target` 为 `None` 表示系统没有可浏览的根（例如盘符探测失败），
/// 前端据此展示空状态而不是猜一个不存在的目录。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserHome {
    pub roots: Vec<RootDescriptor>,
    pub initial_target: Option<DirTarget>,
    pub quick_access: Vec<QuickAccessEntry>,
}

/// 侧栏快速访问项：后端给出展示文案 key 与逻辑目标，前端只负责翻译与点击。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuickAccessEntry {
    /// 稳定标识，供前端列表键与高亮比较使用。
    pub id: String,
    /// i18n key（如 `browser.sidebar.desktop`），文案由前端查表。
    pub label_key: String,
    pub target: DirTarget,
}

/// 地址栏命令的返回值：逻辑目标 + 后端生成的显示文本。
///
/// 显示路径必须由后端生成（coding-standards §7）：前端不假设分隔符，
/// 也不得从片段自行拼出完整路径。
///
/// `root` 是该目标所属根的描述符（票 #55）。前端在侧栏/面包屑里只需要它来
/// 决定展示文案——UNC 根是用户临时敲进来的，启动时的根清单里不会有它；
/// 随导航结果带回来，前端不必自己解析根标识（也就不会违反路径红线）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationTargetView {
    pub target: DirTarget,
    /// 目标所属的根；前端用它登记「访问过的 UNC 根」。
    pub root: RootDescriptor,
    /// 供地址栏展示的规范化文本，如 `C:\Users\示例 用户`。
    pub display_path: String,
}

/// 请求第几页、每页多少条。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageRequest {
    /// 从 0 开始的条目偏移。
    pub offset: u32,
    /// 本页最多条目数，取值 `1..=MAX_PAGE_SIZE`。
    pub limit: u16,
}

/// 排序意图：排序在后端完成，前端不做全量排序（票 #6）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SortSpec {
    pub key: SortKey,
    pub direction: SortDirection,
}

/// 排序键。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SortKey {
    Name,
    Modified,
    Kind,
    Size,
}

/// 排序方向。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SortDirection {
    Asc,
    Desc,
}

/// 应用级行高密度；档位对应 `App.css` 里的 `.density-*` 令牌覆盖。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DensityPreference {
    Compact,
    #[default]
    Comfortable,
    Spacious,
}

/// 应用级界面语言；标签就是 i18n 资源目录名。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum AppLanguage {
    #[default]
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en-US")]
    EnUs,
}

/// 应用级默认视图；只决定新启动时的初始视图，不约束会话内切换（票 #128）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ViewModePreference {
    #[default]
    List,
    Grid,
    Columns,
}

/// 写盘的应用级偏好：只有这七项，per-tab 会话态一律不在其中（ADR-0003）。
///
/// 标签页 / 分屏 / 选区 / 撤销栈属于 Undo Scope 与浏览会话状态，重启即丢；
/// 新增字段必须先过「不是会话态」这一关，并有测试锁死字段名集合。
/// 主题偏好已随单一暗色基准删除（票 #238 / #244）；旧配置里的 `theme` 键
/// 在 [`AppPreferences::from_store_value`] 剔除，不整份回默认。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppPreferences {
    pub density: DensityPreference,
    /// 新标签的初始排序；会话内表头排序仍可临时覆盖。
    pub default_sort: SortSpec,
    pub language: AppLanguage,
    pub sidebar_visible: bool,
    pub default_view: ViewModePreference,
    /// 海量小文件复制的并行 IO 段（票 #161）；新设置默认关闭。
    pub parallel_copy: bool,
    /// 列出 hidden 属性条目（票 #232）；受保护的系统文件不受它影响。
    ///
    /// 默认 `false` 对齐 Explorer 出厂默认；口径随每次枚举 / 选区请求显式
    /// 下发（[`DirListingRequest::show_hidden`] / [`ViewRange::show_hidden`]）。
    /// `serde(default)` 让旧版本写盘的偏好（没有该键）原样升级，不整份回默认。
    #[serde(default)]
    pub show_hidden: bool,
}

impl Default for AppPreferences {
    fn default() -> Self {
        Self {
            density: DensityPreference::Comfortable,
            default_sort: SortSpec {
                key: SortKey::Name,
                direction: SortDirection::Asc,
            },
            language: AppLanguage::ZhCn,
            sidebar_visible: true,
            default_view: ViewModePreference::List,
            parallel_copy: false,
            show_hidden: false,
        }
    }
}

/// 外部工具清单上限（票 #120 用户拍板：5 个）。
pub const MAX_EXTERNAL_TOOLS: usize = 5;

/// 参数模板的字符上限；只防御超长载荷，不解析路径。
pub const MAX_EXTERNAL_TOOL_TEMPLATE_LEN: usize = 512;

/// 外部工具清单条目（票 #120）：前端可见形状，**没有程序路径**。
///
/// `program_ref` 是后端铸造的不透明引用，指向 Rust 私有映射里的真实程序路径；
/// 前端只回传它来表达「用哪个程序」，路径永不越过 IPC 边界（§7）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExternalToolView {
    /// 不透明程序引用；形状由后端校验，前端不解析。
    pub program_ref: String,
    /// 用户填的显示名（菜单文案）。
    pub display_name: String,
    /// 参数模板，只允许 `{dir}` / `{file}` 两个受控占位。
    pub arg_template: String,
}

/// 选程序回执（票 #120）：Rust 侧弹对话框选文件，只回不透明引用 + 文件名。
///
/// 真实路径留在 Rust 私有映射，不进 IPC、不进 store 可见键（§7 / §6 目标分离）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PickProgramOutcome {
    pub program_ref: String,
    /// 仅文件名，不含目录；供菜单/设置页展示，不参与路径拼接。
    pub display_name: String,
}

/// 参数模板校验（票 #120）：只认 `{dir}` / `{file}` 两个受控占位。
///
/// 任何其它花括号组合都拒绝——避免用户写出 `{evil}` 这类占位却在展开时被
/// 当成特殊语义。模板本身不做 shell 解析，逐 token 展开成独立 argv。
pub fn validate_external_tool_template(template: &str) -> Result<(), IpcError> {
    if template.is_empty() || template.len() > MAX_EXTERNAL_TOOL_TEMPLATE_LEN {
        return Err(IpcError::contract_violation(
            "ipc.error.externalToolTemplateInvalid",
        ));
    }
    let bytes = template.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'{' => {
                let rest = &template[index..];
                if rest.starts_with("{dir}") {
                    index += "{dir}".len();
                } else if rest.starts_with("{file}") {
                    index += "{file}".len();
                } else {
                    return Err(IpcError::contract_violation(
                        "ipc.error.externalToolTemplateInvalid",
                    ));
                }
            }
            b'}' => {
                return Err(IpcError::contract_violation(
                    "ipc.error.externalToolTemplateInvalid",
                ));
            }
            _ => index += 1,
        }
    }
    Ok(())
}

/// 整份工具清单校验：上限 5 + 每条的引用 / 模板 / 显示名形状（票 #120）。
pub fn validate_external_tools(tools: &[ExternalToolView]) -> Result<(), IpcError> {
    if tools.len() > MAX_EXTERNAL_TOOLS {
        return Err(IpcError::contract_violation("ipc.error.externalToolsLimit")
            .with_param("max", MAX_EXTERNAL_TOOLS.to_string()));
    }
    for tool in tools {
        validate_external_tool_ref(&tool.program_ref)?;
        validate_external_tool_template(&tool.arg_template)?;
        if tool.display_name.trim().is_empty() {
            return Err(IpcError::contract_violation(
                "ipc.error.externalToolNameInvalid",
            ));
        }
    }
    Ok(())
}

/// 程序引用形状校验：`prog-<小写 hex>`，长度受限（不透明句柄，不含路径）。
pub fn validate_external_tool_ref(reference: &str) -> Result<(), IpcError> {
    let Some(hex) = reference.strip_prefix("prog-") else {
        return Err(IpcError::contract_violation(
            "ipc.error.externalToolRefInvalid",
        ));
    };
    if hex.is_empty()
        || hex.len() > 32
        || !hex
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(IpcError::contract_violation(
            "ipc.error.externalToolRefInvalid",
        ));
    }
    Ok(())
}

/// 启动外部工具请求（票 #120）：只带程序引用与当前目录/选中项的逻辑标识。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LaunchExternalToolRequest {
    /// 指向私有映射里的程序路径。
    pub program_ref: String,
    /// 当前目录：`{dir}` 占位解析成它对应的真实路径。
    pub target: DirTarget,
    /// 选中项：`{file}` 占位逐条解析成真实路径；空白右键时为空。
    #[serde(default)]
    pub entries: Vec<OperationEntry>,
}

impl LaunchExternalToolRequest {
    /// 校验只含逻辑标识：目标合法、条目合法、引用非空。
    pub fn validate(&self) -> Result<(), IpcError> {
        validate_external_tool_ref(&self.program_ref)?;
        validate_target(&self.target)?;
        validate_entries(&self.entries)
    }
}

/// 条目种类。junction / 符号链接按链接**指向的目标**归类（跟随链接），
/// 独立标记见 [`EntrySummary::is_symlink`]（票 #132）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EntryKind {
    Directory,
    File,
}

/// 单页结果中的条目摘要。刻意只有不透明 id 与展示字段，没有路径。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntrySummary {
    /// 后端铸造的不透明条目 id；后续操作前端只回传它。
    pub id: String,
    /// 展示用名称（可靠展示名由后端解析，如 `.lnk` 的目标分离）。
    pub name: String,
    /// 本地化展示名：`desktop.ini` 的 `LocalizedResourceName`，只对带只读 /
    /// 系统属性的目录给出（票 #162）。排序与过滤跟随它，改名 / 复制路径 /
    /// 其他路径操作仍用 `name`；无本地化名时为 `None`，前端渲染回退 `name`。
    pub label: Option<String>,
    pub kind: EntryKind,
    /// 目录为 `None`。
    pub size_bytes: Option<u64>,
    /// Unix 毫秒时间戳；取不到时为 `None`。
    pub modified_at_ms: Option<i64>,
    /// 云盘占位文件（GLOSSARY：内容仍在云端、本地只有元数据）。
    pub is_placeholder: bool,
    /// Windows junction / 符号链接：与目标种类独立，供展示标记与操作语义使用（票 #132）。
    pub is_symlink: bool,
}

/// 取图请求：按后端铸造的条目 id 取一张 Shell 图标（票 #14）。
///
/// 红线（coding-standards §7）：只有不透明 id——没有路径、没有目录目标、
/// 没有名称片段，前端连分隔符都不需要知道。后端从「可见页登记表」反解路径，
/// 登记表容量有限（见 `ICON_REGISTRY_CAPACITY`），不会把 10 万条全量装进去
/// （ADR-0005 / #101 的内存红线不回潮）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntryIconRequest {
    /// 后端铸造的不透明条目 id（`mint_entry_id` 产出的 16 位十六进制）。
    pub entry_id: String,
}

impl EntryIconRequest {
    /// 校验 id 形状：16 位十六进制，任何路径样式字符串一律契约违规。
    ///
    /// 这是「请求不带路径」的第二道闸：第一道是结构里根本没有路径字段，
    /// 第二道是 id 本身也不允许伪装成路径。
    pub fn validate(&self) -> Result<(), IpcError> {
        if self.entry_id.len() != 16 || !self.entry_id.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(IpcError::contract_violation("ipc.error.entryIdInvalid"));
        }
        Ok(())
    }
}

/// 取图结果：解码后的 RGBA8888 位图 + 降级标记（票 #14）。
///
/// 前端只缓存这份额位图的展示形态；Shell 原始字节与路径都不跨 IPC 持久驻留。
/// `is_fallback` 为 true 时 `rgba` 为空，前端继续渲染类型映射字形——绝不空块。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntryIcon {
    pub entry_id: String,
    /// 位图边长（像素）；降级时为 0。
    pub width: u32,
    pub height: u32,
    /// RGBA8888 像素（每行 `width * 4` 字节，自上而下）；降级时为空。
    pub rgba: Vec<u8>,
    /// 提取失败 / 无图标：前端回退到类型映射占位。
    pub is_fallback: bool,
}

/// Shell 小图标边长（像素），与 Explorer 列表视图同档。
pub const ICON_SIZE_PX: u32 = 16;

/// 图标解码位图 LRU 的像素预算（1,048,576 像素 = 4 MiB RGBA）。
pub const ICON_CACHE_MAX_PIXELS: usize = 1_048_576;

/// 可见页登记表的容量：只登记真正下发过的条目，不是整目录的全量句柄表。
pub const ICON_REGISTRY_CAPACITY: usize = 2048;

// ── 单文件预览（票 #338 Quick Look） ──────────────────────────────────────

/// 单文件预览的最大字节数（50 MiB）；超过按结构化 `tooLarge` 返回，不读内容。
pub const MAX_PREVIEW_BYTES: u64 = 50 * 1024 * 1024;

/// 文本预览的最大字节数（1 MiB）；超过则截断并置 `truncated`。
pub const MAX_PREVIEW_TEXT_BYTES: usize = 1024 * 1024;

/// 判型时读取的头部字节数；WebP / MP4 的魔数落在前 12 字节内。
pub const PREVIEW_SNIFF_BYTES: usize = 16;

/// 预览请求：只有后端铸造的不透明条目 id（票 #338）。
///
/// 与图标请求同形（§7）：没有路径、没有目录目标、没有名称片段。路径由后端
/// 从「可见页登记表」反解——该登记表由 `list_directory_page` 填充，与图标
/// 共用一份，不会为了预览再建一套全量句柄表（ADR-0005）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntryPreviewRequest {
    /// 后端铸造的不透明条目 id（`mint_entry_id` 产出的 16 位十六进制）。
    pub entry_id: String,
}

impl EntryPreviewRequest {
    /// 校验 id 形状：16 位十六进制，路径样式字符串一律契约违规。
    pub fn validate(&self) -> Result<(), IpcError> {
        if self.entry_id.len() != 16 || !self.entry_id.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(IpcError::contract_violation("ipc.error.entryIdInvalid"));
        }
        Ok(())
    }
}

/// 预览判型（票 #338）：**魔数判定，不信任扩展名**。
///
/// 顺序即渲染分工：图片进 `<img>`，音视频进原生 `<audio>/<video>`，文本进
/// Markdown 渲染器。`Unsupported` 表示魔数不认识（PDF 属二期）或二进制损坏；
/// `TooLarge` 是结构化状态而非错误——前端据 `kind` 显示文案，不走 toast。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PreviewKind {
    Image,
    Audio,
    Video,
    Text,
    TooLarge,
    Unsupported,
}

/// 单文件预览载荷（票 #338）。
///
/// `payload_base64` 是内联字节的 base64 文本，前端直接拼 `data:<mime>;base64,…`
/// 的 URL；不用 `Vec<u8>` 是为了避免 serde 把每个字节序列化成 JSON 数字，
/// 让 50 MiB 上限的载荷膨胀成几倍体积。`mime` 为空串表示载荷不可内联。
/// 名称片段由后端从登记表里的真实路径取，前端不切字符串（§7）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntryPreview {
    pub entry_id: String,
    /// 后端从路径 `file_name` 取的展示名（单个片段，不含路径）。
    pub name: String,
    pub kind: PreviewKind,
    /// data URL 用的 MIME（如 `image/png`）；非内联态为空串。
    pub mime: String,
    pub payload_base64: String,
    /// 文件真实字节数，前端展示用。
    pub size_bytes: u64,
    /// 文本超过 `MAX_PREVIEW_TEXT_BYTES` 时被截断。
    pub truncated: bool,
}

/// 拖拽句柄注册表的单窗口容量上限（票 #206）。
///
/// 长会话里反复拖拽也不允许注册表无界增长：超过容量按 LRU 淘汰最久未用的
/// 句柄。句柄只在「拖入摘要 → 用户确认落盘」的短窗口内有效，正常流程远够用。
pub const DRAG_REGISTRY_CAPACITY: usize = 4096;

/// 拖入摘要事件携带的展示名条数上限（票 #206）。
///
/// 摘要只帮用户确认「拖进来的是什么」；完整清单在看板里。展示名由 Rust 从
/// 真实路径取 `file_name` 生成，前端不做字符串切割（coding-standards §7）。
pub const DRAG_SUMMARY_NAME_LIMIT: usize = 5;

/// 拖拽效果（票 #207 拍板）：拖入默认复制、`Ctrl` 反转为移动；对外拖出恒为复制。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DragEffect {
    Copy,
    Move,
}

/// 拖放落点坐标（物理像素，`WindowEvent::DragDrop` 原样转发）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DragDropPosition {
    pub x: f64,
    pub y: f64,
}

/// 外部拖入的摘要事件载荷（票 #206）。
///
/// 真实路径在 Rust 侧接住（`WindowEvent::DragDrop`）后立即换成不透明句柄：
/// 前端拿不到、也伪造不出任意路径。摘要字段（数量 / 展示名 / 含目录 / 跨卷）
/// 全部由 Rust 生成，前端只展示。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DragInSummary {
    /// 本次拖入条目的句柄清单；落盘时原样回传给 `drop_paths`。
    pub handles: Vec<String>,
    /// 拖入条目总数（等于 `handles` 长度）。
    pub count: u32,
    /// 前 [`DRAG_SUMMARY_NAME_LIMIT`] 个展示名（只有名称片段，绝无路径）。
    pub names: Vec<String>,
    /// 是否含有目录条目；前端据此提示「将整目录复制」。
    pub contains_directory: bool,
    /// 条目是否来自多个不同的卷。
    pub cross_volume: bool,
    /// 落点坐标（物理像素）。
    pub position: DragDropPosition,
    /// 建议效果：拖入基线恒为复制（票 #207），修饰键反转由前端判定。
    pub suggested_effect: DragEffect,
}

/// 拖入悬停通知（票 225）：只有落点坐标，供前端做命中栏高亮。
///
/// `position` 为 `None` 表示拖拽已离开窗口（`DragDropEvent::Leave`），前端
/// 清高亮。坐标是物理像素，与 [`DragDropPosition`] 同一坐标系。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DragOverNotice {
    /// 悬停落点（物理像素）；`None` 表示已离开。
    pub position: Option<DragDropPosition>,
}

/// 拖入落盘请求：句柄在 Rust 侧反查回真实路径后走既有复制/移动管线。
///
/// 同名冲突按拍板口径「跳过并汇总」（票 #207），所以没有冲突策略字段；
/// 请求里只有句柄与逻辑目标，路径不出 fs 层（coding-standards §7）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DropPathsRequest {
    /// 本次落盘 Transaction 的标识；与复制/移动共用进度与取消队列（票 #44）。
    pub operation_id: String,
    /// 落点目录；前端只传自己正在浏览的逻辑目标。
    pub destination: DirTarget,
    /// 拖入摘要事件下发的句柄清单，原样回传。
    pub handles: Vec<String>,
    /// 落盘效果：复制或移动。
    pub effect: DragEffect,
}

impl DropPathsRequest {
    /// 校验请求只含逻辑目标与合法句柄；形状非法的句柄在契约层直接拒绝。
    pub fn validate(&self) -> Result<(), IpcError> {
        validate_target(&self.destination)?;

        validate_operation_id(&self.operation_id)?;

        if self.handles.is_empty() {
            return Err(IpcError::contract_violation("ipc.error.dropEmpty"));
        }

        for (index, handle) in self.handles.iter().enumerate() {
            validate_drag_handle_shape(handle)
                .map_err(|err| err.with_param("index", index.to_string()))?;
        }

        Ok(())
    }
}

/// 拖拽句柄形状校验：`d<纯数字序号>:<8 位十六进制>`。
///
/// 句柄是不透明能力令牌，真正的防线是「不在注册表内即拒绝」；形状检查是
/// 第一道闸——路径样式字符串混进句柄清单时在契约层就拒绝，不进反查。
pub fn validate_drag_handle_shape(handle: &str) -> Result<(), IpcError> {
    let shape_ok = match handle.split_once(':') {
        Some((seq, tag)) => {
            let digits = seq.strip_prefix('d').unwrap_or("");
            !digits.is_empty()
                && digits.len() <= 10
                && digits.bytes().all(|byte| byte.is_ascii_digit())
                && tag.len() == 8
                && tag.bytes().all(|byte| byte.is_ascii_hexdigit())
        }
        None => false,
    };

    if !shape_ok || handle.len() > 64 {
        return Err(IpcError::contract_violation("ipc.error.dragHandleInvalid"));
    }

    Ok(())
}

/// 对外拖出 / OS 剪贴板共用的源选择描述（票 #205）。
///
/// 前端只给逻辑标识（DirTarget + 条目清单或视图区间），真实路径由后端解析，
/// 路径不出 fs 层（coding-standards §7）；显式清单与区间二选一，规则与文件
/// 操作一致（`validate_selection`）。两条命令共用：`start_drag` 把选择交给
/// OLE 对外拖出（独立 STA 线程，只声明 COPY），`copy_entries_to_clipboard`
/// 同步写 OS 剪贴板（`Ctrl+C` 的键盘等价入口，票 #205 AC8）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceSelectionRequest {
    /// 拖出 / 复制的来源目录。
    pub source: DirTarget,
    /// 显式条目清单；与 `range` 二选一，带 `range` 时必须为空。
    #[serde(default)]
    pub entries: Vec<OperationEntry>,
    /// 按 `source` 视图行号的选区意图；与 `entries` 二选一。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<ViewRange>,
}

impl SourceSelectionRequest {
    /// 校验请求只含逻辑标识；选择规则与文件操作完全一致。
    pub fn validate(&self) -> Result<(), IpcError> {
        validate_target(&self.source)?;
        validate_selection(&self.entries, self.range.as_ref())
    }
}

/// `start_drag` 回执：OLE 拖出已在独立 STA 线程启动，`total` 是交给系统的路径数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartDragAccepted {
    pub total: u32,
}

/// OS 剪贴板复制回执。`os_clipboard = false` 表示系统剪贴板写入失败
/// （应用内复制不受影响，前端据此提示）；`total` 是解析出的条目数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClipboardCopyOutcome {
    pub total: u32,
    pub os_clipboard: bool,
}

/// 剪贴板粘贴请求（票 #336）：后端自读 OS 剪贴板（`CF_HDROP`）并落进既有
/// copy/move 共用管线。
///
/// 请求只含 Transaction 标识与逻辑目标，路径完全不出 Rust（coding-standards
/// §7）；冲突策略按拖入同款固定「跳过并汇总」（票 #207），没有策略字段。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClipboardPasteRequest {
    /// 本次粘贴 Transaction 的标识；与复制/移动共用进度与取消队列（票 #44）。
    pub operation_id: String,
    /// 粘贴落点；前端只传自己正在浏览的逻辑目标。
    pub destination: DirTarget,
}

impl ClipboardPasteRequest {
    /// 校验请求只含合法 Transaction 标识与逻辑目标。
    pub fn validate(&self) -> Result<(), IpcError> {
        validate_target(&self.destination)?;
        validate_operation_id(&self.operation_id)
    }
}

/// 剪贴板粘贴回执（票 #336）。
///
/// `total = 0` 表示 OS 剪贴板没有文件内容、或全部来源就在落点目录本身
/// （静默无事可做，前端据此回退应用内载荷）；`effect` 回传按
/// `Preferred DropEffect` 归一后的实际效果（移动粘贴已被受理，应用内
/// 剪切载荷应让位清空）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClipboardPasteOutcome {
    pub operation_id: String,
    pub total: u32,
    pub effect: DragEffect,
}

/// 文件打开请求（票 #188）：前端只给 `DirTarget` + 一条 `OperationEntry`，
/// 真实路径由后端解析（coding-standards §7）；目录不走本命令（前端维持导航分支）。
///
/// `allow_external` 只服务 `.url` 外链的两阶段确认（coding-standards §6）：
/// 第一跳不带（默认 false），后端回 `needsExternalConfirm` + 预览地址；前端
/// 明确确认后带 `true` 重发才交给系统。http/https 白名单之外的目标无论该
/// 标志都拒绝，不静默执行。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenEntryRequest {
    /// 要打开的条目所在目录。
    pub target: DirTarget,
    /// 要打开的文件条目（一条）。
    pub entry: OperationEntry,
    /// `.url` 外链二次确认标志；其余条目忽略该值。
    #[serde(default)]
    pub allow_external: bool,
}

impl OpenEntryRequest {
    /// 校验请求只含逻辑标识；单条目复用文件操作的条目校验。
    pub fn validate(&self) -> Result<(), IpcError> {
        validate_target(&self.target)?;
        validate_entries(std::slice::from_ref(&self.entry))
    }
}

/// `open_entry` 结果分类：只区分前端要做的下一步，不携带路径。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OpenOutcomeKind {
    /// 已交给系统关联程序（含 `.lnk`，Shell 自行解析目标，等同双击）。
    Opened,
    /// 系统无关联程序（SE_ERR_NOASSOC）。
    NoAssociation,
    /// 云占位文件未水合，需用户先下载（不静默触发水合）。
    NeedsDownload,
    /// `.url` 外链首次触发，等前端确认后再带 `allowExternal` 重发。
    NeedsExternalConfirm,
}

/// `open_entry` 回执；`url` 仅在 `needsExternalConfirm` 时携带（前端确认框的目标预览）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenOutcome {
    pub result: OpenOutcomeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// 条目属性请求（票 #200）：单条目。
///
/// 「属性」是单选交互（票面拍板：单选启用、多选禁用入口），结构上只收一条
/// 让越界请求在契约层就拒绝；前端只给 `DirTarget` + `OperationEntry`，
/// 真实路径由后端解析（coding-standards §7）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntryPropertiesRequest {
    /// 条目所在目录。
    pub target: DirTarget,
    /// 要展示属性的条目（一条）。
    pub entry: OperationEntry,
}

impl EntryPropertiesRequest {
    /// 校验请求只含逻辑标识；单条目复用文件操作的条目校验。
    pub fn validate(&self) -> Result<(), IpcError> {
        validate_target(&self.target)?;
        validate_entries(std::slice::from_ref(&self.entry))
    }
}

/// `show_entry_properties` 回执：解析与 PIDL 转换都已通过，属性对话框正
/// 在独立 STA 线程打开。没有字段要回传——对话框本身就是结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PropertiesAccepted {}

/// 复制路径回执（票 #200）：路径已按行序写进 OS 剪贴板。
///
/// `names` 是条目名清单（顺序与列表当前排序一致），供前端提示；真实路径
/// 不上线（§7）。`os_clipboard = false` 表示系统剪贴板写入失败（与
/// `ClipboardCopyOutcome` 同口径，前端据此提示）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EntryPathsOutcome {
    pub total: u32,
    pub os_clipboard: bool,
    pub names: Vec<String>,
}

/// 一页枚举结果。`next_offset` 为 `None` 表示已到末尾。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirListingPage {
    pub entries: Vec<EntrySummary>,
    /// 当前目录条目总数（后端计数，前端不自行累加）；有过滤词时是命中数。
    pub total: u64,
    pub next_offset: Option<u32>,
    /// 本页所属排序快照的内容指纹（16 位十六进制，票 #70）。
    ///
    /// 同一份快照的每一页指纹相同；目录内容真的变了才会变。前端用它在
    /// `pageLoaded` 时拒绝「与已采纳快照不同源」的页，`ViewRange` 提交时原样
    /// 回传，由后端重扫后比对——行号只在同一份快照下才有意义。
    pub revision: String,
}

/// 目录监听下发的一次变化（票 #14）。
///
/// 只带逻辑目标，不带路径，也不带事件明细：前端只需要知道「哪个目录可能变了」。
/// 后端把一次突发里的多次文件系统事件去抖合并后再下发，避免刷新风暴。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirectoryChange {
    /// 内容可能已变化的目录；前端据此刷新对应标签。
    pub changed: Vec<DirTarget>,
    /// 监听失效的目录（网络盘断连、路径不可访问等）；前端降级为手动刷新。
    pub degraded: Vec<DirTarget>,
}

/// 错误分类：前端据此决定交互分支，文案一律走 i18n key。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum IpcErrorCode {
    /// 请求不符合契约（夹带路径、越界片段、页大小非法等）。
    ContractViolation,
    /// 命令尚未实现（票 #6 之前的占位行为）。
    NotImplemented,
    NotFound,
    AccessDenied,
    IoError,
    /// 介质未就绪（空读卡器 / 未插盘），区别于普通 IO（票 #159）。
    NotReady,
    /// SMB 服务器在限时内无响应（票 #159）。
    ServerSilent,
}

/// 跨 IPC 边界的结构化错误。
///
/// 红线：不带绝对路径、不带原始系统错误文本、不进遥测（coding-standards §3.3 / §6）。
/// 后端内部诊断信息只留在本地日志里。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcError {
    pub code: IpcErrorCode,
    /// 前端用它查 i18n 文案，例如 `ipc.error.notImplemented`。
    pub message_key: String,
    /// 文案插值参数，只允许序号、数量这类非路径信息。
    pub params: BTreeMap<String, String>,
}

impl IpcError {
    fn new(code: IpcErrorCode, message_key: &str) -> Self {
        Self {
            code,
            message_key: message_key.to_owned(),
            params: BTreeMap::new(),
        }
    }

    /// 构造契约违规错误。
    pub fn contract_violation(message_key: &str) -> Self {
        Self::new(IpcErrorCode::ContractViolation, message_key)
    }

    /// 构造未实现错误。
    pub fn not_implemented(message_key: &str) -> Self {
        Self::new(IpcErrorCode::NotImplemented, message_key)
    }

    /// 构造「目标不存在」错误（目录或根）。
    pub fn not_found(message_key: &str) -> Self {
        Self::new(IpcErrorCode::NotFound, message_key)
    }

    /// 构造「无权限」错误。
    pub fn access_denied(message_key: &str) -> Self {
        Self::new(IpcErrorCode::AccessDenied, message_key)
    }

    /// 构造通用 IO 错误。
    pub fn io_error(message_key: &str) -> Self {
        Self::new(IpcErrorCode::IoError, message_key)
    }

    /// 构造「介质未就绪」错误（空读卡器 / 光驱无盘）。
    pub fn not_ready(message_key: &str) -> Self {
        Self::new(IpcErrorCode::NotReady, message_key)
    }

    /// 构造「服务器没响应」错误（限时探测未通）。
    pub fn server_silent(message_key: &str) -> Self {
        Self::new(IpcErrorCode::ServerSilent, message_key)
    }

    /// 附加一个插值参数后返回自身，便于链式构造。
    #[must_use]
    pub fn with_param(mut self, key: &str, value: impl Into<String>) -> Self {
        self.params.insert(key.to_owned(), value.into());
        self
    }
}

impl std::fmt::Display for IpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message_key)
    }
}

impl std::error::Error for IpcError {}

/// 一次文件操作意图的种类（复制 / 移动 / 删除）。
///
/// 删除在票 #44 后与复制/移动同构：同一套进度事件、同一个取消入口。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OperationKind {
    Copy,
    Move,
    Delete,
}

/// 同名冲突的单条处理决定（票 #12）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictResolution {
    /// 跳过该条目，保留目标原文件。
    #[default]
    Skip,
    /// 覆盖：目标旧文件先进撤销暂存区，再写入新文件。
    Overwrite,
    /// 保留两者：新文件改名为 `原名 (2).ext` 后落地。
    KeepBoth,
}

/// 一次操作的冲突策略。
///
/// `default` 对应对话框的「应用到全部」，`overrides` 存逐条选择（按条目 id）。
/// 两者都不指定时默认 `skip`，与票 #10 的既有行为一致。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictPolicy {
    pub default: ConflictResolution,
    /// 逐条覆盖；键是 `OperationEntry.id`，未知 id 忽略。
    pub overrides: BTreeMap<String, ConflictResolution>,
}

impl Default for ConflictPolicy {
    fn default() -> Self {
        Self {
            default: ConflictResolution::Skip,
            overrides: BTreeMap::new(),
        }
    }
}

impl ConflictPolicy {
    /// 取某条目的最终决定：优先逐条覆盖，否则用全局默认。
    pub fn resolution_for(&self, entry_id: &str) -> ConflictResolution {
        self.overrides
            .get(entry_id)
            .copied()
            .unwrap_or(self.default)
    }

    /// 这条策略里是否可能出现覆盖（票 #55）。
    ///
    /// 只用于提交前的守卫：网络目的地上的覆盖不可撤销，必须先拿到强确认。
    /// 保守按「可能覆盖」判断——真正有没有同名项由执行器在运行期看磁盘。
    pub fn may_overwrite(&self) -> bool {
        self.default == ConflictResolution::Overwrite
            || self
                .overrides
                .values()
                .any(|resolution| *resolution == ConflictResolution::Overwrite)
    }
}

/// 探测到的单个同名冲突（票 #12）：只有条目 id 与展示名，不含路径。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictEntry {
    pub entry_id: String,
    pub name: String,
}

/// 冲突探测结果：提交前一次返回所有同名项，供对话框展示。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConflictProbe {
    /// 与请求 entries 同序的同名条目。
    pub conflicts: Vec<ConflictEntry>,
    /// 目标所在介质；前端据此决定删除时是否要强确认。
    pub medium: StorageMedium,
}

/// 存储介质分类（票 #12）：决定删除能否进回收站。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StorageMedium {
    /// 固定磁盘：回收站语义可用，删除可撤销。
    Fixed,
    /// U 盘等可移动介质：无可靠回收站，强确认后永久删除。
    Removable,
    /// 映射网络盘 / UNC：强确认后永久删除。
    Network,
    /// 光盘等无法判定的介质：按不可恢复处理。
    Unknown,
}

impl StorageMedium {
    /// 是否具备可靠的回收站语义（ADR-0003 的四场景之一）。
    pub fn is_recyclable(self) -> bool {
        matches!(self, Self::Fixed)
    }
}

/// 删除前的介质探测结果：前端据此弹强确认并明示「不可恢复」。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteProbe {
    pub medium: StorageMedium,
    /// 为 true 时删除永久生效，不进回收站、不进撤销栈。
    pub permanent: bool,
}

/// 立即执行的一类变更（删除 / 重命名 / 新建文件夹）：不经过后台队列，
/// 也不产生进度快照，但同样是 GLOSSARY 里的一个 **Operation**/Transaction。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MutationKind {
    Delete,
    Rename,
    CreateFolder,
}

/// 撤销步骤的种类；前端用于文案与可访问名称。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UndoKind {
    Delete,
    Move,
    Rename,
    CreateFolder,
    /// 覆盖还原：把暂存区里的旧文件移回原位（票 #12）。
    Overwrite,
}

/// 撤销栈状态：前端据此禁用 Ctrl+Z 与展示剩余步数。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UndoState {
    pub can_undo: bool,
    /// 栈内当前步数（0..=capacity）。
    pub depth: u32,
    /// 容量上限（默认 20，见 ADR-0003 补充决策）。
    pub capacity: u32,
}

/// 撤销时因原位置被占用而自动改名的条目；只含名称片段，不含路径。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestoreRename {
    /// 期望恢复成的原名。
    pub from: String,
    /// 实际恢复成的名称（`原名 (冲突恢复).扩展名`）。
    pub to: String,
}

/// 撤销结果：一个 Transaction 一次撤销，条目级失败跳过并汇总。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UndoOutcome {
    pub kind: UndoKind,
    pub completed: u32,
    pub skipped: u32,
    pub failures: Vec<OperationFailure>,
    /// 自动改名的条目；非空时前端必须给用户明显提示（ADR-0003）。
    pub renames: Vec<RestoreRename>,
    /// 撤销后的栈状态，前端不必再单独查询。
    pub state: UndoState,
}

/// 删除 / 重命名 / 新建的结果。`created_name` 仅新建文件夹时有值，
/// 用于前端定位新条目（名称是单片段，不含路径）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MutationOutcome {
    pub kind: MutationKind,
    pub completed: u32,
    pub skipped: u32,
    pub failures: Vec<OperationFailure>,
    pub created_name: Option<String>,
}

/// 按视图行号描述的选区（票 #33）。
///
/// 前端只持可见窗口：Ctrl+A 或跨页 Shift 选区覆盖的行，绝大多数根本没有加载，
/// 逐条回传 `OperationEntry` 等于静默丢掉它们。这时前端改为描述「当前视图的
/// 第几行到第几行」，由后端按同一份排序缓存与过滤规则解析成具体条目——
/// 整目录清单不过 IPC（ADR-0005 红线），路径也仍然只出现在后端。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ViewRange {
    /// 起始行（含），从 0 开始。
    pub start: u32,
    /// 结束行（含）。
    pub end: u32,
    /// 前端选区所依据的视图总数（有过滤词时是命中数）。
    ///
    /// 乐观并发守卫：后端解析出的视图总数与之不符，说明目录在选区之后变过，
    /// 行号已经对不上用户看到的条目——整单拒绝（`ipc.error.selectionExpired`），
    /// 前端刷新后让用户重选，绝不按过期行号动手。
    pub expected_total: u64,
    /// 前端选区所依据的排序快照指纹（`DirListingPage.revision`，票 #70）。
    ///
    /// 只比总数挡不住「删一个、建一个」：条目数不变时行号整体错位，会按
    /// 过期行号删掉错误的文件。后端在提交时强制重扫一次并比对指纹，不符
    /// 同样整单拒绝——指纹只在内容真的变了才变，缓存淘汰不会误判过期。
    pub expected_revision: String,
    /// 选区所依据的排序；行号只在这个排序下有意义。
    pub sort: SortSpec,
    /// 选区所依据的过滤词；语义与 [`DirListingRequest::filter`] 完全相同。
    #[serde(default)]
    pub filter: Option<String>,
    /// 选区所依据的可见性口径（票 #232）：语义与
    /// [`DirListingRequest::show_hidden`] 完全相同。
    ///
    /// 行号只在同一口径下有意义：默认视图里 Ctrl+A 的 `expected_total` 不含
    /// 被过滤条目，后端重扫若按「显示全部」计数就会整单误拒（或更糟：行号
    /// 错位指向看不见的文件）。
    #[serde(default)]
    pub show_hidden: bool,
}

impl ViewRange {
    /// 校验区间形状与过滤词；`start`/`end` 必须落在 `expected_total` 内。
    pub fn validate(&self) -> Result<(), IpcError> {
        if self.start > self.end || u64::from(self.end) >= self.expected_total {
            return Err(IpcError::contract_violation("ipc.error.rangeInvalid"));
        }
        validate_filter(self.filter.as_deref())
    }

    /// 归一化后的过滤词；空白表示不过滤。与 [`DirListingRequest::filter_query`] 同构。
    pub fn filter_query(&self) -> Option<&str> {
        normalized_filter(self.filter.as_deref())
    }

    /// 选区覆盖的行数（区间恒非空，至少为 1）。
    pub fn row_count(&self) -> u64 {
        u64::from(self.end - self.start) + 1
    }
}

/// 操作条目：只带不透明 id 与后端下发的名称片段，前端永不传路径。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OperationEntry {
    /// 后端铸造的条目 id；句柄注册表用它反解真实路径。
    pub id: String,
    /// 展示用名称片段；后端按 `validate_segment` 校验后再拼路径。
    pub name: String,
}

/// Transaction 的执行状态（GLOSSARY：撤销的最小回滚粒度）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TransactionState {
    Queued,
    Running,
    /// 有成功也有失败：失败项跳过并汇总，整批仍可回滚（ADR-0003）。
    PartiallyCompleted,
    Completed,
    Cancelled,
    Failed,
}

impl TransactionState {
    /// 是否为不再推进的终态（前端据此清除取消按钮、后端据此只推一次终态事件）。
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::PartiallyCompleted | Self::Completed | Self::Cancelled | Self::Failed
        )
    }
}

/// 单条失败的分类，前端据此查 i18n 文案。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FailureKind {
    /// 路径超过 260 且 `\\?\` 前缀仍不可用。
    PathTooLong,
    /// 文件被其他进程占用，重试后仍失败。
    FileLocked,
    /// 无权限（跳过 + 汇总）。
    AccessDenied,
    /// 目标同名冲突。
    NameConflict,
    /// 其他 IO 失败。
    IoError,
    /// 目录非空：撤销「新建文件夹」时不会删除用户后来放进去的内容。
    DirectoryNotEmpty,
    /// 回收站里找不到对应条目（已被清空或手动删除）。
    NotInTrash,
    /// 暂存区里找不到被覆盖的旧文件（已被上限挤出或会话重启清空）。
    NotInStaging,
    /// 目标介质不可回收，且用户未确认永久删除。
    NeedsPermanentConfirmation,
    /// 没有 Shell（explorer 不在），回收站删除无法提交（票 #160）。
    ShellUnavailable,
    /// 删除引擎迟迟没有动静，已中止本次回收站删除（票 #160）。
    EngineNotStarted,
}

/// 部分失败中的单条记录。`name` 是展示名，不含路径。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OperationFailure {
    pub entry_id: String,
    pub name: String,
    pub kind: FailureKind,
    /// i18n key；前端 `t(messageKey, params)` 渲染，不展示系统错误文本。
    pub message_key: String,
    /// 文件被锁时经 Windows Restart Manager 查到的占用进程名；仅进程名，无路径。
    pub holder: Option<String>,
}

/// 提交文件操作：源/目标都是逻辑目标，条目只给 id + 名称片段。
///
/// `conflict_policy` 用 `#[serde(default)]` 兼容票 #10 的旧前端：没带字段时按
/// `skip` 处理，与既有行为一致（同名项跳过并汇总）。
///
/// 条目有两种表达（票 #33，二选一）：显式 `entries`，或相对 `source` 视图的
/// `range`——选区跨过未加载页时前端只能给后者，后端自己解析成条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileOperationRequest {
    pub operation_id: String,
    pub kind: OperationKind,
    pub source: DirTarget,
    pub destination: DirTarget,
    /// 显式条目清单；与 `range` 二选一，带 `range` 时必须为空。
    #[serde(default)]
    pub entries: Vec<OperationEntry>,
    /// 按 `source` 视图行号的选区意图；与 `entries` 二选一。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<ViewRange>,
    #[serde(default)]
    pub conflict_policy: ConflictPolicy,
    /// 网络目的地上的覆盖是否已获用户强确认（票 #55）。
    ///
    /// 网络盘 / UNC 没有暂存区语义：把旧文件搬进本机暂存区等于整份下载再上传，
    /// 流量翻倍且受 512 MiB 上限约束，所以那边的覆盖直接接管、不可撤销。
    /// 与 `DeleteRequest.allow_permanent` 对称——没有这一位就不许覆盖，
    /// 前端先弹「旧文件不可恢复」强确认再带上它重投。固定盘上该字段无意义。
    #[serde(default)]
    pub allow_permanent_overwrite: bool,
}

/// 删除请求：目标目录 + 条目 id/名称片段。
///
/// `allow_permanent` 只在探测到不可回收介质、且用户在强确认对话框里明确同意后
/// 才置 true（票 #12）；固定盘上该字段无意义，后端同样按回收站处理。
/// 条目表达与 [`FileOperationRequest`] 相同：`entries` 与 `range` 二选一（票 #33）。
/// `operation_id` 与复制/移动共用一个队列：提交即回执，进度走事件（票 #44）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteRequest {
    /// 本次删除的 Transaction 标识；用于订阅进度与取消。
    pub operation_id: String,
    pub target: DirTarget,
    /// 显式条目清单；与 `range` 二选一，带 `range` 时必须为空。
    #[serde(default)]
    pub entries: Vec<OperationEntry>,
    /// 按目标视图行号的选区意图；与 `entries` 二选一。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<ViewRange>,
    #[serde(default)]
    pub allow_permanent: bool,
}

/// 重命名请求：只改单个条目的名称片段，不移动位置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenameRequest {
    pub target: DirTarget,
    pub entry: OperationEntry,
    /// 新名称片段（单组件）；校验与拼路径都在后端。
    pub new_name: String,
}

/// 新建文件夹请求：`name` 是建议名，同名时后端自动加序号。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateFolderRequest {
    pub target: DirTarget,
    /// 建议名称片段；真实名称由后端解析冲突后决定，并通过结果回传。
    pub name: String,
}

impl DeleteRequest {
    /// 校验目标与条目只含逻辑标识；`entries` / `range` 必须且只能给一个。
    pub fn validate(&self) -> Result<(), IpcError> {
        validate_target(&self.target)?;
        validate_operation_id(&self.operation_id)?;
        validate_selection(&self.entries, self.range.as_ref())
    }
}

impl RenameRequest {
    /// 校验目标、条目与新名称片段。
    pub fn validate(&self) -> Result<(), IpcError> {
        validate_target(&self.target)?;
        validate_entries(std::slice::from_ref(&self.entry))?;
        validate_segment(&self.new_name)
    }
}

impl CreateFolderRequest {
    /// 校验目标与建议名称片段。
    pub fn validate(&self) -> Result<(), IpcError> {
        validate_target(&self.target)?;
        validate_segment(&self.name)
    }
}

/// 校验一组操作条目：id 非空且不重复、名称是单个合法片段。
///
/// 重复 id 会让撤销/进度按「前 N 个非失败条目」推断成功集合时漏项或错位
/// （commands/operations 的 completed 集合推导依赖 id 唯一），契约层直接拒绝。
fn validate_entries(entries: &[OperationEntry]) -> Result<(), IpcError> {
    let mut seen = std::collections::HashSet::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        if entry.id.is_empty() || !seen.insert(entry.id.as_str()) {
            return Err(IpcError::contract_violation("ipc.error.entryIdInvalid")
                .with_param("index", index.to_string()));
        }
        validate_segment(&entry.name).map_err(|err| err.with_param("index", index.to_string()))?;
    }
    Ok(())
}

impl FileOperationRequest {
    /// 校验请求只含逻辑标识；条目名称必须是单个合法片段（coding-standards §7）。
    pub fn validate(&self) -> Result<(), IpcError> {
        validate_target(&self.source)?;
        validate_target(&self.destination)?;

        validate_operation_id(&self.operation_id)?;

        validate_selection(&self.entries, self.range.as_ref())
    }
}

/// 条目表达的二选一规则（票 #33）：显式清单或视图区间，必须且只能给一个。
///
/// 都不给沿用 `operationEmpty`（旧前端只可能犯这一种）；都给则行号与清单可能
/// 指向不同条目，按区间形状非法处理。区间自身合法后，是否过期由后端解析时
/// 按 `expected_total` 与 `expected_revision` 判定（`ipc.error.selectionExpired`）。
fn validate_selection(
    entries: &[OperationEntry],
    range: Option<&ViewRange>,
) -> Result<(), IpcError> {
    match (entries.is_empty(), range) {
        (true, None) => Err(IpcError::contract_violation("ipc.error.operationEmpty")),
        (true, Some(range)) => range.validate(),
        (false, Some(_)) => Err(IpcError::contract_violation("ipc.error.rangeInvalid")),
        (false, None) => validate_entries(entries),
    }
}

/// 操作进度快照：Tauri 事件与前端轮询共用同一形状。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OperationProgress {
    pub operation_id: String,
    pub kind: OperationKind,
    pub state: TransactionState,
    /// 已成功完成的条目数。目录复制的部分成功也算完成（票 #138）。
    pub completed: u32,
    /// 失败并被跳过的条目数（部分失败）；目录复制的子项级失败逐条计入，
    /// 因此 completed + failed 可能超过 total（票 #138）。取消跳过的条目
    /// 不计入（票 #290，前端按 total − completed − failed 派生「已取消」
    /// 差额并夹持非负，零契约变更）。
    pub failed: u32,
    /// 本次 Transaction 的条目总数。
    pub total: u32,
    /// 当前正在处理的条目展示名；完成时为空。
    pub current_name: String,
    pub failures: Vec<OperationFailure>,
    /// 操作已完成但撤销步因超过单步内存上限被降级为「不可撤销」（票 #44）。
    ///
    /// 仅终态快照为 true；前端据此提示用户「本次操作无法撤销」，不要误以为
    /// Ctrl+Z 还能生效。复制操作恒为 false（本来就不产生撤销步）。
    pub undo_degraded: bool,
}

/// 提交回执：操作已在后台排队，前端用 `operationId` 订阅进度/取消。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OperationAccepted {
    pub operation_id: String,
    pub total: u32,
}

impl DirListingRequest {
    /// 校验请求确实只是「意图」，没有夹带前端拼接的路径。
    ///
    /// 通过即代表后端可以安全地把根标识与片段交给路径层解析。
    pub fn validate(&self) -> Result<(), IpcError> {
        validate_target(&self.target)?;

        if self.page.limit == 0 || self.page.limit > MAX_PAGE_SIZE {
            return Err(IpcError::contract_violation("ipc.error.pageLimitInvalid")
                .with_param("max", MAX_PAGE_SIZE.to_string()));
        }

        validate_filter(self.filter.as_deref())?;

        Ok(())
    }

    /// 归一化后的过滤词；空白表示不过滤。
    ///
    /// 大小写折叠与分词都留在 `fs::listing`（唯一的匹配实现）。
    pub fn filter_query(&self) -> Option<&str> {
        normalized_filter(self.filter.as_deref())
    }
}

/// 校验过滤词：只有长度与 `\\0` 两条防御性约束，语义留给 `fs::listing`。
///
/// 分页请求（票 #14）与视图区间选区（票 #33）共用，两处的过滤词必须同构，
/// 否则「看到的第 N 行」与「操作的第 N 行」会对不上。
fn validate_filter(filter: Option<&str>) -> Result<(), IpcError> {
    if let Some(filter) = filter {
        if filter.chars().count() > MAX_FILTER_LEN {
            return Err(IpcError::contract_violation("ipc.error.filterTooLong")
                .with_param("max", MAX_FILTER_LEN.to_string()));
        }
        if filter.contains('\0') {
            return Err(IpcError::contract_violation("ipc.error.filterInvalid"));
        }
    }
    Ok(())
}

/// 过滤词去掉首尾空白；空白等同于不过滤。
fn normalized_filter(filter: Option<&str>) -> Option<&str> {
    filter.map(str::trim).filter(|text| !text.is_empty())
}

/// 校验导航目标只含后端发放的根标识与合法名称片段。
///
/// 地址栏解析命令与分页枚举共用这道闸：两条路径走同一套契约规则。
pub fn validate_target(target: &DirTarget) -> Result<(), IpcError> {
    validate_root_id(&target.root_id)?;

    if target.segments.len() > MAX_SEGMENT_DEPTH {
        return Err(IpcError::contract_violation("ipc.error.depthExceeded")
            .with_param("max", MAX_SEGMENT_DEPTH.to_string()));
    }

    for (index, segment) in target.segments.iter().enumerate() {
        validate_segment(segment).map_err(|err| err.with_param("index", index.to_string()))?;
    }

    Ok(())
}

/// 操作标识只允许 ASCII 字母、数字、下划线、连字符（票 #148）。
///
/// 该 id 前端可控，且直接参与暂存区路径拼装：`fs::staging` 用
/// `{operation_id}#{index}` 作 key 去 `root.join(key)`。放行 `..` / `\` /
/// `/` 会让覆盖备份逃出暂存根目录。路径只在后端拼（coding-standards §7），
/// 所以白名单也必须守在契约层——三个携带 operation_id 的请求共用这道闸。
/// `#` 由后端拼 key 时自加，无需放行。
const MAX_OPERATION_ID_LEN: usize = 128;

fn validate_operation_id(operation_id: &str) -> Result<(), IpcError> {
    let invalid = operation_id.is_empty()
        || operation_id.len() > MAX_OPERATION_ID_LEN
        || !operation_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'));

    if invalid {
        return Err(IpcError::contract_violation("ipc.error.operationIdInvalid"));
    }

    Ok(())
}

/// 根标识只允许后端注册表风格的标识符，任何分隔符或 `..` 都视为夹带路径。
fn validate_root_id(root_id: &str) -> Result<(), IpcError> {
    let invalid = root_id.is_empty()
        || root_id.len() > MAX_ROOT_ID_LEN
        || !root_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | ':'));

    if invalid {
        return Err(IpcError::contract_violation("ipc.error.rootIdInvalid"));
    }

    Ok(())
}

/// 名称片段必须是单个路径组件：无分隔符、非 `.` / `..`、不含盘符冒号。
fn validate_segment(segment: &str) -> Result<(), IpcError> {
    let invalid = segment.is_empty()
        || segment.chars().count() > MAX_SEGMENT_LEN
        || segment == "."
        || segment == ".."
        || segment.contains('\0')
        || segment.contains(['/', '\\', ':']);

    if invalid {
        return Err(IpcError::contract_violation("ipc.error.segmentInvalid"));
    }

    Ok(())
}

/// 更新检查结果（票 #198）。无更新时也要明确回 `upToDate`，不静默。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateCheckResult {
    pub status: UpdateAvailability,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// RFC 3339 日期字符串；由 `OffsetDateTime` 在命令层格式化，不跨边界传类型。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    /// 更新说明，纯文本；前端不按 HTML 渲染（CSP 不因此放开）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateAvailability {
    UpToDate,
    Available,
}

/// 下载进度事件：只带计数，没有下载物路径（§7 路径红线）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateDownloadEvent {
    pub kind: UpdateDownloadEventKind,
    pub downloaded: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateDownloadEventKind {
    Started,
    Progress,
    Finished,
}

/// 更新失败留痕：只记分类，原始系统错误与路径只进本地日志。
/// 下次启动读一次并清除（票 #198）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateFailure {
    pub stage: UpdateFailureStage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateFailureStage {
    Check,
    Download,
    Install,
    OperationActive,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request_with_segments(segments: &[&str]) -> DirListingRequest {
        DirListingRequest {
            target: DirTarget {
                root_id: "drive-local".to_owned(),
                segments: segments.iter().map(|s| (*s).to_owned()).collect(),
            },
            page: PageRequest {
                offset: 0,
                limit: DEFAULT_PAGE_SIZE,
            },
            sort: SortSpec {
                key: SortKey::Name,
                direction: SortDirection::Asc,
            },
            filter: None,
            show_hidden: false,
        }
    }

    #[test]
    fn accepts_plain_names_including_cjk_and_spaces() {
        let request = request_with_segments(&["Users", "示例 用户", "Documents"]);
        assert_eq!(request.validate(), Ok(()));
    }

    #[test]
    fn rejects_segment_containing_forward_slash() {
        let request = request_with_segments(&["Users/etc"]);
        assert_eq!(
            request.validate().map_err(|err| err.code),
            Err(IpcErrorCode::ContractViolation)
        );
    }

    #[test]
    fn rejects_segment_containing_backslash() {
        let request = request_with_segments(&["Users\\Public"]);
        assert!(request.validate().is_err());
    }

    #[test]
    fn rejects_parent_directory_segment() {
        let request = request_with_segments(&["Users", "..", "Windows"]);
        assert!(request.validate().is_err());
    }

    #[test]
    fn rejects_drive_letter_smuggled_into_segment() {
        let request = request_with_segments(&["C:"]);
        assert!(request.validate().is_err());
    }

    #[test]
    fn rejects_absolute_path_as_root_id() {
        let mut request = request_with_segments(&["Users"]);
        request.target.root_id = "C:\\Users".to_owned();
        assert!(request.validate().is_err());
    }

    #[test]
    fn rejects_page_limit_above_maximum() {
        let mut request = request_with_segments(&["Users"]);
        request.page.limit = MAX_PAGE_SIZE + 1;
        assert!(request.validate().is_err());
    }

    #[test]
    fn rejects_zero_page_limit() {
        let mut request = request_with_segments(&["Users"]);
        request.page.limit = 0;
        assert!(request.validate().is_err());
    }

    #[test]
    fn rejects_too_deep_segment_chain() {
        let deep: Vec<String> = (0..=MAX_SEGMENT_DEPTH).map(|i| format!("d{i}")).collect();
        let mut request = request_with_segments(&[]);
        request.target.segments = deep;
        assert!(request.validate().is_err());
    }

    #[test]
    fn accepts_a_filter_with_cjk_text_and_normalizes_blank_as_none() {
        let mut request = request_with_segments(&["Users"]);
        request.filter = Some("  报告 😀  ".to_owned());
        assert_eq!(request.validate(), Ok(()));
        assert_eq!(request.filter_query(), Some("报告 😀"));

        request.filter = Some("   ".to_owned());
        assert_eq!(request.filter_query(), None);

        request.filter = None;
        assert_eq!(request.filter_query(), None);
    }

    #[test]
    fn rejects_an_over_long_filter() {
        let mut request = request_with_segments(&["Users"]);
        request.filter = Some("a".repeat(MAX_FILTER_LEN + 1));
        assert_eq!(
            request.validate().map_err(|err| err.code),
            Err(IpcErrorCode::ContractViolation)
        );
    }

    #[test]
    fn violation_params_carry_index_not_path() {
        let err = request_with_segments(&["Users", "a/b"])
            .validate()
            .expect_err("含分隔符的片段必须被拒");
        assert_eq!(err.params.get("index").map(String::as_str), Some("1"));
    }

    fn sample_target() -> DirTarget {
        DirTarget {
            root_id: "drive-c".to_owned(),
            segments: vec!["Users".to_owned(), "示例 用户".to_owned()],
        }
    }

    fn sample_entry(id: &str, name: &str) -> OperationEntry {
        OperationEntry {
            id: id.to_owned(),
            name: name.to_owned(),
        }
    }

    fn sample_range(start: u32, end: u32, expected_total: u64) -> ViewRange {
        ViewRange {
            start,
            end,
            expected_total,
            expected_revision: "9f2c1a7b4e6d8035".to_owned(),
            sort: SortSpec {
                key: SortKey::Name,
                direction: SortDirection::Asc,
            },
            filter: None,
            show_hidden: false,
        }
    }

    fn sample_file_operation(
        entries: Vec<OperationEntry>,
        range: Option<ViewRange>,
    ) -> FileOperationRequest {
        FileOperationRequest {
            operation_id: "op-1".to_owned(),
            kind: OperationKind::Copy,
            source: sample_target(),
            destination: DirTarget {
                root_id: "drive-c".to_owned(),
                segments: vec!["Users".to_owned(), "归档".to_owned()],
            },
            entries,
            range,
            conflict_policy: ConflictPolicy::default(),
            allow_permanent_overwrite: false,
        }
    }

    #[test]
    fn delete_request_rejects_empty_entries_and_path_like_names() {
        let empty = DeleteRequest {
            operation_id: "op-empty".to_owned(),
            target: sample_target(),
            entries: Vec::new(),
            range: None,
            allow_permanent: false,
        };
        assert_eq!(
            empty
                .validate()
                .expect_err("没有条目也没有区间必须被拒")
                .message_key,
            "ipc.error.operationEmpty"
        );

        let smuggled = DeleteRequest {
            operation_id: "op-smuggled".to_owned(),
            target: sample_target(),
            entries: vec![sample_entry("e-1", "..\\Windows")],
            range: None,
            allow_permanent: false,
        };
        assert_eq!(
            smuggled.validate().map_err(|err| err.code),
            Err(IpcErrorCode::ContractViolation)
        );
    }

    #[test]
    fn delete_request_requires_a_valid_operation_id() {
        let mut request = DeleteRequest {
            operation_id: String::new(),
            target: sample_target(),
            entries: vec![sample_entry("e-1", "a.txt")],
            range: None,
            allow_permanent: false,
        };
        assert_eq!(
            request.validate().expect_err("空 id 必须被拒").message_key,
            "ipc.error.operationIdInvalid"
        );

        request.operation_id = "x".repeat(129);
        assert_eq!(
            request
                .validate()
                .expect_err("超长 id 必须被拒")
                .message_key,
            "ipc.error.operationIdInvalid"
        );
    }

    #[test]
    fn operation_id_accepts_only_safe_characters() {
        // 前端生成的形态（op-<时间戳>-<序号> / drop-... / del-...）必须放行。
        for valid in ["op-1733932800000-1", "drop_1733932800000_2", "a", "A0_-z"] {
            assert_eq!(
                validate_operation_id(valid),
                Ok(()),
                "合法 id <{valid}> 必须放行"
            );
        }

        // 暂存区用 {operation_id}#{index} 作 key 去 join，含分隔符或路径片段
        // 的 id 会逃出暂存根目录，一律拒绝。
        for invalid in [
            "..", "op-..", "a\\b", "C:\\temp", "a/b", "op id", "操作1", "a#b", "a:b", "a\0b",
        ] {
            assert_eq!(
                validate_operation_id(invalid).map_err(|err| err.message_key),
                Err("ipc.error.operationIdInvalid".to_owned()),
                "非法 id <{invalid}> 必须被拒"
            );
        }
    }

    #[test]
    fn all_operation_requests_share_the_character_whitelist() {
        let target = sample_target();
        // 三处携带 operation_id 的请求共用同一道闸，删一处就会漏。
        let delete = DeleteRequest {
            operation_id: "op..evil".to_owned(),
            target: target.clone(),
            entries: vec![sample_entry("e-1", "a.txt")],
            range: None,
            allow_permanent: false,
        };
        assert_eq!(
            delete.validate().map_err(|err| err.message_key),
            Err("ipc.error.operationIdInvalid".to_owned())
        );

        let copy = FileOperationRequest {
            operation_id: "op..evil".to_owned(),
            kind: OperationKind::Copy,
            source: target.clone(),
            destination: sample_target(),
            entries: vec![sample_entry("e-1", "a.txt")],
            range: None,
            conflict_policy: ConflictPolicy::default(),
            allow_permanent_overwrite: false,
        };
        assert_eq!(
            copy.validate().map_err(|err| err.message_key),
            Err("ipc.error.operationIdInvalid".to_owned())
        );

        let drop = DropPathsRequest {
            operation_id: "op..evil".to_owned(),
            destination: target,
            handles: vec!["d0:1a2b3c4d".to_owned()],
            effect: DragEffect::Copy,
        };
        assert_eq!(
            drop.validate().map_err(|err| err.message_key),
            Err("ipc.error.operationIdInvalid".to_owned())
        );
    }

    #[test]
    fn delete_request_rejects_duplicate_entry_ids() {
        // 撤销/进度的成功集合推导依赖 id 唯一，重复 id 在契约层直接拒绝。
        let duplicate = DeleteRequest {
            operation_id: "op-duplicate".to_owned(),
            target: sample_target(),
            entries: vec![sample_entry("e-1", "a.txt"), sample_entry("e-1", "b.txt")],
            range: None,
            allow_permanent: false,
        };
        assert_eq!(
            duplicate.validate().map_err(|err| err.code),
            Err(IpcErrorCode::ContractViolation)
        );
    }

    #[test]
    fn range_selection_is_accepted_in_place_of_explicit_entries() {
        let delete = DeleteRequest {
            operation_id: "op-range".to_owned(),
            target: sample_target(),
            entries: Vec::new(),
            range: Some(sample_range(0, 99_999, 100_000)),
            allow_permanent: false,
        };
        assert_eq!(delete.validate(), Ok(()));
        assert_eq!(
            delete.range.expect("带区间").row_count(),
            100_000,
            "Ctrl+A 覆盖的行数必须等于视图总数"
        );

        let operation = sample_file_operation(Vec::new(), Some(sample_range(3, 7, 10)));
        assert_eq!(operation.validate(), Ok(()));
    }

    #[test]
    fn range_selection_rejects_inverted_or_out_of_bounds_rows() {
        let inverted = sample_range(5, 4, 10);
        assert_eq!(
            inverted
                .validate()
                .expect_err("起止倒置必须被拒")
                .message_key,
            "ipc.error.rangeInvalid"
        );

        let past_end = sample_range(0, 10, 10);
        assert_eq!(
            past_end
                .validate()
                .expect_err("结束行越界必须被拒")
                .message_key,
            "ipc.error.rangeInvalid"
        );

        // 空视图上没有任何行可选：连 [0, 0] 都不合法。
        assert!(sample_range(0, 0, 0).validate().is_err());
    }

    #[test]
    fn range_selection_shares_the_listing_filter_rules() {
        let mut over_long = sample_range(0, 1, 2);
        over_long.filter = Some("a".repeat(MAX_FILTER_LEN + 1));
        assert_eq!(
            over_long
                .validate()
                .expect_err("超长过滤词必须被拒")
                .message_key,
            "ipc.error.filterTooLong"
        );

        let mut nul = sample_range(0, 1, 2);
        nul.filter = Some("a\0b".to_owned());
        assert_eq!(
            nul.validate()
                .expect_err("含 NUL 的过滤词必须被拒")
                .message_key,
            "ipc.error.filterInvalid"
        );

        let mut blank = sample_range(0, 1, 2);
        blank.filter = Some("   ".to_owned());
        assert_eq!(blank.validate(), Ok(()));
        assert_eq!(blank.filter_query(), None, "空白过滤词等同于不过滤");
    }

    #[test]
    fn entries_and_range_are_mutually_exclusive() {
        let both = DeleteRequest {
            operation_id: "op-both".to_owned(),
            target: sample_target(),
            entries: vec![sample_entry("e-1", "a.txt")],
            range: Some(sample_range(0, 0, 1)),
            allow_permanent: false,
        };
        assert_eq!(
            both.validate()
                .expect_err("同时给清单与区间必须被拒")
                .message_key,
            "ipc.error.rangeInvalid"
        );

        let neither = sample_file_operation(Vec::new(), None);
        assert_eq!(
            neither
                .validate()
                .expect_err("两者都没有必须被拒")
                .message_key,
            "ipc.error.operationEmpty"
        );
    }

    #[test]
    fn range_deserializes_without_an_entries_field_and_omits_null_when_absent() {
        // 新前端发区间时省略 entries；旧前端只发 entries。两种形态都必须能收。
        let with_range: DeleteRequest = serde_json::from_str(
            r#"{"operationId":"op-range","target":{"rootId":"drive-c","segments":[]},
                "range":{"start":0,"end":9,"expectedTotal":10,
                         "expectedRevision":"9f2c1a7b4e6d8035",
                         "sort":{"key":"name","direction":"asc"}},
                "allowPermanent":false}"#,
        )
        .expect("区间形态必须可反序列化");
        assert!(with_range.entries.is_empty());
        assert_eq!(with_range.range.map(|range| range.row_count()), Some(10));

        let explicit: DeleteRequest = serde_json::from_str(
            r#"{"operationId":"op-explicit","target":{"rootId":"drive-c","segments":[]},
                "entries":[{"id":"e-1","name":"a.txt"}]}"#,
        )
        .expect("清单形态必须可反序列化");
        assert!(explicit.range.is_none());
        assert!(!explicit.allow_permanent, "缺省 false");

        // 没带区间时序列化不出 `range` 键：旧快照与旧前端看到的形状不变。
        let json = serde_json::to_value(&explicit).expect("可序列化");
        assert!(json.get("range").is_none(), "{json}");
    }

    #[test]
    fn rename_request_requires_a_single_valid_name_segment() {
        let valid = RenameRequest {
            target: sample_target(),
            entry: OperationEntry {
                id: "e-1".to_owned(),
                name: "旧名.txt".to_owned(),
            },
            new_name: "新名.txt".to_owned(),
        };
        assert_eq!(valid.validate(), Ok(()));

        let mut path_like = valid.clone();
        path_like.new_name = "子目录/新名.txt".to_owned();
        assert!(path_like.validate().is_err());

        let mut empty_id = valid;
        empty_id.entry.id = String::new();
        assert!(empty_id.validate().is_err());
    }

    #[test]
    fn create_folder_request_validates_the_suggested_name() {
        let request = CreateFolderRequest {
            target: sample_target(),
            name: "新建文件夹".to_owned(),
        };
        assert_eq!(request.validate(), Ok(()));

        let invalid = CreateFolderRequest {
            target: sample_target(),
            name: "C:".to_owned(),
        };
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn icon_request_accepts_only_an_opaque_entry_id() {
        let valid = EntryIconRequest {
            entry_id: "a1b2c3d4e5f60718".to_owned(),
        };
        assert_eq!(valid.validate(), Ok(()));

        for smuggled in [
            "C:\\Users\\示例.txt",
            "..\\secret.png",
            "Users/report.png",
            "folder\\a",
        ] {
            let request = EntryIconRequest {
                entry_id: smuggled.to_owned(),
            };
            assert_eq!(
                request.validate().map_err(|err| err.message_key),
                Err("ipc.error.entryIdInvalid".to_owned()),
                "请求只带条目 id，路径样式字符串必须被拒"
            );
        }

        let wrong_length = EntryIconRequest {
            entry_id: "abc".to_owned(),
        };
        assert!(wrong_length.validate().is_err());
    }

    #[test]
    fn preview_request_accepts_only_an_opaque_entry_id() {
        let valid = EntryPreviewRequest {
            entry_id: "a1b2c3d4e5f60718".to_owned(),
        };
        assert_eq!(valid.validate(), Ok(()));

        for smuggled in [
            "C:\\Users\\示例.txt",
            "..\\secret.png",
            "Users/report.png",
            "folder\\a",
            "a1b2c3d4e5f6071z",
        ] {
            let request = EntryPreviewRequest {
                entry_id: smuggled.to_owned(),
            };
            assert_eq!(
                request.validate().map_err(|err| err.message_key),
                Err("ipc.error.entryIdInvalid".to_owned()),
                "预览请求只带条目 id，路径样式字符串必须被拒"
            );
        }
    }

    #[test]
    fn drag_handle_shape_only_accepts_registry_tokens() {
        assert_eq!(validate_drag_handle_shape("d0:1a2b3c4d"), Ok(()));
        assert_eq!(validate_drag_handle_shape("d12:ABCDEF01"), Ok(()));

        for smuggled in [
            "C:\\Users\\示例.txt",
            "..\\secret.png",
            "Users/report.png",
            "",
            "d0",
            "d0:",
            "d0:1234",
            "d0:zzzzzzzz",
            "dx:1a2b3c4d",
        ] {
            assert_eq!(
                validate_drag_handle_shape(smuggled)
                    .map_err(|err| err.message_key)
                    .map_err(|key| format!("{key}<{smuggled}>")),
                Err(format!("ipc.error.dragHandleInvalid<{smuggled}>")),
                "路径样式字符串混进句柄清单必须在契约层就拒绝"
            );
        }
    }

    #[test]
    fn drop_paths_request_validates_target_and_handles() {
        let valid = DropPathsRequest {
            operation_id: "op-drop-1".to_owned(),
            destination: sample_target(),
            handles: vec!["d0:1a2b3c4d".to_owned(), "d1:e5f60718".to_owned()],
            effect: DragEffect::Copy,
        };
        assert_eq!(valid.validate(), Ok(()));

        let empty = DropPathsRequest {
            handles: Vec::new(),
            ..valid.clone()
        };
        assert_eq!(
            empty.validate().map_err(|err| err.message_key),
            Err("ipc.error.dropEmpty".to_owned()),
            "空句柄清单没有可落盘的条目，必须拒绝"
        );

        let mut smuggled = valid.clone();
        smuggled.handles = vec!["d0:1a2b3c4d".to_owned(), "C:\\Users\\示例.txt".to_owned()];
        assert_eq!(
            smuggled.validate().map_err(|err| err.message_key),
            Err("ipc.error.dragHandleInvalid".to_owned()),
            "路径样式句柄整单拒绝"
        );

        let mut expired_target = valid;
        expired_target.destination.segments = vec!["..".to_owned()];
        assert!(
            expired_target.validate().is_err(),
            "落点目标走 DirTarget 校验"
        );
    }

    #[test]
    fn clipboard_paste_request_validates_target_and_operation_id() {
        let valid = ClipboardPasteRequest {
            operation_id: "op-paste-1".to_owned(),
            destination: sample_target(),
        };
        assert_eq!(valid.validate(), Ok(()));

        let empty_id = ClipboardPasteRequest {
            operation_id: String::new(),
            ..valid.clone()
        };
        assert_eq!(
            empty_id.validate().map_err(|err| err.message_key),
            Err("ipc.error.operationIdInvalid".to_owned()),
            "空 Transaction 标识必须拒绝"
        );

        let bad_target = ClipboardPasteRequest {
            destination: DirTarget {
                root_id: String::new(),
                segments: Vec::new(),
            },
            ..valid
        };
        assert!(bad_target.validate().is_err(), "落点目标走 DirTarget 校验");
    }

    #[test]
    fn source_selection_request_validates_selection_and_target() {
        let valid = SourceSelectionRequest {
            source: sample_target(),
            entries: vec![sample_entry("a1b2c3d4e5f60718", "项目资料")],
            range: None,
        };
        assert_eq!(valid.validate(), Ok(()));

        // 清单与区间二选一（票 #33 同口径）；两者都空按 operationEmpty 拒绝。
        let empty = SourceSelectionRequest {
            entries: Vec::new(),
            range: None,
            ..valid.clone()
        };
        assert_eq!(
            empty.validate().map_err(|err| err.message_key),
            Err("ipc.error.operationEmpty".to_owned()),
            "空选择没有可拖出 / 可复制的条目，必须拒绝"
        );

        let mut both = valid.clone();
        both.range = Some(ViewRange {
            start: 0,
            end: 0,
            expected_total: 1,
            expected_revision: "9f2c1a7b4e6d8035".to_owned(),
            sort: SortSpec {
                key: SortKey::Name,
                direction: SortDirection::Asc,
            },
            filter: None,
            show_hidden: false,
        });
        assert_eq!(
            both.validate().map_err(|err| err.message_key),
            Err("ipc.error.rangeInvalid".to_owned()),
            "清单与区间同时给出时形状非法"
        );

        // 来源目标走 DirTarget 校验：父目录片段必须被拒（§7）。
        let mut smuggled = valid;
        smuggled.source.segments = vec!["..".to_owned()];
        assert!(smuggled.validate().is_err(), "来源目标越界片段必须被拒");
    }

    #[test]
    fn external_tools_list_is_capped_at_five() {
        let tool = |index: usize| ExternalToolView {
            program_ref: format!("prog-{index:x}"),
            display_name: format!("工具 {index}"),
            arg_template: "{dir}".to_owned(),
        };
        let five: Vec<ExternalToolView> = (0..5).map(tool).collect();
        assert!(validate_external_tools(&five).is_ok(), "5 个是上限内");

        let mut six = five;
        six.push(tool(6));
        assert_eq!(
            validate_external_tools(&six).map_err(|err| err.message_key),
            Err("ipc.error.externalToolsLimit".to_owned()),
            "第 6 个必须被拒"
        );
    }

    #[test]
    fn external_tool_template_only_accepts_controlled_placeholders() {
        for valid in ["{dir}", "{file}", "--folder {dir} {file}", "plain args"] {
            assert!(
                validate_external_tool_template(valid).is_ok(),
                "受控模板必须接受：{valid}"
            );
        }
        for invalid in ["{evil}", "--folder {unknown}", "unclosed {", "stray }", ""] {
            assert!(
                validate_external_tool_template(invalid).is_err(),
                "未知占位 / 孤立花括号 / 空模板必须拒绝：{invalid}"
            );
        }
    }

    #[test]
    fn external_tool_ref_shape_rejects_paths_and_uppercase() {
        assert!(validate_external_tool_ref("prog-19ab3c4d").is_ok());
        for invalid in [
            "C:\\Program Files\\app.exe",
            "prog-",
            "prog-ABCDE",
            "prog-xyz",
            "prog-19ab3c4d5e6f012345678901234567890",
        ] {
            assert!(
                validate_external_tool_ref(invalid).is_err(),
                "程序引用不得是路径 / 大写 / 超长：{invalid}"
            );
        }
    }

    #[test]
    fn launch_external_tool_request_rejects_path_smuggling() {
        let mut request = LaunchExternalToolRequest {
            program_ref: "prog-19ab3c4d".to_owned(),
            target: DirTarget {
                root_id: "drive-c".to_owned(),
                segments: vec!["Users".to_owned()],
            },
            entries: Vec::new(),
        };
        assert!(request.validate().is_ok(), "空白右键的合法请求应通过");

        request.program_ref = "C:\\app.exe".to_owned();
        assert!(request.validate().is_err(), "程序引用夹带路径必须被拒");
        request.program_ref = "prog-19ab3c4d".to_owned();
        request.target.segments = vec!["..".to_owned()];
        assert!(request.validate().is_err(), "目标越界片段必须被拒");
    }
}
