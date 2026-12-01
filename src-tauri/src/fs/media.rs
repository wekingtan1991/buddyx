//! 存储介质判定：决定删除走回收站还是强确认后的永久删除（票 #12）。
//!
//! 固定盘有可靠的 `$Recycle.Bin` 语义，删除可撤销；可移动盘（U 盘）、网络盘
//! （映射驱动器 / UNC）没有可靠回收站，必须先强确认再永久删除，且不进撤销栈
//! （ADR-0003 的「U 盘/网络盘删除」场景）。

use std::path::Path;

use crate::contract::StorageMedium;

/// 判定 `path` 所在介质。
///
/// Windows 上用 `GetDriveTypeW` 查盘符类型；UNC 路径（`\\server\share`）直接
/// 归为网络盘。非 Windows 平台没有对应语义，一律按 `Unknown`（不可回收）处理。
pub fn medium_of(path: &Path) -> StorageMedium {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;

        let text = path.to_string_lossy();
        if text.starts_with(r"\\") {
            return StorageMedium::Network;
        }

        let Some(prefix) = path.components().next() else {
            return StorageMedium::Unknown;
        };
        let std::path::Component::Prefix(prefix) = prefix else {
            return StorageMedium::Unknown;
        };
        let letter = match prefix.kind() {
            std::path::Prefix::Disk(letter) | std::path::Prefix::VerbatimDisk(letter) => letter,
            _ => return StorageMedium::Network, // 其余前缀（UNC 等）按网络盘处理。
        };
        let root = format!("{}:\\", letter as char);
        let wide: Vec<u16> = root.encode_utf16().chain(Some(0)).collect();
        // SAFETY: 宽字符串以 NUL 结尾且在本调用期间存活；GetDriveTypeW 只读路径。
        // 数值取自 Win32 的 DRIVE_* 常量（0=未知 1=不存在 2=可移动 3=固定 4=远程 5=光驱 6=内存盘）。
        match unsafe { GetDriveTypeW(wide.as_ptr()) } {
            3 => StorageMedium::Fixed,
            2 => StorageMedium::Removable,
            4 => StorageMedium::Network,
            _ => StorageMedium::Unknown,
        }
    }

    #[cfg(not(windows))]
    {
        let _ = path;
        StorageMedium::Unknown
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unc_path_is_always_network() {
        assert_eq!(
            medium_of(Path::new(r"\\nas\share\file.txt")),
            StorageMedium::Network
        );
    }

    #[cfg(windows)]
    #[test]
    fn system_drive_is_fixed() {
        let system = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_owned());
        assert_eq!(
            medium_of(Path::new(&format!("{system}\\Windows"))),
            StorageMedium::Fixed
        );
    }

    #[test]
    fn fixed_medium_is_the_only_recyclable_one() {
        assert!(StorageMedium::Fixed.is_recyclable());
        assert!(!StorageMedium::Removable.is_recyclable());
        assert!(!StorageMedium::Network.is_recyclable());
        assert!(!StorageMedium::Unknown.is_recyclable());
    }
}
