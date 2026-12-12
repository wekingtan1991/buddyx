//! 文件打开（票 #188）：解析真实路径后交给 Windows 默认动作。
//!
//! 分类与执行分离（coding-standards §5：CI 绝不启动程序）：`.url` 正文解析、
//! scheme 白名单、扩展名分类是纯函数，可单测；`ShellExecuteW` 只在真机生效，
//! 单测不触达。`.lnk` 不做预解析——Shell 的解析语义与用户双击完全一致
//! （票 #188 拍板：exe 双击在范围内），视为同一信任级；`.url` 是纯文本外链，
//! 必须先过 http/https 白名单（`allow_external` 只放开「要不要跳转」这一步，
//! 放不开白名单），被拒目标回结构化错误，不静默执行。

use std::ffi::OsStr;
use std::path::Path;

use crate::contract::{IpcError, OpenOutcome, OpenOutcomeKind};
use crate::fs::paths;

/// 打开一个文件条目：占位文件回「需先下载」，`.url` 走两阶段确认，其余交给
/// 系统默认关联程序（含 `.lnk`）。
///
/// `allow_external` 只服务 `.url` 的第二次调用（前端确认后带 `allowExternal`
/// 重发）；其余条目忽略该值。
pub fn open_file(path: &Path, allow_external: bool) -> Result<OpenOutcome, IpcError> {
    // 占位文件：先问用户要不要下载，绝不静默触发水合（GLOSSARY：占位文件）。
    if paths::is_placeholder(path) {
        return Ok(OpenOutcome {
            result: OpenOutcomeKind::NeedsDownload,
            url: None,
        });
    }

    if is_url_shortcut(path) {
        let text = std::fs::read_to_string(path).map_err(|error| {
            buddyx_diag!("[buddyx][open] 读取 .url 失败：{error}");
            IpcError::io_error("ipc.error.openFailed")
        })?;
        return open_url_shortcut(&text, allow_external);
    }

    shell_execute(path.as_os_str())
}

/// `.url`（InternetShortcut，INI 风格）正文里提取第一个 `URL=` 的值。
///
/// 键名大小写不敏感（INI 惯例），值两侧空白去掉；找不到 `URL=` 返回 `None`
/// ——「解析不出目标」不是可执行目标，由调用方回打开失败。
pub fn parse_url_shortcut(text: &str) -> Option<&str> {
    text.lines()
        .filter_map(|line| line.trim().split_once('='))
        .find(|(key, _)| key.trim().eq_ignore_ascii_case("URL"))
        .map(|(_, value)| value.trim())
        .filter(|value| !value.is_empty())
}

/// scheme 白名单：只放行 http/https 绝对地址（票 #188 AC5）。
///
/// `file:` / `ftp:` / 自定义 scheme / 相对路径一律拒绝——scheme 白名单不因
/// `allowExternal` 确认而放开。
pub fn is_http_url(url: &str) -> bool {
    let lowered = url.trim().to_ascii_lowercase();
    lowered.starts_with("http://") || lowered.starts_with("https://")
}

/// 扩展名分类：`.url` 是文本外链必须先过白名单；`.lnk` 交给 Shell 自己解析。
pub fn is_url_shortcut(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("url"))
}

/// `.url` 的处置：白名单外拒绝（与是否已确认无关）；白名单内未确认回
/// `needsExternalConfirm`（前端确认框的目标预览就是 `url`）；已确认交给系统。
///
/// 本函数在「拒绝 / 要确认」两条路上是纯分类（可单测）；只有白名单内且已
/// 确认才走到 shell——单测不覆盖那条路（coding-standards §5）。
pub fn open_url_shortcut(text: &str, allow_external: bool) -> Result<OpenOutcome, IpcError> {
    let Some(url) = parse_url_shortcut(text) else {
        return Err(IpcError::io_error("ipc.error.openFailed"));
    };
    if !is_http_url(url) {
        return Err(IpcError::contract_violation("ipc.error.openTargetRejected"));
    }
    if !allow_external {
        return Ok(OpenOutcome {
            result: OpenOutcomeKind::NeedsExternalConfirm,
            url: Some(url.to_owned()),
        });
    }
    // 确认后执行的是刚校验过的这串地址本体，不再让 Shell 重读 .url——
    // 免去两次读取之间文件内容被换掉的缝隙。
    shell_execute(OsStr::new(url))
}

/// 交给系统默认动作（`ShellExecuteW` verb=open）：不自行拼参数、不选程序。
#[cfg(windows)]
fn shell_execute(target: &OsStr) -> Result<OpenOutcome, IpcError> {
    use std::os::windows::ffi::OsStrExt;

    use windows::Win32::System::Com::{
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize,
    };
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    use windows::core::PCWSTR;

    let verb = nul_terminated("open".encode_utf16());
    let file = nul_terminated(target.encode_wide());

    // ShellExecute 需要 COM；打开跑在命令层的阻塞线程上，按线程初始化。
    // SAFETY: CoInitializeEx 是线程级 OLE 初始化；失败只降级为本次打开失败。
    let initialized =
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
    if initialized.is_err() {
        buddyx_diag!(
            "[buddyx][open] OLE 初始化失败（HRESULT 0x{:08x}）",
            initialized.0 as u32
        );
        return Err(IpcError::io_error("ipc.error.openFailed"));
    }
    // SAFETY: ShellExecuteW 只读本线程构造的 NUL 结尾宽字符串；返回值是
    // HINSTANCE 形的错误码：> 32 成功，31 = 无关联程序。
    let result = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(verb.as_ptr()),
            PCWSTR(file.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if initialized.0 == 0 {
        // SAFETY: 与上面的 CoInitializeEx 配对（S_OK 才需要释放）。
        unsafe { CoUninitialize() };
    }

    let code = result.0 as usize;
    if code > 32 {
        Ok(OpenOutcome {
            result: OpenOutcomeKind::Opened,
            url: None,
        })
    } else if code == 31 {
        Ok(OpenOutcome {
            result: OpenOutcomeKind::NoAssociation,
            url: None,
        })
    } else {
        buddyx_diag!("[buddyx][open] ShellExecute 失败（SE_ERR {code}）");
        Err(IpcError::io_error("ipc.error.openFailed").with_param("code", code.to_string()))
    }
}

#[cfg(windows)]
fn nul_terminated(units: impl Iterator<Item = u16>) -> Vec<u16> {
    let mut wide: Vec<u16> = units.collect();
    wide.push(0); // ShellExecuteW 要求 NUL 结尾。
    wide
}

#[cfg(not(windows))]
fn shell_execute(_target: &OsStr) -> Result<OpenOutcome, IpcError> {
    Err(IpcError::not_implemented("ipc.error.notImplemented"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_the_url_value_case_insensitively() {
        assert_eq!(
            parse_url_shortcut("[InternetShortcut]\r\nURL=https://example.com/\r\n"),
            Some("https://example.com/")
        );
        assert_eq!(
            parse_url_shortcut("url=http://example.com/\nIconIndex=0\n"),
            Some("http://example.com/")
        );
    }

    #[test]
    fn a_shortcut_without_a_url_line_is_not_a_target() {
        assert_eq!(
            parse_url_shortcut("[InternetShortcut]\nIconFile=x.exe\n"),
            None
        );
        assert_eq!(parse_url_shortcut(""), None);
        assert_eq!(parse_url_shortcut("URL=\n"), None);
    }

    #[test]
    fn the_whitelist_only_allows_http_and_https() {
        assert!(is_http_url("https://example.com/"));
        assert!(is_http_url("HTTP://EXAMPLE.COM/"));
        assert!(is_http_url("https://example.com/a/b?q=1"));
        assert!(!is_http_url("file:///C:/Windows/System32/cmd.exe"));
        assert!(!is_http_url("ftp://example.com/"));
        assert!(!is_http_url("javascript:alert(1)"));
        assert!(!is_http_url("notes://example.com"));
        assert!(!is_http_url(""));
        assert!(!is_http_url("/etc/passwd"));
    }

    #[test]
    fn rejection_paths_refuse_before_any_shell_call() {
        // scheme 白名单外：无论是否已确认都拒绝（票 #188 AC5）。
        assert!(matches!(
            open_url_shortcut("URL=file:///C:/Windows/System32/cmd.exe\n", false),
            Err(error) if error.message_key == "ipc.error.openTargetRejected"
        ));
        assert!(matches!(
            open_url_shortcut("URL=file:///C:/Windows/System32/cmd.exe\n", true),
            Err(error) if error.message_key == "ipc.error.openTargetRejected"
        ));
        // 坏文件：解析不出目标 → 打开失败，不静默。
        assert!(matches!(
            open_url_shortcut("[InternetShortcut]\nIconIndex=0\n", false),
            Err(error) if error.message_key == "ipc.error.openFailed"
        ));
        // 白名单内未确认：回确认分类 + 预览地址，不执行。
        let outcome = open_url_shortcut("URL=https://example.com/\n", false).unwrap();
        assert_eq!(outcome.result, OpenOutcomeKind::NeedsExternalConfirm);
        assert_eq!(outcome.url.as_deref(), Some("https://example.com/"));
    }

    #[test]
    fn url_shortcut_extension_is_matched_case_insensitively() {
        assert!(is_url_shortcut(Path::new("a.URL")));
        assert!(is_url_shortcut(Path::new("b.url")));
        assert!(!is_url_shortcut(Path::new("c.lnk")));
        assert!(!is_url_shortcut(Path::new("d.txt")));
        assert!(!is_url_shortcut(Path::new("e")));
    }
}
