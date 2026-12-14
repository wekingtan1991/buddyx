/**
 * 浏览控制器的公共入口（票 #236）。
 *
 * 拆分后装配在 `controller.ts`，各领域在 keyboard / operations / paging /
 * watch / navigation / mutations / panes / dragInHook / notices；本文件只保留
 * 原有导出面——App 与组件层（含全部既有测试）的 import 路径不变。
 */
export { useDirectoryBrowserController as useDirectoryBrowser } from "./controller";
export type {
  AddressResolution,
  BrowserController,
  BrowserNotice,
  ColumnChainView,
  ColumnView,
  ConflictPrompt,
  ExternalLinkPrompt,
  KeyboardCommandEvent,
  ListViewPane,
  OperationView,
  PaneController,
  PaneDropPayload,
  PermanentDeletePrompt,
  RenameTarget,
  TabSummary,
} from "./controllerTypes";
