//! 应用级偏好存储（票 #60）。
//!
//! 写盘交给 `tauri-plugin-store` 稳定版：文件在应用数据目录下，缺省 / 损坏
//! 都回默认值。这里通过 IPC 契约命令读写，前端不接触存储文件路径，也不把
//! 标签页 / 分屏 / 选区 / 撤销栈写进来（ADR-0003 的 Undo Scope 是会话态）。

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Value as JsonValue;
use tauri::Wry;
use tauri_plugin_store::{DeserializeFn, Store};

use crate::contract::{AppPreferences, IpcError};

/// 存储文件相对应用数据目录的名字；只有后端知道，前端不传路径。
pub const STORE_PATH: &str = "settings.json";

/// 存储文件里唯一偏好条目的键。
pub const PREFERENCES_KEY: &str = "preferences";

/// 设置命令的后端服务；经 Tauri `State` 注入，不跨进程暴露存储路径。
pub struct SettingsService {
    store: Arc<Store<Wry>>,
}

impl SettingsService {
    /// 用已经建好的 store 构造服务；store 在应用 setup 阶段创建。
    pub fn new(store: Arc<Store<Wry>>) -> Self {
        Self { store }
    }

    /// 读取当前偏好；缺失、损坏或未识别的字段一律回默认值。
    pub fn get(&self) -> AppPreferences {
        AppPreferences::from_store_value(self.store.get(PREFERENCES_KEY).as_ref())
    }

    /// 写入全部六项偏好并立即落盘；写失败返回结构化错误（不含路径）。
    pub fn update(&self, preferences: AppPreferences) -> Result<(), IpcError> {
        let value = serde_json::to_value(preferences).map_err(|error| {
            eprintln!("[buddyx][settings] 偏好序列化失败：{error}");
            IpcError::io_error("ipc.error.settingsSaveFailed")
        })?;
        self.store.set(PREFERENCES_KEY, value);
        self.store.save().map_err(|error| {
            eprintln!("[buddyx][settings] 偏好写盘失败：{error}");
            IpcError::io_error("ipc.error.settingsSaveFailed")
        })
    }
}

impl AppPreferences {
    /// 从 store 的 JSON 条目恢复偏好；任何非法形状都按默认值处理。
    ///
    /// `deny_unknown_fields` 让「版本回退时多出未知字段」也落回默认值，避免
    /// 半个配置悄悄生效。这里是全局唯一解码入口，单测直接覆盖。
    pub fn from_store_value(value: Option<&JsonValue>) -> Self {
        value
            .and_then(|raw| serde_json::from_value::<Self>(raw.clone()).ok())
            .unwrap_or_default()
    }
}

/// store 的反序列化函数：文件缺失走插件的 `load()` 错误分支，文件内容损坏
/// 时返回空缓存，由 `StoreBuilder::default` 注入的默认值补齐。
///
/// 用同一个函数做单测，就能锁死「损坏文件 → 回默认且应用可启动」这条路径。
pub fn deserialize_store(
    bytes: &[u8],
) -> Result<HashMap<String, JsonValue>, Box<dyn std::error::Error + Send + Sync>> {
    match serde_json::from_slice::<HashMap<String, JsonValue>>(bytes) {
        Ok(cache) => Ok(cache),
        Err(error) => {
            eprintln!("[buddyx][settings] 存储文件不可解析，改用默认偏好：{error}");
            Ok(HashMap::new())
        }
    }
}

/// 插件 builder 用的函数指针类型，供 setup 处引用，避免两处写死签名。
pub const DESERIALIZE_STORE: DeserializeFn = deserialize_store;

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    #[test]
    fn missing_or_corrupt_file_uses_default_preferences() {
        assert_eq!(
            AppPreferences::from_store_value(None),
            AppPreferences::default(),
            "没有条目时用默认值"
        );

        let corrupt = b"not json at all";
        let cache = deserialize_store(corrupt).expect("损坏文件不应让应用启动失败");
        assert!(cache.is_empty());
        assert_eq!(
            AppPreferences::from_store_value(cache.get(PREFERENCES_KEY)),
            AppPreferences::default()
        );
    }

    #[test]
    fn unknown_fields_or_bad_enum_values_fall_back_to_defaults() {
        let junk = serde_json::json!({
            "theme": "neon",
            "density": "comfortable",
            "defaultSort": { "key": "name", "direction": "asc" },
            "language": "zh-CN",
            "sidebarVisible": true,
            "defaultView": "list",
        });
        assert_eq!(
            AppPreferences::from_store_value(Some(&junk)),
            AppPreferences::default(),
            "未识别的枚举值整份回默认"
        );

        let with_session = serde_json::json!({
            "theme": "dark",
            "density": "compact",
            "defaultSort": { "key": "modified", "direction": "desc" },
            "language": "en-US",
            "sidebarVisible": false,
            "defaultView": "grid",
            "tabs": ["tab-1"],
            "undoStack": [],
        });
        assert_eq!(
            AppPreferences::from_store_value(Some(&with_session)),
            AppPreferences::default(),
            "per-tab 会话态不是合法偏好字段"
        );
    }

    #[test]
    fn only_six_app_level_fields_are_persisted() {
        let value = serde_json::to_value(AppPreferences::default()).expect("默认偏好必须可序列化");
        let keys: BTreeSet<&str> = value
            .as_object()
            .expect("偏好必须是对象")
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            keys,
            BTreeSet::from([
                "theme",
                "density",
                "defaultSort",
                "language",
                "sidebarVisible",
                "defaultView",
            ]),
            "新增持久字段必须先过「不是会话态」这一关"
        );
        for session_key in ["tabs", "panes", "selection", "undoStack", "clipboard"] {
            assert!(!keys.contains(session_key), "{session_key} 不得写盘");
        }
    }

    #[test]
    fn valid_preferences_round_trip_through_store_value() {
        let sample = serde_json::json!({
            "theme": "dark",
            "density": "compact",
            "defaultSort": { "key": "modified", "direction": "desc" },
            "language": "en-US",
            "sidebarVisible": false,
            "defaultView": "grid",
        });
        let decoded = AppPreferences::from_store_value(Some(&sample));
        assert_eq!(
            serde_json::to_value(decoded).expect("可序列化"),
            sample,
            "写盘和读回必须是同一份六项偏好"
        );
    }
}
