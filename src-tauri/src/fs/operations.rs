//! 文件操作执行器：复制 / 移动的后台队列、进度、取消与错误矩阵第一批。
//!
//! 本模块是 GLOSSARY 里 `Operation → Transaction` 执行器的第一刀：前端提交一个
//! `FileOperationRequest`（一个 Operation 意图），后端为它启动一个 Transaction
//! 执行单元；条目级失败跳过并汇总，整体标记「部分完成」。撤销栈由后续票实现
//! （ADR-0003），这里只产出可回滚所需的状态。
//!
//! 执行逻辑刻意不依赖 Tauri：进度通过回调闭包上报，取消通过 `AtomicBool`
//! 传入。这样 cargo 集成测试能用真实临时目录覆盖重试、锁、权限与部分失败。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

use crate::contract::{
    EntryKind, FailureKind, FileOperationRequest, IpcError, OperationFailure, OperationKind,
    OperationProgress, TransactionState,
};
use crate::fs::{handles, roots};

/// 文件被锁时的重试次数（不含首次尝试）。
const LOCK_RETRY_ATTEMPTS: u32 = 3;
/// 每次重试前的退避时长；指数增长，避免和占用者抢锁。
const LOCK_RETRY_BACKOFF_MS: u64 = 40;
/// Windows 传统 MAX_PATH；超过它就尝试 `\\?\` 前缀。
const LEGACY_MAX_PATH: usize = 260;

/// Windows 路径长度以 UTF-16 code unit 计（emoji 占 2 个单元），
/// 不能用 `chars().count()`——那会把超长路径误判为未超限。
#[cfg(windows)]
fn path_units(path: &Path) -> usize {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().count()
}

#[cfg(not(windows))]
fn path_units(path: &Path) -> usize {
    path.to_string_lossy().chars().count()
}

/// 已解析的单个条目：源与目标都是后端拼好的真实路径，前端从未见过。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedEntry {
    /// 前端回传的条目 id，用于失败汇总时前端定位展示行。
    pub id: String,
    /// 展示名片段（不含路径）。
    pub name: String,
    pub kind: EntryKind,
    pub source: PathBuf,
    pub destination: PathBuf,
}

/// 对一组已解析条目执行复制或移动。
///
/// # 参数
/// `cancel` 由调用方持有，置为 `true` 后执行器在下一个条目边界停止；已完成的
/// 条目不会回滚（回滚是撤销栈的职责）。`on_progress` 在每个条目边界收到快照，
/// 命令层据此向前端 emit Tauri 事件。
///
/// # 返回
/// 最终进度快照。任何条目失败都会记录到 `failures` 并继续处理后续条目，
/// 因此一个 Transaction 可能以 `PartiallyCompleted` 结束。
pub fn execute<F>(
    operation_id: &str,
    kind: OperationKind,
    entries: &[ResolvedEntry],
    cancel: &AtomicBool,
    mut on_progress: F,
) -> OperationProgress
where
    F: FnMut(&OperationProgress),
{
    let total = u32::try_from(entries.len()).unwrap_or(u32::MAX);
    let mut progress = OperationProgress {
        operation_id: operation_id.to_owned(),
        kind,
        state: TransactionState::Running,
        completed: 0,
        failed: 0,
        total,
        current_name: String::new(),
        failures: Vec::new(),
    };
    on_progress(&progress);

    for entry in entries {
        if cancel.load(Ordering::Relaxed) {
            progress.state = TransactionState::Cancelled;
            progress.current_name.clear();
            on_progress(&progress);
            return progress;
        }

        progress.current_name = entry.name.clone();
        on_progress(&progress);

        let attempted = match kind {
            OperationKind::Copy => {
                copy_entry(&entry.source, &entry.destination, cancel, &mut |child| {
                    progress.current_name = child.to_owned();
                    on_progress(&progress);
                })
            }
            OperationKind::Move => move_entry(&entry.source, &entry.destination, cancel),
        };

        // 取消导致的中断不计为失败：Transaction 状态已是 Cancelled。
        if cancel.load(Ordering::Relaxed) {
            progress.state = TransactionState::Cancelled;
            progress.current_name.clear();
            on_progress(&progress);
            return progress;
        }

        match attempted {
            Ok(()) => progress.completed += 1,
            Err(failure) => {
                let failure = OperationFailure {
                    entry_id: entry.id.clone(),
                    name: entry.name.clone(),
                    kind: failure.kind,
                    message_key: failure.message_key.to_owned(),
                    holder: failure.holder,
                };
                progress.failed += 1;
                progress.failures.push(failure);
            }
        }
        // 条目一结束就上报：取消信号必须在下一个条目边界前被看到。
        on_progress(&progress);
    }

    progress.current_name.clear();
    progress.state = if cancel.load(Ordering::Relaxed) {
        TransactionState::Cancelled
    } else if progress.failed == 0 {
        TransactionState::Completed
    } else if progress.completed > 0 {
        TransactionState::PartiallyCompleted
    } else {
        TransactionState::Failed
    };
    on_progress(&progress);
    progress
}

/// 校验请求并把 id 解析成真实路径对。
///
/// 关键点：句柄的父目录必须与请求 source 一致，防止前端把一个目录的 id
/// 挂到另一个目录的 source 上做越界操作。目标同名冲突在这里判为跳过项。
pub fn resolve_entries(
    request: &FileOperationRequest,
    registry: &handles::HandleRegistry,
) -> Result<Vec<ResolvedEntry>, IpcError> {
    request.validate()?;
    let source_root = roots::resolve_target(&request.source)?;
    let destination_root = roots::resolve_target(&request.destination)?;

    let mut resolved = Vec::with_capacity(request.entries.len());
    for entry in &request.entries {
        let handle = registry
            .resolve(&entry.id)
            .ok_or_else(|| IpcError::not_found("ipc.error.entryHandleExpired"))?;
        if handle.parent != request.source || handle.name != entry.name {
            return Err(IpcError::contract_violation("ipc.error.entryMismatch")
                .with_param("index", resolved.len().to_string()));
        }

        let source = source_root.join(&entry.name);
        let destination = destination_root.join(&entry.name);
        resolved.push(ResolvedEntry {
            id: entry.id.clone(),
            name: entry.name.clone(),
            kind: handle.kind,
            source,
            destination,
        });
    }

    Ok(resolved)
}

/// 请求是否指向自己复制/移动到自己——这类操作没有意义，命令层提前拒绝。
pub fn is_same_location(request: &FileOperationRequest) -> bool {
    request.source == request.destination
}

/// 返回本次 Transaction 的条目总数，用于提交回执与进度分母。
pub fn total_of(request: &FileOperationRequest) -> u32 {
    u32::try_from(request.entries.len()).unwrap_or(u32::MAX)
}

/// 单个条目的操作结果；携带分类与可选的占用进程名。
#[derive(Debug, Clone, PartialEq, Eq)]
struct EntryFailure {
    kind: FailureKind,
    message_key: &'static str,
    holder: Option<String>,
}

impl EntryFailure {
    fn new(kind: FailureKind, message_key: &'static str) -> Self {
        Self {
            kind,
            message_key,
            holder: None,
        }
    }
}

/// 复制一个条目；目录递归复制。`on_child` 在每个子条目边界上报活动名，
/// 让单个巨大目录复制时 UI 仍能显示进展（分母仍是顶层条目数）。
fn copy_entry(
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
    on_child: &mut dyn FnMut(&str),
) -> Result<(), EntryFailure> {
    if cancel.load(Ordering::Relaxed) {
        return cancelled();
    }
    if verbose_path(destination).exists() {
        return Err(EntryFailure::new(
            FailureKind::NameConflict,
            "ipc.error.operation.nameConflict",
        ));
    }

    let meta = std::fs::symlink_metadata(verbose_path(source))
        .map_err(|error| classify(&error, source))?;
    if meta.is_dir() {
        copy_directory(source, destination, cancel, on_child)
    } else {
        copy_file(source, destination, cancel)
    }
}

fn copy_directory(
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
    on_child: &mut dyn FnMut(&str),
) -> Result<(), EntryFailure> {
    verbose_create_dir(destination).map_err(|error| classify(&error, destination))?;

    let reader =
        std::fs::read_dir(verbose_path(source)).map_err(|error| classify(&error, source))?;
    for item in reader {
        // 目录枚举与属性读取之间条目可能被外部改删：跳过这一项而不是让整批失败。
        let Ok(item) = item else {
            continue;
        };
        if cancel.load(Ordering::Relaxed) {
            return cancelled();
        }
        let name = item.file_name();
        let child_source = item.path();
        let child_destination = destination.join(&name);
        let meta = match std::fs::symlink_metadata(verbose_path(&child_source)) {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        on_child(&name.to_string_lossy());
        let result = if meta.is_dir() {
            copy_directory(&child_source, &child_destination, cancel, on_child)
        } else {
            copy_file(&child_source, &child_destination, cancel)
        };
        // 目录内部失败也按条目级跳过处理：汇总一条即可，不中断整批。
        result?;
    }
    Ok(())
}

fn copy_file(source: &Path, destination: &Path, cancel: &AtomicBool) -> Result<(), EntryFailure> {
    with_lock_retries(cancel, || {
        std::fs::copy(verbose_path(source), verbose_path(destination)).map(|_| ())
    })
    .map_err(|error| classify(&error, source))
}

/// 取消在递归内部的表现：记一条失败并让外层循环停下。
fn cancelled() -> Result<(), EntryFailure> {
    Err(EntryFailure::new(
        FailureKind::IoError,
        "ipc.error.operation.ioError",
    ))
}

/// 移动条目：同盘用 `rename`（原子），跨盘回退为复制 + 删除。
fn move_entry(source: &Path, destination: &Path, cancel: &AtomicBool) -> Result<(), EntryFailure> {
    if cancel.load(Ordering::Relaxed) {
        return cancelled();
    }
    if verbose_path(destination).exists() {
        return Err(EntryFailure::new(
            FailureKind::NameConflict,
            "ipc.error.operation.nameConflict",
        ));
    }

    let result = with_lock_retries(cancel, || {
        std::fs::rename(verbose_path(source), verbose_path(destination))
    });
    match result {
        Ok(()) => Ok(()),
        Err(error) if is_cross_device(&error) => {
            copy_entry(source, destination, cancel, &mut |_| {})?;
            remove_entry(source)
        }
        Err(error) => Err(classify(&error, source)),
    }
}

fn remove_entry(path: &Path) -> Result<(), EntryFailure> {
    let meta =
        std::fs::symlink_metadata(verbose_path(path)).map_err(|error| classify(&error, path))?;
    let result = if meta.is_dir() {
        std::fs::remove_dir_all(verbose_path(path))
    } else {
        std::fs::remove_file(verbose_path(path))
    };
    result.map_err(|error| classify(&error, path))
}

/// 对可重试的「文件被锁」错误做指数退避；其他错误立即返回。
fn with_lock_retries<T>(
    cancel: &AtomicBool,
    mut operation: impl FnMut() -> std::io::Result<T>,
) -> std::io::Result<T> {
    let mut attempt = 0;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "operation cancelled",
            ));
        }
        match operation() {
            Ok(value) => return Ok(value),
            Err(error) if is_locked(&error) && attempt < LOCK_RETRY_ATTEMPTS => {
                attempt += 1;
                // 退避期间也轮询取消标志：用户取消不该等满 40/80/160ms。
                let delay = Duration::from_millis(LOCK_RETRY_BACKOFF_MS << attempt);
                let deadline = std::time::Instant::now() + delay;
                while !cancel.load(Ordering::Relaxed) && std::time::Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(5));
                }
            }
            Err(error) => return Err(error),
        }
    }
}

/// 把 `\\?\` 前缀路径用于长路径。Windows 传统 API 的 MAX_PATH 是 260，
/// 超过后普通路径会被拒绝；`\\?\` 让路径最多可到 32767 字符。
///
/// 只在路径确实超限时才加前缀：短路径保持原样，避免改变 `..` 的语义
/// （verbatim 路径不做点段规范化）。
#[cfg(windows)]
fn verbose_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if path_units(path) <= LEGACY_MAX_PATH || text.starts_with(r"\\?\") {
        return path.to_path_buf();
    }
    PathBuf::from(format!(r"\\?\{text}"))
}

#[cfg(not(windows))]
fn verbose_path(path: &Path) -> PathBuf {
    path.to_path_buf()
}

fn verbose_create_dir(path: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(verbose_path(path))
}

/// Windows 错误码：ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION。
#[cfg(windows)]
fn is_locked(error: &std::io::Error) -> bool {
    matches!(error.raw_os_error(), Some(32) | Some(33))
}

#[cfg(not(windows))]
fn is_locked(_error: &std::io::Error) -> bool {
    false
}

#[cfg(windows)]
fn is_cross_device(error: &std::io::Error) -> bool {
    // ERROR_NOT_SAME_DEVICE：rename 跨盘失败，需回退到复制 + 删除。
    error.raw_os_error() == Some(17)
}

#[cfg(not(windows))]
fn is_cross_device(_error: &std::io::Error) -> bool {
    false
}

/// 把系统错误映射成分类 + i18n key，并尽力指认占用者。
/// 错误文本与绝对路径都不会进入返回值（coding-standards §3.3 / §6）。
fn classify(error: &std::io::Error, path: &Path) -> EntryFailure {
    use std::io::ErrorKind;

    // §3.3：后端内部保留路径 + 操作名 + 错误源供本地诊断；只写 stderr，
    // 不回传前端、不进遥测。返回给前端的仍然只有分类与 i18n key。
    eprintln!(
        "[buddyx][file-operation] path={} error={error:?}",
        path.to_string_lossy()
    );

    if is_locked(error) {
        return EntryFailure {
            kind: FailureKind::FileLocked,
            message_key: "ipc.error.operation.fileLocked",
            holder: locked_by(path),
        };
    }

    // 长路径优先于 NotFound：Windows 上超限路径常返回 InvalidFilename/NotFound，
    // 先判长度才能给出「路径过长」而不是误导性的「源文件不存在」。
    let (kind, message_key) = if path_units(path) > LEGACY_MAX_PATH {
        (FailureKind::PathTooLong, "ipc.error.operation.pathTooLong")
    } else {
        match error.kind() {
            ErrorKind::PermissionDenied => (
                FailureKind::AccessDenied,
                "ipc.error.operation.accessDenied",
            ),
            ErrorKind::NotFound => (FailureKind::IoError, "ipc.error.operation.sourceMissing"),
            _ => (FailureKind::IoError, "ipc.error.operation.ioError"),
        }
    };
    EntryFailure::new(kind, message_key)
}

/// 用 Windows Restart Manager 查询占用进程的**可执行文件名**（不含路径）。
/// 查不到时返回 `None`：指认占用者是增益信息，不该让操作本身失败。
#[cfg(windows)]
fn locked_by(path: &Path) -> Option<String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::MAX_PATH;
    use windows_sys::Win32::System::RestartManager::{
        RM_PROCESS_INFO, RmEndSession, RmGetList, RmRegisterResources, RmStartSession,
    };

    // SAFETY: Restart Manager 全部调用都传合法长度的缓冲区与已注册会话；
    // 任何一步失败都提前返回，不会使用未初始化的输出参数。
    unsafe {
        let mut key = [0u16; 33];
        let mut session: u32 = 0;
        if RmStartSession(&mut session, 0, key.as_mut_ptr()) != 0 {
            return None;
        }

        // Restart Manager 同样受 MAX_PATH 限制，长路径要用 verbatim 形式注册。
        let wide: Vec<u16> = verbose_path(path)
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        let files = [wide.as_ptr()];
        let registered = RmRegisterResources(
            session,
            files.len() as u32,
            files.as_ptr(),
            0,
            std::ptr::null(),
            0,
            std::ptr::null(),
        );
        if registered != 0 {
            RmEndSession(session);
            return None;
        }

        let mut needed: u32 = 0;
        let mut count: u32 = 0;
        // 先探测需要的进程数组长度（ERROR_MORE_DATA=234 是预期结果）。
        RmGetList(
            session,
            &mut needed,
            &mut count,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        );
        if needed == 0 {
            RmEndSession(session);
            return None;
        }

        let mut processes: Vec<RM_PROCESS_INFO> = vec![std::mem::zeroed(); needed as usize];
        let mut reasons: u32 = 0;
        let fetched = RmGetList(
            session,
            &mut needed,
            &mut count,
            processes.as_mut_ptr(),
            &mut reasons,
        );
        RmEndSession(session);
        if fetched != 0 || count == 0 {
            return None;
        }

        // 只取第一个占用者：文案是「被 X 占用」，列全量会把提示撑爆。
        let pid = processes[0].Process.dwProcessId;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
        };
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut buffer = [0u16; MAX_PATH as usize];
        let mut size = buffer.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut size);
        CloseHandle(handle);
        if ok == 0 || size == 0 {
            return None;
        }
        let full = String::from_utf16_lossy(&buffer[..size as usize]);
        // 只留文件名：进程路径属于不该回传前端的信息。
        Path::new(&full)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
    }
}

#[cfg(not(windows))]
fn locked_by(_path: &Path) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, source: &Path, destination: &Path) -> ResolvedEntry {
        ResolvedEntry {
            id: format!("id-{name}"),
            name: name.to_owned(),
            kind: EntryKind::File,
            source: source.join(name),
            destination: destination.join(name),
        }
    }

    #[test]
    fn copies_all_entries_and_reports_completed() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        std::fs::write(source.join("a.txt"), b"hello").expect("文件 a");
        std::fs::write(source.join("b.txt"), b"world").expect("文件 b");

        let entries = vec![
            entry("a.txt", &source, &destination),
            entry("b.txt", &source, &destination),
        ];
        let snapshots: std::cell::RefCell<Vec<OperationProgress>> =
            std::cell::RefCell::new(Vec::new());
        let progress = execute(
            "op-1",
            OperationKind::Copy,
            &entries,
            &AtomicBool::new(false),
            |snapshot| snapshots.borrow_mut().push(snapshot.clone()),
        );

        assert_eq!(progress.state, TransactionState::Completed);
        assert_eq!(progress.completed, 2);
        assert_eq!(progress.failed, 0);
        assert_eq!(std::fs::read(destination.join("a.txt")).unwrap(), b"hello");
        assert_eq!(std::fs::read(destination.join("b.txt")).unwrap(), b"world");
        assert!(snapshots.borrow().len() >= 4, "每个条目边界都要上报进度");
    }

    #[test]
    fn skips_conflicts_and_marks_partially_completed() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        std::fs::write(source.join("a.txt"), b"new").expect("文件 a");
        std::fs::write(source.join("b.txt"), b"other").expect("文件 b");
        std::fs::write(destination.join("a.txt"), b"existing").expect("同名目标");

        let entries = vec![
            entry("a.txt", &source, &destination),
            entry("b.txt", &source, &destination),
        ];
        let progress = execute(
            "op-2",
            OperationKind::Copy,
            &entries,
            &AtomicBool::new(false),
            |_| {},
        );

        assert_eq!(progress.state, TransactionState::PartiallyCompleted);
        assert_eq!(progress.completed, 1);
        assert_eq!(progress.failed, 1);
        assert_eq!(progress.failures[0].kind, FailureKind::NameConflict);
        assert_eq!(progress.failures[0].name, "a.txt");
        assert_eq!(
            std::fs::read(destination.join("a.txt")).unwrap(),
            b"existing"
        );
    }

    #[test]
    fn moves_entries_by_rename() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        std::fs::write(source.join("日历.md"), b"note").expect("测试文件");

        let entries = vec![entry("日历.md", &source, &destination)];
        let progress = execute(
            "op-3",
            OperationKind::Move,
            &entries,
            &AtomicBool::new(false),
            |_| {},
        );

        assert_eq!(progress.state, TransactionState::Completed);
        assert!(!source.join("日历.md").exists());
        assert_eq!(std::fs::read(destination.join("日历.md")).unwrap(), b"note");
    }

    #[test]
    fn cancel_stops_before_the_next_entry() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        std::fs::write(source.join("a.txt"), b"a").expect("文件 a");
        std::fs::write(source.join("b.txt"), b"b").expect("文件 b");

        let cancel = AtomicBool::new(false);
        let entries = vec![
            entry("a.txt", &source, &destination),
            entry("b.txt", &source, &destination),
        ];
        let progress = execute("op-4", OperationKind::Copy, &entries, &cancel, |snapshot| {
            if snapshot.completed == 1 {
                cancel.store(true, Ordering::Relaxed);
            }
        });

        assert_eq!(progress.state, TransactionState::Cancelled);
        assert_eq!(progress.completed, 1);
        assert!(!destination.join("b.txt").exists(), "取消后不该处理下一项");
    }

    #[test]
    fn copies_nested_directories_recursively() {
        let dir = tempfile::tempdir().expect("临时目录");
        let source = dir.path().join("from");
        let destination = dir.path().join("to");
        std::fs::create_dir_all(&source).expect("源目录");
        std::fs::create_dir_all(&destination).expect("目标目录");
        let nested = source.join("项目 😀 资料");
        std::fs::create_dir_all(&nested).expect("中文目录");
        std::fs::write(nested.join("报告.txt"), b"docx").expect("深层文件");

        let mut item = entry("项目 😀 资料", &source, &destination);
        item.kind = EntryKind::Directory;
        let progress = execute(
            "op-5",
            OperationKind::Copy,
            &[item],
            &AtomicBool::new(false),
            |_| {},
        );

        assert_eq!(progress.state, TransactionState::Completed);
        assert_eq!(
            std::fs::read(destination.join("项目 😀 资料").join("报告.txt")).unwrap(),
            b"docx"
        );
    }
}
