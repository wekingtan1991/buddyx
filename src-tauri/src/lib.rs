//! BuddyX 库入口：桌面 bin 与移动端入口共用同一份装配逻辑。

use std::sync::Arc;
use std::time::Duration;

use tauri::{DragDropEvent, Emitter, Manager, WindowEvent};

// 票 #149：诊断日志宏对全 crate 可见，必须在其它模块之前声明。
#[macro_use]
pub mod logging;

pub mod cli;
pub mod commands;
pub mod contract;
pub mod fs;
pub mod settings;
pub mod state;
pub mod undo;

/// 目录监听的推送事件名；与 TS 镜像的 `DIRECTORY_CHANGED_EVENT` 对应。
pub const DIRECTORY_CHANGED_EVENT: &str = "buddyx://directory-changed";

/// 缩略图像素缓存被清空 / 窗口回到前台的事件（票 #59）。
///
/// 前端收到后只丢展示位图，保留「无缩略图」负结果，并按当前可见窗口重新
/// 走 `get_entry_thumbnail` 取图；不新增取图命令，也不带路径。
pub const THUMBNAILS_INVALIDATED_EVENT: &str = "buddyx://thumbnails-invalidated";

/// 票 #163：单实例第二次启动的 --open 目录转发事件。
///
/// 第二次启动被插件拦截后，把 --open 解析出的 DirTarget 推给已运行实例；
/// 前端收到后在当前活动标签页导航到该目录。无 --open 时只聚焦窗口，
/// 不导航（避免覆盖用户当前浏览位置）。
pub const SINGLE_INSTANCE_NAVIGATE_EVENT: &str = "buddyx://single-instance-navigate";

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
        "get_entry_icon",
        commands::icons::get_entry_icon,
        ["request"]
    ),
    (
        "get_entry_thumbnail",
        commands::thumbnails::get_entry_thumbnail,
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
    ("drop_paths", commands::drag::drop_paths, ["request"]),
    ("start_drag", commands::drag::start_drag, ["request"]),
    (
        "copy_entries_to_clipboard",
        commands::clipboard::copy_entries_to_clipboard,
        ["request"]
    ),
    // 票 #336：剪切写 CF_HDROP + Preferred DropEffect=MOVE，与 Explorer 互通。
    (
        "cut_entries_to_clipboard",
        commands::clipboard::cut_entries_to_clipboard,
        ["request"]
    ),
    // 票 #336：粘贴自读 OS 剪贴板（CF_HDROP）落共用管线；可用性快查供右键菜单。
    (
        "paste_entries_from_clipboard",
        commands::clipboard::paste_entries_from_clipboard,
        ["request"]
    ),
    (
        "clipboard_has_files",
        commands::clipboard::clipboard_has_files,
        []
    ),
    ("open_entry", commands::open::open_entry, ["request"]),
    // 票 #200：右键基础三项中的两项——复制路径写 OS 剪贴板文本，属性走
    // SHObjectProperties（独立 STA 线程）；「打开文件所在位置」是纯前端
    // 导航 + 光标定位，不新增命令。
    (
        "copy_entry_paths",
        commands::clipboard::copy_entry_paths,
        ["request"]
    ),
    (
        "show_entry_properties",
        commands::properties::show_entry_properties,
        ["request"]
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
    ("get_undo_state", commands::mutations::get_undo_state, []),
    (
        "get_app_preferences",
        commands::settings::get_app_preferences,
        []
    ),
    (
        "update_app_preferences",
        commands::settings::update_app_preferences,
        ["preferences"]
    ),
    // 票 #120：外部工具清单 + Rust 侧选程序 + 启动；路径不越过 IPC。
    (
        "get_external_tools",
        commands::external_tools::get_external_tools,
        []
    ),
    (
        "update_external_tools",
        commands::external_tools::update_external_tools,
        ["tools"]
    ),
    (
        "pick_external_program",
        commands::external_tools::pick_external_program,
        []
    ),
    (
        "launch_external_tool",
        commands::external_tools::launch_external_tool,
        ["request"]
    ),
    ("check_update", commands::updater::check_update, []),
    (
        "download_update",
        commands::updater::download_update,
        ["onEvent"]
    ),
    ("install_update", commands::updater::install_update, []),
    (
        "cancel_update_download",
        commands::updater::cancel_update_download,
        []
    ),
    (
        "take_update_failure",
        commands::updater::take_update_failure,
        []
    )
];

/// 解析启动参数 `--open <目录>` 为初始目标（票 #72）。
///
/// 与地址栏走同一条解析路径（`roots::resolve_input`）：盘符判定、目录存在性
/// 检查都在后端完成，这里拿到的已经是可信的 `DirTarget`。失败只降级回默认
/// 首页并留诊断——启动参数写错不该让应用直接打不开。
///
/// 只取第一个目标：多栏启动形态随票 #61 一起做，现在多给的目录明确忽略并
/// 打日志，不做「收下但不生效」的哑巴行为。
fn startup_target(options: &cli::StartupOptions) -> Option<contract::DirTarget> {
    let mut open = options.open.iter();
    let first = open.next()?;

    let extra = open.count();
    if extra > 0 {
        buddyx_diag!(
            "[buddyx][cli] --open 只支持一个目录，已忽略其余 {extra} 个（多栏启动随票 #61）"
        );
    }

    match fs::roots::resolve_input(first) {
        Ok(view) => Some(view.target),
        Err(error) => {
            buddyx_diag!(
                "[buddyx][cli] --open 目标不可用（{}），改用默认首页",
                error.message_key
            );
            None
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let options = cli::parse(std::env::args_os().skip(1));
    let app_state =
        state::AppState::new(startup_target(&options)).with_no_entry_icons(options.no_entry_icons);
    // 启动脚本把开关交给前端，不新增 IPC 命令、不改 DTO（票 #129）。
    let icon_bootstrap = app_state.entry_icon_bootstrap_script();
    // 缩略图服务要在 setup 里挂窗口事件，先在 move 进 `.manage` 前留一份 Arc。
    let thumbnails = Arc::clone(&app_state.thumbnails);
    // 拖入路径拦截同样挂在窗口事件上：路径只在 Rust 侧出现这一次（票 #206）。
    let drag_registry = Arc::clone(&app_state.drag);
    // 票 #158：监听线程要在发变化通知前给枚举缓存打名字级补丁。
    let watch_listings = Arc::clone(&app_state.listings);
    tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::default().build())
        // 票 #163：单实例机制——第二次启动不产生新进程，把 --open 转发给已运行实例并聚焦。
        // 插件稳定版 2.5.5（ADR-0001 禁 alpha）。第二次实例的参数（含 argv[0]）
        // 以 Vec<String> 传入回调；非 UTF-8 部分已被插件替换为 U+FFFD。
        .plugin(tauri_plugin_single_instance::init(
            |app_handle, args, _cwd| {
                // args[0] 是可执行文件路径，跳过；与 cli::parse 同逻辑提取 --open 值。
                let options = cli::parse(
                    args.iter()
                        .skip(1)
                        .map(|s| std::ffi::OsString::from(s.clone())),
                );

                // 聚焦主窗口（票 #163 验收：已运行实例聚焦到前台）。
                if let Some(window) = app_handle.get_webview_window("main") {
                    let _ = window.set_focus();
                    let _ = window.unminimize();
                }

                // 有 --open 时解析目标并推事件给前端导航；无 --open 时只聚焦不导航。
                if let Some(target) = startup_target(&options)
                    && let Err(error) = app_handle.emit(SINGLE_INSTANCE_NAVIGATE_EVENT, target)
                {
                    buddyx_diag!("[buddyx][single-instance] 导航事件发送失败：{error}");
                }
            },
        ))
        // 更新器插件提供配置与 pp.updater_builder()；三段命令在 commands::updater。
        .plugin(tauri_plugin_updater::Builder::new().build())
        // process 插件保留给「装完自动重启」的兜底路径；NSIS 的 `/R` 是主路径。
        .plugin(tauri_plugin_process::init())
        // 票 #120：选程序对话框只在 Rust 侧调用；前端权限显式 deny，拿不到路径。
        .plugin(tauri_plugin_dialog::init())
        .manage(app_state)
        .append_invoke_initialization_script(icon_bootstrap)
        .setup(move |app| {
            // 插件自建的 store 文件缺失 / 损坏时保留下面注入的默认值；
            // 默认偏好是可序列化的常量，失败只可能是程序错误（启动期不可恢复）。
            let defaults = serde_json::to_value(contract::AppPreferences::default())
                .expect("默认偏好必须可序列化");
            let settings_store =
                tauri_plugin_store::StoreBuilder::new(app.handle(), settings::STORE_PATH)
                    .default(settings::PREFERENCES_KEY, defaults)
                    .deserialize(settings::DESERIALIZE_STORE)
                    .build()?;
            app.manage(settings::SettingsService::new(settings_store));

            // 票 #158：监听线程在发变化通知前给枚举缓存打名字级补丁。
            let listings = watch_listings;
            let handle = app.handle().clone();
            let sink_handle = handle.clone();
            let sink: fs::watch::DirectoryChangeSink = Arc::new(move |change| {
                // 事件发不出去只影响「自动刷新」这一层，不能让浏览报错；
                // 但要留诊断痕迹，不静默吞错（coding-standards §3.3）。
                if let Err(error) = sink_handle.emit(DIRECTORY_CHANGED_EVENT, change) {
                    buddyx_diag!("[buddyx][watch] 变化事件发送失败：{error}");
                }
            });
            app.manage(Arc::new(fs::watch::WatchService::spawn_with_listings(
                listings, sink,
            )));

            // 票 #59：焦点变化与最小化驱动缩略图像素缓存的空闲清空。Tauri 的
            // 公共 WindowEvent 不暴露 minimized / restored，故最小化用 250ms
            // 轮询 is_minimized 判定（亚秒级，用户感知即「立即」）；焦点走事件。
            if let Some(window) = app.get_webview_window("main") {
                let focus_thumbs = Arc::clone(&thumbnails);
                let focus_handle = handle.clone();
                let drag_handle = handle.clone();
                let drag_window = Arc::clone(&drag_registry);
                let drag_label = window.label().to_owned();
                window.on_window_event(move |event| {
                    match event {
                        WindowEvent::Focused(focused) => {
                            focus_thumbs.note_focus(*focused);
                            if *focused {
                                emit_thumbnails_invalidated(&focus_handle, "restored");
                            }
                        }
                        // 票 #206：拖入的真实路径只在 Rust 侧出现这一次——在这里
                        // 立即句柄化并推送摘要，前端永远见不到路径字符串。
                        WindowEvent::DragDrop(DragDropEvent::Drop { paths, position }) => {
                            commands::drag::emit_drag_in_summary(
                                &drag_handle,
                                &drag_window,
                                &drag_label,
                                paths.clone(),
                                contract::DragDropPosition {
                                    x: position.x,
                                    y: position.y,
                                },
                            );
                        }
                        // 票 #225：悬停只转发坐标（物理像素）给前端做命中栏高亮；
                        // 离开窗口发 None 清高亮。Enter 不转发——随后紧跟的 Over
                        // 已带坐标，摘要要等 Drop 才有，悬停期只管高亮。
                        WindowEvent::DragDrop(DragDropEvent::Over { position }) => {
                            commands::drag::emit_drag_over(
                                &drag_handle,
                                Some(contract::DragDropPosition {
                                    x: position.x,
                                    y: position.y,
                                }),
                            );
                        }
                        WindowEvent::DragDrop(DragDropEvent::Leave) => {
                            commands::drag::emit_drag_over(&drag_handle, None);
                        }
                        _ => {}
                    }
                });

                let idle_thumbs = Arc::clone(&thumbnails);
                let idle_handle = handle.clone();
                let idle_window = window.clone();
                tauri::async_runtime::spawn(async move {
                    let mut ticker = tokio::time::interval(Duration::from_millis(250));
                    ticker.tick().await;
                    let mut was_minimized = false;
                    loop {
                        ticker.tick().await;
                        let minimized = idle_window.is_minimized().unwrap_or(false);
                        idle_thumbs.note_minimized(minimized);
                        if minimized != was_minimized {
                            was_minimized = minimized;
                            if !minimized {
                                // 从最小化还原：前端按可见窗口重新取图（负结果保留）。
                                emit_thumbnails_invalidated(&idle_handle, "restored");
                            }
                        }
                        if idle_thumbs.should_clear_pixels() {
                            idle_thumbs.clear_pixels();
                            // 只丢像素：前端同步清展示表，但不重新取图（窗口尚不可见）。
                            emit_thumbnails_invalidated(&idle_handle, "cleared");
                        }
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(ipc_handler())
        .run(tauri::generate_context!())
        // 启动期失败不可恢复（窗口或 WebView 初始化失败）：带消息退出便于本地诊断。
        .expect("BuddyX 启动失败：窗口或 WebView 初始化不可恢复");
}

/// 推送缩略图缓存失效通知；发不出去只影响「回前台立即重取」的及时性，不报错。
fn emit_thumbnails_invalidated(handle: &tauri::AppHandle, reason: &'static str) {
    if let Err(error) = handle.emit(THUMBNAILS_INVALIDATED_EVENT, reason) {
        buddyx_diag!("[buddyx][thumbnails] 缓存失效事件发送失败：{error}");
    }
}
