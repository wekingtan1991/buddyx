//! 浏览根注册表：把前端传来的逻辑标识（`drive-c`）翻译成本地路径。
//!
//! 这是本仓库唯一允许把「根标识 + 相对片段」拼成路径的模块。所有路径构件都在
//! `std::path` 上完成，前端只描述意图（coding-standards §7）。

use std::path::{Component, Path, PathBuf, Prefix};

use crate::contract::{
    BrowserHome, DirTarget, IpcError, NavigationTargetView, QuickAccessEntry, RootDescriptor,
    RootKind, validate_target,
};
use crate::fs::{netprobe, paths};

/// 盘符根标识前缀，例如 `drive-c` 表示 `C:\`。
const DRIVE_ROOT_PREFIX: &str = "drive-";

/// UNC 根标识前缀，例如 `unc-6e6173...` 表示 `\\nas\share`（票 #55）。
const UNC_ROOT_PREFIX: &str = "unc-";

/// 十六进制字符表；UNC 根标识只用小写，保证同一共享只有一个标识。
const HEX_DIGITS: &[u8; 16] = b"0123456789abcdef";

/// 组装启动信息：可用根 + 默认打开的目录。
///
/// 默认目录取当前用户配置目录（`USERPROFILE`）——文件管理器打开后第一屏
/// 就是用户自己的目录，而不是盘符根。
pub fn browser_home() -> BrowserHome {
    browser_home_with(None)
}

/// 同 `browser_home`，但允许启动参数指定初始目录（票 #72）。
///
/// `startup` 必须是通过 `resolve_input` 校验过的真实目录；给了它就不再回退到
/// `USERPROFILE`——启动参数是用户的明确意图，不该被默认值悄悄覆盖。
///
/// 启动参数落在 UNC 共享上时，根清单里不会有这个根（盘符位图查不到共享），
/// 这里补上它的描述符，否则首屏面包屑只能显示裸标识（票 #55）。
pub fn browser_home_with(startup: Option<DirTarget>) -> BrowserHome {
    let mut roots = list_roots();
    if let Some(target) = startup.as_ref()
        && !roots.iter().any(|root| root.id == target.root_id)
        && let Ok(descriptor) = root_descriptor(&target.root_id)
    {
        roots.push(descriptor);
    }
    let initial_target = startup.or_else(|| initial_target(&roots));
    let quick_access = quick_access_entries(&roots);
    BrowserHome {
        roots,
        initial_target,
        quick_access,
    }
}

/// 把「根 + 片段」格式化为地址栏可读文本，不做磁盘访问。
///
/// 前端拿到的是后端生成的显示串，不需要也不允许自己拼路径；随带的根描述符
/// 让前端能登记「用户临时敲进来的 UNC 根」而不必解析标识（票 #55）。
pub fn navigation_target_view(target: &DirTarget) -> Result<NavigationTargetView, IpcError> {
    validate_target(target)?;
    let path = resolve_target(target)?;
    Ok(NavigationTargetView {
        target: target.clone(),
        root: root_descriptor(&target.root_id)?,
        display_path: path.to_string_lossy().into_owned(),
    })
}

/// 解析用户在地址栏原样输入的文本。
///
/// 只接受指向现有目录的绝对路径：相对路径没有对应根标识，不存在或不是目录的
/// 目标直接报错，避免导航到一个注定加载失败的页面。盘符路径与 UNC 路径
/// （`\\server\share\...`、`\\?\UNC\server\share\...`）都可以（票 #55）。
/// 错误对象不带用户输入的路径文本。
pub fn resolve_input(input: &str) -> Result<NavigationTargetView, IpcError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(IpcError::contract_violation("ipc.error.addressEmpty"));
    }

    let target = target_from_path(Path::new(trimmed))
        .ok_or_else(|| IpcError::contract_violation("ipc.error.addressInvalid"))?;
    validate_target(&target)?;

    // 死 SMB 服务器在 verbose_is_dir 上要等 Windows ~21s 超时。先按票 #159
    // 限时探测：解析不出放行给 Windows 自己报错，解析成功但端口不通立刻回
    // ServerSilent。本地盘 / 非 SMB 目标直接放行，零额外成本。
    netprobe::guard(&target, netprobe::shared_cache())?;

    let path = resolve_target(&target)?;
    if !paths::verbose_is_dir(&path) {
        return Err(IpcError::not_found("ipc.error.addressNotDirectory"));
    }

    Ok(NavigationTargetView {
        target: target.clone(),
        root: root_descriptor(&target.root_id)?,
        display_path: path.to_string_lossy().into_owned(),
    })
}

/// 列出当前可浏览的盘符根。
///
/// 用系统逻辑驱动器位图而不是逐个探测盘符：后者遇到已断开映射的网络驱动器
/// 会卡住启动，而位图是纯内存读取。
pub fn list_roots() -> Vec<RootDescriptor> {
    let mask = logical_drives_mask();
    let mut roots = Vec::new();

    for offset in 0..26u8 {
        if mask & (1 << offset) == 0 {
            continue;
        }
        roots.push(descriptor_for(b'A' + offset));
    }

    // 位图异常（理论上不会）时至少保证系统盘可浏览，避免应用打开即空窗。
    if roots.is_empty()
        && let Some(letter) = system_drive_letter()
    {
        roots.push(descriptor_for(letter));
    }

    roots
}

/// 把绝对路径反向解析成「根标识 + 相对片段」。
///
/// 给启动默认目录、地址栏解析与测试夹具使用；失败（相对路径、非 UTF-8 片段）
/// 返回 `None`。盘符与 UNC 都有一等根标识（票 #55）。
pub fn target_from_path(path: &Path) -> Option<DirTarget> {
    let mut components = path.components();
    let root_id = match components.next()? {
        Component::Prefix(prefix) => match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => drive_root_id(letter),
            // `\\server\share\...` 与 `\\?\UNC\server\share\...` 归一到同一个根。
            Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
                unc_root_id(server.to_str()?, share.to_str()?)?
            }
            _ => return None,
        },
        _ => return None,
    };

    let mut segments = Vec::new();
    for component in components {
        match component {
            Component::RootDir => {}
            Component::Normal(name) => segments.push(name.to_str()?.to_owned()),
            Component::CurDir => {}
            _ => return None,
        }
    }

    Some(DirTarget { root_id, segments })
}

/// 解析根标识为本地路径（盘符根或 UNC 共享根）。
pub fn resolve_root(root_id: &str) -> Result<PathBuf, IpcError> {
    if let Some((server, share)) = unc_root_parts(root_id) {
        return Ok(PathBuf::from(format!(r"\\{server}\{share}")));
    }

    let letter = root_id
        .strip_prefix(DRIVE_ROOT_PREFIX)
        .and_then(parse_drive_letter);

    match letter {
        Some(letter) => Ok(PathBuf::from(format!(
            "{}:\\",
            (letter as char).to_ascii_uppercase()
        ))),
        None => Err(IpcError::not_found("ipc.error.rootIdInvalid")),
    }
}

/// 由根标识还原根描述符：给侧栏与面包屑提供展示文案（票 #55）。
///
/// 前端只需要 `label` 与 `kind`，不需要（也不允许）自己从标识反推路径。
pub fn root_descriptor(root_id: &str) -> Result<RootDescriptor, IpcError> {
    if let Some((server, share)) = unc_root_parts(root_id) {
        return Ok(RootDescriptor {
            id: root_id.to_owned(),
            label: format!(r"\\{server}\{share}"),
            kind: RootKind::Unc,
        });
    }

    let letter = root_id
        .strip_prefix(DRIVE_ROOT_PREFIX)
        .and_then(parse_drive_letter)
        .ok_or_else(|| IpcError::not_found("ipc.error.rootIdInvalid"))?;
    Ok(descriptor_for(letter))
}

/// 把请求目标拼成本地路径。片段合法性由 `DirListingRequest::validate()` 保证。
pub fn resolve_target(target: &DirTarget) -> Result<PathBuf, IpcError> {
    let mut path = resolve_root(&target.root_id)?;
    for segment in &target.segments {
        path.push(segment);
    }
    Ok(path)
}

/// 从用户配置目录构造侧栏快速访问项；只保留真实存在且落在已知根下的目录。
fn quick_access_entries(roots: &[RootDescriptor]) -> Vec<QuickAccessEntry> {
    let Some(profile) = std::env::var_os("USERPROFILE").map(PathBuf::from) else {
        return Vec::new();
    };

    let candidates = [
        ("quick-home", "browser.sidebar.home", None),
        ("quick-desktop", "browser.sidebar.desktop", Some("Desktop")),
        (
            "quick-downloads",
            "browser.sidebar.downloads",
            Some("Downloads"),
        ),
    ];

    let mut entries = Vec::new();
    for (id, label_key, folder) in candidates {
        let path = match folder {
            Some(name) => profile.join(name),
            None => profile.clone(),
        };
        if !paths::verbose_is_dir(&path) {
            continue;
        }
        let Some(target) = target_from_path(&path) else {
            continue;
        };
        if roots.iter().any(|root| root.id == target.root_id) {
            entries.push(QuickAccessEntry {
                id: id.to_owned(),
                label_key: label_key.to_owned(),
                target,
            });
        }
    }
    entries
}

fn initial_target(roots: &[RootDescriptor]) -> Option<DirTarget> {
    let profile = std::env::var_os("USERPROFILE").map(PathBuf::from);
    let from_profile = profile
        .as_deref()
        .and_then(target_from_path)
        .filter(|target| roots.iter().any(|root| root.id == target.root_id));

    from_profile.or_else(|| {
        roots.first().map(|root| DirTarget {
            root_id: root.id.clone(),
            segments: Vec::new(),
        })
    })
}

fn descriptor_for(letter: u8) -> RootDescriptor {
    RootDescriptor {
        id: drive_root_id(letter),
        label: format!("{}:", (letter as char).to_ascii_uppercase()),
        kind: RootKind::Drive,
    }
}

/// 把 `server` + `share` 编成 UNC 根标识（票 #55）。
///
/// 根标识里不许出现分隔符（契约红线：标识不是路径），而服务器名与共享名可能
/// 含点、空格与中文（`\\nas\项目 归档`）。所以先把两者小写归一，再逐字节
/// 十六进制编码：结果是纯 ASCII、可逆，且大小写不敏感的文件系统上同一个共享
/// 只会有一个标识——否则 `\\NAS\Share` 与 `\\nas\share` 会分裂成两个根，
/// 监听订阅与列表缓存各存一份。
fn unc_root_id(server: &str, share: &str) -> Option<String> {
    let key = unc_key(server, share)?;
    let mut id = String::with_capacity(UNC_ROOT_PREFIX.len() + key.len() * 2);
    id.push_str(UNC_ROOT_PREFIX);
    for byte in key.as_bytes() {
        id.push(HEX_DIGITS[usize::from(byte >> 4)] as char);
        id.push(HEX_DIGITS[usize::from(byte & 0x0f)] as char);
    }
    Some(id)
}

/// 取 UNC 根标识里的服务器名（票 #159 快速探测用）；非 UNC 根返回 `None`。
pub fn unc_server(root_id: &str) -> Option<String> {
    unc_root_parts(root_id).map(|(server, _)| server)
}

/// 取盘符根标识的字母（票 #159 快速探测用）；非盘符根返回 `None`。
pub fn drive_letter(root_id: &str) -> Option<u8> {
    root_id
        .strip_prefix(DRIVE_ROOT_PREFIX)
        .and_then(parse_drive_letter)
}

/// 解码 UNC 根标识为 `(server, share)`；不是 UNC 标识或编码不合法返回 `None`。
fn unc_root_parts(root_id: &str) -> Option<(String, String)> {
    let encoded = root_id.strip_prefix(UNC_ROOT_PREFIX)?;
    let raw = encoded.as_bytes();
    if raw.is_empty() || raw.len() % 2 != 0 {
        return None;
    }

    let mut bytes = Vec::with_capacity(raw.len() / 2);
    for pair in raw.as_chunks::<2>().0 {
        bytes.push(hex_value(pair[0])? << 4 | hex_value(pair[1])?);
    }

    let key = String::from_utf8(bytes).ok()?;
    let (server, share) = key.split_once('\\')?;
    let (server, share) = (server.to_owned(), share.to_owned());
    // 只认规范编码：`unc-` 后面跟任意十六进制不该能凑出一个根。
    if unc_key(&server, &share)?.as_str() != key {
        return None;
    }
    Some((server, share))
}

/// 校验 UNC 的两段名称并返回小写组合键（`server\share`）。
fn unc_key(server: &str, share: &str) -> Option<String> {
    let valid =
        |part: &str| !part.is_empty() && part != "." && part != ".." && !part.contains(['\\', '/']);
    if !valid(server) || !valid(share) {
        return None;
    }
    Some(format!(
        "{}\\{}",
        server.to_lowercase(),
        share.to_lowercase()
    ))
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        _ => None,
    }
}

fn drive_root_id(letter: u8) -> String {
    format!(
        "{DRIVE_ROOT_PREFIX}{}",
        (letter as char).to_ascii_lowercase()
    )
}

fn parse_drive_letter(value: &str) -> Option<u8> {
    let bytes = value.as_bytes();
    match bytes {
        [letter] if letter.is_ascii_alphabetic() => Some(letter.to_ascii_uppercase()),
        _ => None,
    }
}

fn system_drive_letter() -> Option<u8> {
    let from_exe = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.components().next().and_then(prefix_letter));
    from_exe.or_else(|| {
        std::env::var("SystemDrive")
            .ok()
            .and_then(|value| value.as_bytes().first().copied())
            .filter(u8::is_ascii_alphabetic)
    })
}

fn prefix_letter(component: Component<'_>) -> Option<u8> {
    match component {
        Component::Prefix(prefix) => match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => Some(letter),
            _ => None,
        },
        _ => None,
    }
}

#[cfg(windows)]
fn logical_drives_mask() -> u32 {
    // SAFETY: GetLogicalDrives 无参数、无副作用，只读取系统驱动器位图。
    unsafe { windows_sys::Win32::Storage::FileSystem::GetLogicalDrives() }
}

#[cfg(not(windows))]
fn logical_drives_mask() -> u32 {
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一条真实存在的 >260 字符目录（每段仍短于 Win32 组件上限）。
    fn deep_directory(base: &Path) -> PathBuf {
        let mut path = base.to_path_buf();
        for index in 0..4 {
            path.push(format!("seg{index}-{}", "x".repeat(72)));
        }
        path
    }

    #[test]
    fn maps_absolute_path_to_root_and_segments() {
        let target = target_from_path(Path::new("C:\\Users\\示例 用户\\Documents"))
            .expect("盘符路径必须可解析");

        assert_eq!(target.root_id, "drive-c");
        assert_eq!(target.segments, vec!["Users", "示例 用户", "Documents"]);
    }

    #[test]
    fn resolves_target_back_to_the_same_path() {
        let target = target_from_path(Path::new("C:\\Users\\示例 用户")).expect("路径可解析");
        let resolved = resolve_target(&target).expect("目标可解析");
        assert_eq!(resolved, Path::new("C:\\Users\\示例 用户"));
    }

    #[test]
    fn rejects_relative_path() {
        assert!(target_from_path(Path::new("Users\\Public")).is_none());
    }

    #[test]
    fn rejects_unknown_root_shape() {
        let error = resolve_root("drive-").expect_err("空盘符必须被拒");
        assert_eq!(error.message_key, "ipc.error.rootIdInvalid");

        let error = resolve_root("drive-cc").expect_err("多字符盘符必须被拒");
        assert_eq!(error.message_key, "ipc.error.rootIdInvalid");
    }

    #[test]
    fn drive_root_id_is_lowercase_and_resolves_to_uppercase_path() {
        let path = resolve_root("drive-d").expect("合法根标识");
        assert_eq!(path, Path::new("D:\\"));
    }

    #[cfg(windows)]
    #[test]
    fn lists_at_least_the_system_drive() {
        let roots = list_roots();
        assert!(!roots.is_empty(), "Windows 上至少应有一个盘符根");
        assert!(
            roots
                .iter()
                .all(|root| root.id.starts_with(DRIVE_ROOT_PREFIX))
        );
        assert!(roots.iter().all(|root| root.label.ends_with(':')));
    }

    #[cfg(windows)]
    #[test]
    fn resolves_address_input_with_cjk_segments_to_a_logical_target() {
        let dir = std::env::temp_dir().join("BuddyX 地址栏 测试");
        std::fs::create_dir_all(&dir).expect("临时目录必须可创建");
        let input = dir.to_string_lossy().into_owned();

        let view = resolve_input(&input).expect("真实目录的绝对路径必须可解析");

        assert_eq!(view.target, target_from_path(&dir).expect("路径可解析"));
        assert_eq!(view.display_path, input);
        std::fs::remove_dir(&dir).expect("清理临时目录");
    }

    #[test]
    fn resolves_address_input_for_a_directory_beyond_the_legacy_path_limit() {
        let base = std::env::temp_dir().join(format!("buddyx-long-path-{}", std::process::id()));
        let deep = deep_directory(&base);
        assert!(paths::path_units(&deep) > paths::LEGACY_MAX_PATH);
        std::fs::create_dir_all(paths::verbose_path(&deep)).expect("创建长路径夹具");
        let input = deep.to_string_lossy().into_owned();

        let view = resolve_input(&input).expect("长路径目录必须可从地址栏进入");

        assert_eq!(view.target, target_from_path(&deep).expect("路径可解析"));
        assert_eq!(view.display_path, input);
        std::fs::remove_dir_all(paths::verbose_path(&base)).expect("清理长路径夹具");
    }

    #[cfg(windows)]
    #[test]
    fn rejects_relative_address_input() {
        assert_eq!(
            resolve_input("Users\\Documents")
                .expect_err("相对路径必须被拒")
                .message_key,
            "ipc.error.addressInvalid"
        );
        assert_eq!(
            resolve_input("   ")
                .expect_err("空输入必须被拒")
                .message_key,
            "ipc.error.addressEmpty"
        );
    }

    #[test]
    fn maps_unc_path_to_unc_root_and_segments() {
        let target =
            target_from_path(Path::new(r"\\nas\项目 归档\sub")).expect("UNC 路径必须可解析");

        assert!(target.root_id.starts_with(UNC_ROOT_PREFIX));
        assert_eq!(target.segments, vec!["sub"]);
        assert_eq!(
            resolve_target(&target).expect("UNC 根可还原"),
            Path::new(r"\\nas\项目 归档\sub")
        );
    }

    #[test]
    fn unc_root_id_is_case_insensitive() {
        let upper = target_from_path(Path::new(r"\\NAS\Share")).expect("可解析");
        let lower = target_from_path(Path::new(r"\\nas\share")).expect("可解析");

        assert_eq!(
            upper.root_id, lower.root_id,
            "同一共享只应有一个根标识，否则缓存与监听各存一份"
        );
    }

    #[test]
    fn verbatim_unc_path_maps_to_the_same_root() {
        let plain = target_from_path(Path::new(r"\\nas\share\sub")).expect("可解析");
        let verbatim = target_from_path(Path::new(r"\\?\UNC\nas\share\sub")).expect("可解析");

        assert_eq!(plain, verbatim);
    }

    #[test]
    fn unc_root_descriptor_carries_no_path_segments() {
        let target = target_from_path(Path::new(r"\\nas\share")).expect("可解析");
        let descriptor = root_descriptor(&target.root_id).expect("根描述符可构造");

        assert_eq!(descriptor.kind, RootKind::Unc);
        assert_eq!(descriptor.label, r"\\nas\share");
        assert_eq!(
            descriptor.id, target.root_id,
            "描述符只回传标识，不回传路径"
        );

        // 契约红线：UNC 根描述符里不允许出现完整路径字段。
        let json = serde_json::to_value(&descriptor).expect("可序列化");
        let text = json.to_string().to_lowercase();
        assert!(!text.contains("path"), "红线：根描述符不得出现 path 字段");
    }

    #[test]
    fn rejects_malformed_unc_root_id() {
        for root_id in ["unc-", "unc-abc", "unc-zzzz", "unc-6e6173", "unc-5c5c"] {
            let error = resolve_root(root_id).expect_err("非法 UNC 标识必须被拒");
            assert_eq!(error.message_key, "ipc.error.rootIdInvalid", "{root_id}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn rejects_address_input_that_is_not_an_existing_directory() {
        let missing = std::env::temp_dir().join(format!("buddyx-missing-{}", std::process::id()));
        let _ = std::fs::remove_dir(&missing);
        let input = missing.to_string_lossy().into_owned();

        assert_eq!(
            resolve_input(&input)
                .expect_err("不存在的目录必须被拒")
                .message_key,
            "ipc.error.addressNotDirectory"
        );
    }

    #[cfg(windows)]
    #[test]
    fn describes_target_without_touching_the_filesystem() {
        let target = DirTarget {
            root_id: "drive-c".to_owned(),
            segments: vec!["Users".to_owned(), "示例 用户".to_owned()],
        };

        let view = navigation_target_view(&target).expect("合法目标必须可格式化");

        assert_eq!(view.target, target);
        assert_eq!(view.display_path, "C:\\Users\\示例 用户");
    }

    #[cfg(windows)]
    #[test]
    fn startup_target_wins_over_the_default_home() {
        let dir = std::env::temp_dir().join(format!("buddyx-startup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("创建临时目录");
        let target = target_from_path(&dir).expect("临时目录必须可解析为逻辑目标");

        let home = browser_home_with(Some(target.clone()));

        assert_eq!(
            home.initial_target,
            Some(target),
            "启动参数给了目录就不该回退到 USERPROFILE"
        );
        std::fs::remove_dir(&dir).expect("清理临时目录");
    }

    #[cfg(windows)]
    #[test]
    fn quick_access_entries_only_point_to_existing_directories() {
        let home = browser_home();
        assert!(
            !home.quick_access.is_empty(),
            "用户配置目录应产生快速访问项"
        );
        for entry in &home.quick_access {
            assert!(!entry.label_key.is_empty());
            assert!(
                paths::verbose_is_dir(&resolve_target(&entry.target).expect("根标识合法")),
                "快速访问项必须指向真实目录"
            );
        }
    }
}
