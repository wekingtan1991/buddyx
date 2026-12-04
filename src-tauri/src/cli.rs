//! 启动参数解析（票 #72 / #129）。
//!
//! `--open <目录>` 是用户输入，和地址栏文本同一性质——本模块只负责把文本取出来，
//! 路径语义与目录存在性校验全部交给 `roots::resolve_input`（coding-standards §7：
//! 命令层不拼路径，启动参数更不能例外）。`--no-entry-icons` 是性能度量开关，
//! 只决定前端是否请求 Shell 图标，不参与路径解析。

use std::ffi::OsString;

/// 启动选项：打开目录的请求与性能度量开关，字段顺序与命令行语义无关。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct StartupOptions {
    /// `--open` 的原始文本，尚未校验是否为现有目录。
    pub open: Vec<String>,
    /// `--no-entry-icons`：前端不请求 Shell 图标，走核心分页度量口径（票 #129）。
    pub no_entry_icons: bool,
}

/// 从参数列表（不含 argv[0]）提取启动选项。
///
/// 支持 `--open <path>` 与 `--open=<path>` 两种写法；`--no-entry-icons`
/// 是独立布尔开关。未知参数一律忽略——Windows 会把附件、协议激活、WebView
/// 调试开关等额外参数塞进命令行，为此拒绝启动没有道理。缺失取值的 `--open`
/// 直接跳过，由调用方按「没有初始目标」降级回默认首页。
///
/// 非 UTF-8 参数直接跳过：`DirTarget` 的片段是 `String`，猜编码只会造出
/// 指向另一个目录的路径，比不打开更糟。
pub fn parse<I>(args: I) -> StartupOptions
where
    I: IntoIterator<Item = OsString>,
{
    let mut options = StartupOptions::default();
    let mut expects_value = false;

    for raw in args {
        let Some(arg) = raw.to_str() else {
            // 非 UTF-8 参数不可能是 `--open` 的合法取值，丢掉并继续。
            expects_value = false;
            continue;
        };

        if expects_value {
            expects_value = false;
            // `--open --mode x`：取值缺失，按开关继续处理，不把 `--mode` 当目录。
            if !arg.starts_with("--") {
                options.open.push(arg.to_owned());
                continue;
            }
        }

        if arg == "--open" {
            expects_value = true;
        } else if let Some(value) = arg.strip_prefix("--open=")
            && !value.is_empty()
        {
            options.open.push(value.to_owned());
        } else if arg == "--no-entry-icons" {
            options.no_entry_icons = true;
        }
    }

    options
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_args(args: &[&str]) -> StartupOptions {
        parse(args.iter().map(OsString::from))
    }

    #[test]
    fn reads_the_path_after_the_flag() {
        let options = parse_args(&["--open", r"D:\perf-fixture-100k"]);
        assert_eq!(options.open, vec![r"D:\perf-fixture-100k"]);
    }

    #[test]
    fn supports_the_equals_form() {
        let options = parse_args(&[r"--open=C:\Users\示例 用户"]);
        assert_eq!(options.open, vec![r"C:\Users\示例 用户"]);
    }

    #[test]
    fn ignores_unknown_arguments_including_tauri_ones() {
        let options = parse_args(&["--mode", "dev", "--open", r"E:\夹具", "--extra"]);
        assert_eq!(options.open, vec![r"E:\夹具"]);
    }

    #[test]
    fn keeps_every_open_in_order() {
        let options = parse_args(&["--open", r"D:\a", "--open", r"E:\b"]);
        assert_eq!(options.open, vec![r"D:\a", r"E:\b"]);
    }

    #[test]
    fn skips_a_flag_without_value() {
        assert!(parse_args(&["--open"]).open.is_empty());
        assert!(parse_args(&["--open", "--other", "x"]).open.is_empty());
        assert!(parse_args(&["--open="]).open.is_empty());
    }

    #[test]
    fn reads_the_no_entry_icons_switch_alongside_open() {
        let options = parse_args(&["--no-entry-icons", "--open", r"D:\perf-fixture-100k"]);
        assert!(options.no_entry_icons);
        assert_eq!(options.open, vec![r"D:\perf-fixture-100k"]);
    }

    #[test]
    fn no_entry_icons_does_not_consume_the_open_value() {
        let options = parse_args(&["--open", "--no-entry-icons", r"D:\fixture"]);
        assert!(options.no_entry_icons);
        assert!(options.open.is_empty());
    }

    #[test]
    fn entry_icons_stay_on_without_the_switch() {
        assert!(!parse_args(&["--open", r"D:\fixture"]).no_entry_icons);
    }
}
