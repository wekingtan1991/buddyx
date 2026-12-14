//! 应用级偏好存储（票 #60）。
//!
//! 写盘交给 `tauri-plugin-store` 稳定版：文件在应用数据目录下，缺省 / 损坏
//! 都回默认值。这里通过 IPC 契约命令读写，前端不接触存储文件路径，也不把
//! 标签页 / 分屏 / 选区 / 撤销栈写进来（ADR-0003 的 Undo Scope 是会话态）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value as JsonValue;
use tauri::Wry;
use tauri_plugin_store::{DeserializeFn, Store};

use crate::contract::{
    AppPreferences, ExternalToolView, IpcError, UpdateFailure, UpdateFailureStage,
    validate_external_tool_ref, validate_external_tools,
};

/// 存储文件相对应用数据目录的名字；只有后端知道，前端不传路径。
pub const STORE_PATH: &str = "settings.json";

/// 存储文件里唯一偏好条目的键。
pub const PREFERENCES_KEY: &str = "preferences";

/// 更新失败留痕的键（票 #198）：下次启动读一次并清除。
pub const UPDATE_FAILURE_KEY: &str = "updateFailure";

/// 外部工具清单的键（票 #120）：只存不透明视图，不含程序路径。
pub const EXTERNAL_TOOLS_KEY: &str = "externalTools";

/// 程序引用 → 真实路径的私有映射键（票 #120）。
///
/// 与清单分开存：清单可安全回传前端，这份映射只经 Rust 命令读写，
/// 绝不进任何 IPC 响应（§7）。前端也没有 store 插件权限，读不到它。
pub const EXTERNAL_TOOL_PATHS_KEY: &str = "externalToolPaths";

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
            buddyx_diag!("[buddyx][settings] 偏好序列化失败：{error}");
            IpcError::io_error("ipc.error.settingsSaveFailed")
        })?;
        self.store.set(PREFERENCES_KEY, value);
        self.store.save().map_err(|error| {
            buddyx_diag!("[buddyx][settings] 偏好写盘失败：{error}");
            IpcError::io_error("ipc.error.settingsSaveFailed")
        })
    }

    /// 读取外部工具清单（票 #120）：只回视图，不含任何程序路径。
    pub fn get_external_tools(&self) -> Vec<ExternalToolView> {
        self.store
            .get(EXTERNAL_TOOLS_KEY)
            .as_ref()
            .and_then(|raw| serde_json::from_value::<Vec<ExternalToolView>>(raw.clone()).ok())
            .unwrap_or_default()
    }

    /// 写入外部工具清单：上限 5、显示名非空、引用与模板形状合法。
    ///
    /// 只写视图到 store；程序路径由 `register_external_program` 单独落在私有
    /// 映射键里，两者不混在一起，回传清单时不会带出路径。
    pub fn update_external_tools(&self, tools: Vec<ExternalToolView>) -> Result<(), IpcError> {
        validate_external_tools(&tools)?;
        let value = serde_json::to_value(&tools).map_err(|error| {
            buddyx_diag!("[buddyx][settings] 外部工具清单序列化失败：{error}");
            IpcError::io_error("ipc.error.settingsSaveFailed")
        })?;
        self.store.set(EXTERNAL_TOOLS_KEY, value);
        self.store.save().map_err(|error| {
            buddyx_diag!("[buddyx][settings] 外部工具清单写盘失败：{error}");
            IpcError::io_error("ipc.error.settingsSaveFailed")
        })
    }

    /// 登记一个程序引用 → 真实路径（票 #120）：路径只在 Rust 私有映射里。
    pub fn register_external_program(
        &self,
        program_ref: &str,
        path: &Path,
    ) -> Result<(), IpcError> {
        validate_external_tool_ref(program_ref)?;
        let mut paths: HashMap<String, String> = self
            .store
            .get(EXTERNAL_TOOL_PATHS_KEY)
            .as_ref()
            .and_then(|raw| serde_json::from_value(raw.clone()).ok())
            .unwrap_or_default();
        // 只存字符串形式的路径；读写全在 Rust，前端拿不到这个键的值。
        paths.insert(program_ref.to_owned(), path.to_string_lossy().into_owned());
        let value = serde_json::to_value(&paths).map_err(|error| {
            buddyx_diag!("[buddyx][settings] 程序映射序列化失败：{error}");
            IpcError::io_error("ipc.error.settingsSaveFailed")
        })?;
        self.store.set(EXTERNAL_TOOL_PATHS_KEY, value);
        self.store.save().map_err(|error| {
            buddyx_diag!("[buddyx][settings] 程序映射写盘失败：{error}");
            IpcError::io_error("ipc.error.settingsSaveFailed")
        })
    }

    /// 按引用反查真实程序路径；引用未登记时返回 `None`（清单残留/换机场景）。
    pub fn resolve_external_program(&self, program_ref: &str) -> Option<PathBuf> {
        let paths: HashMap<String, String> = self
            .store
            .get(EXTERNAL_TOOL_PATHS_KEY)
            .as_ref()
            .and_then(|raw| serde_json::from_value(raw.clone()).ok())?;
        paths.get(program_ref).map(PathBuf::from)
    }

    /// 记录一次更新失败：只有阶段分类，原始错误与路径只进本地日志。
    pub fn record_update_failure(&self, stage: UpdateFailureStage) -> Result<(), IpcError> {
        let value = serde_json::to_value(UpdateFailure { stage }).map_err(|error| {
            buddyx_diag!("[buddyx][updater] 失败留痕序列化失败：{error}");
            IpcError::io_error("ipc.error.updateFailureSaveFailed")
        })?;
        self.store.set(UPDATE_FAILURE_KEY, value);
        self.store.save().map_err(|error| {
            buddyx_diag!("[buddyx][updater] 失败留痕写盘失败：{error}");
            IpcError::io_error("ipc.error.updateFailureSaveFailed")
        })
    }

    /// 读取并清除上一次更新失败；损坏的值同样清除，避免每次启动都提示。
    pub fn take_update_failure(&self) -> Option<UpdateFailure> {
        let raw = self.store.get(UPDATE_FAILURE_KEY)?;
        let failure = UpdateFailure::from_store_value(Some(&raw));
        self.store.delete(UPDATE_FAILURE_KEY);
        if let Err(error) = self.store.save() {
            buddyx_diag!("[buddyx][updater] 失败留痕清除失败：{error}");
        }
        failure
    }
}

impl UpdateFailure {
    /// 从 store 的 JSON 条目恢复失败阶段；未知阶段 / 损坏形状按「没有留痕」处理。
    pub fn from_store_value(value: Option<&JsonValue>) -> Option<Self> {
        value.and_then(|raw| serde_json::from_value::<Self>(raw.clone()).ok())
    }
}

impl AppPreferences {
    /// 从 store 的 JSON 条目恢复偏好；任何非法形状都按默认值处理。
    ///
    /// `deny_unknown_fields` 让「版本回退时多出未知字段」也落回默认值，避免
    /// 半个配置悄悄生效。这里是全局唯一解码入口，单测直接覆盖。
    ///
    /// 迁移（票 #244）：主题偏好已删除，旧配置的 `theme` 键在解码前剔除——
    /// 否则 `deny_unknown_fields` 会让老用户整份偏好回默认，丢掉其余六项。
    pub fn from_store_value(value: Option<&JsonValue>) -> Self {
        value
            .and_then(|raw| {
                let mut candidate = raw.clone();
                if let Some(object) = candidate.as_object_mut() {
                    object.remove("theme");
                }
                serde_json::from_value::<Self>(candidate).ok()
            })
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
            buddyx_diag!("[buddyx][settings] 存储文件不可解析，改用默认偏好：{error}");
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
    fn update_failure_round_trips_and_unknown_stage_is_dropped() {
        let value = serde_json::to_value(UpdateFailure {
            stage: UpdateFailureStage::Download,
        })
        .expect("失败留痕必须可序列化");
        assert_eq!(
            UpdateFailure::from_store_value(Some(&value)),
            Some(UpdateFailure {
                stage: UpdateFailureStage::Download
            })
        );
        assert_eq!(UpdateFailure::from_store_value(None), None);
        assert_eq!(
            UpdateFailure::from_store_value(Some(&serde_json::json!({ "stage": "unknown" }))),
            None,
            "未知阶段不提示，避免版本回退后反复弹同一条"
        );
    }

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
            "density": "neon",
            "defaultSort": { "key": "name", "direction": "asc" },
            "language": "zh-CN",
            "sidebarVisible": true,
            "defaultView": "list",
            "parallelCopy": false,
            "showHidden": false,
        });
        assert_eq!(
            AppPreferences::from_store_value(Some(&junk)),
            AppPreferences::default(),
            "未识别的枚举值整份回默认"
        );

        let with_unknown_key = serde_json::json!({
            "density": "compact",
            "defaultSort": { "key": "name", "direction": "asc" },
            "language": "zh-CN",
            "sidebarVisible": true,
            "defaultView": "list",
            "parallelCopy": false,
            "showHidden": false,
            "volume": 11,
        });
        assert_eq!(
            AppPreferences::from_store_value(Some(&with_unknown_key)),
            AppPreferences::default(),
            "未知字段整份回默认，避免半个配置悄悄生效"
        );

        let with_session = serde_json::json!({
            "density": "compact",
            "defaultSort": { "key": "modified", "direction": "desc" },
            "language": "en-US",
            "sidebarVisible": false,
            "defaultView": "grid",
            "parallelCopy": false,
            "showHidden": false,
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
    fn legacy_theme_key_is_stripped_and_other_fields_survive() {
        // 旧版配置带 `theme`（票 #244 删除前写盘的形状），且没有 `showHidden`
        // （票 #232 之前写盘的形状）：其余偏好必须原样保留，新字段回默认。
        let legacy = serde_json::json!({
            "theme": "dark",
            "density": "compact",
            "defaultSort": { "key": "modified", "direction": "desc" },
            "language": "en-US",
            "sidebarVisible": false,
            "defaultView": "grid",
            "parallelCopy": false,
        });
        let expected = serde_json::json!({
            "density": "compact",
            "defaultSort": { "key": "modified", "direction": "desc" },
            "language": "en-US",
            "sidebarVisible": false,
            "defaultView": "grid",
            "parallelCopy": false,
            "showHidden": false,
        });
        let decoded = AppPreferences::from_store_value(Some(&legacy));
        assert_eq!(
            serde_json::to_value(decoded).expect("可序列化"),
            expected,
            "旧 theme 键剔除后其余偏好不得丢失"
        );
    }

    #[test]
    fn only_app_level_fields_are_persisted() {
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
                "density",
                "defaultSort",
                "language",
                "sidebarVisible",
                "defaultView",
                "parallelCopy",
                "showHidden",
            ]),
            "新增持久字段必须先过「不是会话态」这一关"
        );
        for session_key in [
            "tabs",
            "panes",
            "selection",
            "undoStack",
            "clipboard",
            "theme",
        ] {
            assert!(!keys.contains(session_key), "{session_key} 不得写盘");
        }
    }

    #[test]
    fn valid_preferences_round_trip_through_store_value() {
        let sample = serde_json::json!({
            "density": "compact",
            "defaultSort": { "key": "modified", "direction": "desc" },
            "language": "en-US",
            "sidebarVisible": false,
            "defaultView": "columns",
            "parallelCopy": true,
            "showHidden": true,
        });
        let decoded = AppPreferences::from_store_value(Some(&sample));
        assert_eq!(
            serde_json::to_value(decoded).expect("可序列化"),
            sample,
            "写盘和读回必须是同一份偏好"
        );
    }
}
