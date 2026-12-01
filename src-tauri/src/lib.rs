//! BuddyX 库入口：桌面 bin 与移动端入口共用同一份装配逻辑。

pub mod commands;
pub mod contract;
pub mod fs;
pub mod state;
pub mod undo;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(state::AppState::new())
        .invoke_handler(tauri::generate_handler![
            commands::directory::get_browser_home,
            commands::directory::resolve_navigation_target,
            commands::directory::describe_navigation_target,
            commands::directory::list_directory_page,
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
