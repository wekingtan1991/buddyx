//! 存储介质判定：决定删除走回收站还是强确认后的永久删除（票 #12）。
//!
//! 固定盘有可靠的 `$Recycle.Bin` 语义，删除可撤销；可移动盘（U 盘）、网络盘
//! （映射驱动器 / UNC）没有可靠回收站，必须先强确认再永久删除，且不进撤销栈
//! （ADR-0003 的「U 盘/网络盘删除」场景）。

use std::path::Path;

use crate::contract::{IpcError, StorageMedium};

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

/// 删除强确认闸门（票 #12 / #146）：不可回收介质必须显式拿到强确认，
/// 才允许永久删除；未确认就在提交阶段结构化拒绝，绝不「先删了再说」。
///
/// 抽成对介质枚举的纯函数，让这道防数据丢失的最后一道护栏可以单测锁定——
/// 改坏判定而不红测试，就是本票要堵的缺口。
pub fn ensure_permanent_confirmed(
    medium: StorageMedium,
    allow_permanent: bool,
) -> Result<(), IpcError> {
    if medium.is_recyclable() || allow_permanent {
        return Ok(());
    }
    Err(IpcError::contract_violation(
        "ipc.error.operation.needsPermanentConfirmation",
    ))
}

/// `STORAGE_BUS_TYPE` 的关键档位，取值与 winioctl.h 一致。windows-sys 的
/// `BusTypeNvme` 等常量只在 Windows 目标可编译，判定矩阵要全平台可测，
/// 这里留一份字面值，与 probe 返回的总线类型比较。
const BUS_TYPE_NVME: i32 = 17;
const BUS_TYPE_SATA: i32 = 11;
const BUS_TYPE_USB: i32 = 7;

/// 复制并行段的建议线程数（票 #161）。
///
/// 票面档位：HDD 1 / USB·网络 2 / SATA SSD 6 / NVMe 8（取各自区间的中值）。
/// 固定盘用 `IOCTL_STORAGE_QUERY_PROPERTY` 查总线类型与寻道惩罚；查不到时按
/// 保守的 4 处理。基准见 `docs/reports/复制串行基准-2026-12-10.md`：NVMe 上
/// 8 worker 对 1 万小文件拿到 2.85×，大文件并行无收益——并行层只吃海量小
/// 文件条目，线程数只是上限，不是承诺。
pub fn copy_workers_for(path: &Path) -> usize {
    workers_for_medium_and_bus(medium_of(path), probe_storage_info(path))
}

/// 线程数判定矩阵（纯函数，单测锁定票面档位）。
///
/// `probe` 是 `(总线类型, 寻道惩罚)`；寻道惩罚查不到时是 `None`（很多驱动
/// 不支持该查询，此时按总线类型判定即可）。
fn workers_for_medium_and_bus(medium: StorageMedium, probe: Option<(i32, Option<bool>)>) -> usize {
    match medium {
        StorageMedium::Removable | StorageMedium::Network => 2,
        StorageMedium::Fixed => match probe {
            // HDD（有寻道惩罚）：并行小 IO 只会让磁头来回跳，固定 1。
            Some((_, Some(true))) => 1,
            // NVMe 通道级并行收益最大（基准 2.85×）。
            Some((bus_type, _)) if bus_type == BUS_TYPE_NVME => 8,
            // SATA SSD 取票面区间 4–8 的中值。
            Some((bus_type, _)) if bus_type == BUS_TYPE_SATA => 6,
            // 移动硬盘盒：DriveType 是固定盘但走 USB 总线，按 USB 档。
            Some((bus_type, _)) if bus_type == BUS_TYPE_USB => 2,
            // 其余（SCSI/RAID/查询失败）保守取 4，宁可少并行不误伤。
            _ => 4,
        },
        StorageMedium::Unknown => 1,
    }
}

/// 取路径的盘符（普通与 verbatim 前缀都认）；UNC 等其它前缀返回 None。
#[cfg(windows)]
pub(crate) fn drive_letter_of(path: &Path) -> Option<char> {
    let prefix = path.components().next()?;
    let std::path::Component::Prefix(prefix) = prefix else {
        return None;
    };
    match prefix.kind() {
        std::path::Prefix::Disk(letter) | std::path::Prefix::VerbatimDisk(letter) => {
            Some(letter as char)
        }
        _ => None,
    }
}

/// 查固定盘的 `(总线类型, 寻道惩罚)`；盘符取不到或查询失败返回 None。
///
/// 两次 `IOCTL_STORAGE_QUERY_PROPERTY`：`StorageDeviceProperty` 拿 BusType，
/// `StorageDeviceSeekPenaltyProperty` 拿 HDD 判定。寻道惩罚查询很多驱动不
/// 支持，失败按 `None` 处理（调用方回落到总线档位）。
#[cfg(windows)]
fn probe_storage_info(path: &Path) -> Option<(i32, Option<bool>)> {
    use windows_sys::Win32::Foundation::{CloseHandle, GENERIC_READ, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows_sys::Win32::System::IO::{DeviceIoControl, OVERLAPPED};
    use windows_sys::Win32::System::Ioctl::{
        DEVICE_SEEK_PENALTY_DESCRIPTOR, IOCTL_STORAGE_QUERY_PROPERTY, PropertyStandardQuery,
        STORAGE_DEVICE_DESCRIPTOR, STORAGE_PROPERTY_QUERY, StorageDeviceProperty,
        StorageDeviceSeekPenaltyProperty,
    };

    let letter = drive_letter_of(path)?;
    // volume 句柄开 `\\.\C:`（不带尾反斜杠），只读共享即可发属性查询。
    let volume = format!(r"\\.\{letter}:");
    let wide: Vec<u16> = volume.encode_utf16().chain(Some(0)).collect();
    // SAFETY: 宽字符串以 NUL 结尾且在本函数内存活；句柄在返回前关闭。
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

    // 输出缓冲按 u32 对齐（descriptor 的对齐要求），512 B 足够两种查询。
    let mut out = [0u32; 128];
    let mut returned: u32 = 0;
    let mut query = STORAGE_PROPERTY_QUERY {
        PropertyId: StorageDeviceProperty,
        QueryType: PropertyStandardQuery,
        AdditionalParameters: [0; 1],
    };
    let out_bytes = u32::try_from(out.len() * std::mem::size_of::<u32>()).unwrap_or(u32::MAX);

    // SAFETY: 输入/输出缓冲与长度匹配，returned 有效，无 overlapped 的同步调用。
    let bus_type = (unsafe {
        DeviceIoControl(
            handle,
            IOCTL_STORAGE_QUERY_PROPERTY,
            &query as *const STORAGE_PROPERTY_QUERY as *const core::ffi::c_void,
            std::mem::size_of::<STORAGE_PROPERTY_QUERY>() as u32,
            out.as_mut_ptr() as *mut core::ffi::c_void,
            out_bytes,
            &mut returned,
            std::ptr::null_mut::<OVERLAPPED>(),
        )
    } != 0)
        .then(|| unsafe {
            // SAFETY: 查询成功时缓冲头是一个完整的 STORAGE_DEVICE_DESCRIPTOR。
            (*out.as_ptr().cast::<STORAGE_DEVICE_DESCRIPTOR>()).BusType
        });

    query.PropertyId = StorageDeviceSeekPenaltyProperty;
    // SAFETY: 同上，第二次查询复用同一缓冲。
    let seek_penalty = (unsafe {
        DeviceIoControl(
            handle,
            IOCTL_STORAGE_QUERY_PROPERTY,
            &query as *const STORAGE_PROPERTY_QUERY as *const core::ffi::c_void,
            std::mem::size_of::<STORAGE_PROPERTY_QUERY>() as u32,
            out.as_mut_ptr() as *mut core::ffi::c_void,
            out_bytes,
            &mut returned,
            std::ptr::null_mut::<OVERLAPPED>(),
        )
    } != 0)
        .then(|| unsafe {
            // SAFETY: 查询成功时缓冲头是一个完整的 seek-penalty 描述符。
            (*out.as_ptr().cast::<DEVICE_SEEK_PENALTY_DESCRIPTOR>()).IncursSeekPenalty != 0
        });

    // SAFETY: handle 由上面的 CreateFileW 打开，本函数独占。
    unsafe { CloseHandle(handle) };
    Some((bus_type?, seek_penalty))
}

/// 非 Windows 没有总线类型语义，一律走保守默认。
#[cfg(not(windows))]
fn probe_storage_info(_path: &Path) -> Option<(i32, Option<bool>)> {
    None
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

    /// 票 #146：强确认闸门矩阵——固定盘未确认也放行（走回收站）；
    /// 其余介质未确认必须拒绝、已确认放行。
    #[test]
    fn delete_gate_blocks_only_unconfirmed_non_recyclable_media() {
        assert!(
            ensure_permanent_confirmed(StorageMedium::Fixed, false).is_ok(),
            "固定盘可回收，未确认也放行"
        );
        for medium in [
            StorageMedium::Removable,
            StorageMedium::Network,
            StorageMedium::Unknown,
        ] {
            assert!(
                ensure_permanent_confirmed(medium, false).is_err(),
                "{medium:?} 未确认必须在提交阶段拒绝"
            );
            assert!(
                ensure_permanent_confirmed(medium, true).is_ok(),
                "{medium:?} 已拿到强确认必须放行"
            );
        }
    }

    #[test]
    fn worker_counts_follow_the_ticket_matrix() {
        // 票面档位：HDD 1 / USB·网络 2 / SATA SSD 6 / NVMe 8（中值）。
        assert_eq!(
            workers_for_medium_and_bus(StorageMedium::Fixed, Some((BUS_TYPE_NVME, None))),
            8,
            "NVMe 取档位中值"
        );
        assert_eq!(
            workers_for_medium_and_bus(StorageMedium::Fixed, Some((BUS_TYPE_SATA, Some(false)))),
            6,
            "SATA SSD 取档位中值"
        );
        assert_eq!(
            workers_for_medium_and_bus(StorageMedium::Fixed, Some((BUS_TYPE_SATA, Some(true)))),
            1,
            "SATA HDD 有寻道惩罚，强制 1"
        );
        assert_eq!(
            workers_for_medium_and_bus(StorageMedium::Fixed, Some((BUS_TYPE_USB, Some(false)))),
            2,
            "USB 总线的固定盘按 USB 档"
        );
        assert_eq!(
            workers_for_medium_and_bus(StorageMedium::Fixed, Some((BUS_TYPE_NVME, Some(true)))),
            1,
            "寻道惩罚优先于总线档位"
        );
        assert_eq!(
            workers_for_medium_and_bus(StorageMedium::Fixed, None),
            4,
            "查询失败保守取 4"
        );
        assert_eq!(
            workers_for_medium_and_bus(StorageMedium::Removable, None),
            2,
            "可移动盘固定 2"
        );
        assert_eq!(
            workers_for_medium_and_bus(StorageMedium::Network, None),
            2,
            "网络盘固定 2"
        );
        assert_eq!(
            workers_for_medium_and_bus(StorageMedium::Unknown, None),
            1,
            "未知介质固定 1"
        );
    }

    #[cfg(windows)]
    #[test]
    fn drive_letter_of_reads_disk_prefixes() {
        assert_eq!(drive_letter_of(Path::new(r"C:\Windows")), Some('C'));
        assert_eq!(
            drive_letter_of(Path::new(r"\\?\C:\very\long")),
            Some('C'),
            "verbatim 前缀同样识别"
        );
        assert_eq!(drive_letter_of(Path::new(r"\\nas\share")), None);
        assert_eq!(drive_letter_of(Path::new("relative/path")), None);
    }

    #[cfg(windows)]
    #[test]
    fn system_drive_gets_a_sane_worker_count() {
        let system = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_owned());
        let workers = copy_workers_for(Path::new(&format!("{system}\\Windows")));
        assert!(
            (1..=8).contains(&workers),
            "系统盘判定出异常线程数: {workers}"
        );
    }
}
