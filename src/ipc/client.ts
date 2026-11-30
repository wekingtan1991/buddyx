import { invoke } from "@tauri-apps/api/core";

import type { DirListingPage, DirListingRequest } from "./contract";

/**
 * 按页枚举目录条目。
 *
 * 只传根标识与相对片段，永不传拼接好的路径——路径由 Rust 后端拼装与校验
 * （coding-standards §7）。
 */
export function listDirectoryPage(
  request: DirListingRequest,
): Promise<DirListingPage> {
  return invoke<DirListingPage>("list_directory_page", { request });
}
