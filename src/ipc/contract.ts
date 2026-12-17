/**
 * IPC 契约的 TS 镜像。
 *
 * 权威定义在 `src-tauri/src/contract/mod.rs`，本文件只做镜像，不引入独立语义。
 * 形状由 `contract.test.ts` 对照 `src-tauri/tests/fixtures/*.json` 校验：
 * 后端改了契约而这里没跟，测试就会红。
 *
 * 纯前端状态类型放 `src/features/**` 或 `src/lib/**`，不在这里定义——本文件
 * 出现的每个类型/常量都必须能在 Rust 权威定义里找到对应物（有守门测试）。
 */

/** 单页最多条目数，对应 Rust `contract::MAX_PAGE_SIZE`。 */
export const MAX_PAGE_SIZE = 500;

/** 缺省页大小，对应 Rust `contract::DEFAULT_PAGE_SIZE`。 */
export const DEFAULT_PAGE_SIZE = 200;

/** 相对层级深度上限，对应 Rust `contract::MAX_SEGMENT_DEPTH`。 */
export const MAX_SEGMENT_DEPTH = 64;

/** 过滤词长度上限，对应 Rust `contract::MAX_FILTER_LEN`（票 #14）。 */
export const MAX_FILTER_LEN = 256;

/** 覆盖暂存区条目上限，对应 Rust `contract::STAGING_MAX_ITEMS`（票 #12）。 */
export const STAGING_MAX_ITEMS = 100;

/** 覆盖暂存区字节上限，对应 Rust `contract::STAGING_MAX_BYTES`（512 MiB）。 */
export const STAGING_MAX_BYTES = 536870912;

/** 暂存条目超期天数，对应 Rust `contract::STAGING_MAX_AGE_DAYS`。 */
export const STAGING_MAX_AGE_DAYS = 30;

/** 单步撤销的估算字节上限，对应 Rust `contract::UNDO_STEP_MAX_BYTES`（票 #44）。 */
export const UNDO_STEP_MAX_BYTES = 4194304;

/** 单步撤销的条目数上限，对应 Rust `contract::UNDO_STEP_MAX_ITEMS`（票 #44）。 */
export const UNDO_STEP_MAX_ITEMS = 20000;

/**
 * 拖拽句柄注册表的单窗口容量上限，对应 Rust `contract::DRAG_REGISTRY_CAPACITY`（票 #206）。
 *
 * 超过容量由后端按 LRU 淘汰；句柄只在「拖入摘要 → 确认落盘」的短窗口内有效。
 */
export const DRAG_REGISTRY_CAPACITY = 4096;

/**
 * 拖入摘要事件携带的展示名条数上限，对应 Rust `contract::DRAG_SUMMARY_NAME_LIMIT`（票 #206）。
 *
 * 展示名由后端从真实路径取名称片段生成，前端不做字符串切割（coding-standards §7）。
 */
export const DRAG_SUMMARY_NAME_LIMIT = 5;

export type EntryKind = "directory" | "file";

export type SortKey = "name" | "modified" | "kind" | "size";

export type SortDirection = "asc" | "desc";

export interface SortSpec {
  key: SortKey;
  direction: SortDirection;
}

/** 应用级行高密度档位。 */
export type DensityPreference = "compact" | "comfortable" | "spacious";

/** 应用级界面语言。 */
export type AppLanguage = "zh-CN" | "en-US";

/** 应用级默认视图；不约束会话内切换（票 #128 / #126）。 */
export type ViewModePreference = "list" | "grid" | "columns";

/**
 * 写盘的应用级偏好：只有七项（主题偏好已删，票 #238 / #244）。
 *
 * 标签页 / 分屏 / 选区 / 撤销栈属于会话态（ADR-0003），不在此结构里。
 * 旧配置的 `theme` 键由后端解码前剔除。
 */
export interface AppPreferences {
  density: DensityPreference;
  defaultSort: SortSpec;
  language: AppLanguage;
  sidebarVisible: boolean;
  defaultView: ViewModePreference;
  /** 海量小文件复制的并行 IO 段（票 #161）；新设置默认关闭。 */
  parallelCopy: boolean;
  /** 列出 hidden 条目（票 #232）；受保护的系统文件不受它影响。 */
  showHidden: boolean;
}

/**
 * 外部工具清单上限（票 #120 用户拍板：5 个），对应 Rust
 * `contract::MAX_EXTERNAL_TOOLS`。
 */
export const MAX_EXTERNAL_TOOLS = 5;

/**
 * 外部工具视图（票 #120）：对应 Rust `ExternalToolView`，**没有程序路径**。
 *
 * `programRef` 是后端铸造的不透明引用；真实路径留在 Rust 私有映射，前端只
 * 回传它表达「用哪个程序」（§7）。
 */
export interface ExternalToolView {
  programRef: string;
  displayName: string;
  /** 只认 `{dir}` / `{file}` 两个受控占位。 */
  argTemplate: string;
}

/** 选程序回执（票 #120），对应 Rust `PickProgramOutcome`。 */
export interface PickProgramOutcome {
  programRef: string;
  /** 仅文件名，不含目录。 */
  displayName: string;
}

/** 启动外部工具请求（票 #120），对应 Rust `LaunchExternalToolRequest`。 */
export interface LaunchExternalToolRequest {
  programRef: string;
  target: DirTarget;
  entries: OperationEntry[];
}

export interface PageRequest {
  /** 从 0 开始的条目偏移。 */
  offset: number;
  /** 本页最多条目数，取值 1..=MAX_PAGE_SIZE。 */
  limit: number;
}

/**
 * 枚举目标：后端发放的根标识 + 相对片段。
 *
 * 红线（coding-standards §7）：这里没有完整路径字段，也不允许新增——前端只描述意图。
 */
export interface DirTarget {
  rootId: string;
  segments: string[];
}

export interface DirListingRequest {
  target: DirTarget;
  page: PageRequest;
  sort: SortSpec;
  /**
   * 当前目录的实时过滤词（票 #14）。
   *
   * 只是要在名称里找的文本，不是路径：后端在当前目录的已排序结果上做大小写
   * 不敏感匹配（空白分隔的多个词按「全部命中」），不建索引、不递归。空串或
   * 缺省表示不过滤。
   */
  filter?: string | null;
  /**
   * 「显示隐藏文件」开关（票 #232）；缺省 `false`，对齐 Explorer 出厂默认。
   *
   * `false` 时 hidden 与 system 条目都不列出；`true` 只放行 hidden——受保护的
   * 系统文件仍隐藏（二级开关属 #299）。口径随请求显式传给后端，属于视图。
   */
  showHidden?: boolean;
}

/** 浏览根的种类：盘符根 / UNC 共享根（票 #55）。 */
export type RootKind = "drive" | "unc";

/**
 * 后端发放的浏览根。
 *
 * `label` 是语言无关标签：盘符根是 `C:`，UNC 共享根是 `\\server\share`。
 * 展示文案按 `kind` 选模板，前端不解析 `id`（UNC 标识是不透明编码）。
 */
export interface RootDescriptor {
  id: string;
  label: string;
  kind: RootKind;
}

/** 侧栏快速访问项：`labelKey` 由前端查 i18n 文案，目标仍是逻辑标识。 */
export interface QuickAccessEntry {
  id: string;
  labelKey: string;
  target: DirTarget;
}

/**
 * 地址栏命令的返回值。
 *
 * `displayPath` 由 Rust 生成：前端不拼路径、不假设分隔符（coding-standards §7）。
 * `root` 是目标所属根的描述符：UNC 根是用户临时敲进来的，启动根清单里没有它，
 * 后端随导航结果带回来，前端据此登记（票 #55）。
 */
export interface NavigationTargetView {
  target: DirTarget;
  root: RootDescriptor;
  displayPath: string;
}

/** 启动信息：可用根 + 默认打开的目录 + 快速访问项。 */
export interface BrowserHome {
  roots: RootDescriptor[];
  initialTarget: DirTarget | null;
  quickAccess: QuickAccessEntry[];
}

/** 条目摘要：只有不透明 id 与展示字段，没有路径。 */
export interface EntrySummary {
  id: string;
  name: string;
  /** 本地化展示名（desktop.ini，票 #162）：排序/过滤跟随它；无则 null。 */
  label: string | null;
  kind: EntryKind;
  /** 目录为 null。 */
  sizeBytes: number | null;
  /** Unix 毫秒时间戳；取不到时为 null。 */
  modifiedAtMs: number | null;
  /** 云盘占位文件（GLOSSARY：内容仍在云端、本地只有元数据）。 */
  isPlaceholder: boolean;
  /** Windows junction / 符号链接标记；种类由链接目标决定，二者互相独立。 */
  isSymlink: boolean;
}

/**
 * 取图请求：只有后端铸造的不透明 id（票 #14）。
 *
 * 红线（coding-standards §7）：没有路径、没有目录目标、没有名称片段。
 */
export interface EntryIconRequest {
  entryId: string;
}

/**
 * 取图结果：解码后的 RGBA8888 位图（票 #14）。
 *
 * `isFallback` 为 true 时 `rgba` 为空，前端继续渲染类型映射字形——绝不空块。
 */
export interface EntryIcon {
  entryId: string;
  /** 位图边长（像素）；降级时为 0。 */
  width: number;
  height: number;
  /** RGBA8888 像素，自上而下；降级时为空。 */
  rgba: number[];
  isFallback: boolean;
}

/**
 * 单文件预览请求（票 #338）：只有后端铸造的不透明条目 id。
 * 路径由后端从可见页登记表反解，前端不构造、不猜测路径。
 */
export interface EntryPreviewRequest {
  entryId: string;
}

/** 预览判型：后端按魔数判定，前端只据此选渲染分支。 */
export type PreviewKind = "image" | "audio" | "video" | "text" | "tooLarge" | "unsupported";

/**
 * 单文件预览载荷（票 #338）。
 *
 * `payloadBase64` 内联字节，前端拼 `data:<mime>;base64,…`（图片/音视频/text）。
 * `tooLarge` / `unsupported` 态载荷为空，按 `kind` 显示文案，不走 toast。
 * `name` 由后端从真实路径取，前端不切字符串。
 */
export interface EntryPreview {
  entryId: string;
  name: string;
  kind: PreviewKind;
  mime: string;
  payloadBase64: string;
  sizeBytes: number;
  truncated: boolean;
}

export interface DirListingPage {
  entries: EntrySummary[];
  /** 当前目录条目总数；有过滤词时是命中数。 */
  total: number;
  /** null 表示已到末尾。 */
  nextOffset: number | null;
  /**
   * 本页所属排序快照的内容指纹（16 位十六进制，票 #70）。
   *
   * 同一份快照的每一页指纹相同；目录内容真的变了才会变。前端用它拒绝
   * 「与已采纳快照不同源」的页，并在 `ViewRange` 中原样回传。
   */
  revision: string;
}

/**
 * 目录监听下发的一次变化（票 #14）。
 *
 * 只带逻辑目标：前端不需要、也不允许知道路径。`degraded` 表示该目录的
 * 自动刷新已失效（网络盘断连等），前端降级为手动刷新并给出提示。
 */
export interface DirectoryChange {
  changed: DirTarget[];
  degraded: DirTarget[];
}

/** 拖拽效果（票 #207 拍板）：拖入默认复制、Ctrl 反转为移动；对外拖出恒为复制。 */
export type DragEffect = "copy" | "move";

/** 拖放落点坐标（物理像素，`WindowEvent::DragDrop` 原样转发）。 */
export interface DragDropPosition {
  x: number;
  y: number;
}

/**
 * 外部拖入的摘要事件载荷（票 #206）。
 *
 * 真实路径在 Rust 侧接住后立即换成不透明句柄：前端拿不到、也伪造不出任意
 * 路径。摘要字段（数量 / 展示名 / 含目录 / 跨卷）全部由 Rust 生成，前端只展示。
 */
export interface DragInSummary {
  /** 本次拖入条目的句柄清单；落盘时原样回传给 `drop_paths`。 */
  handles: string[];
  /** 拖入条目总数（等于 `handles` 长度）。 */
  count: number;
  /** 前 `DRAG_SUMMARY_NAME_LIMIT` 个展示名（只有名称片段，绝无路径）。 */
  names: string[];
  /** 是否含有目录条目；前端据此提示「将整目录复制」。 */
  containsDirectory: boolean;
  /** 条目是否来自多个不同的卷。 */
  crossVolume: boolean;
  /** 落点坐标（物理像素）。 */
  position: DragDropPosition;
  /** 建议效果：拖入基线恒为复制（票 #207），修饰键反转由前端判定。 */
  suggestedEffect: DragEffect;
}

/**
 * 拖入悬停通知（票 #225）：只有落点坐标，供前端做命中栏高亮。
 *
 * `position` 为 `null` 表示拖拽已离开窗口（`DragDropEvent::Leave`），前端
 * 清高亮。坐标是物理像素，与 `DragDropPosition` 同一坐标系。
 */
export interface DragOverNotice {
  /** 悬停落点（物理像素）；null 表示已离开。 */
  position: DragDropPosition | null;
}

/**
 * 拖入落盘请求：句柄在后端反查回真实路径后走既有复制/移动管线（票 #206）。
 *
 * 同名冲突按拍板口径「跳过并汇总」（票 #207），所以没有冲突策略字段；
 * 请求里只有句柄与逻辑目标，路径不出 fs 层（coding-standards §7）。
 */
export interface DropPathsRequest {
  /** 本次落盘 Transaction 的标识；与复制/移动共用进度与取消队列（票 #44）。 */
  operationId: string;
  /** 落点目录；前端只传自己正在浏览的逻辑目标。 */
  destination: DirTarget;
  /** 拖入摘要事件下发的句柄清单，原样回传。 */
  handles: string[];
  /** 落盘效果：复制或移动。 */
  effect: DragEffect;
}

/**
 * 对外拖出 / OS 剪贴板共用的源选择描述（票 #205）。
 *
 * 前端只给逻辑标识（逻辑目标 + 条目清单或视图区间），真实路径由后端解析，
 * 路径不出 fs 层（coding-standards §7）；显式清单与区间二选一，规则与文件
 * 操作一致。两条命令共用：`start_drag` 把选择交给 OLE 对外拖出（独立 STA
 * 线程，恒声明 COPY），`copy_entries_to_clipboard` 同步写 OS 剪贴板
 * （Ctrl+C 的键盘等价入口，票 #205 AC8）。
 */
export interface SourceSelectionRequest {
  /** 拖出 / 复制的来源目录。 */
  source: DirTarget;
  /** 显式条目清单；与 `range` 二选一，带 `range` 时必须为空。 */
  entries: OperationEntry[];
  /** 按 `source` 视图行号的选区意图；与 `entries` 二选一，为空时不出现在线上。 */
  range?: ViewRange | null;
}

/** `start_drag` 回执：OLE 拖出已在独立 STA 线程启动，`total` 是交给系统的路径数。 */
export interface StartDragAccepted {
  total: number;
}

/**
 * OS 剪贴板复制回执。`osClipboard = false` 表示系统剪贴板写入失败
 * （应用内复制不受影响，前端据此提示）；`total` 是解析出的条目数。
 */
export interface ClipboardCopyOutcome {
  total: number;
  osClipboard: boolean;
}

/**
 * 剪贴板粘贴请求（票 #336）：后端自读 OS 剪贴板（`CF_HDROP`）并落进既有
 * copy/move 共用管线。
 *
 * 请求只含 Transaction 标识与逻辑目标，路径完全不出 Rust（coding-standards
 * §7）；冲突策略按拖入同款固定「跳过并汇总」（票 #207），没有策略字段。
 */
export interface ClipboardPasteRequest {
  /** 本次粘贴 Transaction 的标识；与复制/移动共用进度与取消队列（票 #44）。 */
  operationId: string;
  /** 粘贴落点；前端只传自己正在浏览的逻辑目标。 */
  destination: DirTarget;
}

/**
 * 剪贴板粘贴回执（票 #336）。
 *
 * `total = 0` 表示 OS 剪贴板没有文件内容、或全部来源就在落点目录本身
 * （静默无事可做，前端据此回退应用内载荷）；`effect` 回传按
 * `Preferred DropEffect` 归一后的实际效果（移动粘贴已被受理，应用内
 * 剪切载荷应让位清空）。
 */
export interface ClipboardPasteOutcome {
  operationId: string;
  total: number;
  effect: DragEffect;
}

/**
 * 文件打开请求（票 #188）：前端只给逻辑目标 + 一条条目，真实路径由后端
 * 解析（coding-standards §7）；目录不走本命令（前端维持导航分支）。
 *
 * `allowExternal` 只服务 `.url` 外链的两阶段确认（coding-standards §6）：
 * 第一跳不传（默认 false），后端回 `needsExternalConfirm` + 预览地址；前端
 * 明确确认后带 true 重发才交给系统。http/https 白名单之外的目标无论该标志
 * 都拒绝，不静默执行。
 */
export interface OpenEntryRequest {
  /** 要打开的条目所在目录。 */
  target: DirTarget;
  /** 要打开的文件条目（一条）。 */
  entry: OperationEntry;
  /** `.url` 外链二次确认标志；其余条目忽略该值。 */
  allowExternal?: boolean;
}

/** `open_entry` 结果分类：只区分前端要做的下一步，不携带路径。 */
export type OpenOutcomeKind = "opened" | "noAssociation" | "needsDownload" | "needsExternalConfirm";

/**
 * `open_entry` 回执；`url` 仅在 `needsExternalConfirm` 时携带（前端确认框的
 * 目标预览），其余分类不出现在线上。
 */
export interface OpenOutcome {
  result: OpenOutcomeKind;
  url?: string;
}

/**
 * 条目属性请求（票 #200）：单条目（票面拍板：多选禁用入口，结构上只收
 * 一条）。前端只给逻辑目标 + 条目标识，真实路径由后端解析（§7）。
 */
export interface EntryPropertiesRequest {
  /** 条目所在目录。 */
  target: DirTarget;
  /** 要展示属性的条目（一条）。 */
  entry: OperationEntry;
}

/**
 * `show_entry_properties` 回执：解析与校验已通过，属性对话框正在独立
 * 线程打开。没有字段要回传——对话框本身就是结果。
 * 镜像 Rust 空结构体，用 `Record<string, never>` 表达「无字段」。
 */
export type PropertiesAccepted = Record<string, never>;

/**
 * 复制路径回执（票 #200）：路径已按行序写进 OS 剪贴板。`names` 是条目名
 * 清单（顺序与列表一致），供前端提示；真实路径不上线（§7）。
 * `osClipboard = false` 表示系统剪贴板写入失败（前端据此提示）。
 */
export interface EntryPathsOutcome {
  total: number;
  osClipboard: boolean;
  names: string[];
}

/** 一次文件操作的类型，对应 Rust `contract::OperationKind`（票 #44 加入 delete）。 */
export type OperationKind = "copy" | "move" | "delete";

/** 同名冲突的单条决定（票 #12）。 */
export type ConflictResolution = "skip" | "overwrite" | "keepBoth";

/** 冲突策略：`default` 即「应用到全部」，`overrides` 是逐条选择。 */
export interface ConflictPolicy {
  default: ConflictResolution;
  /** 键是条目 id，未知 id 由后端忽略。 */
  overrides: Record<string, ConflictResolution>;
}

/** 探测到的单个同名冲突；只有 id 与展示名。 */
export interface ConflictEntry {
  entryId: string;
  name: string;
}

/** 存储介质分类，决定删除是否进回收站。 */
export type StorageMedium = "fixed" | "removable" | "network" | "unknown";

/** 冲突探测结果：提交前一次返回所有同名项 + 目标介质。 */
export interface ConflictProbe {
  conflicts: ConflictEntry[];
  medium: StorageMedium;
}

/** 删除前的介质探测结果；permanent 为 true 表示强确认后永久删除。 */
export interface DeleteProbe {
  medium: StorageMedium;
  permanent: boolean;
}

/** 操作中的单个条目：只有不透明 id 与展示名片段，前端不传路径。 */
export interface OperationEntry {
  id: string;
  name: string;
}

/**
 * 按视图行号描述的选区（票 #33）。
 *
 * 前端只持可见窗口：Ctrl+A 或跨页 Shift 选区覆盖的行绝大多数根本没有加载，
 * 逐条回传 `OperationEntry` 等于静默丢掉它们。这时改为描述「当前视图的第几行
 * 到第几行」，由后端按同一份排序缓存与过滤规则解析成具体条目——整目录清单
 * 不过 IPC（ADR-0005 红线），路径也仍然只在后端。
 */
export interface ViewRange {
  /** 起始行（含），从 0 开始。 */
  start: number;
  /** 结束行（含）。 */
  end: number;
  /**
   * 选区所依据的视图总数（有过滤词时是命中数）。
   *
   * 乐观并发守卫：后端解析出的视图总数与之不符，说明目录在选区之后变过，
   * 行号已经对不上用户看到的条目——整单拒绝（`ipc.error.selectionExpired`），
   * 前端刷新后让用户重选，绝不按过期行号动手。
   */
  expectedTotal: number;
  /**
   * 选区所依据的排序快照指纹（`DirListingPage.revision`，票 #70）。
   *
   * 只比总数挡不住「删一个、建一个」：条目数不变时行号整体错位。后端提交时
   * 强制重扫并比对指纹，不符同样整单拒绝。
   */
  expectedRevision: string;
  /** 选区所依据的排序；行号只在这个排序下有意义。 */
  sort: SortSpec;
  /** 选区所依据的过滤词；语义与 `DirListingRequest.filter` 完全相同。 */
  filter?: string | null;
  /**
   * 选区所依据的可见性口径（票 #232）；语义与 `DirListingRequest.showHidden`
   * 完全相同——行号只在同一口径下有意义。
   */
  showHidden?: boolean;
}

/** 文件操作请求：源/目标都是逻辑目标，后端负责拼路径与越界校验。 */
export interface FileOperationRequest {
  operationId: string;
  kind: OperationKind;
  source: DirTarget;
  destination: DirTarget;
  /** 显式条目清单；与 `range` 二选一，带 `range` 时必须为空。 */
  entries: OperationEntry[];
  /**
   * 按 `source` 视图行号的选区（票 #33）；与 `entries` 二选一。
   *
   * 选区完全落在已缓存页时照旧发 `entries`；跨未加载页（Ctrl+A、Shift+End、
   * 跨页 Shift 点击）只能发它——前端拿不到那些条目的 id。
   */
  range?: ViewRange | null;
  /** 缺省时后端按 `skip` 处理（兼容票 #10 的旧前端）。 */
  conflictPolicy?: ConflictPolicy;
  /**
   * 网络目的地上的覆盖是否已获强确认（票 #55）。
   *
   * 网络盘 / UNC 到本机是跨卷，旧文件不能进暂存区（等于整份下载再上传），
   * 所以那边的覆盖不可撤销，必须先弹「旧文件不可恢复」再置 true。
   */
  allowPermanentOverwrite?: boolean;
}

/** 提交回执：操作已在后台排队，用 operationId 订阅进度/取消。 */
export interface OperationAccepted {
  operationId: string;
  total: number;
}

/** Transaction 状态；部分完成 = 有成功也有跳过（ADR-0003）。 */
export type TransactionState =
  "queued" | "running" | "partiallyCompleted" | "completed" | "cancelled" | "failed";

/** 部分失败的分类，前端按它查 i18n key 对应的文案。 */
export type FailureKind =
  | "PATH_TOO_LONG"
  | "FILE_LOCKED"
  | "ACCESS_DENIED"
  | "NAME_CONFLICT"
  | "IO_ERROR"
  | "DIRECTORY_NOT_EMPTY"
  | "NOT_IN_TRASH"
  | "NOT_IN_STAGING"
  | "NEEDS_PERMANENT_CONFIRMATION"
  | "SHELL_UNAVAILABLE"
  | "ENGINE_NOT_STARTED";

/** 单条失败记录；holder 仅进程名，不含路径。 */
export interface OperationFailure {
  entryId: string;
  name: string;
  kind: FailureKind;
  messageKey: string;
  holder: string | null;
}

/** 操作进度快照：Tauri 事件与轮询共用同一形状。 */
export interface OperationProgress {
  operationId: string;
  kind: OperationKind;
  state: TransactionState;
  completed: number;
  failed: number;
  total: number;
  currentName: string;
  failures: OperationFailure[];
  /** 操作成功但撤销步因超限降级为不可撤销（票 #44）；前端终态据此提示。 */
  undoDegraded: boolean;
}

/** 立即执行的变更类型（不经过后台队列）。 */
export type MutationKind = "delete" | "rename" | "createFolder";

/** 撤销步骤的类型。 */
export type UndoKind = "delete" | "move" | "rename" | "createFolder" | "overwrite";

/** 撤销栈状态：前端据此禁用 Ctrl+Z 与展示剩余步数。 */
export interface UndoState {
  canUndo: boolean;
  depth: number;
  capacity: number;
}

/** 撤销时因原位置被占用而改名的条目；只有名称片段，没有路径。 */
export interface RestoreRename {
  from: string;
  to: string;
}

/** 撤销结果；`state` 是撤销后的栈状态。 */
export interface UndoOutcome {
  kind: UndoKind;
  completed: number;
  skipped: number;
  failures: OperationFailure[];
  /** 非空时前端必须给用户明显提示（ADR-0003）。 */
  renames: RestoreRename[];
  state: UndoState;
}

/** 删除/重命名/新建的结果；`createdName` 仅新建时有值。 */
export interface MutationOutcome {
  kind: MutationKind;
  completed: number;
  skipped: number;
  failures: OperationFailure[];
  createdName: string | null;
}

/**
 * 删除请求：目标目录 + 条目 id/名称片段。
 *
 * 条目表达与 `FileOperationRequest` 相同（票 #33）：`entries` 与 `range` 二选一。
 */
export interface DeleteRequest {
  /** 本次删除的 Transaction 标识；与复制/移动共用进度与取消队列（票 #44）。 */
  operationId: string;
  target: DirTarget;
  /** 显式条目清单；与 `range` 二选一，带 `range` 时必须为空。 */
  entries: OperationEntry[];
  /** 按目标视图行号的选区（票 #33）；与 `entries` 二选一。 */
  range?: ViewRange | null;
  /** 仅不可回收介质 + 用户强确认后置 true；固定盘忽略。 */
  allowPermanent?: boolean;
}

/** 重命名请求：只改单个条目的名称片段。 */
export interface RenameRequest {
  target: DirTarget;
  entry: OperationEntry;
  newName: string;
}

/** 新建文件夹请求；`name` 是建议名，冲突序号由后端决定。 */
export interface CreateFolderRequest {
  target: DirTarget;
  name: string;
}

/** 更新检查结果（票 #198）：无更新时明确回 `upToDate`，不静默。 */
export interface UpdateCheckResult {
  status: UpdateAvailability;
  /** 仅 `available` 时给出；版本号是纯文本。 */
  version?: string;
  /** RFC 3339 日期字符串。 */
  date?: string;
  /** 更新说明，纯文本；前端不按 HTML 渲染。 */
  notes?: string;
}

export type UpdateAvailability = "upToDate" | "available";

/** 下载进度事件：只带计数，没有下载物路径（§7 路径红线）。 */
export interface UpdateDownloadEvent {
  kind: UpdateDownloadEventKind;
  downloaded: number;
  total?: number;
}

export type UpdateDownloadEventKind = "started" | "progress" | "finished";

/** 失败留痕：下次启动读一次并清除；只记分类，不带原始错误文本。 */
export interface UpdateFailure {
  stage: UpdateFailureStage;
}

export type UpdateFailureStage = "check" | "download" | "install" | "operationActive";

export type IpcErrorCode =
  | "CONTRACT_VIOLATION"
  | "NOT_IMPLEMENTED"
  | "NOT_FOUND"
  | "ACCESS_DENIED"
  | "IO_ERROR"
  | "NOT_READY"
  | "SERVER_SILENT";

/** 跨 IPC 边界的结构化错误：不带路径、不带原始系统错误文本。 */
export interface IpcError {
  code: IpcErrorCode;
  /** 查 i18n 文案的 key，例如 `ipc.error.notImplemented`。 */
  messageKey: string;
  params: Record<string, string>;
}
