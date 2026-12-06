//! 应用级偏好命令（票 #60）。
//!
//! 前端只传六个应用级字段；存储文件位置、序列化与默认值都在 Rust 侧。

use tauri::State;

use crate::contract::{AppPreferences, IpcError};
use crate::settings::SettingsService;

/// 读取当前偏好；文件缺失 / 损坏时 `SettingsService` 已回默认值。
#[tauri::command]
pub fn get_app_preferences(state: State<'_, SettingsService>) -> Result<AppPreferences, IpcError> {
    Ok(state.get())
}

/// 改动即存：整份偏好写盘后立即返回，失败给结构化 i18n 错误。
#[tauri::command]
pub fn update_app_preferences(
    state: State<'_, SettingsService>,
    preferences: AppPreferences,
) -> Result<(), IpcError> {
    state.update(preferences)
}
