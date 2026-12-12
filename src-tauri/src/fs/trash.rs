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

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::contract::FailureKind;

#[cfg(not(windows))]
use super::failures::classify;
use super::failures::{EntryFailure, holder_of};
use super::paths::{
    is_symlink, is_symlink_metadata, same_path_ignoring_case, verbose_metadata, verbose_path,
};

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

/// 整批删除在 Shell 里「无动静」的最长等待：引擎迟迟不启动就放弃（票 #160）。
const START_LIMIT: Duration = Duration::from_secs(5);
/// 看门狗轮询「生命迹象」的间隔。
const POLL_INTERVAL: Duration = Duration::from_millis(200);

/// 把一批条目送进回收站；返回与输入等长的逐条结果。
///
/// 普通条目批量交给一次 Shell 操作（逐条 delete 每个条目要 ~200ms，100 条就是
/// 20s）。Shell 的失败汇总只给第一条原因，所以逐条以「原路径是否还在」判定
/// 成败——边界明确，且失败项能精确落到具体条目；被 Shell 报告的原因用于分类
/// （占用 / 无权限 / 其他），不把系统错误文本带出本模块。
///
/// **链接单独走 [`delete_link_to_trash`]**（票 #132）：`trash` crate 5.4.0 在
/// 提交 Shell 前会 `canonicalize_paths`，把 junction / 符号链接解析成目标真实
/// 路径——那会把整个目标目录送进回收站。链接必须按 Explorer 语义只删自身。
///
/// 整批走 Shell 前先做 **Shell 预检**（票 #160）：没有 explorer 的 Shell 窗口
/// 时，IFileOperation 会静默等一个永不出现的窗口，整条 IPC 连着前端一起挂死。
/// 预检通过后删除放进独立线程加**看门狗**，详见 [`delete_with_watchdog`]。
pub fn delete_to_trash(paths: &[PathBuf]) -> Vec<Result<(), EntryFailure>> {
    delete_to_trash_with(
        paths,
        shell_available,
        delete_batch,
        START_LIMIT,
        POLL_INTERVAL,
    )
}

/// Shell 预检：explorer.exe 的 Shell 桌面窗口是否存在。
///
/// 没有 Shell 时，IFileOperation 的删除提交后会静默等待 Shell 永不出现，整个
/// 进程跟着挂死（票 #160）。非 Windows 没有这套 Shell 语义，恒可用；缺 Shell
/// 的形态由测试经注入的探针模拟。
fn shell_available() -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::GetShellWindow;
        // SAFETY: 无参数、无副作用的只读窗口查询。
        unsafe { !GetShellWindow().is_null() }
    }
    #[cfg(not(windows))]
    {
        true
    }
}

/// 生产路径的整批删除：`trash::delete_all` 一次 Shell 操作删完整批。
fn delete_batch(batch: &[&Path]) -> Option<trash::Error> {
    trash::delete_all(batch).err()
}

/// [`delete_to_trash`] 的可注入实现：探针 / 整批删除 / 看门狗参数由调用方给，
/// 测试据此模拟「无 Shell / 引擎挂死 / 引擎正常但收尾慢」三种形态。
fn delete_to_trash_with<P, D>(
    paths: &[PathBuf],
    probe: P,
    delete_batch: D,
    start_limit: Duration,
    poll_interval: Duration,
) -> Vec<Result<(), EntryFailure>>
where
    P: Fn() -> bool,
    D: Fn(&[&Path]) -> Option<trash::Error> + Send + 'static,
{
    if paths.is_empty() {
        return Vec::new();
    }

    // 预检先于分类（票 #160）：没有 Shell 时链接的 SHFileOperationW 同样提交
    // 不出去，整批拒绝，不给任何一条「成功」的假象。
    if !probe() {
        return paths
            .iter()
            .map(|_| Err(EntryFailure::shell_unavailable()))
            .collect();
    }

    let mut outcomes: Vec<Option<Result<(), EntryFailure>>> = vec![None; paths.len()];
    let mut regular: Vec<(usize, &Path)> = Vec::new();
    for (index, path) in paths.iter().enumerate() {
        // lstat 而不是 exists()：悬空链接的目标已经不存在，但链接本身仍在盘上，
        // 此时也必须能删掉它而不是报「源文件不存在」。
        let Ok(metadata) = verbose_metadata(path) else {
            outcomes[index] = Some(Err(EntryFailure::source_missing()));
            continue;
        };
        if is_symlink_metadata(&metadata) {
            outcomes[index] = Some(delete_link_to_trash(path));
        } else {
            regular.push((index, path.as_path()));
        }
    }

    if !regular.is_empty() {
        let batch: Vec<PathBuf> = regular.iter().map(|(_, path)| path.to_path_buf()).collect();
        match delete_with_watchdog(&batch, delete_batch, start_limit, poll_interval) {
            BatchOutcome::EngineNotStarted => {
                buddyx_diag!(
                    "[buddyx][trash] engine never started within {start_limit:?}; abandoning {} paths",
                    regular.len()
                );
                for (index, _) in regular {
                    outcomes[index] = Some(Err(EntryFailure::engine_not_started()));
                }
            }
            BatchOutcome::Completed(error) => {
                if let Some(error) = &error {
                    // Shell 的 description 可能带绝对路径，只记本地诊断，不回传前端。
                    buddyx_diag!("[buddyx][trash] delete failed: {error:?}");
                }
                for (index, path) in regular {
                    outcomes[index] = Some(if verbose_metadata(path).is_ok() {
                        // 仍在原位：Shell 跳过了它（或整批都没执行成功）。
                        if error.is_none() {
                            buddyx_diag!(
                                "[buddyx][trash] shell reported success but the path is still present: {}",
                                path.to_string_lossy()
                            );
                        }
                        Err(classify_trash_error(error.as_ref(), path))
                    } else {
                        Ok(())
                    });
                }
            }
        }
    }

    outcomes
        .into_iter()
        .map(|outcome| outcome.unwrap_or_else(|| Err(EntryFailure::source_missing())))
        .collect()
}

/// 整批删除的结果：正常完成（含 Shell 报告的失败），或引擎根本没启动。
enum BatchOutcome {
    Completed(Option<trash::Error>),
    EngineNotStarted,
}

/// 带看门狗跑一次整批删除。
///
/// `trash::delete_all` 把批次提交给 Shell 后同步等 IFileOperation 收尾：引擎
/// 不启动（explorer 预检后退出了、Shell 卡死）就永不返回（票 #160）。删除
/// 放进独立线程，主线程轮询「生命迹象」——批内首路径消失说明 Shell 已开始
/// 消费批次。有迹象就不设总时长，一直等到收尾（十万级批次本来就是分钟级）；
/// 直到上限仍无迹象则放弃等待，整批报 [`FailureKind::EngineNotStarted`]。
/// 被放弃的线程无法终止，只能自生自灭：最坏情况是 Shell 最终完成后把文件
/// 真的删掉——数据本身无损，用户刷新后会看到真实状态。
fn delete_with_watchdog<D>(
    batch: &[PathBuf],
    delete_batch: D,
    start_limit: Duration,
    poll_interval: Duration,
) -> BatchOutcome
where
    D: Fn(&[&Path]) -> Option<trash::Error> + Send + 'static,
{
    let Some(first) = batch.first().cloned() else {
        // 空批没有可观察的首路径（调用方实际不会传），按完成处理。
        return BatchOutcome::Completed(None);
    };

    // 线程持有批次与删除函数；起不来（句柄耗尽等极端情况）按「没启动」处理——
    // 宁可报错让用户重试，也不能退回无看门狗的挂死路径。
    let owned: Vec<PathBuf> = batch.to_vec();
    let spawn = thread::Builder::new()
        .name("trash-delete".into())
        .spawn(move || {
            let refs: Vec<&Path> = owned.iter().map(|path| path.as_path()).collect();
            delete_batch(&refs)
        });
    let handle = match spawn {
        Ok(handle) => handle,
        Err(error) => {
            buddyx_diag!("[buddyx][trash] spawn delete thread failed: {error:?}");
            return BatchOutcome::EngineNotStarted;
        }
    };

    let deadline = Instant::now() + start_limit;
    let mut alive = false;
    while Instant::now() < deadline {
        if verbose_metadata(&first).is_err() {
            alive = true;
            break;
        }
        thread::sleep(poll_interval);
    }
    if !alive {
        return BatchOutcome::EngineNotStarted;
    }
    // 有生命迹象：不设总时长，等线程收尾。线程只可能因删除函数恐慌而返回
    // Err——按「完成但失败」走逐条在位判定，路径还在就归为通用 IO 错误。
    let error = handle.join().unwrap_or(None);
    BatchOutcome::Completed(error)
}

/// 只把链接自身送进回收站，绝不解析目标（票 #132）。
///
/// Win7+ 的 Shell 删除作用于 reparse point 本身：`RemoveDirectoryW` 移除 junction、
/// `DeleteFileW` 移除文件链接，目标目录内容都不受影响。`SHFileOperationW` 走同一
/// 套 Shell 删除路径并带 `FOF_ALLOWUNDO`，因此 `$I/$R` 记的是链接本身，现有
/// [`TrashIndex`] / 撤销链可以直接承接，不需要第二套索引。
#[cfg(windows)]
fn delete_link_to_trash(path: &Path) -> Result<(), EntryFailure> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::{
        FO_DELETE, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, SHFILEOPSTRUCTW,
        SHFileOperationW,
    };

    // Shell 的 pFrom 是「多字符串」：每条以 NUL 结尾，整表再以一个 NUL 结尾。
    // 这里只删一条，所以是两个连续的 NUL。Shell 不吃 `\\?\` 前缀，传原路径。
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    wide.push(0);
    let mut operation = SHFILEOPSTRUCTW {
        hwnd: std::ptr::null_mut(),
        wFunc: FO_DELETE,
        pFrom: wide.as_ptr(),
        pTo: std::ptr::null(),
        fFlags: (FOF_ALLOWUNDO | FOF_SILENT | FOF_NOCONFIRMATION | FOF_NOERRORUI) as u16,
        fAnyOperationsAborted: 0,
        hNameMappings: std::ptr::null_mut(),
        lpszProgressTitle: std::ptr::null(),
    };
    // SAFETY: pFrom 在本调用期间存活且以双 NUL 结尾，其余指针均为空；
    // SHFILEOPSTRUCTW 的布局来自 windows-sys，按 Win32 约定传给 Shell。
    let code = unsafe { SHFileOperationW(&mut operation) };
    if code == 0 && verbose_metadata(path).is_err() {
        Ok(())
    } else {
        buddyx_diag!(
            "[buddyx][trash] link delete failed: code={code} link={}",
            path.to_string_lossy()
        );
        Err(EntryFailure::new(
            FailureKind::IoError,
            "ipc.error.operation.ioError",
        ))
    }
}

#[cfg(not(windows))]
fn delete_link_to_trash(path: &Path) -> Result<(), EntryFailure> {
    super::paths::remove_entry(path).map_err(|error| classify(&error, path))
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
            buddyx_diag!(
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
/// 一次撤销要还原整批条目，逐个定位会对同一卷的回收站做 N 次全量 `read_dir`：
/// 10 万条的大选区撤销因此退化成 O(n²) 的 IO（票 #33）。索引按卷缓存一份
/// 快照，一次扫描服务整批；卷在首次查询时才读盘，没碰过回收站的操作零成本。
pub struct TrashIndex {
    volumes: HashMap<PathBuf, VolumeIndex>,
}

impl TrashIndex {
    /// 建一个空索引；卷在首次查询时扫描。
    pub fn new() -> Self {
        Self {
            volumes: HashMap::new(),
        }
    }

    /// 按原路径与删除时间找回条目，语义与原逐条定位完全一致。
    ///
    /// `deleted_at` 是发起删除前记录的时间；早于它（含容差）的条目视为
    /// 更早的同名删除，不参与匹配。同名多次删除时取最新的一条。
    pub fn find(&mut self, original: &Path, deleted_at: SystemTime) -> Option<TrashedLocation> {
        let bin_root = recycle_bin_root(original)?;
        let volume = match self.volumes.entry(bin_root.clone()) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => entry.insert(build_volume(&bin_root)),
        };
        volume.find(original, deleted_at)
    }
}

impl Default for TrashIndex {
    fn default() -> Self {
        Self::new()
    }
}

/// 一个卷的回收站快照：同一份条目按原路径与文件名各分一次桶。
struct VolumeIndex {
    /// 原路径（整串小写）→ 该路径的全部回收站记录。
    by_path: HashMap<String, Vec<IndexedLocation>>,
    /// 文件名（小写）→ 记录：字面路径不同但指向同一位置时（8.3 短名、verbatim
    /// 前缀）用它把候选集收窄到「名字相同」的少数几条，再交给 `same_location`
    /// 判定——`same_location` 本来就先比名字，按名字预筛不改变语义。
    by_name: HashMap<String, Vec<IndexedLocation>>,
}

struct IndexedLocation {
    /// `$I` 里记录的原路径；与 [`TrashedLocation`] 分开存，兜底匹配要用。
    original: PathBuf,
    location: TrashedLocation,
}

impl VolumeIndex {
    fn insert(&mut self, indexed: IndexedLocation) {
        self.by_path
            .entry(path_key(&indexed.original))
            .or_default()
            .push(IndexedLocation {
                original: indexed.original.clone(),
                location: indexed.location.clone(),
            });
        if let Some(name) = indexed.original.file_name() {
            self.by_name
                .entry(name.to_string_lossy().to_lowercase())
                .or_default()
                .push(indexed);
        }
    }

    fn find(&self, original: &Path, deleted_at: SystemTime) -> Option<TrashedLocation> {
        let cutoff = unix_seconds(deleted_at).saturating_sub(DELETE_TIME_TOLERANCE_SECONDS);

        // 快路：原路径逐字相同（大小写不敏感）。撤销 10 万条时它命中绝大多数，
        // 必须是 O(1)——否则同名文件一多就退化成 O(n²)。
        let exact = self
            .by_path
            .get(&path_key(original))
            .into_iter()
            .flatten()
            .map(|indexed| &indexed.location)
            .filter(|candidate| candidate.deleted_at_unix >= cutoff)
            // `max_by_key` 相等时取最后一个，与逐条定位的「同名多次删除取最新」一致。
            .max_by_key(|candidate| candidate.deleted_at_unix);
        if exact.is_some() {
            return exact.cloned();
        }

        // 兜底：字面形态不同但指向同一位置（8.3 短名、verbatim 前缀）。只在
        // 快路落空时进这条——名字先对上能收窄候选，语义仍由 `same_location` 判。
        let name = original.file_name()?;
        self.by_name
            .get(&name.to_string_lossy().to_lowercase())?
            .iter()
            .filter(|indexed| same_location(&indexed.original, original))
            .map(|indexed| &indexed.location)
            .filter(|candidate| candidate.deleted_at_unix >= cutoff)
            .max_by_key(|candidate| candidate.deleted_at_unix)
            .cloned()
    }
}

/// 扫描一个卷的回收站，把全部 `$I` 记录装进索引。
///
/// 读不到的子目录（别的用户的 SID）静默跳过，与逐条定位时的行为一致。
fn build_volume(bin_root: &Path) -> VolumeIndex {
    let mut volume = VolumeIndex {
        by_path: HashMap::new(),
        by_name: HashMap::new(),
    };

    let Ok(subdirs) = std::fs::read_dir(verbose_path(bin_root)) else {
        return volume;
    };
    for subdir in subdirs.flatten() {
        let dir = subdir.path();
        if !dir.is_dir() {
            continue;
        }
        // 每个 SID 子目录一份；读不到的（别的用户）直接跳过。
        let Ok(items) = std::fs::read_dir(verbose_path(&dir)) else {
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
            let Some((original, deleted)) = read_info(&info_path) else {
                continue;
            };
            volume.insert(IndexedLocation {
                location: TrashedLocation {
                    data_path: dir.join(format!("$R{rest}")),
                    info_path,
                    deleted_at_unix: deleted,
                },
                original,
            });
        }
    }
    volume
}

/// 路径键：整串小写。Windows 文件系统大小写不敏感，建桶与查询必须同构
/// （与 [`same_path_ignoring_case`] 的归一化方式一致）。
fn path_key(path: &Path) -> String {
    path.to_string_lossy().to_lowercase()
}

/// 把回收站条目还原到 `desired`（调用方保证该路径空闲）。
///
/// 数据文件与回收站同卷，`rename` 是原子移动；完成后删除 `$I` 元数据。
/// 元数据删除失败只留诊断——数据已经回去了，残留的 `$I` 只是让回收站多一条
/// 空壳记录，不应把已经成功的还原报成失败。
pub fn restore(location: &TrashedLocation, desired: &Path) -> std::io::Result<()> {
    std::fs::rename(verbose_path(&location.data_path), verbose_path(desired))?;
    // 回收站给 `$R` 附加的 HIDDEN|SYSTEM 属性要清掉，但对链接调用
    // SetFileAttributesW 可能落到目标上——链接还原后只保留属性，绝不碰目标（票 #132）。
    if !is_symlink(desired) {
        clear_recycle_bin_attributes(desired);
    }
    if let Err(error) = std::fs::remove_file(verbose_path(&location.info_path)) {
        buddyx_diag!("[buddyx][trash] remove metadata failed: {error:?}");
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
    use std::time::Duration;

    /// 造一个 `$I` 元数据文件：版本 2 + 原始大小 + FILETIME + UTF-16 原路径。
    fn write_info(path: &Path, original: &str, deleted_unix: i64) {
        /// 1601-01-01 到 1970-01-01 的 100ns 数。
        const EPOCH_DIFFERENCE: u64 = 116_444_736_000_000_000;
        let units: Vec<u16> = original.encode_utf16().chain(Some(0)).collect();
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&2u64.to_le_bytes());
        bytes.extend_from_slice(&1024u64.to_le_bytes());
        bytes.extend_from_slice(
            &(EPOCH_DIFFERENCE + u64::try_from(deleted_unix).unwrap() * 10_000_000).to_le_bytes(),
        );
        bytes.extend_from_slice(&(units.len() as u32).to_le_bytes());
        bytes.extend(units.iter().flat_map(|unit| unit.to_le_bytes()));
        std::fs::write(path, &bytes).expect("写入 $I");
    }

    fn at(unix_seconds: u64) -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(unix_seconds)
    }

    #[test]
    fn index_takes_the_newest_record_for_the_same_path() {
        let dir = tempfile::tempdir().expect("临时目录");
        let sid = dir.path().join("S-1-5-21-示例");
        std::fs::create_dir_all(&sid).expect("SID 子目录");
        let original = "C:\\Users\\示例\\报告.txt";
        // 同一路径删过两次：旧记录必须被删除时间容差排除，取新的一条。
        write_info(&sid.join("$IOLD"), original, 1_000);
        write_info(&sid.join("$INEW"), original, 2_000);
        write_info(&sid.join("$IOTHER"), "C:\\Users\\示例\\其他.txt", 2_000);

        let volume = build_volume(dir.path());

        let found = volume
            .find(Path::new(original), at(2_000))
            .expect("必须找回条目");
        assert_eq!(
            found.info_path.file_name().and_then(|name| name.to_str()),
            Some("$INEW"),
            "同名多次删除时取最新的一条"
        );
        assert_eq!(
            found.data_path.file_name().and_then(|name| name.to_str()),
            Some("$RNEW"),
            "$R 数据文件必须与 $I 同后缀"
        );
        assert_eq!(found.deleted_at_unix, 2_000);

        // 大小写不敏感：索引建桶与查询用同一套归一化。
        assert!(
            volume
                .find(Path::new("c:\\users\\示例\\报告.txt"), at(2_000))
                .is_some()
        );

        // 名字对不上就是另一条路径，兜底匹配不能把它算进来。
        assert!(
            volume
                .find(Path::new("C:\\Users\\示例\\缺失.txt"), at(2_000))
                .is_none()
        );

        // 删除时间远晚于全部记录：都早于容差窗口，视为已不在回收站。
        assert!(volume.find(Path::new(original), at(9_999)).is_none());
    }

    #[test]
    fn index_falls_back_to_same_location_when_the_literal_path_differs() {
        let dir = tempfile::tempdir().expect("临时目录");
        let sid = dir.path().join("S-1-5-21-示例");
        std::fs::create_dir_all(&sid).expect("SID 子目录");
        // 回收站里记的是 verbatim 形态，调用方持普通形态：字面比较必然落空，
        // 只能靠「文件名相同 + 父目录 canonicalize 后相同」的兜底命中。
        let canonical = dir.path().join("报告.txt");
        write_info(
            &sid.join("$IVERB"),
            &format!(r"\\?\{}", canonical.display()),
            2_000,
        );

        let volume = build_volume(dir.path());
        let found = volume
            .find(&canonical, at(2_000))
            .expect("字面形态不同也必须找回条目");
        assert_eq!(
            found.info_path.file_name().and_then(|name| name.to_str()),
            Some("$IVERB")
        );
    }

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

    // ---- 看门狗（票 #160）：经注入的探针 / 删除函数模拟三种形态 ----

    #[test]
    fn shell_missing_rejects_the_whole_batch_before_any_deletion() {
        let dir = tempfile::tempdir().expect("临时目录");
        let present = dir.path().join("在场的.txt");
        std::fs::write(&present, b"x").expect("写入夹具");
        let missing = dir.path().join("缺席的.txt");

        // 探针报告没有 Shell：预检在分类之前，整批（含「源不存在」的条目）都被
        // 拒，删除函数绝不能被触到。
        let outcomes = delete_to_trash_with(
            &[present.clone(), missing],
            || false,
            |_: &[&Path]| -> Option<trash::Error> {
                unreachable!("没有 Shell 时不得触到删除")
            },
            START_LIMIT,
            POLL_INTERVAL,
        );

        assert_eq!(outcomes.len(), 2);
        for outcome in &outcomes {
            assert_eq!(
                outcome.as_ref().unwrap_err().kind,
                FailureKind::ShellUnavailable
            );
        }
        assert!(present.exists(), "没删成：文件必须还在");
    }

    #[test]
    fn gives_up_when_the_engine_never_starts() {
        let dir = tempfile::tempdir().expect("临时目录");
        let a = dir.path().join("甲.txt");
        let b = dir.path().join("乙.txt");
        std::fs::write(&a, b"x").expect("写入夹具");
        std::fs::write(&b, b"y").expect("写入夹具");

        // 假删除永不碰文件：线程睡到进程退出为止，无人 join 它。
        let outcomes = delete_to_trash_with(
            &[a.clone(), b.clone()],
            || true,
            |_| {
                thread::sleep(Duration::from_secs(10));
                None
            },
            Duration::from_millis(200),
            Duration::from_millis(10),
        );

        for outcome in &outcomes {
            assert_eq!(
                outcome.as_ref().unwrap_err().kind,
                FailureKind::EngineNotStarted
            );
        }
        assert!(a.exists() && b.exists(), "放弃等待：文件必须原样保留");
    }

    #[test]
    fn waits_past_the_limit_once_the_engine_shows_signs_of_life() {
        let dir = tempfile::tempdir().expect("临时目录");
        let a = dir.path().join("甲.txt");
        let b = dir.path().join("乙.txt");
        std::fs::write(&a, b"x").expect("写入夹具");
        std::fs::write(&b, b"y").expect("写入夹具");

        // 假删除 50ms 内删掉首路径（生命迹象），随后拖 1.2s 才收尾——比看门狗
        // 上限长得多，用来证明「有迹象就不设总时长」而不是到点误杀。
        let outcomes = delete_to_trash_with(
            &[a.clone(), b.clone()],
            || true,
            |batch| {
                thread::sleep(Duration::from_millis(50));
                let _ = std::fs::remove_file(batch[0]);
                thread::sleep(Duration::from_millis(1_200));
                for path in batch {
                    let _ = std::fs::remove_file(path);
                }
                None
            },
            Duration::from_millis(300),
            Duration::from_millis(10),
        );

        for outcome in &outcomes {
            outcome
                .as_ref()
                .expect("有生命迹象就必须等到收尾，不能到点误杀");
        }
        assert!(!a.exists() && !b.exists());
    }
}
