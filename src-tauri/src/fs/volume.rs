//! 卷判定：把目标路径归到「同一物理磁盘」的调度组（票 #118）。
//!
//! 调度层按目标卷分组：同卷 FIFO 串行、跨卷并行。这里的「同卷」口径按开工
//! 拍板（2026-12-13）取**物理磁盘号**——一张机械盘分 C:/D: 两个区时，两次
//! 复制仍会争抢磁头，必须串行；若只按盘符分组就会误判为可并行，恰好漏掉
//! 票面要消除的寻道争抢。
//!
//! 判定只在 Rust 端做（coding-standards §7）：命令层只传目标路径的本地句柄，
//! 前端从不参与卷或盘的识别。
//!
//! 降级链（越靠前越精确）：
//! 1. `IOCTL_STORAGE_GET_DEVICE_NUMBER` 拿物理盘号 → [`VolumeKey::Physical`]；
//! 2. 失败时 `GetVolumeInformationW` 拿卷序列号 → [`VolumeKey::Serial`]；
//! 3. 再失败（网络盘 / 动态盘 / 无权限）按盘符或 UNC 共享名 → [`VolumeKey::Name`]。
//!
//! 降级只会少拿到调度收益（本可串行的被当成不同组），不会把不同盘错判为
//! 同一组而损失并行——宁可保守。

use std::path::{Component, Path};

/// 一个调度分组的键。相等即「同卷」，必须串行。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum VolumeKey {
    /// 物理磁盘：`DeviceType` + `DeviceNumber`（分区号**不参与**，同盘多分区同组）。
    Physical {
        device_type: u32,
        device_number: u32,
    },
    /// 物理盘号查询失败时的卷序列号。
    Serial(u32),
    /// 最终兜底：盘符或 UNC 共享名（已规范化大小写）。
    Name(String),
}

/// 取路径所属卷的调度键。纯 Rust 判定，可在任意线程调用。
pub fn volume_key_of(path: &Path) -> VolumeKey {
    // UNC 没有物理盘号语义，直接按 server\share 分组：同一网络共享串行，
    // 不同共享并行。规范化成小写避免(server, SHARE) 被拆成两组。
    if let Some(share) = unc_share_of(path) {
        return VolumeKey::Name(share);
    }

    #[cfg(windows)]
    {
        if let Some(key) = physical_key_of(path) {
            return key;
        }
        if let Some(serial) = volume_serial_of(path) {
            return VolumeKey::Serial(serial);
        }
    }

    VolumeKey::Name(root_of(path))
}

/// 由物理盘查询结果构造键：`partition` 被刻意忽略——同物理盘的不同分区
/// 是同一个调度组。抽成纯函数让这层关键判定不依赖 Win32 也能单测锁定。
fn physical_key(device_type: u32, device_number: u32, _partition: u32) -> VolumeKey {
    VolumeKey::Physical {
        device_type,
        device_number,
    }
}

/// UNC 路径取 `\\server\share` 段；本地路径返回 `None`。
/// 大小写不敏感（Windows 路径语义），统一小写后作键。
fn unc_share_of(path: &Path) -> Option<String> {
    let text = path.to_string_lossy();
    if !text.starts_with(r"\\") {
        return None;
    }
    let mut parts = text.trim_start_matches('\\').split('\\');
    let server = parts.next().filter(|part| !part.is_empty())?;
    let share = parts.next().filter(|part| !part.is_empty())?;
    Some(format!(r"\\{server}\{share}").to_lowercase())
}

/// 本地路径的根标识：盘符取 `drive:C`（大写），其余取首个路径组件。
fn root_of(path: &Path) -> String {
    match path.components().next() {
        Some(Component::Prefix(prefix)) => format!(
            "drive:{}",
            prefix
                .as_os_str()
                .to_string_lossy()
                .trim_end_matches(':')
                .to_uppercase()
        ),
        Some(component) => component.as_os_str().to_string_lossy().to_lowercase(),
        None => String::new(),
    }
}

/// `IOCTL_STORAGE_GET_DEVICE_NUMBER` 查物理盘号。盘符取不到或查询失败返回
/// `None`，由调用方降级到卷序列号。
#[cfg(windows)]
fn physical_key_of(path: &Path) -> Option<VolumeKey> {
    use windows_sys::Win32::Foundation::{CloseHandle, GENERIC_READ, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows_sys::Win32::System::IO::{DeviceIoControl, OVERLAPPED};
    use windows_sys::Win32::System::Ioctl::{
        IOCTL_STORAGE_GET_DEVICE_NUMBER, STORAGE_DEVICE_NUMBER,
    };

    let letter = crate::fs::media::drive_letter_of(path)?;
    let volume = format!(r"\\.\{letter}:");
    let wide: Vec<u16> = volume.encode_utf16().chain(Some(0)).collect();
    // SAFETY: 宽字符串以 NUL 结尾且在本函数内存活；句柄返回前关闭。
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            std::ptr::null(),
            OPEN_EXISTING,
            0,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return None;
    }

    let mut number = STORAGE_DEVICE_NUMBER {
        DeviceType: 0,
        DeviceNumber: 0,
        PartitionNumber: 0,
    };
    let mut returned: u32 = 0;
    // SAFETY: 输出缓冲与长度匹配，returned 有效，同步调用（无 overlapped）。
    let ok = unsafe {
        DeviceIoControl(
            handle,
            IOCTL_STORAGE_GET_DEVICE_NUMBER,
            std::ptr::null(),
            0,
            &mut number as *mut STORAGE_DEVICE_NUMBER as *mut core::ffi::c_void,
            std::mem::size_of::<STORAGE_DEVICE_NUMBER>() as u32,
            &mut returned,
            std::ptr::null_mut::<OVERLAPPED>(),
        )
    } != 0;
    // SAFETY: handle 由本函数 CreateFileW 打开，独占。
    unsafe { CloseHandle(handle) };

    if !ok || returned as usize != std::mem::size_of::<STORAGE_DEVICE_NUMBER>() {
        return None;
    }
    Some(physical_key(
        number.DeviceType,
        number.DeviceNumber,
        number.PartitionNumber,
    ))
}

/// 卷序列号降级：盘符取不到或查询失败返回 `None`。
#[cfg(windows)]
fn volume_serial_of(path: &Path) -> Option<u32> {
    use windows_sys::Win32::Storage::FileSystem::GetVolumeInformationW;

    let letter = crate::fs::media::drive_letter_of(path)?;
    let root = format!("{letter}:\\");
    let wide: Vec<u16> = root.encode_utf16().chain(Some(0)).collect();
    let mut serial: u32 = 0;
    // SAFETY: 根路径以 NUL 结尾；除序列号外的输出指针均为 null，windows-sys
    // 会在这些位置跳过写入；宽字符串在本调用期间存活。
    let ok = unsafe {
        GetVolumeInformationW(
            wide.as_ptr(),
            std::ptr::null_mut(),
            0,
            &mut serial,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            0,
        )
    } != 0;
    ok.then_some(serial)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn physical_key_ignores_partition_number() {
        // 拍板第 3 条的核心：一张盘分两个区必须归同一组（同盘串行）。
        assert_eq!(physical_key(7, 0, 1), physical_key(7, 0, 2));
        assert_ne!(physical_key(7, 0, 1), physical_key(7, 1, 1));
        assert_ne!(physical_key(7, 0, 1), physical_key(12, 0, 1));
    }

    #[test]
    fn unc_paths_group_by_server_and_share_case_insensitively() {
        let a = unc_share_of(Path::new(r"\\NAS\Share\dir\a.txt"));
        let b = unc_share_of(Path::new(r"\\nas\share\other\b.txt"));
        assert_eq!(a, b);
        assert_eq!(a.as_deref(), Some(r"\\nas\share"));
        assert_ne!(a, unc_share_of(Path::new(r"\\nas\other-share\dir\a.txt")));
        assert_eq!(unc_share_of(Path::new(r"C:\dir\a.txt")), None);
    }

    #[test]
    fn root_of_normalizes_drive_letter() {
        assert_eq!(root_of(Path::new(r"c:\dir\a.txt")), "drive:C");
    }

    #[cfg(windows)]
    #[test]
    fn system_drive_yields_a_concrete_key() {
        // 真机冒烟：系统盘必须落到三种键之一，不能 panic 或返回空。
        let system = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_owned());
        let key = volume_key_of(Path::new(&format!("{system}\\Windows")));
        assert!(matches!(
            key,
            VolumeKey::Physical { .. } | VolumeKey::Serial(_) | VolumeKey::Name(_)
        ));
    }
}
