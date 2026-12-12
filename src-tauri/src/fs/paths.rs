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

/// 目录条目的合并探测结果（票 #192）。
///
/// 冷扫描要在 10 万条目上判种类、取大小 / 时间 / 占位属性。历史实现逐条读
/// 4 次属性（`lstat` 两次 + 跟随 `stat` 两次），10 万项实测每次全量属性查询
/// 约 12–13 秒；而枚举本身已经带回链接自身的属性，只有 reparse point 的
/// 目标种类必须额外跟随一次。本结构把「枚举自带属性」与「可选的跟随属性」
/// 收在一起，调用方因此不必自己拼探测顺序。
pub struct EntryAttributes {
    /// 展示种类：链接按目标归类（票 #132）。
    kind: EntryKind,
    /// 条目自身是否为 reparse point（junction / 符号链接）。
    is_symlink: bool,
    /// 条目自身（不跟随）的属性。
    own: std::fs::Metadata,
    /// 跟随目标后的属性；只有链接才会尝试读取。
    followed: Option<std::fs::Metadata>,
}

impl EntryAttributes {
    pub fn kind(&self) -> EntryKind {
        self.kind
    }

    pub fn is_symlink(&self) -> bool {
        self.is_symlink
    }

    /// 展示属性：链接取目标、普通条目取自身；悬空链接返回 `None`。
    ///
    /// 可见页的行用这里的属性取大小 / 时间 / 占位标记——读不到目标就不给
    /// 数字，口径与 #132 一致。
    pub fn display(&self) -> Option<&std::fs::Metadata> {
        if self.is_symlink {
            self.followed.as_ref()
        } else {
            Some(&self.own)
        }
    }

    /// 扫描期大小 / 时间取值：悬空链接退回链接自身，这一行仍排在列表里。
    pub fn display_or_own(&self) -> &std::fs::Metadata {
        self.followed.as_ref().unwrap_or(&self.own)
    }

    /// 该条目是否值得尝试读取 `desktop.ini` 本地化名（票 #162）。
    ///
    /// Windows Shell 只对带只读或系统属性的目录解析 desktop.ini——系统目录
    /// （Documents、Program Files 等）正是靠这一位区分。绝大多数普通目录
    /// 跳过解析，扫描成本不变；链接不参与（本地化语义跟随目标目录自身）。
    pub fn is_localization_candidate(&self) -> bool {
        self.kind == EntryKind::Directory
            && !self.is_symlink
            && localization_candidate_attributes(&self.own)
    }

    /// 条目是否出现在当前可见性口径的列表里（票 #232）。
    ///
    /// 默认对齐 Explorer 出厂默认：hidden 与 system 都不列出。`show_hidden`
    /// 只放行 hidden——受保护的操作系统文件仍隐藏，放开二级口径属 #299。
    /// 判定用链接自身属性（与扫描 / 展示共用同一次 lstat），悬空链接不会
    /// 因为跟随失败被误判为可见。
    pub fn is_visible_in_listing(&self, show_hidden: bool) -> bool {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;

            const FILE_ATTRIBUTE_HIDDEN: u32 = 0x0000_0002;
            const FILE_ATTRIBUTE_SYSTEM: u32 = 0x0000_0004;
            let attributes = self.own.file_attributes();
            if attributes & FILE_ATTRIBUTE_SYSTEM != 0 {
                return false;
            }
            attributes & FILE_ATTRIBUTE_HIDDEN == 0 || show_hidden
        }
        #[cfg(not(windows))]
        {
            let _ = show_hidden;
            true
        }
    }
}

/// 目录自身属性里是否带 READONLY（0x1）或 SYSTEM（0x4）。
#[cfg(windows)]
fn localization_candidate_attributes(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_READONLY: u32 = 0x0000_0001;
    const FILE_ATTRIBUTE_SYSTEM: u32 = 0x0000_0004;
    metadata.file_attributes() & (FILE_ATTRIBUTE_READONLY | FILE_ATTRIBUTE_SYSTEM) != 0
}

#[cfg(not(windows))]
fn localization_candidate_attributes(_metadata: &std::fs::Metadata) -> bool {
    false
}

/// 枚举条目的合并探测：不额外产生属性 syscall。
///
/// `DirEntry::metadata` 不跟随链接，Windows 上直接复用目录枚举返回的
/// FIND_DATA，因此普通条目（绝大多数）零额外查询；只有 reparse point 才
/// 跟随读一次目标属性。
pub fn entry_attributes(entry: &std::fs::DirEntry) -> Option<EntryAttributes> {
    let own = entry.metadata().ok()?;
    Some(attributes_from(own, || {
        std::fs::metadata(entry.path()).ok()
    }))
}

/// 按路径做同一套合并探测：普通条目一次 `lstat`，只有链接才再跟随一次。
///
/// 可见页（≤200 行）用它是为了让展示字段与扫描期共用同一套语义，同时把
/// 每行的属性查询从 2 次降到 1 次（#192）。
pub fn path_attributes(path: &Path) -> Option<EntryAttributes> {
    let own = verbose_metadata(path).ok()?;
    Some(attributes_from(own, || {
        std::fs::metadata(verbose_path(path)).ok()
    }))
}

/// 由链接自身属性 + 跟随获取器推出种类与展示属性（票 #132 的判定规则）。
///
/// 非链接条目自身即目标，`is_dir()` 直接给出种类；链接只有在跟随成功时
/// 才按目标归类，悬空链接退回链接自身的 `FILE_ATTRIBUTE_DIRECTORY`。
fn attributes_from(
    own: std::fs::Metadata,
    follow: impl FnOnce() -> Option<std::fs::Metadata>,
) -> EntryAttributes {
    if !is_symlink_metadata(&own) {
        return EntryAttributes {
            kind: kind_of(&own),
            is_symlink: false,
            own,
            followed: None,
        };
    }

    let followed = follow();
    let kind = match followed.as_ref() {
        Some(target) => kind_of(target),
        None if link_is_directory(&own) => EntryKind::Directory,
        None => EntryKind::File,
    };
    EntryAttributes {
        kind,
        is_symlink: true,
        own,
        followed,
    }
}

fn kind_of(metadata: &std::fs::Metadata) -> EntryKind {
    if metadata.is_dir() {
        EntryKind::Directory
    } else {
        EntryKind::File
    }
}

/// 条目的展示种类与链接标记（票 #132）。
///
/// 种类跟随链接的目标决定：junction / 目录符号链接按目录归类，双击才能进入
/// 目标目录；`is_symlink` 单独保留，供列表标记与「删链接不删目标」使用。
/// 悬空链接（目标已删）按链接自身的目录属性归类，保证枚举与变更请求验伪
/// 用同一套规则。
///
/// 单条调用（变更请求验伪）保留「跟随失败即 None」的严格口径：拿不到目标
/// 属性的条目不再放行。批量枚举请用 `entry_attributes` / `path_attributes`。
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

#[cfg(test)]
mod tests {
    use super::*;

    /// 真实 NTFS junction：`cmd /C mklink /J <link> <target>`。
    #[cfg(windows)]
    fn create_junction(link: &Path, target: &Path) {
        assert!(target.is_dir(), "junction 目标必须已存在");
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .expect("mklink /J 必须可用");
        assert!(
            output.status.success(),
            "mklink /J 失败: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    /// 一条观测行：名称、种类、链接标记、展示大小、占位标记。
    type Row = (String, EntryKind, bool, Option<u64>, bool);

    /// 枚举整目录并按名称排序，返回业务语义关心的观测值。
    fn observed(dir: &Path) -> Vec<Row> {
        let mut rows: Vec<Row> = std::fs::read_dir(dir)
            .expect("读取夹具目录")
            .map(|entry| {
                let entry = entry.expect("枚举条目");
                let attributes = entry_attributes(&entry).expect("条目必须可读属性");
                let display = attributes.display();
                (
                    entry.file_name().to_string_lossy().into_owned(),
                    attributes.kind(),
                    attributes.is_symlink(),
                    display.map(std::fs::Metadata::len),
                    display.is_some_and(is_placeholder_metadata),
                )
            })
            .collect();
        rows.sort_by(|left, right| left.0.cmp(&right.0));
        rows
    }

    fn find_row<'a>(rows: &'a [Row], name: &str) -> &'a Row {
        rows.iter()
            .find(|row| row.0 == name)
            .expect("条目必须在列表里")
    }

    #[test]
    fn entry_attributes_match_followed_metadata_for_plain_entries() {
        // 普通条目（绝大多数）必须与「跟随一次」得到的展示属性完全一致：
        // 合并探测不能改变大小 / 时间 / 种类 / 占位的取值（#192 的语义底线）。
        let dir = tempfile::tempdir().expect("临时目录");
        std::fs::create_dir(dir.path().join("子目录")).expect("子目录夹具");
        std::fs::write(dir.path().join("报告.txt"), b"0123456789").expect("文件夹具");

        let mut seen = 0;
        for entry in std::fs::read_dir(dir.path()).expect("读取夹具") {
            let entry = entry.expect("枚举条目");
            let attributes = entry_attributes(&entry).expect("条目必须可读属性");
            assert!(!attributes.is_symlink(), "普通条目不是链接");

            let followed = std::fs::metadata(entry.path()).expect("跟随目标属性");
            assert_eq!(attributes.kind(), kind_of(&followed));
            let display = attributes.display().expect("普通条目必须有展示属性");
            assert_eq!(display.len(), followed.len());
            assert_eq!(display.modified().ok(), followed.modified().ok());
            assert_eq!(
                is_placeholder_metadata(display),
                is_placeholder_metadata(&followed)
            );
            seen += 1;
        }
        assert_eq!(seen, 2);
    }

    #[cfg(windows)]
    #[test]
    fn entry_attributes_classify_a_junction_by_its_target() {
        // junction 的 lstat 不带目录语义（`is_dir()` 恒 false），但列表必须
        // 按目标归成目录，否则双击进不去（票 #132）。
        let dir = tempfile::tempdir().expect("临时目录");
        let target = dir.path().join("目标");
        std::fs::create_dir(&target).expect("链接目标");
        create_junction(&dir.path().join("链接"), &target);

        let rows = observed(dir.path());
        let link = find_row(&rows, "链接");
        assert_eq!(link.1, EntryKind::Directory, "junction 按目标归类为目录");
        assert!(link.2, "junction 必须带链接标记");
    }

    #[cfg(windows)]
    #[test]
    fn entry_attributes_classify_a_file_symlink_as_a_file() {
        let dir = tempfile::tempdir().expect("临时目录");
        std::fs::write(dir.path().join("real.txt"), b"abc").expect("目标文件");
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink"])
            .arg(dir.path().join("link.txt"))
            .arg(dir.path().join("real.txt"))
            .output()
            .expect("mklink 必须可用");
        assert!(
            output.status.success(),
            "文件符号链接创建失败: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let rows = observed(dir.path());
        let link = find_row(&rows, "link.txt");
        assert_eq!(link.1, EntryKind::File);
        assert!(link.2, "文件符号链接必须带链接标记");
        assert_eq!(link.3, Some(3), "展示大小跟随目标");
    }

    #[cfg(windows)]
    #[test]
    fn entry_attributes_keep_a_dangling_link_listed_with_link_attributes() {
        // 悬空链接读不到目标：仍要出现在列表里（可供删除），展示字段留空，
        // 扫描期的排序键退回链接自身属性（票 #132）。
        let dir = tempfile::tempdir().expect("临时目录");
        let target = dir.path().join("gone");
        std::fs::create_dir(&target).expect("链接目标");
        let link = dir.path().join("悬空");
        create_junction(&link, &target);
        std::fs::remove_dir(&target).expect("制造悬空链接");

        let rows = observed(dir.path());
        let row = find_row(&rows, "悬空");
        assert_eq!(row.1, EntryKind::Directory, "按链接自身目录属性归类");
        assert!(row.2, "悬空链接仍带链接标记");
        assert!(row.3.is_none(), "读不到目标就不给展示大小");

        let entry = std::fs::read_dir(dir.path())
            .expect("读取夹具")
            .map(|entry| entry.expect("枚举条目"))
            .find(|entry| entry.file_name() == "悬空")
            .expect("悬空链接必须被枚举到");
        let attributes = entry_attributes(&entry).expect("悬空链接自身属性必须可读");
        assert_eq!(attributes.display_or_own().len(), 0, "排序键退回链接自身");
    }

    #[cfg(windows)]
    #[test]
    fn entry_attributes_flag_a_cloud_placeholder_file() {
        // 占位文件（内容仍在云端）用 `attrib +O` 造：属性位由文件系统真实
        // 返回，不靠合成元数据。
        let dir = tempfile::tempdir().expect("临时目录");
        let placeholder = dir.path().join("占位.txt");
        std::fs::write(&placeholder, b"x").expect("占位文件夹具");
        std::fs::write(dir.path().join("本地.txt"), b"x").expect("本地文件夹具");
        let output = std::process::Command::new("attrib")
            .arg("+O")
            .arg(&placeholder)
            .output()
            .expect("attrib 必须可用");
        assert!(
            output.status.success(),
            "attrib +O 失败: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let rows = observed(dir.path());
        let placeholder_row = find_row(&rows, "占位.txt");
        assert!(placeholder_row.4, "OFFLINE 属性必须判为占位文件");
        assert!(!placeholder_row.2, "占位文件不是链接");

        let local_row = find_row(&rows, "本地.txt");
        assert!(!local_row.4, "本地文件不得被误判为占位");
    }
}
