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
        .invoke_handler(tauri::generate_handler![
            commands::directory::get_browser_home,
            commands::directory::resolve_navigation_target,
            commands::directory::describe_navigation_target,
            commands::directory::list_directory_page,
            commands::watch::set_watched_directories,
            commands::operations::probe_conflicts,
            commands::operations::start_file_operation,
            commands::operations::cancel_file_operation,
            commands::operations::get_operation_progress,
            commands::mutations::probe_delete_target,
            commands::mutations::delete_entries,
            commands::mutations::rename_entry,
            commands::mutations::create_folder,
            commands::mutations::undo_last,
            commands::mutations::get_undo_state
        ])
        .run(tauri::generate_context!())
        // 启动期失败不可恢复（窗口或 WebView 初始化失败）：带消息退出便于本地诊断。
        .expect("BuddyX 启动失败：窗口或 WebView 初始化不可恢复");
}
