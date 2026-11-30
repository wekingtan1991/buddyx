import { invoke } from "@tauri-apps/api/core";

import type {
  BrowserHome,
  DirListingPage,
  DirListingRequest,
  DirTarget,
  NavigationTargetView,
} from "./contract";

/**
 * 前端依赖的 IPC 端口。
 *
 * 组件只依赖这个接口而不是直接调用 `invoke`：测试可以注入内存实现，
 * 生产走 Tauri。端口边界之外没有第二套语义。
 */
export interface IpcClient {
  getBrowserHome(): Promise<BrowserHome>;
  listDirectoryPage(request: DirListingRequest): Promise<DirListingPage>;
  /** 解析用户原样输入的地址栏文本；路径解析由 Rust 完成。 */
  resolveNavigationTarget(input: string): Promise<NavigationTargetView>;
  /** 把逻辑目标格式化为地址栏显示文本；不访问磁盘。 */
  describeNavigationTarget(target: DirTarget): Promise<NavigationTargetView>;
}

/** 生产实现：经 Tauri 调用 Rust 命令。 */
export const ipcClient: IpcClient = {
  getBrowserHome(): Promise<BrowserHome> {
    return invoke<BrowserHome>("get_browser_home");
  },

  /**
   * 按页枚举目录条目。
   *
   * 只传根标识与相对片段，永不传拼接好的路径——路径由 Rust 后端拼装与校验
   * （coding-standards §7）。
   */
  listDirectoryPage(request: DirListingRequest): Promise<DirListingPage> {
    return invoke<DirListingPage>("list_directory_page", { request });
  },

  resolveNavigationTarget(input: string): Promise<NavigationTargetView> {
    // `input` 是用户输入，不是前端拼接的路径；后端负责解析与校验。
    return invoke<NavigationTargetView>("resolve_navigation_target", { input });
  },

  describeNavigationTarget(target: DirTarget): Promise<NavigationTargetView> {
    return invoke<NavigationTargetView>("describe_navigation_target", { target });
  },
};
