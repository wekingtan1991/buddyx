//! 对外拖出与 OS 剪贴板的 Win32 承载（票 #205）。
//!
//! `CF_HDROP` 的 `DROPFILES` 块只有一份编码（`encode_dropfiles`），对外拖出
//! （OLE `IDataObject` + `IDropSource` + `DoDragDrop`）与 OS 剪贴板复制
//! （`Ctrl+C` 写剪贴板，键盘等价入口）共用；真实路径由命令层从逻辑目标解析，
//! 只在 Rust 出现一次（coding-standards §7）。
//!
//! `DoDragDrop` 会阻塞到松手 / ESC 为止，必须跑在独立 STA 线程上，UI 线程
//! 只负责立即回执；效果恒声明 `DROPEFFECT_COPY`（票 #207 拍板：拖出永不
//! MOVE，外部应用执行移动会绕开本应用撤销栈）。

use std::path::PathBuf;

use crate::contract::{DragEffect, IpcError};
use crate::fs::paths;

/// `DROPFILES` 结构体的大小（对齐后 20 字节）；`pFiles` 指向它之后的缓冲。
const DROPFILES_HEADER_SIZE: usize = 20;

/// 打开剪贴板的重试次数（含首次，票 #336 顺带项）。
const OPEN_CLIPBOARD_ATTEMPTS: u32 = 3;
/// 每次重试前的退避时长：剪贴板占用通常是毫秒级的瞬态，短退避足够。
const OPEN_CLIPBOARD_BACKOFF_MS: u64 = 10;

/// OS 剪贴板里的文件载荷（票 #336）。
///
/// `paths` 是 `CF_HDROP` 解析出的真实路径，只在 Rust 层流转（§7）；
/// `preferred_effect` 是 Explorer 同款的 `Preferred DropEffect` 位图，
/// 没有声明时为 `None`（按复制处理，`fs::clipboard::resolve_effect` 归一）。
#[cfg(windows)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardFilePayload {
    pub paths: Vec<PathBuf>,
    pub preferred_effect: Option<u32>,
}

/// 把路径清单编码成 `CF_HDROP` 载荷：`DROPFILES` 头 + 双 NUL 结尾的宽字符列表。
///
/// 路径按 `paths::verbose_path` 的口径编码——短路径保持原样，超过传统
/// MAX_PATH 的自动加 `\\?\` 前缀（UNC 变 `\\?\UNC\`），Explorer / 微信等
/// 落点都能按原名落盘（票 #205 AC：长路径 ≥260）。
///
/// 双 NUL 结尾是 `CF_HDROP` 的硬约定：列表里每条路径以单个 NUL 结束，
/// 整个列表再以一个额外 NUL 收尾。
pub fn encode_dropfiles(paths: &[PathBuf]) -> Result<Vec<u8>, IpcError> {
    if paths.is_empty() {
        return Err(IpcError::contract_violation("ipc.error.operationEmpty"));
    }

    let mut units: Vec<u16> = Vec::new();
    for path in paths {
        let verbose = paths::verbose_path(path);
        units.extend(wide_units(verbose.as_os_str()));
        units.push(0);
    }
    // 整个列表的收尾 NUL。
    units.push(0);

    let mut bytes = Vec::with_capacity(DROPFILES_HEADER_SIZE + units.len() * 2);
    bytes.extend_from_slice(&(DROPFILES_HEADER_SIZE as u32).to_ne_bytes()); // pFiles
    bytes.extend_from_slice(&0i32.to_ne_bytes()); // pt.x：落点由接收方决定
    bytes.extend_from_slice(&0i32.to_ne_bytes()); // pt.y
    bytes.extend_from_slice(&0u32.to_ne_bytes()); // fNC：非客户区标记，恒 0
    bytes.extend_from_slice(&1u32.to_ne_bytes()); // fWide：宽字符路径
    for unit in units {
        bytes.extend_from_slice(&unit.to_ne_bytes());
    }
    Ok(bytes)
}

#[cfg(windows)]
fn wide_units(text: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    text.encode_wide().collect()
}

#[cfg(not(windows))]
fn wide_units(text: &std::ffi::OsStr) -> Vec<u16> {
    text.to_string_lossy().encode_utf16().collect()
}

/// 启动一次对外拖出：起独立 STA 线程跑 `DoDragDrop`，立即返回。
///
/// `DoDragDrop` 的 ESC 取消 / 鼠标键释放由 `IDropSource` 回调处理；拖出
/// 不产生本应用的任何 Operation，也不进撤销栈（票 #205 AC7）。失败只留
/// 本地诊断——用户侧表现为「没拖出来」，重试即可。
#[cfg(windows)]
pub fn launch_external_drag(paths: Vec<PathBuf>) -> Result<(), IpcError> {
    use windows::Win32::System::Com::{
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize,
    };

    std::thread::Builder::new()
        .name("buddyx-ole-drag".to_owned())
        .spawn(move || {
            // SAFETY: CoInitializeEx / CoUninitialize 是线程级 OLE 初始化；
            // 初始化失败只降级为「本次拖出未启动」，不影响进程其余部分。
            let initialized =
                unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
            if initialized.is_err() {
                buddyx_diag!(
                    "[buddyx][drag] OLE 初始化失败（HRESULT 0x{:08x}），对外拖出未启动",
                    initialized.0 as u32
                );
                return;
            }
            // SAFETY: run_drag_loop 只触碰本线程刚构造的 COM 对象与内存。
            unsafe {
                run_drag_loop(&paths);
            }
            // S_OK（0）才需要配对的 CoUninitialize；S_FALSE 表示线程上已有套件。
            if initialized.0 == 0 {
                unsafe { CoUninitialize() };
            }
        })
        .map(|_handle| ())
        .map_err(|error| {
            buddyx_diag!("[buddyx][drag] 拖出线程启动失败：{error}");
            IpcError::io_error("ipc.error.dragStartFailed")
        })
}

#[cfg(windows)]
unsafe fn run_drag_loop(paths: &[PathBuf]) {
    use std::ptr::null_mut;

    use windows::Win32::System::Com::{DVASPECT_CONTENT, FORMATETC, IDataObject, TYMED_HGLOBAL};
    use windows::Win32::System::Ole::{
        CF_HDROP, DROPEFFECT, DROPEFFECT_COPY, DoDragDrop, IDropSource,
    };

    let Ok(payload) = encode_dropfiles(paths) else {
        buddyx_diag!("[buddyx][drag] 拖出载荷编码失败，对外拖出未启动");
        return;
    };
    let format = FORMATETC {
        cfFormat: CF_HDROP.0,
        ptd: null_mut(),
        dwAspect: DVASPECT_CONTENT.0,
        lindex: -1,
        tymed: TYMED_HGLOBAL.0 as u32,
    };
    let data_object: IDataObject = native::FileDataObject { format, payload }.into();
    let drop_source: IDropSource = native::FileDropSource.into();
    let mut effect = DROPEFFECT(0);
    // 只声明 COPY：Explorer 按 Shift 强制移动时落点要么仍复制、要么拒绝，
    // 本应用文件绝不会被外部应用搬走（票 #205 AC6）。
    // SAFETY: DoDragDrop 只在本线程刚构造的 COM 对象上运作；DRAGDROP_S_DROP /
    // DRAGDROP_S_CANCEL 是成功码，Err 只代表真实的拖拽异常。
    let result = unsafe { DoDragDrop(&data_object, &drop_source, DROPEFFECT_COPY, &mut effect) };
    if result.is_err() {
        buddyx_diag!(
            "[buddyx][drag] 对外拖出异常结束（HRESULT 0x{:08x}）",
            result.0 as u32
        );
    }
}

/// 打开剪贴板的短退避重试（票 #336 顺带项）。
///
/// 剪贴板是全系统单例：别的进程正在读写（Explorer 刷新、剪贴板历史）时
/// `OpenClipboard` 瞬态失败。单次失败即报错会把瞬态占用变成「复制失败」，
/// 这里按短退避重试少量次数后再报可见错误。`error_key` 由调用方按用途给
/// （写路径 `clipboardCopyFailed`、读路径 `clipboardReadFailed`）。
///
/// 返回 `Ok(())` 时调用方必须配对 `CloseClipboard`（无论后续成败）。
#[cfg(windows)]
fn open_clipboard_retrying(error_key: &'static str) -> Result<(), IpcError> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::DataExchange::OpenClipboard;

    for attempt in 0..OPEN_CLIPBOARD_ATTEMPTS {
        // SAFETY: OpenClipboard 只碰全系统剪贴板；失败退避后重试，成功路径
        // 由调用方配对 CloseClipboard。
        if unsafe { OpenClipboard(Some(HWND::default())) }.is_ok() {
            return Ok(());
        }
        if attempt + 1 < OPEN_CLIPBOARD_ATTEMPTS {
            std::thread::sleep(std::time::Duration::from_millis(OPEN_CLIPBOARD_BACKOFF_MS));
        }
    }
    buddyx_diag!(
        "[buddyx][clipboard] 打开剪贴板连续失败 {OPEN_CLIPBOARD_ATTEMPTS} 次（可能是其他进程占用）"
    );
    Err(IpcError::io_error(error_key))
}

/// 把路径清单写进 OS 剪贴板（`CF_HDROP` + 复制声明）——`Ctrl+C` 的键盘
/// 等价拖出入口。
///
/// 与 Explorer 同口径：复制进应用内剪贴板的同时写 OS 剪贴板，无鼠标用户
/// `Ctrl+C` 后可在任意落点 `Ctrl+V`（票 #205 AC8），效果声明随载荷一起写
/// （`COPY|LINK`，票 #336）。剪贴板接管 HGLOBAL 所有权，写入失败时立即
/// 释放，绝不悬挂。
#[cfg(windows)]
pub fn copy_paths_to_clipboard(paths: &[PathBuf]) -> Result<(), IpcError> {
    write_file_payload_to_clipboard(paths, DragEffect::Copy, "ipc.error.clipboardCopyFailed")
}

/// 把路径清单与 `Preferred DropEffect` 效果声明一起写进 OS 剪贴板（票 #336）。
///
/// `Ctrl+C` 写复制声明（Explorer 口径 `COPY|LINK`）、`Ctrl+X` 写剪切声明
/// （`MOVE`），接收方据此决定复制还是剪切，与 Explorer 双向互通。两个格式
/// 在同一次打开里写完（先 `CF_HDROP` 后声明）；写失败立即关剪贴板并回
/// `error_key` 错误，绝不悬挂。
#[cfg(windows)]
pub fn write_file_payload_to_clipboard(
    paths: &[PathBuf],
    effect: DragEffect,
    error_key: &'static str,
) -> Result<(), IpcError> {
    use windows::Win32::System::DataExchange::CloseClipboard;
    use windows::Win32::System::Ole::CF_HDROP;

    let payload = encode_dropfiles(paths)?;
    let declaration = preferred_drop_effect_bytes(effect);
    // SAFETY: 剪贴板是全局资源——打开失败立即返回；成功路径上无论写入
    // 成败都关剪贴板，绝不把全系统的剪贴板锁死。
    open_clipboard_retrying(error_key)?;
    let outcome = (|| {
        empty_after_open()?;
        append_format_after_open(&payload, CF_HDROP.0 as u32, error_key)?;
        // 声明写在主载荷之后：缺失时接收方按缺省复制处理，主载荷不受影响。
        append_format_after_open(&declaration, preferred_drop_effect_format(), error_key)
    })();
    let _ = unsafe { CloseClipboard() };
    outcome
}

/// 效果声明的 DWORD 字节（本机端序，`Preferred DropEffect` 的内存约定）。
#[cfg(windows)]
fn preferred_drop_effect_bytes(effect: DragEffect) -> [u8; 4] {
    let value = match effect {
        DragEffect::Copy => super::clipboard::PREFERRED_DROPEFFECT_COPY_LINK,
        DragEffect::Move => super::clipboard::PREFERRED_DROPEFFECT_MOVE,
    };
    value.to_ne_bytes()
}

/// 把纯文本写进 OS 剪贴板（`CF_UNICODETEXT`）——「复制路径」的承载（票 #200）。
///
/// 与 `copy_paths_to_clipboard` 同一套打开 / 清空 / 写入序列；多选路径由
/// 调用方按行拼接（行序 = 列表当前排序），本函数只管编码与写入。
#[cfg(windows)]
pub fn copy_text_to_clipboard(text: &str) -> Result<(), IpcError> {
    use windows::Win32::System::DataExchange::CloseClipboard;
    use windows::Win32::System::Ole::CF_UNICODETEXT;

    // UTF-16LE + 结尾 NUL：CF_UNICODETEXT 的内存约定。
    let mut wide: Vec<u8> = text
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    wide.extend_from_slice(&[0, 0]);
    // SAFETY: 同 copy_paths_to_clipboard——打开失败立即返回，成功路径必关剪贴板。
    open_clipboard_retrying("ipc.error.clipboardCopyFailed")?;
    let outcome = empty_after_open().and_then(|()| {
        append_format_after_open(
            &wide,
            CF_UNICODETEXT.0 as u32,
            "ipc.error.clipboardCopyFailed",
        )
    });
    let _ = unsafe { CloseClipboard() };
    outcome
}

/// 读取 OS 剪贴板里的文件载荷（票 #336）：`CF_HDROP` 路径清单 +
/// `Preferred DropEffect` 效果声明。
///
/// 没有文件内容（文本 / 图片剪贴板）返回 `Ok(None)`，前端据此回退应用内
/// 载荷；解析失败同样按 `None` 处理——粘贴无事可做，绝不拿半截载荷动手。
/// 读取走阻塞语义：命令层放阻塞线程池调用。
#[cfg(windows)]
pub fn read_file_payload() -> Result<Option<ClipboardFilePayload>, IpcError> {
    use windows::Win32::System::DataExchange::IsClipboardFormatAvailable;
    use windows::Win32::System::Ole::CF_HDROP;

    // 可用性快查不需要打开剪贴板；无文件载荷直接返回，不开锁。
    let available = unsafe { IsClipboardFormatAvailable(CF_HDROP.0 as u32) }.is_ok();
    if !available {
        return Ok(None);
    }

    open_clipboard_retrying("ipc.error.clipboardReadFailed")?;
    let outcome = read_after_open();
    unsafe { close_clipboard_once() };
    outcome
}

/// 剪贴板里是否挂着文件载荷（票 #336）：右键「粘贴」按钮的可用性依据。
///
/// 只做格式可用性快查（不需要打开剪贴板），不读内容。
#[cfg(windows)]
pub fn clipboard_has_file_payload() -> bool {
    use windows::Win32::System::DataExchange::IsClipboardFormatAvailable;
    use windows::Win32::System::Ole::CF_HDROP;

    unsafe { IsClipboardFormatAvailable(CF_HDROP.0 as u32) }.is_ok()
}

/// 清空 OS 剪贴板（票 #336）：剪切粘贴受理时消费掉剪切声明。
///
/// Explorer 同口径：剪切的文件被粘贴走之后剪贴板不再有效，重复 `Ctrl+V`
/// 静默无事可做。失败不致命（剪切本身照常落盘），由调用方决定是否在意。
#[cfg(windows)]
pub fn clear_clipboard() -> Result<(), IpcError> {
    use windows::Win32::System::DataExchange::EmptyClipboard;

    open_clipboard_retrying("ipc.error.clipboardReadFailed")?;
    // SAFETY: 剪贴板已由 open_clipboard_retrying 打开；无论清空成败都关锁。
    let outcome = unsafe { EmptyClipboard() }.map_err(|error| {
        buddyx_diag!("[buddyx][clipboard] 清空剪贴板失败：{error}");
        IpcError::io_error("ipc.error.clipboardReadFailed")
    });
    unsafe { close_clipboard_once() };
    outcome
}

/// 打开剪贴板之后的清空步骤：`EmptyClipboard` 会丢弃此前挂着的所有格式，
/// 必须先于第一个 `append_format_after_open` 调用（票 #205 / #200 / #336）。
#[cfg(windows)]
fn empty_after_open() -> Result<(), IpcError> {
    use windows::Win32::System::DataExchange::EmptyClipboard;

    // SAFETY: 剪贴板已由调用方打开。
    unsafe {
        if EmptyClipboard().is_err() {
            buddyx_diag!("[buddyx][clipboard] 清空剪贴板失败");
            return Err(IpcError::io_error("ipc.error.clipboardCopyFailed"));
        }
    }
    Ok(())
}

/// 打开剪贴板之后的单格式写入（不清空）；同一份载荷的第二个格式紧随其后
/// 追加（票 #336：`CF_HDROP` + `Preferred DropEffect`）。
///
/// `error_key` 由调用方按用途给（复制 `clipboardCopyFailed`、剪切
/// `clipboardCutFailed`）。其余语义（GMEM_MOVEABLE 分配、失败释放、剪贴板
/// 接管所有权）不变。
#[cfg(windows)]
fn append_format_after_open(
    payload: &[u8],
    format: u32,
    error_key: &'static str,
) -> Result<(), IpcError> {
    use windows::Win32::Foundation::{HANDLE, HGLOBAL, HLOCAL, LocalFree};
    use windows::Win32::System::DataExchange::SetClipboardData;
    use windows::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};

    // SAFETY: 剪贴板已由调用方打开；分配的 HGLOBAL 成功时被剪贴板接管，
    // 失败时立即 LocalFree，绝不悬挂。
    unsafe {
        let handle: HGLOBAL = GlobalAlloc(GMEM_MOVEABLE, payload.len()).map_err(|error| {
            buddyx_diag!("[buddyx][clipboard] 分配剪贴板内存失败：{error}");
            IpcError::io_error(error_key)
        })?;
        let locked = GlobalLock(handle);
        if locked.is_null() {
            let _ = LocalFree(Some(HLOCAL(handle.0)));
            buddyx_diag!("[buddyx][clipboard] 锁定剪贴板内存失败");
            return Err(IpcError::io_error(error_key));
        }
        std::ptr::copy_nonoverlapping(payload.as_ptr(), locked.cast(), payload.len());
        let _ = GlobalUnlock(handle);

        // 剪贴板接管句柄所有权；写入失败时句柄仍归我们，必须释放。
        if SetClipboardData(format, Some(HANDLE(handle.0))).is_err() {
            let _ = LocalFree(Some(HLOCAL(handle.0)));
            buddyx_diag!("[buddyx][clipboard] 写入剪贴板数据失败（format {format}）");
            return Err(IpcError::io_error(error_key));
        }
        Ok(())
    }
}

/// 关闭剪贴板的单一出口：所有读 / 清路径共用，绝不漏关。
#[cfg(windows)]
unsafe fn close_clipboard_once() {
    use windows::Win32::System::DataExchange::CloseClipboard;
    // SAFETY: 仅当本线程已打开剪贴板时由调用方触达；CloseClipboard 无失败语义需要处理。
    let _ = unsafe { CloseClipboard() };
}

/// 剪贴板已打开后的读取序列（票 #336）：`CF_HDROP` + `Preferred DropEffect`。
///
/// 任何一步拿不到数据（竞争清空 / 形状异常）都按「没有文件载荷」返回
/// `Ok(None)`——粘贴无事可做，绝不拿半截载荷动手。
#[cfg(windows)]
fn read_after_open() -> Result<Option<ClipboardFilePayload>, IpcError> {
    use windows::Win32::System::DataExchange::GetClipboardData;
    use windows::Win32::System::Ole::CF_HDROP;

    // SAFETY: 剪贴板已由调用方打开；GetClipboardData 只借出句柄（所有权仍在
    // 剪贴板），字节读取走 global_bytes 的配对 GlobalLock / GlobalUnlock。
    unsafe {
        let Ok(hdrop) = GetClipboardData(CF_HDROP.0 as u32) else {
            // 可用性检查通过但取数失败（另一进程恰好清空等）：按无载荷处理。
            return Ok(None);
        };
        let Some(paths) = parse_dropfiles_payload(&global_bytes(hdrop)) else {
            return Ok(None);
        };
        let preferred_effect = GetClipboardData(preferred_drop_effect_format())
            .ok()
            .and_then(|handle| parse_preferred_drop_effect(&global_bytes(handle)));
        Ok(Some(ClipboardFilePayload {
            paths,
            preferred_effect,
        }))
    }
}

/// 借读一个剪贴板 HGLOBAL 的完整字节（票 #336）。
///
/// 句柄所有权仍在剪贴板：只 GlobalLock / GlobalUnlock 配对借读，绝不释放。
#[cfg(windows)]
fn global_bytes(handle: windows::Win32::Foundation::HANDLE) -> Vec<u8> {
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

    // SAFETY: 句柄来自 GetClipboardData；GlobalSize 给出边界，锁定失败或
    // 零长度都按空载荷处理，解锁无论成败都执行。
    unsafe {
        let hglobal = HGLOBAL(handle.0);
        let size = GlobalSize(hglobal);
        if size == 0 {
            return Vec::new();
        }
        let locked = GlobalLock(hglobal);
        if locked.is_null() {
            return Vec::new();
        }
        let bytes = std::slice::from_raw_parts(locked.cast::<u8>(), size).to_vec();
        let _ = GlobalUnlock(hglobal);
        bytes
    }
}

/// `Preferred DropEffect` 的注册格式 id（Shell 约定名，进程内稳定）。
#[cfg(windows)]
fn preferred_drop_effect_format() -> u32 {
    use std::sync::OnceLock;

    use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
    use windows::core::w;

    static FORMAT: OnceLock<u32> = OnceLock::new();
    *FORMAT.get_or_init(|| {
        // SAFETY: RegisterClipboardFormatW 只做名字 → id 的进程级注册；失败
        // 返回 0，后续按「没有效果声明」处理（GetClipboardData(0) 恒失败）。
        unsafe { RegisterClipboardFormatW(w!("Preferred DropEffect")) }
    })
}

/// 解析 `CF_HDROP` 载荷为路径清单（纯函数，与 Win32 读取分离以便单测）。
///
/// `DROPFILES` 头里 `pFiles` 给出清单偏移、`fWide` 决定宽字符 / ANSI 编码；
/// 每条路径以单 NUL 结尾、整份清单以双 NUL 收尾。任何形状异常（头部越界、
/// 清单为空）都返回 `None`——调用方按「没有可用载荷」处理。
pub fn parse_dropfiles_payload(bytes: &[u8]) -> Option<Vec<PathBuf>> {
    if bytes.len() < DROPFILES_HEADER_SIZE {
        return None;
    }
    let offset = u32::from_ne_bytes(bytes[0..4].try_into().ok()?) as usize;
    let f_wide = u32::from_ne_bytes(bytes[16..20].try_into().ok()?) == 1;
    if offset < DROPFILES_HEADER_SIZE || offset > bytes.len() {
        return None;
    }
    let list = &bytes[offset..];
    let text = if f_wide {
        let units: Vec<u16> = list
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_ne_bytes(*pair))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf16_lossy(&decode_ansi_units(list))
    };
    // split('\0') + 过滤空段同时消化了「条目间单 NUL + 清单尾双 NUL」；
    // 尾部 NUL 缺失的残缺清单也能取到已解析条目，不为求全弃用。
    let paths: Vec<PathBuf> = text
        .split('\0')
        .filter(|entry| !entry.is_empty())
        .map(PathBuf::from)
        .collect();
    if paths.is_empty() { None } else { Some(paths) }
}

/// 把 `Preferred DropEffect` 的 4 字节 DWORD 读成效果位图；形状不符返回 `None`。
pub fn parse_preferred_drop_effect(bytes: &[u8]) -> Option<u32> {
    if bytes.len() < 4 {
        return None;
    }
    Some(u32::from_ne_bytes(bytes[0..4].try_into().ok()?))
}

/// ANSI 编码的 `CF_HDROP` 清单按系统代码页展开成 UTF-16 单元（票 #336）。
///
/// 现代应用（含 Explorer）一律写 `fWide=1` 的宽字符清单；ANSI 分支只为极老
/// 的写入方兜底，转换失败按空清单处理——宁可粘贴无事可做，也不拿乱码名
/// 落盘（coding-standards §6 数据安全）。
#[cfg(windows)]
fn decode_ansi_units(bytes: &[u8]) -> Vec<u16> {
    use windows_sys::Win32::Globalization::{CP_ACP, MultiByteToWideChar};

    if bytes.is_empty() {
        return Vec::new();
    }
    // SAFETY: MultiByteToWideChar 只读取给定缓冲区；两段调用（先量后转）都
    // 传本函数刚构造的切片指针，长度匹配。
    unsafe {
        let required = MultiByteToWideChar(
            CP_ACP,
            0,
            bytes.as_ptr(),
            bytes.len() as i32,
            std::ptr::null_mut(),
            0,
        );
        if required <= 0 {
            buddyx_diag!("[buddyx][clipboard] ANSI 路径清单按系统代码页解码失败，按无载荷处理");
            return Vec::new();
        }
        let mut units = vec![0u16; required as usize];
        let written = MultiByteToWideChar(
            CP_ACP,
            0,
            bytes.as_ptr(),
            bytes.len() as i32,
            units.as_mut_ptr(),
            required,
        );
        if written <= 0 {
            return Vec::new();
        }
        units.truncate(written as usize);
        units
    }
}

/// 非 Windows 平台没有 ANSI 代码页语义；UTF-8 lossy 仅用于测试可编译。
#[cfg(not(windows))]
fn decode_ansi_units(bytes: &[u8]) -> Vec<u16> {
    String::from_utf8_lossy(bytes).encode_utf16().collect()
}

#[cfg(not(windows))]
pub fn launch_external_drag(_paths: Vec<PathBuf>) -> Result<(), IpcError> {
    Err(IpcError::not_implemented("ipc.error.dragStartFailed"))
}

#[cfg(not(windows))]
pub fn copy_paths_to_clipboard(_paths: &[PathBuf]) -> Result<(), IpcError> {
    Err(IpcError::not_implemented("ipc.error.clipboardCopyFailed"))
}

#[cfg(not(windows))]
pub fn copy_text_to_clipboard(_text: &str) -> Result<(), IpcError> {
    Err(IpcError::not_implemented("ipc.error.clipboardCopyFailed"))
}

/// 非 Windows 平台没有 OS 剪贴板承载：写载荷一律报错（回执 osClipboard=false）。
#[cfg(not(windows))]
pub fn write_file_payload_to_clipboard(
    _paths: &[PathBuf],
    _effect: DragEffect,
    error_key: &'static str,
) -> Result<(), IpcError> {
    Err(IpcError::not_implemented(error_key))
}

/// 非 Windows 平台没有 OS 剪贴板承载：粘贴按「无文件载荷」处理（票 #336）。
#[cfg(not(windows))]
pub fn read_file_payload() -> Result<Option<ClipboardFilePayload>, IpcError> {
    Ok(None)
}

#[cfg(not(windows))]
pub struct ClipboardFilePayload {
    pub paths: Vec<PathBuf>,
    pub preferred_effect: Option<u32>,
}

#[cfg(not(windows))]
pub fn clipboard_has_file_payload() -> bool {
    false
}

#[cfg(not(windows))]
pub fn clear_clipboard() -> Result<(), IpcError> {
    Err(IpcError::not_implemented("ipc.error.clipboardReadFailed"))
}

// ---------------------------------------------------------------------------
// Windows COM 实现：只支持 CF_HDROP 的 IDataObject + 系统默认反馈的 IDropSource。
// 票面备注拍板按 `windows` crate 的官方接口写（`implement` 宏生成 vtable；
// 0.61 的 trait 已现代化——返回值替代出参，方法本身是安全 fn）。
// ---------------------------------------------------------------------------
#[cfg(windows)]
mod native {
    use std::mem::ManuallyDrop;
    use std::ptr::null_mut;

    use windows::Win32::Foundation::{
        DATA_S_SAMEFORMATETC, DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS,
        DV_E_FORMATETC, E_NOTIMPL, E_OUTOFMEMORY, HGLOBAL, HLOCAL, LocalFree,
        OLE_E_ADVISENOTSUPPORTED,
    };
    use windows::Win32::System::Com::{
        DATADIR_GET, FORMATETC, IAdviseSink, IDataObject, IDataObject_Impl, IEnumFORMATETC,
        IEnumSTATDATA, STGMEDIUM, STGMEDIUM_0, TYMED_HGLOBAL,
    };
    use windows::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};
    use windows::Win32::System::Ole::{CF_HDROP, DROPEFFECT, IDropSource, IDropSource_Impl};
    use windows::Win32::System::SystemServices::{MK_LBUTTON, MK_RBUTTON, MODIFIERKEYS_FLAGS};
    use windows::Win32::UI::Shell::SHCreateStdEnumFmtEtc;
    use windows::core::{BOOL, Error, Ref, implement};

    /// 拒绝请求格式时的统一 HRESULT 包装（DV_E_FORMATETC）。
    fn format_etc_error() -> Error {
        Error::from_hresult(DV_E_FORMATETC)
    }

    /// 拒绝建议通知 / 非 GET 方向时的统一 HRESULT 包装（OLE_E_ADVISENOTSUPPORTED）。
    fn advise_unsupported() -> Error {
        Error::from_hresult(OLE_E_ADVISENOTSUPPORTED)
    }

    /// 只认 `CF_HDROP` 的数据对象；载荷在构造时已编码完成。
    ///
    /// `SetData` 按 OLE 惯例拒绝：拖出方不需要可变数据，Explorer 落盘后
    /// 尝试回写首选效果时对 E_NOTIMPL 的容忍是 Shell 落点的标准行为；
    /// `DAdvise` 系同理（拖出是一次性的数据投递，不需要变更通知）。
    #[implement(IDataObject)]
    pub struct FileDataObject {
        pub(super) format: FORMATETC,
        pub(super) payload: Vec<u8>,
    }

    impl IDataObject_Impl for FileDataObject_Impl {
        fn GetData(&self, format: *const FORMATETC) -> windows::core::Result<STGMEDIUM> {
            let format = unsafe { format.as_ref() };
            let Some(format) = format else {
                return Err(format_etc_error());
            };
            if format.cfFormat != CF_HDROP.0 || format.tymed & (TYMED_HGLOBAL.0 as u32) == 0 {
                return Err(format_etc_error());
            }
            let Some(handle) = self.alloc_locked_payload() else {
                return Err(Error::from_hresult(E_OUTOFMEMORY));
            };
            Ok(STGMEDIUM {
                tymed: TYMED_HGLOBAL.0 as u32,
                u: STGMEDIUM_0 { hGlobal: handle },
                pUnkForRelease: ManuallyDrop::new(None),
            })
        }

        fn GetDataHere(
            &self,
            _format: *const FORMATETC,
            _medium: *mut STGMEDIUM,
        ) -> windows::core::Result<()> {
            // 调用方自带缓冲的变体：我们只承诺整体分配，不支持就地填充。
            Err(format_etc_error())
        }

        fn QueryGetData(&self, format: *const FORMATETC) -> windows::core::HRESULT {
            let format = unsafe { format.as_ref() };
            let Some(format) = format else {
                return DV_E_FORMATETC;
            };
            if format.cfFormat == CF_HDROP.0 {
                windows::core::HRESULT(0)
            } else {
                DV_E_FORMATETC
            }
        }

        fn GetCanonicalFormatEtc(
            &self,
            format: *const FORMATETC,
            canonical: *mut FORMATETC,
        ) -> windows::core::HRESULT {
            // SAFETY: 调用方保证两个指针指向合法 FORMATETC 存储；浅拷贝后置空
            // ptd（指针归调用方所有，防止双重释放）。
            if let Some(canonical) = unsafe { canonical.as_mut() }
                && let Some(format) = unsafe { format.as_ref() }
            {
                *canonical = *format;
                canonical.ptd = null_mut();
            }
            DATA_S_SAMEFORMATETC
        }

        fn SetData(
            &self,
            _format: *const FORMATETC,
            _medium: *const STGMEDIUM,
            _frelease: BOOL,
        ) -> windows::core::Result<()> {
            Err(Error::from_hresult(E_NOTIMPL))
        }

        fn EnumFormatEtc(&self, direction: u32) -> windows::core::Result<IEnumFORMATETC> {
            if direction != DATADIR_GET.0 as u32 {
                return Err(Error::from_hresult(E_NOTIMPL));
            }
            // SAFETY: SHCreateStdEnumFmtEtc 只读格式数组，返回系统枚举器
            // （引用计数托管，替我们实现 IEnumFORMATETC 全套语义）。
            unsafe { SHCreateStdEnumFmtEtc(std::slice::from_ref(&self.format)) }
        }

        fn DAdvise(
            &self,
            _format: *const FORMATETC,
            _advf: u32,
            _sink: Ref<'_, IAdviseSink>,
        ) -> windows::core::Result<u32> {
            Err(advise_unsupported())
        }

        fn DUnadvise(&self, _connection: u32) -> windows::core::Result<()> {
            Err(advise_unsupported())
        }

        fn EnumDAdvise(&self) -> windows::core::Result<IEnumSTATDATA> {
            Err(advise_unsupported())
        }
    }

    impl FileDataObject_Impl {
        /// 把载荷拷进 `GMEM_MOVEABLE` 的 HGLOBAL（`DROPFILES` 头 + 宽字符列表）。
        fn alloc_locked_payload(&self) -> Option<HGLOBAL> {
            // SAFETY: GlobalAlloc → GlobalLock → 拷贝 → GlobalUnlock 序列；
            // 失败路径立即 LocalFree，句柄所有权要么归调用方 COM、要么已释放。
            unsafe {
                let handle = GlobalAlloc(GMEM_MOVEABLE, self.payload.len()).ok()?;
                let locked = GlobalLock(handle);
                if locked.is_null() {
                    let _ = LocalFree(Some(HLOCAL(handle.0)));
                    return None;
                }
                std::ptr::copy_nonoverlapping(
                    self.payload.as_ptr(),
                    locked.cast(),
                    self.payload.len(),
                );
                let _ = GlobalUnlock(handle);
                Some(handle)
            }
        }
    }

    /// ESC 取消、鼠标键全部释放即落盘；光标反馈交给系统默认（票面口径）。
    #[implement(IDropSource)]
    pub struct FileDropSource;

    impl IDropSource_Impl for FileDropSource_Impl {
        fn QueryContinueDrag(
            &self,
            escape_pressed: BOOL,
            key_state: MODIFIERKEYS_FLAGS,
        ) -> windows::core::HRESULT {
            if escape_pressed.as_bool() {
                return DRAGDROP_S_CANCEL;
            }
            if key_state.0 & (MK_LBUTTON.0 | MK_RBUTTON.0) == 0 {
                return DRAGDROP_S_DROP;
            }
            windows::core::HRESULT(0)
        }

        fn GiveFeedback(&self, _effect: DROPEFFECT) -> windows::core::HRESULT {
            DRAGDROP_S_USEDEFAULTCURSORS
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    use std::os::windows::ffi::OsStrExt;
    #[cfg(not(windows))]
    use std::path::Path;

    fn utf16_units(text: &std::path::Path) -> usize {
        #[cfg(windows)]
        {
            text.as_os_str().encode_wide().count()
        }
        #[cfg(not(windows))]
        {
            text.to_string_lossy().encode_utf16().count()
        }
    }

    fn wide_of(bytes: &[u8]) -> Vec<u16> {
        bytes[DROPFILES_HEADER_SIZE..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_ne_bytes(*pair))
            .collect()
    }

    #[test]
    fn encodes_dropfiles_header_and_double_null_terminated_wide_paths() {
        let paths = vec![PathBuf::from("C:\\示例 目录\\报告.txt")];
        let bytes = encode_dropfiles(&paths).expect("编码必须成功");

        // 头部五个字段：pFiles=20 / pt=(0,0) / fNC=0 / fWide=1。
        assert_eq!(&bytes[0..4], &20u32.to_ne_bytes());
        assert_eq!(&bytes[4..8], &0i32.to_ne_bytes());
        assert_eq!(&bytes[8..12], &0i32.to_ne_bytes());
        assert_eq!(&bytes[12..16], &0u32.to_ne_bytes());
        assert_eq!(&bytes[16..20], &1u32.to_ne_bytes());

        let units = wide_of(&bytes);
        let text: String = String::from_utf16_lossy(&units);
        assert!(
            text.starts_with("C:\\示例 目录\\报告.txt\0"),
            "路径必须以单 NUL 结尾：{text:?}"
        );
        assert!(
            text.ends_with("\0\0"),
            "列表必须以双 NUL 收尾（CF_HDROP 硬约定）：{text:?}"
        );
        assert_eq!(bytes.len() % 2, 0, "载荷必须是完整的 UTF-16 单元序列");
    }

    #[test]
    fn empty_selection_is_rejected_before_encoding() {
        let error = encode_dropfiles(&[]).expect_err("空清单必须被拒");
        assert_eq!(error.message_key, "ipc.error.operationEmpty");
    }

    #[test]
    fn multiple_paths_keep_each_entry_null_terminated() {
        let bytes = encode_dropfiles(&[
            PathBuf::from("C:\\a\\b.txt"),
            PathBuf::from("C:\\a\\项目 😀.pdf"),
        ])
        .expect("编码必须成功");
        let units = wide_of(&bytes);
        // 两条路径各自的 NUL + 整个列表的收尾 NUL。
        assert_eq!(
            units.iter().filter(|unit| **unit == 0).count(),
            3,
            "两条路径共 3 个 NUL（2 个分隔 + 1 个收尾）"
        );
    }

    /// 票 #205 AC：长路径 ≥260 必须能进 CF_HDROP——按 verbose 口径加 `\\?\`。
    #[cfg(windows)]
    #[test]
    fn long_paths_get_the_verbatim_prefix_in_the_payload() {
        let long_name = format!("{}.txt", "长".repeat(250));
        let path = PathBuf::from(format!(r"C:\tmp\{long_name}"));
        assert!(
            utf16_units(&path) >= 260,
            "夹具路径必须超过传统 MAX_PATH 才算覆盖 AC"
        );

        let bytes = encode_dropfiles(std::slice::from_ref(&path)).expect("长路径必须可编码");
        let units = wide_of(&bytes);
        let prefix: Vec<u16> = r"\\?\".encode_utf16().collect();
        assert!(
            units.starts_with(&prefix),
            "超限路径必须带 \\\\?\\ 前缀，否则落点会按 MAX_PATH 截断"
        );

        // 短路径不加前缀：改变 `..` 语义的风险口子不打开（paths.rs 同口径）。
        let short = encode_dropfiles(&[PathBuf::from("C:\\a\\b.txt")]).expect("短路径可编码");
        assert!(!wide_of(&short).starts_with(&prefix), "短路径保持原样");
    }

    /// 长 UNC 必须用 `\\?\UNC\` 形态：直接套 `\\?\` 会拼出非法路径。
    #[cfg(windows)]
    #[test]
    fn unc_paths_use_the_unc_verbatim_form() {
        let long_share = PathBuf::from(format!(r"\\srv\share\{}.txt", "长".repeat(250)));
        let bytes = encode_dropfiles(&[long_share]).expect("长 UNC 必须可编码");
        let units = wide_of(&bytes);
        let prefix: Vec<u16> = r"\\?\UNC\".encode_utf16().collect();
        assert!(
            units.starts_with(&prefix),
            "长 UNC 必须用 \\\\?\\UNC\\ 形态，直接套 \\\\?\\ 会拼出非法路径"
        );
    }

    /// 票 #336：`encode_dropfiles` 的产物必须能被 `parse_dropfiles_payload`
    /// 完整还原——写与读共用同一编码口径（与 Explorer 交换的双向通道）。
    #[test]
    fn parses_back_what_encode_dropfiles_wrote() {
        let paths = vec![
            PathBuf::from(r"C:\示例 目录\报告.txt"),
            PathBuf::from(r"D:\data\项目 😀.pdf"),
        ];
        let bytes = encode_dropfiles(&paths).expect("编码必须成功");
        let parsed = parse_dropfiles_payload(&bytes).expect("自身载荷必须可解析");
        assert_eq!(parsed, paths, "解析结果必须与写入路径一致");
    }

    /// 票 #336：ANSI 分支（`fWide=0`）按清单约定解析；ASCII 在任何系统代码
    /// 页下都逐字节对应，适合做跨环境单测。
    #[test]
    fn parses_ansi_payload() {
        let mut bytes: Vec<u8> = Vec::new();
        bytes.extend_from_slice(&20u32.to_ne_bytes()); // pFiles
        bytes.extend_from_slice(&0i32.to_ne_bytes()); // pt.x
        bytes.extend_from_slice(&0i32.to_ne_bytes()); // pt.y
        bytes.extend_from_slice(&0u32.to_ne_bytes()); // fNC
        bytes.extend_from_slice(&0u32.to_ne_bytes()); // fWide = 0（ANSI）
        bytes.extend_from_slice(b"C:\\a\\b.txt\0C:\\a\\c.txt\0\0");

        let parsed = parse_dropfiles_payload(&bytes).expect("ANSI 清单必须可解析");
        assert_eq!(
            parsed,
            vec![PathBuf::from(r"C:\a\b.txt"), PathBuf::from(r"C:\a\c.txt")]
        );
    }

    /// 票 #336：头部越界 / 清单为空的形状异常一律按「无可用载荷」处理，
    /// 绝不拿半截载荷动手。
    #[test]
    fn rejects_malformed_payloads() {
        assert_eq!(parse_dropfiles_payload(&[0u8; 12]), None, "短于头部必须拒");
        assert_eq!(
            parse_dropfiles_payload(&[0u8; 20]),
            None,
            "pFiles=0 越界必须拒"
        );

        let mut huge_offset = vec![0u8; 20];
        huge_offset[0..4].copy_from_slice(&9999u32.to_ne_bytes());
        assert_eq!(
            parse_dropfiles_payload(&huge_offset),
            None,
            "偏移越界必须拒"
        );

        let mut empty_list = vec![0u8; 20];
        empty_list[0..4].copy_from_slice(&20u32.to_ne_bytes());
        empty_list[16..20].copy_from_slice(&1u32.to_ne_bytes());
        empty_list.extend_from_slice(&[0, 0]); // 双 NUL 空清单
        assert_eq!(
            parse_dropfiles_payload(&empty_list),
            None,
            "空清单必须按无载荷"
        );
    }

    /// 票 #336：效果位图不足 4 字节时按无声明处理。
    #[test]
    fn effect_shorter_than_dword_is_no_declaration() {
        assert_eq!(parse_preferred_drop_effect(&[2, 0]), None);
        assert_eq!(parse_preferred_drop_effect(&[2, 0, 0, 0]), Some(2));
    }

    /// 票 #336 PR②：写入端的效果声明与 Explorer 同口径（复制 `COPY|LINK`，
    /// 剪切 `MOVE`），且能被读取端原样解析回对应效果。
    #[cfg(windows)]
    #[test]
    fn effect_declaration_matches_explorer_conventions() {
        use super::super::clipboard::{PREFERRED_DROPEFFECT_COPY_LINK, PREFERRED_DROPEFFECT_MOVE};

        assert_eq!(
            preferred_drop_effect_bytes(DragEffect::Copy),
            PREFERRED_DROPEFFECT_COPY_LINK.to_ne_bytes()
        );
        assert_eq!(
            preferred_drop_effect_bytes(DragEffect::Move),
            PREFERRED_DROPEFFECT_MOVE.to_ne_bytes()
        );
        // 读写闭环：写进去的声明读回来归一成同一种效果。
        assert_eq!(
            super::super::clipboard::resolve_effect(Some(
                parse_preferred_drop_effect(&preferred_drop_effect_bytes(DragEffect::Move))
                    .expect("剪切声明必须可解析")
            )),
            DragEffect::Move,
        );
        assert_eq!(
            super::super::clipboard::resolve_effect(Some(
                parse_preferred_drop_effect(&preferred_drop_effect_bytes(DragEffect::Copy))
                    .expect("复制声明必须可解析")
            )),
            DragEffect::Copy,
        );
    }
}
