/**
 * IPC 契约的 TS 镜像。
 *
 * 权威定义在 `src-tauri/src/contract/mod.rs`，本文件只做镜像，不引入独立语义。
 * 形状由 `contract.test.ts` 对照 `src-tauri/tests/fixtures/*.json` 校验：
 * 后端改了契约而这里没跟，测试就会红。
 */

/** 单页最多条目数，对应 Rust `contract::MAX_PAGE_SIZE`。 */
export const MAX_PAGE_SIZE = 500;

/** 缺省页大小，对应 Rust `contract::DEFAULT_PAGE_SIZE`。 */
export const DEFAULT_PAGE_SIZE = 200;

/** 相对层级深度上限，对应 Rust `contract::MAX_SEGMENT_DEPTH`。 */
export const MAX_SEGMENT_DEPTH = 64;

export type EntryKind = "directory" | "file";

export type SortKey = "name" | "modified" | "kind" | "size";

export type SortDirection = "asc" | "desc";

export interface SortSpec {
  key: SortKey;
  direction: SortDirection;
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
}

/** 后端发放的浏览根（M0 为盘符根）。`label` 是语言无关标签，如 `C:`。 */
export interface RootDescriptor {
  id: string;
  label: string;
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
 */
export interface NavigationTargetView {
  target: DirTarget;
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
  kind: EntryKind;
  /** 目录为 null。 */
  sizeBytes: number | null;
  /** Unix 毫秒时间戳；取不到时为 null。 */
  modifiedAtMs: number | null;
  /** 云盘占位文件（GLOSSARY：内容仍在云端、本地只有元数据）。 */
  isPlaceholder: boolean;
}

export interface DirListingPage {
  entries: EntrySummary[];
  total: number;
  /** null 表示已到末尾。 */
  nextOffset: number | null;
}

export type IpcErrorCode =
  "CONTRACT_VIOLATION" | "NOT_IMPLEMENTED" | "NOT_FOUND" | "ACCESS_DENIED" | "IO_ERROR";

/** 跨 IPC 边界的结构化错误：不带路径、不带原始系统错误文本。 */
export interface IpcError {
  code: IpcErrorCode;
  /** 查 i18n 文案的 key，例如 `ipc.error.notImplemented`。 */
  messageKey: string;
  params: Record<string, string>;
}
