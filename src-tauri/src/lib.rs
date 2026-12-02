//! BuddyX 库入口：桌面 bin 与移动端入口共用同一份装配逻辑。

use std::sync::Arc;

use tauri::{Emitter, Manager};

pub mod commands;
pub mod contract;
pub mod fs;
pub mod state;
pub mod undo;

/// 目录监听的推送事件名；与 TS 镜像的 `DIRECTORY_CHANGED_EVENT` 对应。
pub const DIRECTORY_CHANGED_EVENT: &str = "buddyx://directory-changed";

/// 声明 IPC 命令名、前端参数键与 handler 的单一真相源（票 #71）。
///
/// 命令清单、`generate_handler!` 与 Tauri 反射出的真实命令名由同一份路径生成：
/// 任一侧改名都会让 `contract_snapshot.rs` 或编译失败，不再依赖人工同步。
/// 参数键只列前端必须传的字段，Tauri 注入的 `State` / `Window` / `AppHandle` 不计。
macro_rules! define_ipc_surface {
    ($(($name:literal, $path:path, [$($arg:literal),*])),+ $(,)?) => {
        /// 命令名 → 前端必须传入的参数键；与 TS 镜像 + fixture 三方对齐。
        pub const IPC_COMMANDS: &[(&str, &[&str])] = &[$(($name, &[$($arg),*])),+];

        /// 由 `#[tauri::command]` 反射出的真实命令名，用来钉住手写清单。
        pub fn reflected_command_names() -> Vec<&'static str> {
            vec![$(tauri::command_metadata!($path).name),+]
        }

        /// 反射出的全部参数键（含 Tauri 注入的 `state` / `window` / `app` / `watch`）。
        ///
        /// 测试过滤掉注入键后与 `IPC_COMMANDS` 比对，签名被偷偷改名就会红。
        pub fn reflected_command_arguments() -> Vec<(&'static str, Vec<&'static str>)> {
            vec![$({
                let metadata = tauri::command_metadata!($path);
                (metadata.name, metadata.arguments.to_vec())
            }),+]
        }

        /// 生成 Tauri invoke handler；与 `IPC_COMMANDS` 共用同一份命令路径。
        pub fn ipc_handler(
        ) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
            tauri::generate_handler![$($path),+]
        }
    };
}

define_ipc_surface![
    (
        "get_browser_home",
        commands::directory::get_browser_home,
        []
    ),
    (
        "resolve_navigation_target",
        commands::directory::resolve_navigation_target,
        ["input"]
    ),
    (
        "describe_navigation_target",
        commands::directory::describe_navigation_target,
        ["target"]
    ),
    (
        "list_directory_page",
        commands::directory::list_directory_page,
        ["request"]
    ),
    (
        "set_watched_directories",
        commands::watch::set_watched_directories,
        ["targets"]
    ),
    (
        "probe_conflicts",
        commands::operations::probe_conflicts,
        ["request"]
    ),
    (
        "start_file_operation",
        commands::operations::start_file_operation,
        ["request"]
    ),
    (
        "cancel_file_operation",
        commands::operations::cancel_file_operation,
        ["operationId"]
    ),
    (
        "get_operation_progress",
        commands::operations::get_operation_progress,
        ["operationId"]
    ),
    (
        "probe_delete_target",
        commands::mutations::probe_delete_target,
        ["target"]
    ),
    (
        "delete_entries",
        commands::mutations::delete_entries,
        ["request"]
    ),
    (
        "rename_entry",
        commands::mutations::rename_entry,
        ["request"]
    ),
    (
        "create_folder",
        commands::mutations::create_folder,
        ["request"]
    ),
    ("undo_last", commands::mutations::undo_last, []),
    ("get_undo_state", commands::mutations::get_undo_state, [])
];

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(state::AppState::new())
        .setup(|app| {
            let handle = app.handle().clone();
            let sink: fs::watch::DirectoryChangeSink = Arc::new(move |change| {
                // 事件发不出去只影响「自动刷新」这一层，不能让浏览报错；
                // 但要留诊断痕迹，不静默吞错（coding-standards §3.3）。
                if let Err(error) = handle.emit(DIRECTORY_CHANGED_EVENT, change) {
                    eprintln!("[buddyx][watch] 变化事件发送失败：{error}");
                }
            });
            app.manage(Arc::new(fs::watch::WatchService::spawn(sink)));
            Ok(())
        })
        .invoke_handler(ipc_handler())
        .run(tauri::generate_context!())
        // 启动期失败不可恢复（窗口或 WebView 初始化失败）：带消息退出便于本地诊断。
        .expect("BuddyX 启动失败：窗口或 WebView 初始化不可恢复");
}
