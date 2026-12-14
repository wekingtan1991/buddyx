//! 外部工具命令（票 #120）：用户自配程序清单，右键按当前目录 / 选中项启动。
//!
//! 硬约束（票面边界 + coding-standards §7）：
//! - 不读 Shell 菜单、不加载第三方 Shell 扩展（ADR-0002）；
//! - 选程序走 Rust 侧系统对话框，真实路径只进私有映射，不越过 IPC；
//! - 参数模板只认 `{dir}` / `{file}` 两个受控占位，逐 token 展开成独立 argv，
//!   不经 PowerShell、不拼 shell 字符串——参数注入从根上不成立；
//! - 前端只传程序引用 + 逻辑标识（目录 / 条目），拼路径与 spawn 全在 Rust。

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::contract::{ExternalToolView, IpcError, LaunchExternalToolRequest, PickProgramOutcome};
use crate::fs::{operations, roots};
use crate::settings::SettingsService;

/// 程序引用的生成序号；与时间戳组合保证同一毫秒内多次选程序不撞 ref。
static PROGRAM_REF_SEQ: AtomicU64 = AtomicU64::new(0);

/// 铸造不透明程序引用：`prog-<毫秒 hex><序号 hex>`，只含小写 hex。
fn mint_program_ref() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default();
    let sequence = PROGRAM_REF_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("prog-{millis:x}{sequence:x}")
}

/// 读取外部工具清单（票 #120）：只有视图，没有路径。
#[tauri::command]
pub fn get_external_tools(
    state: State<'_, SettingsService>,
) -> Result<Vec<ExternalToolView>, IpcError> {
    Ok(state.get_external_tools())
}

/// 写入外部工具清单：上限、形状、显示名都在服务层校验（票 #120）。
#[tauri::command]
pub fn update_external_tools(
    state: State<'_, SettingsService>,
    tools: Vec<ExternalToolView>,
) -> Result<(), IpcError> {
    state.update_external_tools(tools)
}

/// Rust 侧弹系统文件对话框挑程序（票 #120）。
///
/// 对话框阻塞且必须留在 UI 线程语义里，直接在当前命令线程调用
/// `blocking_pick_file`；选中后只回「不透明引用 + 文件名」，真实路径登记进
/// `SettingsService` 的私有映射，不进返回值、不进 IPC。用户取消返回 None，
/// 前端据此「不改动清单」。
#[tauri::command]
pub fn pick_external_program(
    app: AppHandle,
    state: State<'_, SettingsService>,
) -> Result<Option<PickProgramOutcome>, IpcError> {
    let picked = app.dialog().file().blocking_pick_file();
    let Some(picked) = picked else {
        return Ok(None);
    };
    // 桌面端返回本地路径；移动端 content URI 无法转路径，按无效程序拒绝。
    let path = picked.into_path().map_err(|error| {
        buddyx_diag!("[buddyx][external-tools] 选中的程序不是本地路径：{error}");
        IpcError::not_found("ipc.error.externalProgramInvalid")
    })?;

    // 只接受存在的普通文件；目录 / 不存在的路径直接给结构化错误。
    if !path.is_file() {
        return Err(IpcError::not_found("ipc.error.externalProgramInvalid"));
    }

    let display_name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    if display_name.is_empty() {
        return Err(IpcError::not_found("ipc.error.externalProgramInvalid"));
    }

    let program_ref = mint_program_ref();
    state.register_external_program(&program_ref, &path)?;
    Ok(Some(PickProgramOutcome {
        program_ref,
        display_name,
    }))
}

/// 把参数模板按受控占位展开成 argv 列表（票 #120 安全核心）。
///
/// 按空白切 token：`{dir}` 展开成当前目录真实路径，`{file}` 展开成每条选中项
/// 的真实路径（各占一个 argv）。其余 token 原样保留。全程 `Command::arg`
/// 逐项传参——含空格的路径是一个完整 argv，不是 shell 字符串的一部分，
/// `;` / `&` / 引号等字符都在字面意义上传递，不构成命令注入。
fn expand_arguments(template: &str, directory: &Path, files: &[PathBuf]) -> Vec<String> {
    let directory = directory.to_string_lossy().into_owned();
    let files: Vec<String> = files
        .iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect();

    let mut arguments = Vec::new();
    for token in template.split_whitespace() {
        match token {
            "{dir}" => arguments.push(directory.clone()),
            "{file}" => arguments.extend(files.iter().cloned()),
            other => arguments.push(other.to_owned()),
        }
    }
    arguments
}

/// 启动一个外部工具（票 #120）：路径反查、占位展开、spawn 全在 Rust。
///
/// `Command::spawn()` 只做 fork/exec、不等待子进程退出，不必搬线程池；路径
/// 反查与条目解析都是同步纯计算，直接在命令线程完成。程序路径不存在 / 条目
/// 句柄过期都给结构化错误，不回传路径细节。
#[tauri::command]
pub fn launch_external_tool(
    request: LaunchExternalToolRequest,
    state: State<'_, SettingsService>,
) -> Result<(), IpcError> {
    request.validate()?;
    let program_ref = &request.program_ref;

    let program = state
        .resolve_external_program(program_ref)
        .ok_or_else(|| IpcError::not_found("ipc.error.externalProgramMissing"))?;
    if !program.is_file() {
        return Err(IpcError::not_found("ipc.error.externalProgramMissing"));
    }

    let directory = roots::resolve_target(&request.target)?;
    let resolved = operations::resolve_entries_for_source(&request.target, &request.entries)?;
    let files: Vec<PathBuf> = resolved.into_iter().map(|entry| entry.source).collect();
    let tool = state
        .get_external_tools()
        .into_iter()
        .find(|tool| tool.program_ref == *program_ref)
        .ok_or_else(|| IpcError::not_found("ipc.error.externalProgramMissing"))?;
    let arguments = expand_arguments(&tool.arg_template, &directory, &files);

    Command::new(&program)
        .args(&arguments)
        .spawn()
        .map(|_| ())
        .map_err(|error| {
            buddyx_diag!("[buddyx][external-tools] 启动程序失败：{error}");
            IpcError::io_error("ipc.error.externalToolLaunchFailed")
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths(values: &[&str]) -> Vec<PathBuf> {
        values.iter().map(PathBuf::from).collect()
    }

    #[test]
    fn template_expands_dir_and_file_into_separate_arguments() {
        let template = concat!("--dir ", "{dir}", " --file ", "{file}");
        let arguments = expand_arguments(
            template,
            Path::new("C:\\Users\\示例 用户\\Docs"),
            &paths(&["C:\\Dir With Space\\a.txt", "C:\\Dir With Space\\b.txt"]),
        );
        assert_eq!(
            arguments,
            vec![
                "--dir",
                "C:\\Users\\示例 用户\\Docs",
                "--file",
                "C:\\Dir With Space\\a.txt",
                "C:\\Dir With Space\\b.txt",
            ],
            "占位逐条展开成独立 argv，含空格路径保持完整一项"
        );
    }

    #[test]
    fn template_without_placeholders_passes_literal_arguments() {
        let arguments = expand_arguments(
            "--flag=value;other & literal",
            Path::new("C:\\dir"),
            &paths(&["C:\\a.txt"]),
        );
        assert_eq!(
            arguments,
            vec!["--flag=value;other", "&", "literal"],
            "shell 元字符按字面 argv 传递，不经 shell 解析"
        );
    }

    #[test]
    fn file_placeholder_with_no_selection_expands_to_nothing() {
        let template = concat!("{dir}", " ", "{file}");
        let arguments = expand_arguments(template, Path::new("C:\\dir"), &[]);
        assert_eq!(arguments, vec!["C:\\dir"], "空白右键时文件占位不产生参数");
    }

    #[test]
    fn minted_ref_matches_expected_shape() {
        let reference = mint_program_ref();
        assert!(reference.starts_with("prog-"));
        assert!(
            reference[5..]
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        );
    }
}
