import type { AppPreferences, SortSpec } from "../../ipc/contract";

/** 与 Rust `AppPreferences::default()` 对应的前端默认值。 */
export const DEFAULT_PREFERENCES: AppPreferences = {
  density: "comfortable",
  defaultSort: { key: "name", direction: "asc" },
  language: "zh-CN",
  sidebarVisible: true,
  defaultView: "list",
  parallelCopy: false,
  showHidden: false,
};

/** 设置面板的全部默认排序选项；文案 key 见 i18n 的 `settings.sort.*`。 */
export const SORT_OPTIONS: readonly { sort: SortSpec; labelKey: string }[] = [
  { sort: { key: "name", direction: "asc" }, labelKey: "settings.sort.nameAsc" },
  { sort: { key: "name", direction: "desc" }, labelKey: "settings.sort.nameDesc" },
  { sort: { key: "modified", direction: "desc" }, labelKey: "settings.sort.modifiedDesc" },
  { sort: { key: "modified", direction: "asc" }, labelKey: "settings.sort.modifiedAsc" },
  { sort: { key: "kind", direction: "asc" }, labelKey: "settings.sort.kindAsc" },
  { sort: { key: "kind", direction: "desc" }, labelKey: "settings.sort.kindDesc" },
  { sort: { key: "size", direction: "desc" }, labelKey: "settings.sort.sizeDesc" },
  { sort: { key: "size", direction: "asc" }, labelKey: "settings.sort.sizeAsc" },
];

/** select 用的稳定字符串；两种排序方向都必须可区分。 */
export function sortOptionValue(sort: SortSpec): string {
  return `${sort.key}:${sort.direction}`;
}

/** 把 select 的值还原成排序契约；未知值回默认而不是写坏偏好。 */
export function parseSortOption(value: string): SortSpec | null {
  return SORT_OPTIONS.find((option) => sortOptionValue(option.sort) === value)?.sort ?? null;
}

/** 只替换一项偏好，其余字段原样保留；改动即存时整份回传后端。 */
export function withPreference<K extends keyof AppPreferences>(
  base: AppPreferences,
  key: K,
  value: AppPreferences[K],
): AppPreferences {
  return { ...base, [key]: value };
}
