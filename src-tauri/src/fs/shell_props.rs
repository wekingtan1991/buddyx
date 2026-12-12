//! Shell 属性对话框（票 #200）：`SHObjectProperties` 的非阻塞承载。
//!
//! ADR-0002 允许的选择性 Shell 调用：只读展示系统属性页，不消费第三方
//! Shell 扩展。属性对话框是模态外部 UI，绝不能占 IPC / 主线程——条目解析
//! 与 id 验伪在调用方的阻塞线程完成（失败当场回结构化错误，前端可见），
//! 弹窗本体跑在独立 STA 线程上，本命令立即回执。真实路径只在 Rust 侧
//! 出现（§7）。

use std::path::Path;

use crate::contract::IpcError;

/// 在独立 STA 线程弹出 Shell 属性对话框；立即返回，不等待用户关闭。
///
/// 对象按 `SHOP_FILEPATH` 以路径字符串交给 Shell（`SHObjectProperties`
/// 自行解析名称；UNC 与长路径都是合法的输入形态，票 #200 AC）。路径的
/// UTF-16 编码在本函数内完成（`encode_wide`，非 `to_string_lossy`——
/// Windows 路径本质是宽字符，不做有损转换）。
#[cfg(windows)]
pub fn open_properties(path: &Path, owner_hwnd: isize) -> Result<(), IpcError> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize,
    };
    use windows::Win32::UI::Shell::{SHOP_FILEPATH, SHObjectProperties};
    use windows::core::PCWSTR;

    let wide: Vec<u16> = std::os::windows::ffi::OsStrExt::encode_wide(path.as_os_str())
        .chain(std::iter::once(0))
        .collect();

    std::thread::Builder::new()
        .name("buddyx-shell-props".to_owned())
        .spawn(move || {
            // SAFETY: CoInitializeEx / CoUninitialize 是线程级 OLE 初始化；
            // SHObjectProperties 弹属性页前需要套件可用，失败只降级为「本次
            // 属性页未打开」，不影响进程其余部分。
            let initialized =
                unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
            if initialized.is_err() {
                buddyx_diag!(
                    "[buddyx][properties] 属性线程 OLE 初始化失败（HRESULT 0x{:08x}）",
                    initialized.0 as u32
                );
                return;
            }
            let owner = HWND(owner_hwnd as *mut core::ffi::c_void);
            // SAFETY: 宽路径以 NUL 结尾且生命周期覆盖调用；owner 来自宿主
            // 窗口；返回 BOOL，FALSE 只是属性页没弹出来。
            let shown = unsafe {
                SHObjectProperties(
                    Some(owner),
                    SHOP_FILEPATH,
                    PCWSTR::from_raw(wide.as_ptr()),
                    PCWSTR::null(),
                )
            };
            if !shown.as_bool() {
                // 解析已通过、弹窗失败的窗口极小（句柄失效等），留诊断痕迹。
                // 对话框是外部 UI，此刻回执早已返回，错误无法再送回前端。
                buddyx_diag!("[buddyx][properties] SHObjectProperties 返回 FALSE");
            }
            // S_OK（0）才需要配对的 CoUninitialize；S_FALSE 表示线程上已有套件。
            if initialized.0 == 0 {
                // SAFETY: 与本线程的 CoInitializeEx 配对。
                unsafe { CoUninitialize() };
            }
        })
        .map(|_handle| ())
        .map_err(|error| {
            buddyx_diag!("[buddyx][properties] 属性线程启动失败：{error}");
            IpcError::io_error("ipc.error.propertiesFailed")
        })
}

#[cfg(not(windows))]
pub fn open_properties(_path: &Path, _owner_hwnd: isize) -> Result<(), IpcError> {
    Err(IpcError::not_implemented("ipc.error.propertiesFailed"))
}
