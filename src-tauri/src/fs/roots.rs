//! 浏览根注册表：把前端传来的逻辑标识（`drive-c`）翻译成本地路径。
//!
//! 这是本仓库唯一允许把「根标识 + 相对片段」拼成路径的模块。所有路径构件都在
//! `std::path` 上完成，前端只描述意图（coding-standards §7）。

use std::path::{Component, Path, PathBuf, Prefix};

use crate::contract::{BrowserHome, DirTarget, IpcError, RootDescriptor};

/// 盘符根标识前缀，例如 `drive-c` 表示 `C:\`。
const DRIVE_ROOT_PREFIX: &str = "drive-";

/// 组装启动信息：可用根 + 默认打开的目录。
///
/// 默认目录取当前用户配置目录（`USERPROFILE`）——文件管理器打开后第一屏
/// 就是用户自己的目录，而不是盘符根。
pub fn browser_home() -> BrowserHome {
    let roots = list_roots();
    let initial_target = initial_target(&roots);
    BrowserHome {
        roots,
        initial_target,
    }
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
/// 给启动默认目录与测试夹具使用；失败（相对路径、UNC、非 UTF-8 片段）返回 `None`。
pub fn target_from_path(path: &Path) -> Option<DirTarget> {
    let mut components = path.components();
    let root_id = match components.next()? {
        Component::Prefix(prefix) => match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => drive_root_id(letter),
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

/// 解析根标识为本地路径（M0 仅盘符根）。
pub fn resolve_root(root_id: &str) -> Result<PathBuf, IpcError> {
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

/// 把请求目标拼成本地路径。片段合法性由 `DirListingRequest::validate()` 保证。
pub fn resolve_target(target: &DirTarget) -> Result<PathBuf, IpcError> {
    let mut path = resolve_root(&target.root_id)?;
    for segment in &target.segments {
        path.push(segment);
    }
    Ok(path)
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
}
