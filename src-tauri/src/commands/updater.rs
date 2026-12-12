//! 更新器命令（票 #198）：检查 / 下载 / 安装三段分离。
//!
//! 绝不用 `downloadAndInstall()`：下载完成后必须由用户点「安装」才进入
//! `install()`。下载物字节与 pending update 只活在 Rust 侧，IPC 不夹带路径。

use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_updater::{UpdaterBuilder, UpdaterExt};
use tokio::sync::oneshot;

use crate::contract::{
    IpcError, UpdateAvailability, UpdateCheckResult, UpdateDownloadEvent, UpdateDownloadEventKind,
    UpdateFailure, UpdateFailureStage,
};
use crate::settings::SettingsService;
use crate::state::AppState;

/// 构造带 Windows 退出钩子的 updater。
///
/// 安装器启动后应用会被 `std::process::exit(0)` 强制退出；置位后命令层不再
/// 把「退出中」误记成一次更新失败（ADR-0003：撤销栈与暂存区会话内有效）。
fn updater_builder(app: &AppHandle, state: &AppState) -> UpdaterBuilder {
    let exiting = state.update.exiting.clone();
    app.updater_builder().on_before_exit(move || {
        exiting.store(true, Ordering::SeqCst);
    })
}

/// 原始错误只进本地诊断；跨 IPC 只回结构化错误码 + i18n key。
fn updater_error<E: std::fmt::Display>(
    stage: UpdateFailureStage,
    message_key: &str,
    error: E,
) -> IpcError {
    buddyx_diag!("[buddyx][updater] {stage:?} 失败：{error}");
    IpcError::io_error(message_key)
}

/// 失败留痕失败不能反过来挡住用户看到错误；只记本地诊断。
fn record_failure(settings: &SettingsService, stage: UpdateFailureStage) {
    if let Err(error) = settings.record_update_failure(stage) {
        buddyx_diag!("[buddyx][updater] 失败留痕写盘失败（{stage:?}）：{error}");
    }
}

/// 第一段：查询最新发布。无更新也明确回 `upToDate`，不静默。
#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: State<'_, SettingsService>,
) -> Result<UpdateCheckResult, IpcError> {
    state.update.reset();
    let check_key = "ipc.error.updateCheckFailed";
    let updater = updater_builder(&app, &state)
        .build()
        .map_err(|error| updater_error(UpdateFailureStage::Check, check_key, error))?;
    let update = updater.check().await.map_err(|error| {
        let error = updater_error(UpdateFailureStage::Check, check_key, error);
        record_failure(&settings, UpdateFailureStage::Check);
        error
    })?;

    match update {
        None => Ok(UpdateCheckResult {
            status: UpdateAvailability::UpToDate,
            version: None,
            date: None,
            notes: None,
        }),
        Some(update) => {
            let result = UpdateCheckResult {
                status: UpdateAvailability::Available,
                version: Some(update.version.clone()),
                date: update.date.map(|date| date.to_string()),
                notes: update.body.clone(),
            };
            *state
                .update
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(update);
            Ok(result)
        }
    }
}

/// 第二段：只下载 + 验签，不安装。进度经 `Channel` 推 Started / Progress / Finished。
///
/// 取消走 oneshot + `tokio::select!`：丢弃下载 future 即中断 HTTP 流，前端
/// 收到命令的 `updateCancelled` 回 idle，不会误进 downloaded。
#[tauri::command]
pub async fn download_update(
    state: State<'_, AppState>,
    settings: State<'_, SettingsService>,
    on_event: Channel<UpdateDownloadEvent>,
) -> Result<(), IpcError> {
    let update = state
        .update
        .pending
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
        .ok_or_else(|| IpcError::contract_violation("ipc.error.updateNotChecked"))?;

    let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
    *state
        .update
        .cancel
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(cancel_tx);
    *state
        .update
        .downloaded
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;

    let downloaded = Arc::new(AtomicU64::new(0));
    let total: Arc<Mutex<Option<u64>>> = Arc::new(Mutex::new(None));
    let started = on_event.clone();
    let _ = started.send(UpdateDownloadEvent {
        kind: UpdateDownloadEventKind::Started,
        downloaded: 0,
        total: None,
    });

    let progress_channel = on_event.clone();
    let progress_value = Arc::clone(&downloaded);
    let progress_total = Arc::clone(&total);
    let mut on_chunk = move |chunk: usize, content_length: Option<u64>| {
        let value = progress_value.fetch_add(chunk as u64, Ordering::Relaxed);
        if content_length.is_some() {
            *progress_total
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = content_length;
        }
        let _ = progress_channel.send(UpdateDownloadEvent {
            kind: UpdateDownloadEventKind::Progress,
            downloaded: value,
            total: content_length,
        });
    };

    let finish_channel = on_event;
    let finish_value = Arc::clone(&downloaded);
    let finish_total = Arc::clone(&total);
    let on_finish = move || {
        let _ = finish_channel.send(UpdateDownloadEvent {
            kind: UpdateDownloadEventKind::Finished,
            downloaded: finish_value.load(Ordering::Relaxed),
            total: *finish_total
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        });
    };

    let outcome = tokio::select! {
        _ = cancel_rx => Err(IpcError::io_error("ipc.error.updateCancelled")),
        result = update.download(&mut on_chunk, on_finish) => result.map_err(|error| {
            updater_error(
                UpdateFailureStage::Download,
                "ipc.error.updateDownloadFailed",
                error,
            )
        }),
    };
    *state
        .update
        .cancel
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;

    match outcome {
        Ok(bytes) => {
            *state
                .update
                .downloaded
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(bytes);
            Ok(())
        }
        Err(error) => {
            if error.message_key != "ipc.error.updateCancelled"
                && !state.update.exiting.load(Ordering::SeqCst)
            {
                record_failure(&settings, UpdateFailureStage::Download);
            }
            Err(error)
        }
    }
}

/// 取消正在进行的下载：通知 `tokio::select!` 丢弃下载 future（中断 HTTP 流）。
/// 没有进行中的下载时返回契约错误，不让 UI 把「没取消成功」误当成成功。
#[tauri::command]
pub fn cancel_update_download(state: State<'_, AppState>) -> Result<(), IpcError> {
    let sender = state
        .update
        .cancel
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take()
        .ok_or_else(|| IpcError::contract_violation("ipc.error.updateNoDownload"))?;
    let _ = sender.send(());
    Ok(())
}

/// 第三段：用户点「安装」才调用。Windows 安装成功后本进程会强制退出，
/// 所以进入 installing 前必须拦住进行中的 Operation。
#[tauri::command]
pub fn install_update(
    state: State<'_, AppState>,
    settings: State<'_, SettingsService>,
) -> Result<(), IpcError> {
    if state.operations.has_active() {
        // 这是本次会话内可解除的前置条件，不是更新失败：不写 store，
        // 以免下次启动为一次「用户主动放弃」再提示一遍。
        return Err(IpcError::contract_violation(
            "ipc.error.updateOperationActive",
        ));
    }
    let update = state
        .update
        .pending
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
        .ok_or_else(|| IpcError::contract_violation("ipc.error.updateNotChecked"))?;
    let bytes = state
        .update
        .downloaded
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
        .ok_or_else(|| IpcError::contract_violation("ipc.error.updateNotDownloaded"))?;

    if let Err(error) = update.install(bytes) {
        let error = updater_error(
            UpdateFailureStage::Install,
            "ipc.error.updateInstallFailed",
            error,
        );
        if !state.update.exiting.load(Ordering::SeqCst) {
            record_failure(&settings, UpdateFailureStage::Install);
        }
        return Err(error);
    }
    Ok(())
}

/// 启动期读回并清除失败留痕：只提示一次（票 #198）。
#[tauri::command]
pub fn take_update_failure(settings: State<'_, SettingsService>) -> Option<UpdateFailure> {
    settings.take_update_failure()
}
