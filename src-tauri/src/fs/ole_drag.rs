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

use crate::contract::IpcError;
use crate::fs::paths;

/// `DROPFILES` 结构体的大小（对齐后 20 字节）；`pFiles` 指向它之后的缓冲。
const DROPFILES_HEADER_SIZE: usize = 20;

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

/// 把路径清单写进 OS 剪贴板（`CF_HDROP`）——`Ctrl+C` 的键盘等价拖出入口。
///
/// 与 Explorer 同口径：复制进应用内剪贴板的同时写 OS 剪贴板，无鼠标用户
/// `Ctrl+C` 后可在任意落点 `Ctrl+V`（票 #205 AC8）。剪贴板接管 HGLOBAL
/// 所有权，写入失败时立即释放，绝不悬挂。
#[cfg(windows)]
pub fn copy_paths_to_clipboard(paths: &[PathBuf]) -> Result<(), IpcError> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::DataExchange::{CloseClipboard, OpenClipboard};
    use windows::Win32::System::Ole::CF_HDROP;

    let payload = encode_dropfiles(paths)?;
    // SAFETY: 剪贴板是全局资源——打开失败立即返回；成功路径上无论写入
    // 成败都关剪贴板，绝不把全系统的剪贴板锁死。
    unsafe {
        OpenClipboard(Some(HWND::default())).map_err(|error| {
            buddyx_diag!("[buddyx][clipboard] 打开剪贴板失败：{error}");
            IpcError::io_error("ipc.error.clipboardCopyFailed")
        })?;
        let outcome = write_after_open(&payload, CF_HDROP.0 as u32);
        let _ = CloseClipboard();
        outcome
    }
}

/// 把纯文本写进 OS 剪贴板（`CF_UNICODETEXT`）——「复制路径」的承载（票 #200）。
///
/// 与 `copy_paths_to_clipboard` 同一套打开 / 清空 / 写入序列；多选路径由
/// 调用方按行拼接（行序 = 列表当前排序），本函数只管编码与写入。
#[cfg(windows)]
pub fn copy_text_to_clipboard(text: &str) -> Result<(), IpcError> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::DataExchange::{CloseClipboard, OpenClipboard};
    use windows::Win32::System::Ole::CF_UNICODETEXT;

    // UTF-16LE + 结尾 NUL：CF_UNICODETEXT 的内存约定。
    let mut wide: Vec<u8> = text
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    wide.extend_from_slice(&[0, 0]);
    unsafe {
        OpenClipboard(Some(HWND::default())).map_err(|error| {
            buddyx_diag!("[buddyx][clipboard] 打开剪贴板失败：{error}");
            IpcError::io_error("ipc.error.clipboardCopyFailed")
        })?;
        let outcome = write_after_open(&wide, CF_UNICODETEXT.0 as u32);
        let _ = CloseClipboard();
        outcome
    }
}

/// 打开剪贴板之后的写入序列；独立成函数保证早退也走 CloseClipboard。
///
/// `format` 是目标剪贴板格式（`CF_HDROP` / `CF_UNICODETEXT`，票 #205 / #200）；
/// 其余语义（GMEM_MOVEABLE 分配、失败释放、剪贴板接管所有权）不变。
#[cfg(windows)]
fn write_after_open(payload: &[u8], format: u32) -> Result<(), IpcError> {
    use windows::Win32::Foundation::{HANDLE, HGLOBAL, HLOCAL, LocalFree};
    use windows::Win32::System::DataExchange::{EmptyClipboard, SetClipboardData};
    use windows::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};

    // SAFETY: 剪贴板已由调用方打开；分配的 HGLOBAL 成功时被剪贴板接管，
    // 失败时立即 LocalFree，绝不悬挂。
    unsafe {
        if EmptyClipboard().is_err() {
            buddyx_diag!("[buddyx][clipboard] 清空剪贴板失败");
            return Err(IpcError::io_error("ipc.error.clipboardCopyFailed"));
        }
        let handle: HGLOBAL = GlobalAlloc(GMEM_MOVEABLE, payload.len()).map_err(|error| {
            buddyx_diag!("[buddyx][clipboard] 分配剪贴板内存失败：{error}");
            IpcError::io_error("ipc.error.clipboardCopyFailed")
        })?;
        let locked = GlobalLock(handle);
        if locked.is_null() {
            let _ = LocalFree(Some(HLOCAL(handle.0)));
            buddyx_diag!("[buddyx][clipboard] 锁定剪贴板内存失败");
            return Err(IpcError::io_error("ipc.error.clipboardCopyFailed"));
        }
        std::ptr::copy_nonoverlapping(payload.as_ptr(), locked.cast(), payload.len());
        let _ = GlobalUnlock(handle);

        // 剪贴板接管句柄所有权；写入失败时句柄仍归我们，必须释放。
        if SetClipboardData(format, Some(HANDLE(handle.0))).is_err() {
            let _ = LocalFree(Some(HLOCAL(handle.0)));
            buddyx_diag!("[buddyx][clipboard] 写入剪贴板数据失败（format {format}）");
            return Err(IpcError::io_error("ipc.error.clipboardCopyFailed"));
        }
        Ok(())
    }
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
}
