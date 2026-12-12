//! 文件系统错误的统一分类与占用者指认。
//!
//! 复制/移动、删除、撤销三条路径都走这里，避免出现两套错误文案；
//! 返回值只含分类 + i18n key + 占用进程名，绝不含路径（coding-standards §3.3 / §6）。

use std::path::Path;

use crate::contract::FailureKind;

use super::paths::{LEGACY_MAX_PATH, path_units, verbose_path};

/// 单个条目的操作结果；携带分类与可选的占用进程名。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EntryFailure {
    pub kind: FailureKind,
    pub message_key: &'static str,
    pub holder: Option<String>,
}

impl EntryFailure {
    pub fn new(kind: FailureKind, message_key: &'static str) -> Self {
        Self {
            kind,
            message_key,
            holder: None,
        }
    }

    /// 构造「回收站里没有这个条目」的失败。
    pub fn not_in_trash() -> Self {
        Self::new(FailureKind::NotInTrash, "ipc.error.operation.notInTrash")
    }

    /// 构造「目录非空，不替你删用户数据」的失败。
    pub fn directory_not_empty() -> Self {
        Self::new(
            FailureKind::DirectoryNotEmpty,
            "ipc.error.operation.directoryNotEmpty",
        )
    }

    /// 构造「源条目已不存在」的失败。
    pub fn source_missing() -> Self {
        Self::new(FailureKind::IoError, "ipc.error.operation.sourceMissing")
    }

    /// 构造「暂存区里找不到被覆盖的旧文件」的失败（票 #12）。
    pub fn not_in_staging() -> Self {
        Self::new(
            FailureKind::NotInStaging,
            "ipc.error.operation.notInStaging",
        )
    }

    /// 构造「不可回收介质需要用户强确认」的失败（票 #12）。
    pub fn needs_permanent_confirmation() -> Self {
        Self::new(
            FailureKind::NeedsPermanentConfirmation,
            "ipc.error.operation.needsPermanentConfirmation",
        )
    }

    /// 构造「没有 Shell（explorer 不在），回收站删除无法提交」的失败（票 #160）。
    pub fn shell_unavailable() -> Self {
        Self::new(
            FailureKind::ShellUnavailable,
            "ipc.error.operation.shellUnavailable",
        )
    }

    /// 构造「删除引擎迟迟没有动静，已中止」的失败（票 #160）。
    pub fn engine_not_started() -> Self {
        Self::new(
            FailureKind::EngineNotStarted,
            "ipc.error.operation.engineNotStarted",
        )
    }
}

/// 把系统错误映射成分类 + i18n key，并尽力指认占用者。
///
/// 错误文本与绝对路径都不会进入返回值；路径只写到 stderr 供本地诊断。
pub fn classify(error: &std::io::Error, path: &Path) -> EntryFailure {
    use std::io::ErrorKind;

    // §3.3：后端内部保留路径 + 操作名 + 错误源供本地诊断；只写 stderr，
    // 不回传前端、不进遥测。返回给前端的仍然只有分类与 i18n key。
    buddyx_diag!(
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

/// 查询占用某路径的进程名（只给可执行文件名，不含路径）。
pub fn holder_of(path: &Path) -> Option<String> {
    locked_by(path)
}

/// Windows 错误码：ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION。
#[cfg(windows)]
pub fn is_locked(error: &std::io::Error) -> bool {
    matches!(error.raw_os_error(), Some(32) | Some(33))
}

#[cfg(not(windows))]
pub fn is_locked(_error: &std::io::Error) -> bool {
    false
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
