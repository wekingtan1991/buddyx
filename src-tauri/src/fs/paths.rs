//! Windows 路径工具：长路径前缀与 UTF-16 长度。
//!
//! 只被文件系统层使用；前端永远看不到这里的任何输出（coding-standards §7）。

use std::path::{Path, PathBuf};

use crate::contract::EntryKind;

/// Windows 传统 MAX_PATH；超过它就尝试 `\\?\` 前缀。
pub const LEGACY_MAX_PATH: usize = 260;

/// Windows 路径长度以 UTF-16 code unit 计（emoji 占 2 个单元），
/// 不能用 `chars().count()`——那会把超长路径误判为未超限。
#[cfg(windows)]
pub fn path_units(path: &Path) -> usize {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().count()
}

#[cfg(not(windows))]
pub fn path_units(path: &Path) -> usize {
    path.to_string_lossy().chars().count()
}

/// 把 `\\?\` 前缀路径用于长路径。Windows 传统 API 的 MAX_PATH 是 260，
/// 超过后普通路径会被拒绝；`\\?\` 让路径最多可到 32767 字符。
///
/// 只在路径确实超限时才加前缀：短路径保持原样，避免改变 `..` 的语义
/// （verbatim 路径不做点段规范化）。
///
/// 边界是 `<` 而不是 `<=`（票 #55 顺带修 #39 P3-7）：MAX_PATH 的 260 含结尾
/// NUL，实际可用长度只有 259；恰好 260 个 UTF-16 单元的路径不加前缀同样失败。
///
/// UNC 的 verbatim 形态是 `\\?\UNC\server\share\...`：直接套 `\\?\` 会拼成
/// `\\?\\\server\share`，Win32 一律当非法路径拒绝，必须替换前导的 `\\`。
#[cfg(windows)]
pub fn verbose_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if text.starts_with(r"\\?\") || path_units(path) < LEGACY_MAX_PATH {
        return path.to_path_buf();
    }
    match text.strip_prefix(r"\\") {
        Some(rest) => PathBuf::from(format!(r"\\?\UNC\{rest}")),
        None => PathBuf::from(format!(r"\\?\{text}")),
    }
}

#[cfg(not(windows))]
pub fn verbose_path(path: &Path) -> PathBuf {
    path.to_path_buf()
}

/// 路径是否存在（自动处理长路径）。
pub fn verbose_exists(path: &Path) -> bool {
    verbose_path(path).exists()
}

/// 路径是否为目录（自动处理长路径，跟随符号链接）。
///
/// 与 `verbose_exists` 的区别是要读取元数据：`Path::is_dir` 直接吃裸路径，
/// 在 >260 字符的目录上会静默返回 false（地址栏会误报「不是目录」）。
pub fn verbose_is_dir(path: &Path) -> bool {
    std::fs::metadata(verbose_path(path)).is_ok_and(|metadata| metadata.is_dir())
}

/// 大小写不敏感的路径字面比较（不访问文件系统）。
///
/// Windows 文件系统大小写不敏感：`A.txt` → `a.txt` 这类仅大小写改名会让
/// 「目标是否存在」检查命中文件自身，调用方必须先用本函数排除同一路径。
pub fn same_path_ignoring_case(a: &Path, b: &Path) -> bool {
    a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
}

/// 读取符号链接级别的元数据（不跟随链接），自动处理长路径。
pub fn verbose_metadata(path: &Path) -> std::io::Result<std::fs::Metadata> {
    std::fs::symlink_metadata(verbose_path(path))
}

/// 元数据是否属于云盘占位文件（内容仍在云端、本地只有元数据，GLOSSARY）。
///
/// 三个属性任一命中即判为占位：`OFFLINE`（数据在远端）、`RECALL_ON_OPEN`
/// （打开即召回）、`RECALL_ON_DATA_ACCESS`（读数据即召回）。保守判定优先于
/// 取图成功——多降级一张图标零成本，误读占位文件则触发不可逆的云端下载。
#[cfg(windows)]
pub fn is_placeholder_metadata(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_OFFLINE: u32 = 0x0000_1000;
    const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x0004_0000;
    const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
    metadata.file_attributes()
        & (FILE_ATTRIBUTE_OFFLINE
            | FILE_ATTRIBUTE_RECALL_ON_OPEN
            | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)
        != 0
}

#[cfg(not(windows))]
pub fn is_placeholder_metadata(_metadata: &std::fs::Metadata) -> bool {
    false
}

/// 取图前的二次属性核验：只读元数据，绝不打开文件读取内容。
///
/// 先按跟随链接的属性判定（与 listing 口径一致），再以 `symlink_metadata`
/// 检查链接自身兜底；任一命中占位属性就返回 `true`，调用方必须直接降级，
/// 不得把路径送入 Shell 取图（避免触发云端召回）。
pub fn is_placeholder(path: &Path) -> bool {
    let verbose = verbose_path(path);
    std::fs::metadata(&verbose).is_ok_and(|metadata| is_placeholder_metadata(&metadata))
        || std::fs::symlink_metadata(&verbose)
            .is_ok_and(|metadata| is_placeholder_metadata(&metadata))
}

/// 元数据是否属于 reparse point（junction / 符号链接，票 #132）。
///
/// 只看 `lstat` 的元数据，绝不跟随链接——判断「这是不是一个链接」必须使用
/// 链接自身的属性。
pub fn is_symlink_metadata(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;

        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

/// 路径本身是否为链接（不跟随），不存在返回 `false`。
pub fn is_symlink(path: &Path) -> bool {
    verbose_metadata(path).is_ok_and(|metadata| is_symlink_metadata(&metadata))
}

/// 条目的展示种类与链接标记（票 #132）。
///
/// 种类跟随链接的目标决定：junction / 目录符号链接按目录归类，双击才能进入
/// 目标目录；`is_symlink` 单独保留，供列表标记与「删链接不删目标」使用。
/// 悬空链接（目标已删）按链接自身的目录属性归类，保证枚举与变更请求验伪
/// 用同一套规则。
pub fn kind_and_symlink(path: &Path) -> Option<(EntryKind, bool)> {
    let link = verbose_metadata(path).ok()?;
    let symlink = is_symlink_metadata(&link);
    let kind = match std::fs::metadata(verbose_path(path)) {
        Ok(target) if target.is_dir() => EntryKind::Directory,
        Ok(_) => EntryKind::File,
        Err(_) if symlink && link_is_directory(&link) => EntryKind::Directory,
        Err(_) if symlink => EntryKind::File,
        Err(_) => return None,
    };
    Some((kind, symlink))
}

/// 链接自身在磁盘上是否带「目录」属性（悬空时仍可读）。
///
/// Rust 的 `Metadata::is_dir()` 对 reparse point 恒为 `false`（包括 junction），
/// 不能用它决定该调用 `RemoveDirectoryW` 还是 `DeleteFileW`；原始 Win32 属性里
/// `FILE_ATTRIBUTE_DIRECTORY` 才是可靠依据（票 #132）。
fn link_is_directory(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;

        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
        metadata.file_attributes() & FILE_ATTRIBUTE_DIRECTORY != 0
    }
    #[cfg(not(windows))]
    {
        metadata.is_dir()
    }
}

/// 删除一个条目：链接只删链接本身，普通目录才递归删除（票 #132）。
///
/// 对 junction 用 `RemoveDirectoryW`（Rust 的 `remove_dir`），对文件符号链接
/// 用 `DeleteFileW`（`remove_file`）；两条 Win32 路径都不解析目标。这里
/// 刻意不使用 `canonicalize`，也不走回收站的 Shell 批量路径。
pub fn remove_entry(path: &Path) -> std::io::Result<()> {
    let metadata = verbose_metadata(path)?;
    if is_symlink_metadata(&metadata) {
        // 跟随目标判断链接是「目录形」还是「文件形」；悬空链接退回链接自身
        // 的目录属性（junction 的 lstat 带 FILE_ATTRIBUTE_DIRECTORY）。
        let directory_link = std::fs::metadata(verbose_path(path))
            .map(|target| target.is_dir())
            .unwrap_or_else(|_| link_is_directory(&metadata));
        if directory_link {
            std::fs::remove_dir(verbose_path(path))
        } else {
            std::fs::remove_file(verbose_path(path))
        }
    } else if metadata.is_dir() {
        std::fs::remove_dir_all(verbose_path(path))
    } else {
        std::fs::remove_file(verbose_path(path))
    }
}
