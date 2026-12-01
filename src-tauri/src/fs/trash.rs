//! 回收站：删除、按原路径找回条目、还原（含冲突改名）。
//!
//! 删除走 `trash` crate（Shell IFileOperation + 撤销语义，ADR-0003）。还原**不**
//! 走 `trash::os_limited::list()`：它在回收站条目多时是秒级到几十秒级（实测
//! 8000 项 ≈ 22s，同步路径上不可接受）。这里直接按原路径定位 Windows 回收站的
//! `$I` 元数据文件（记录原路径与删除时间），再把它对应的 `$R` 数据文件挪回去——
//! 与 Explorer 还原的底层动作一致，且是纯文件操作、不依赖 Shell 枚举。
//!
//! `$I` 布局（Vista 起稳定，版本 1/2 前 28 字节一致）：
//! `u64 版本 | u64 原始大小 | u64 删除时间(FILETIME) | u32 路径长度(UTF-16 单元) | UTF-16 路径`。

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::contract::FailureKind;

use super::failures::{EntryFailure, holder_of};
use super::paths::{same_path_ignoring_case, verbose_exists, verbose_path};

/// 回收站目录名：每个卷的根下同名目录（Windows Vista 起的固定布局）。
const RECYCLE_BIN_DIR: &str = "$Recycle.Bin";

/// 回收站条目在磁盘上的两个文件：`$R` 是数据，`$I` 是原路径/删除时间元数据。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrashedLocation {
    pub data_path: PathBuf,
    pub info_path: PathBuf,
    /// `$I` 里记录的删除时间（Unix 秒）。
    pub deleted_at_unix: i64,
}

/// 把一批条目送进回收站；返回与输入等长的逐条结果。
///
/// 批量交给一次 Shell 操作（逐条 delete 每个条目要 ~200ms，100 条就是 20s）。
/// Shell 的失败汇总只给第一条原因，所以逐条以「原路径是否还在」判定成败——
/// 边界明确，且失败项能精确落到具体条目；被 Shell 报告的原因用于分类
/// （占用 / 无权限 / 其他），不把系统错误文本带出本模块。
pub fn delete_to_trash(paths: &[PathBuf]) -> Vec<Result<(), EntryFailure>> {
    if paths.is_empty() {
        return Vec::new();
    }

    // 先记下删除前谁真实存在：不存在的条目不能算「已删除」，否则撤销会找一条
    // 根本不存在的回收站记录。
    let existed: Vec<bool> = paths.iter().map(|path| verbose_exists(path)).collect();
    let existing: Vec<&Path> = paths
        .iter()
        .zip(&existed)
        .filter(|(_, present)| **present)
        .map(|(path, _)| path.as_path())
        .collect();

    let batch_error = if existing.is_empty() {
        None
    } else {
        let error = trash::delete_all(&existing).err();
        if let Some(error) = &error {
            // Shell 的 description 可能带绝对路径，只记本地诊断，不回传前端。
            eprintln!("[buddyx][trash] delete failed: {error:?}");
        }
        error
    };

    paths
        .iter()
        .zip(existed)
        .map(|(path, present)| {
            if !present {
                return Err(EntryFailure::source_missing());
            }
            if verbose_exists(path) {
                // 仍在原位：Shell 跳过了它（或整批都没执行成功）。
                if batch_error.is_none() {
                    // Shell 报成功却没删：只可能是它静默跳过。留诊断痕迹，
                    // 前端仍按失败上报（不能把「没删」当成功）。
                    eprintln!(
                        "[buddyx][trash] shell reported success but the path is still present: {}",
                        path.to_string_lossy()
                    );
                }
                Err(classify_trash_error(batch_error.as_ref(), path))
            } else {
                Ok(())
            }
        })
        .collect()
}

/// 把 Shell 的失败码映射成前端可读的分类；拿不到码时退回通用 IO 错误。
///
/// Shell 既可能回 Win32 错误码，也可能回 HRESULT（`0x8007xxxx` 的低 16 位是
/// Win32 码）或 CopyEngine 自己的 `0x8027xxxx`（如「源文件被占用」）。
fn classify_trash_error(error: Option<&trash::Error>, path: &Path) -> EntryFailure {
    match error {
        Some(trash::Error::Os { code, .. }) => match win32_code(*code) {
            // ERROR_ACCESS_DENIED / ERROR_WRITE_PROTECT。
            Some(5) | Some(19) => EntryFailure::new(
                FailureKind::AccessDenied,
                "ipc.error.operation.accessDenied",
            ),
            // ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION。
            Some(32) | Some(33) => EntryFailure {
                kind: FailureKind::FileLocked,
                message_key: "ipc.error.operation.fileLocked",
                holder: holder_of(path),
            },
            // ERROR_FILE_NOT_FOUND / ERROR_PATH_NOT_FOUND。
            Some(2) | Some(3) => EntryFailure::source_missing(),
            None if *code == COPYENGINE_E_SHARING_VIOLATION_SRC
                || *code == COPYENGINE_E_SHARING_VIOLATION_DEST =>
            {
                EntryFailure {
                    kind: FailureKind::FileLocked,
                    message_key: "ipc.error.operation.fileLocked",
                    holder: holder_of(path),
                }
            }
            _ => EntryFailure::new(FailureKind::IoError, "ipc.error.operation.ioError"),
        },
        _ => {
            eprintln!(
                "[buddyx][trash] unclassified failure for path={}",
                path.to_string_lossy()
            );
            EntryFailure::new(FailureKind::IoError, "ipc.error.operation.ioError")
        }
    }
}

/// Shell 的 CopyEngine 错误：源/目标文件被其他进程占用。
const COPYENGINE_E_SHARING_VIOLATION_SRC: i32 = 0x8027_0027u32 as i32;
const COPYENGINE_E_SHARING_VIOLATION_DEST: i32 = 0x8027_0028u32 as i32;

/// 把 HRESULT 折回 Win32 错误码；本身就是 Win32 码时返回 `None`。
fn win32_code(code: i32) -> Option<u32> {
    let unsigned = code as u32;
    if unsigned & 0xFFFF_0000 == 0x8007_0000 {
        Some(unsigned & 0xFFFF)
    } else {
        None
    }
}

/// 删除时间比记录值早多少秒仍视为同一次删除（时钟粒度与 FAT 时间戳容差）。
const DELETE_TIME_TOLERANCE_SECONDS: i64 = 5;

/// 判断两条路径是否指向同一位置。
///
/// 先按字面比较（大小写不敏感）；不相等时再比「父目录 canonicalize 后的形态 +
/// 文件名」。差异通常只出现在目录部分：Shell 写进 `$I` 的是长名，而托管 CI
/// runner 的 TEMP 会给调用方 8.3 短名（`RUNNER~1`），subst/软链同理。文件本体
/// 已不在盘上无法 canonicalize，但两边文件名同源（同一次删除调用），字面比较
/// 足够。canonicalize 有系统调用成本，放在文件名匹配之后再做。
fn same_location(a: &Path, b: &Path) -> bool {
    if same_path_ignoring_case(a, b) {
        return true;
    }
    let (Some(a_name), Some(b_name)) = (a.file_name(), b.file_name()) else {
        return false;
    };
    if a_name.to_string_lossy().to_lowercase() != b_name.to_string_lossy().to_lowercase() {
        return false;
    }
    let (Some(a_parent), Some(b_parent)) = (a.parent(), b.parent()) else {
        return false;
    };
    let (Ok(a_form), Ok(b_form)) = (
        std::fs::canonicalize(a_parent),
        std::fs::canonicalize(b_parent),
    ) else {
        return false;
    };
    same_path_ignoring_case(&a_form, &b_form)
}

/// 按原路径与删除时间在回收站里找回条目。
///
/// `deleted_at` 是发起删除前记录的时间；早于它（含容差）的条目视为
/// 更早的同名删除，不参与匹配。同名多次删除时取最新的一条。
/// 路径匹配用 [`same_location`]：字面形态不同但指向同一目录的路径（8.3 短名、
/// verbatim 前缀）也算命中。
pub fn locate(original: &Path, deleted_at: SystemTime) -> Option<TrashedLocation> {
    let bin_root = recycle_bin_root(original)?;
    let cutoff = unix_seconds(deleted_at).saturating_sub(DELETE_TIME_TOLERANCE_SECONDS);

    let mut best: Option<TrashedLocation> = None;
    for entry in std::fs::read_dir(verbose_path(&bin_root)).ok()?.flatten() {
        let subdir = entry.path();
        if !subdir.is_dir() {
            continue;
        }
        // 每个 SID 子目录一份；读不到的（别的用户）直接跳过。
        let Ok(items) = std::fs::read_dir(verbose_path(&subdir)) else {
            continue;
        };
        for item in items.flatten() {
            let info_path = item.path();
            let Some(file_name) = info_path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let Some(rest) = file_name.strip_prefix("$I") else {
                continue;
            };
            let Some((original_path, deleted)) = read_info(&info_path) else {
                continue;
            };
            if deleted < cutoff || !same_location(&original_path, original) {
                continue;
            }
            let candidate = TrashedLocation {
                data_path: subdir.join(format!("$R{rest}")),
                info_path,
                deleted_at_unix: deleted,
            };
            let newer = best
                .as_ref()
                .is_none_or(|current| candidate.deleted_at_unix >= current.deleted_at_unix);
            if newer {
                best = Some(candidate);
            }
        }
    }
    best
}

/// 把回收站条目还原到 `desired`（调用方保证该路径空闲）。
///
/// 数据文件与回收站同卷，`rename` 是原子移动；完成后删除 `$I` 元数据。
/// 元数据删除失败只留诊断——数据已经回去了，残留的 `$I` 只是让回收站多一条
/// 空壳记录，不应把已经成功的还原报成失败。
pub fn restore(location: &TrashedLocation, desired: &Path) -> std::io::Result<()> {
    std::fs::rename(verbose_path(&location.data_path), verbose_path(desired))?;
    clear_recycle_bin_attributes(desired);
    if let Err(error) = std::fs::remove_file(verbose_path(&location.info_path)) {
        eprintln!("[buddyx][trash] remove metadata failed: {error:?}");
    }
    Ok(())
}

/// 清掉 Explorer 给回收站 `$R` 数据文件附加的 HIDDEN|SYSTEM 属性。
///
/// `rename` 还原时属性原样带出；不清掉的话文件已经回去了，却在资源管理器
/// 默认视图里不可见——用户会误以为还原失败丢了数据。只清这两个位，保留
/// 只读等其他属性；清理失败只留诊断，不把已经成功的还原报成失败。
#[cfg(windows)]
fn clear_recycle_bin_attributes(path: &Path) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM, GetFileAttributesW, SetFileAttributesW,
    };

    let wide: Vec<u16> = verbose_path(path)
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    // SAFETY: 宽字符串以 NUL 结尾且在本调用期间存活；两个 API 都只读路径。
    let attributes = unsafe { GetFileAttributesW(wide.as_ptr()) };
    if attributes == u32::MAX {
        // INVALID_FILE_ATTRIBUTES：文件刚被还原却读不到属性，别让清理掩盖成功。
        return;
    }
    let cleaned = attributes & !(FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM);
    if cleaned != attributes {
        // SAFETY: 同上。
        unsafe { SetFileAttributesW(wide.as_ptr(), cleaned) };
    }
}

#[cfg(not(windows))]
fn clear_recycle_bin_attributes(_path: &Path) {}

/// 回收站根目录：与原路径同卷，即「卷根 + 回收站目录名」。
fn recycle_bin_root(original: &Path) -> Option<PathBuf> {
    let mut components = original.components();
    let std::path::Component::Prefix(prefix) = components.next()? else {
        return None;
    };
    let letter = match prefix.kind() {
        std::path::Prefix::Disk(letter) | std::path::Prefix::VerbatimDisk(letter) => letter,
        _ => return None,
    };
    Some(PathBuf::from(format!(
        "{}:\\{RECYCLE_BIN_DIR}",
        (letter as char).to_ascii_uppercase()
    )))
}

/// 解析 `$I` 文件：返回原路径与删除时间（Unix 秒）。
fn read_info(path: &Path) -> Option<(PathBuf, i64)> {
    let bytes = std::fs::read(verbose_path(path)).ok()?;
    if bytes.len() < 28 {
        return None;
    }
    let version = u64::from_le_bytes(bytes.get(0..8)?.try_into().ok()?);
    if version != 1 && version != 2 {
        return None;
    }
    let file_time = u64::from_le_bytes(bytes.get(16..24)?.try_into().ok()?);
    let path_units = u32::from_le_bytes(bytes.get(24..28)?.try_into().ok()?) as usize;
    let path_bytes = bytes.get(28..28 + path_units.checked_mul(2)?)?;

    let mut units: Vec<u16> = path_bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .collect();
    while units.last() == Some(&0) {
        units.pop();
    }
    if units.is_empty() {
        return None;
    }

    Some((
        PathBuf::from(String::from_utf16_lossy(&units)),
        filetime_to_unix(file_time),
    ))
}

/// Windows FILETIME（1601-01-01 起的 100ns）转 Unix 秒。
fn filetime_to_unix(file_time: u64) -> i64 {
    /// 1601-01-01 到 1970-01-01 的 100ns 数。
    const EPOCH_DIFFERENCE: u64 = 116_444_736_000_000_000;
    const TICKS_PER_SECOND: u64 = 10_000_000;
    if file_time < EPOCH_DIFFERENCE {
        return 0;
    }
    ((file_time - EPOCH_DIFFERENCE) / TICKS_PER_SECOND) as i64
}

fn unix_seconds(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .map(|since| since.as_secs() as i64)
        .unwrap_or_else(|before| -(before.duration().as_secs() as i64))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_version_two_info_header() {
        let dir = tempfile::tempdir().expect("临时目录");
        let info = dir.path().join("$IABC123.txt");
        let original = "C:\\Users\\示例\\报告.txt";
        let units: Vec<u16> = original.encode_utf16().chain(Some(0)).collect();

        let mut bytes = Vec::new();
        bytes.extend_from_slice(&2u64.to_le_bytes());
        bytes.extend_from_slice(&1024u64.to_le_bytes());
        bytes.extend_from_slice(
            &(116_444_736_000_000_000u64 + 1_796_049_732 * 10_000_000).to_le_bytes(),
        );
        bytes.extend_from_slice(&(units.len() as u32).to_le_bytes());
        bytes.extend(units.iter().flat_map(|unit| unit.to_le_bytes()));
        std::fs::write(&info, &bytes).expect("写入 $I");

        let (path, deleted) = read_info(&info).expect("必须能解析");
        assert_eq!(path, PathBuf::from(original));
        assert_eq!(deleted, 1_796_049_732);
    }

    #[test]
    fn rejects_truncated_or_unknown_info_files() {
        let dir = tempfile::tempdir().expect("临时目录");
        let short = dir.path().join("$ISHORT");
        std::fs::write(&short, [1u8; 10]).expect("短文件");
        assert!(read_info(&short).is_none());

        let wrong_version = dir.path().join("$IBAD");
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&9u64.to_le_bytes());
        bytes.extend_from_slice(&[0u8; 40]);
        std::fs::write(&wrong_version, &bytes).expect("坏版本");
        assert!(read_info(&wrong_version).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn derives_recycle_bin_root_from_drive_prefix() {
        assert_eq!(
            recycle_bin_root(Path::new("c:\\Users\\a.txt")),
            Some(PathBuf::from("C:\\$Recycle.Bin"))
        );
        assert_eq!(recycle_bin_root(Path::new("/home/a.txt")), None);
    }

    #[test]
    fn same_location_matches_different_literal_forms_of_the_same_directory() {
        let dir = tempfile::tempdir().expect("临时目录");
        let file = dir.path().join("形态匹配.txt");
        std::fs::write(&file, b"x").expect("写入夹具");

        // verbatim（`\\?\`）与普通形态字面不同但指向同一目录，必须算命中——
        // 这是托管 runner 上「调用方持短名、$I 记长名」失败模式的机制等价物。
        let verbatim = PathBuf::from(format!(r"\\?\{}", file.display()));
        assert!(
            same_location(&file, &verbatim),
            "verbatim 形态必须算同一位置"
        );
        assert!(same_location(&verbatim, &file));

        // 文件名不同 → 不是同一位置，即使目录相同。
        assert!(!same_location(&file, &dir.path().join("另一个.txt")));

        // 父目录不存在（无法 canonicalize）→ 退化为字面比较，不误报。
        assert!(!same_location(
            &file,
            Path::new(r"C:\不存在的目录\形态匹配.txt")
        ));
        assert!(!same_location(&file, Path::new("形态完全不同的路径")));
    }
}
