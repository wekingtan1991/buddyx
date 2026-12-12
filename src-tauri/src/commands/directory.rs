//! 目录浏览相关命令。

use std::sync::Arc;

use tauri::State;

use crate::contract::{
    BrowserHome, DirListingPage, DirListingRequest, DirTarget, IpcError, NavigationTargetView,
};
use crate::fs::{netprobe, roots};
use crate::state::AppState;

/// 返回可用浏览根与默认打开的目录。
///
/// 启动参数 `--open` 提供了可信目标时优先用它（票 #72）：目标已经过
/// `roots::resolve_input` 校验，前端拿到的仍是 `DirTarget`，不掺路径。
/// 快速访问要对 USERPROFILE / Desktop / Downloads 各做一次磁盘探测（票 #141）：
/// 这些位置落在漫游 / 重定向 / 断连网络卷上时单次 metadata 可阻塞数秒，而这是
/// 启动首屏路径——探测放阻塞线程池，主线程只回执。
#[tauri::command]
pub async fn get_browser_home(state: State<'_, AppState>) -> Result<BrowserHome, IpcError> {
    let startup = state.startup_target.clone();
    tauri::async_runtime::spawn_blocking(move || Ok(roots::browser_home_with(startup)))
        .await
        .unwrap_or_else(|_| Err(IpcError::io_error("ipc.error.ioError")))
}

/// 解析地址栏里用户原样输入的文本为逻辑目标。
///
/// 输入是用户敲进地址栏的字符串，不是前端拼好的路径：解析、盘符校验与
/// 目录存在性检查全部留在后端（coding-standards §7）。`is_dir` 是磁盘 IO，
/// 放在阻塞线程池，避免网络盘卡住异步运行时。
#[tauri::command]
pub async fn resolve_navigation_target(input: String) -> Result<NavigationTargetView, IpcError> {
    tauri::async_runtime::spawn_blocking(move || roots::resolve_input(&input))
        .await
        .unwrap_or_else(|_| Err(IpcError::io_error("ipc.error.ioError")))
}

/// 把逻辑目标格式化为地址栏显示文本，不访问磁盘。
#[tauri::command]
pub fn describe_navigation_target(target: DirTarget) -> Result<NavigationTargetView, IpcError> {
    roots::navigation_target_view(&target)
}

/// 按页枚举目录条目。
///
/// # 参数
/// `request` 只描述意图：根标识 + 相对片段 + 分页 + 排序。真实路径由后端拼装，
/// 前端不传、也不该传路径字符串（coding-standards §7）。
///
/// # 错误
/// 契约校验失败返回 `CONTRACT_VIOLATION`；目标不存在 / 无权限 / IO 失败分别
/// 映射到对应错误码，错误里不带路径。
///
/// # 线程
/// 扫描 10 万项目录是阻塞 IO，放到阻塞线程池执行，避免卡住异步运行时。
#[tauri::command]
pub async fn list_directory_page(
    state: State<'_, AppState>,
    request: DirListingRequest,
) -> Result<DirListingPage, IpcError> {
    let listings = Arc::clone(&state.listings);
    let icons = Arc::clone(&state.icons);
    let thumbnails = Arc::clone(&state.thumbnails);
    let target = request.target.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // 死 SMB 服务器在 metadata/read_dir 上要等 Windows ~21s 超时。票 #159：
        // 列目录前先限时探测（本地盘 / 非 SMB 目标零成本放行），放在 worker
        // 线程里，解析挂起也不占 IPC / UI。
        netprobe::guard(&request.target, netprobe::shared_cache())?;
        listings.page(&request)
    })
    .await
    .unwrap_or_else(|_| Err(IpcError::io_error("ipc.error.ioError")))
    .inspect(|page| {
        // 只为真正下发的可见页登记 id → 路径；离屏条目不在登记表里，
        // 前端也就不会为它发起取图（ADR-0005：不为整目录持有句柄）。
        // 图标与缩略图共用这份可见窗口语义，但各自维护独立登记表与缓存
        // （票 #59；ADR-0007 要求两条预算单列）。
        icons.register_visible(&target, &page.entries);
        thumbnails.register_visible(&target, &page.entries);
    })
}
