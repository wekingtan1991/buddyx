//! 覆盖撤销暂存区：磁盘备份目录，被覆盖的旧文件先移进来，撤销时再移回去。
//!
//! 生命周期（票 #12 定稿）：
//! - **会话内有效**：启动时 [`StagingArea::clear_session`] 清空整个目录，重启不恢复
//!   （与 ADR-0003 的 Undo Scope 一致——撤销栈也不跨重启）；
//! - **双上限**：100 项 / 512 MiB，先到为准，超出按 FIFO 淘汰最旧（与撤销栈 20 步
//!   溢出丢弃最旧同款语义）；
//! - **30 天兜底**：长会话里超过 30 天未被撤销的条目在下次检查时清理。
//!
//! 目录布局：`<root>/<sequence>/payload` + `<root>/<sequence>/meta.json`。
//! 路径只在本模块用 `std::path` 拼装；IPC 层只见 `staging_key`（纯序号字符串）。

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::contract::{EntryKind, STAGING_MAX_AGE_DAYS, STAGING_MAX_BYTES, STAGING_MAX_ITEMS};

use super::failures::{EntryFailure, classify};
use super::paths::{verbose_exists, verbose_metadata, verbose_path};

/// 暂存区在磁盘上的元数据文件（不跨 IPC，只本地持久化）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct BackupMeta {
    /// 原路径的展示名片段（不回传前端，供诊断与撤销改名用）。
    name: String,
    kind: EntryKind,
    /// 旧文件在被覆盖前的完整路径；撤销时据此决定移回哪里。
    original_path: PathBuf,
    /// 备份落地时刻（Unix 秒）。
    staged_at_unix: i64,
    /// 数据大小（文件为字节数，目录递归求和）。
    bytes: u64,
}

/// 单个备份的运行时描述。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedBackup {
    /// IPC/撤销栈里引用的不透明键（纯序号，不含路径）。
    pub key: String,
    pub name: String,
    pub kind: EntryKind,
    /// 原路径（撤销时移回这里），只在后端内部使用。
    pub original_path: PathBuf,
    /// 备份数据所在的目录。
    pub data_dir: PathBuf,
    pub bytes: u64,
}

/// 会话级暂存区。所有操作带进程内互斥，避免并发覆盖写坏元数据。
#[derive(Debug)]
pub struct StagingArea {
    root: PathBuf,
    state: Mutex<StagingState>,
}

/// 暂存区内部账本；持久化在 `<root>/ledger.json`。
#[derive(Debug, Default)]
struct StagingState {
    backups: Vec<BackupRecord>,
}

/// 账本里的一条：键 + 元数据 + 数据目录。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct BackupRecord {
    key: String,
    meta: BackupMeta,
    data_dir: PathBuf,
}

/// 暂存区对外可见的容量快照（供命令层/测试查询）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StagingUsage {
    pub items: u32,
    pub bytes: u64,
    pub max_items: u32,
    pub max_bytes: u64,
}

impl StagingArea {
    /// 用指定根目录构造暂存区；目录不存在时创建。
    pub fn with_root(root: PathBuf) -> Result<Self, EntryFailure> {
        std::fs::create_dir_all(verbose_path(&root)).map_err(|error| classify(&error, &root))?;
        let area = Self {
            root,
            state: Mutex::new(StagingState::default()),
        };
        area.load_ledger();
        Ok(area)
    }

    /// 默认根：`%LOCALAPPDATA%\buddyx\staging`；取不到环境变量时退回临时目录。
    pub fn default_root() -> PathBuf {
        #[cfg(windows)]
        {
            if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                return PathBuf::from(local).join("buddyx").join("staging");
            }
        }
        std::env::temp_dir().join("buddyx-staging")
    }

    /// 启动/测试时清空上一会话残留（会话内语义）。
    pub fn clear_session(&self) -> Result<(), EntryFailure> {
        let entries = std::fs::read_dir(verbose_path(&self.root))
            .map_err(|error| classify(&error, &self.root))?;
        for entry in entries.flatten() {
            let path = entry.path();
            let result = if path.is_dir() {
                std::fs::remove_dir_all(verbose_path(&path))
            } else {
                std::fs::remove_file(verbose_path(&path))
            };
            if let Err(error) = result {
                // 清理失败只留诊断：暂存区是增益设施，不能让应用启动失败。
                eprintln!("[buddyx][staging] clear failed: {error:?}");
            }
        }
        *self.lock_state() = StagingState::default();
        Ok(())
    }

    /// 把一个即将被覆盖的旧条目移入暂存区，返回备份句柄。
    ///
    /// `key` 由调用方给（通常是 `operation_id#index`），重复 key 视为契约违规，
    /// 由调用方保证唯一。落盘失败时不修改账本，调用方应放弃本次覆盖。
    pub fn stage(
        &self,
        key: &str,
        path: &Path,
        name: &str,
        kind: EntryKind,
    ) -> Result<StagedBackup, EntryFailure> {
        if !verbose_exists(path) {
            return Err(EntryFailure::source_missing());
        }

        let bytes = directory_size(path).map_err(|error| classify(&error, path))?;
        let data_dir = self.root.join(key);
        std::fs::create_dir_all(verbose_path(&data_dir))
            .map_err(|error| classify(&error, &data_dir))?;
        let payload = data_dir.join("payload");

        move_entry_internal(path, &payload).map_err(|error| classify(&error, path))?;

        let meta = BackupMeta {
            name: name.to_owned(),
            kind,
            original_path: path.to_path_buf(),
            staged_at_unix: unix_seconds(SystemTime::now()),
            bytes,
        };
        self.write_meta(&data_dir, &meta)?;

        let backup = StagedBackup {
            key: key.to_owned(),
            name: name.to_owned(),
            kind,
            original_path: path.to_path_buf(),
            data_dir: data_dir.clone(),
            bytes,
        };
        {
            let mut state = self.lock_state();
            state.backups.push(BackupRecord {
                key: key.to_owned(),
                meta,
                data_dir,
            });
        }

        self.enforce_limits();
        Ok(backup)
    }

    /// 撤销覆盖：把备份移回 `destination`（调用方已处理冲突改名）。
    ///
    /// 备份不存在（被上限挤出 / 会话重启清空）时返回 [`EntryFailure::not_in_staging`]。
    pub fn restore(&self, key: &str, destination: &Path) -> Result<(), EntryFailure> {
        let record = {
            let state = self.lock_state();
            state
                .backups
                .iter()
                .find(|backup| backup.key == key)
                .cloned()
                .ok_or_else(EntryFailure::not_in_staging)?
        };
        let payload = record.data_dir.join("payload");
        if !verbose_exists(&payload) {
            return Err(EntryFailure::not_in_staging());
        }
        move_entry_internal(&payload, destination)
            .map_err(|error| classify(&error, destination))?;
        self.discard(key);
        Ok(())
    }

    /// 丢弃单个备份（撤销步被挤出 20 步栈时同步调用）。
    pub fn discard(&self, key: &str) {
        let mut state = self.lock_state();
        if let Some(position) = state.backups.iter().position(|backup| backup.key == key) {
            let record = state.backups.remove(position);
            if let Err(error) = std::fs::remove_dir_all(verbose_path(&record.data_dir)) {
                eprintln!("[buddyx][staging] discard failed: {error:?}");
            }
            self.save_ledger(&state);
        }
    }

    /// 当前占用量。
    pub fn usage(&self) -> StagingUsage {
        let state = self.lock_state();
        let bytes = state.backups.iter().map(|backup| backup.meta.bytes).sum();
        StagingUsage {
            items: u32::try_from(state.backups.len()).unwrap_or(u32::MAX),
            bytes,
            max_items: STAGING_MAX_ITEMS,
            max_bytes: STAGING_MAX_BYTES,
        }
    }

    /// 按 FIFO + 超期淘汰，直到满足双上限。
    fn enforce_limits(&self) {
        let mut state = self.lock_state();
        let now = unix_seconds(SystemTime::now());
        let expiry_cutoff =
            now.saturating_sub(i64::try_from(STAGING_MAX_AGE_DAYS).unwrap_or(i64::MAX) * 86_400);

        let initial: Vec<BackupRecord> = state.backups.to_vec();
        let mut remove_keys = std::collections::HashSet::new();

        // 30 天兜底：长会话里早该清掉的备份。
        for backup in &initial {
            if backup.meta.staged_at_unix < expiry_cutoff {
                remove_keys.insert(backup.key.clone());
            }
        }

        // 双上限：按插入顺序（FIFO）淘汰最旧，直到条目数与字节都合规。
        let mut items = initial.len() as u64 - remove_keys.len() as u64;
        let mut bytes: u64 = initial
            .iter()
            .filter(|backup| !remove_keys.contains(&backup.key))
            .map(|backup| backup.meta.bytes)
            .sum();
        for backup in &initial {
            if items <= STAGING_MAX_ITEMS as u64 && bytes <= STAGING_MAX_BYTES {
                break;
            }
            if remove_keys.insert(backup.key.clone()) {
                items = items.saturating_sub(1);
                bytes = bytes.saturating_sub(backup.meta.bytes);
            }
        }

        if remove_keys.is_empty() {
            return;
        }
        state
            .backups
            .retain(|backup| !remove_keys.contains(&backup.key));
        for backup in initial
            .iter()
            .filter(|backup| remove_keys.contains(&backup.key))
        {
            if let Err(error) = std::fs::remove_dir_all(verbose_path(&backup.data_dir)) {
                eprintln!("[buddyx][staging] evict failed: {error:?}");
            }
        }
        self.save_ledger(&state);
    }

    fn write_meta(&self, data_dir: &Path, meta: &BackupMeta) -> Result<(), EntryFailure> {
        let text = serde_json::to_string(meta).map_err(|error| {
            eprintln!("[buddyx][staging] serialize meta failed: {error:?}");
            EntryFailure::new(
                crate::contract::FailureKind::IoError,
                "ipc.error.operation.ioError",
            )
        })?;
        std::fs::write(verbose_path(&data_dir.join("meta.json")), text)
            .map_err(|error| classify(&error, data_dir))
    }

    fn load_ledger(&self) {
        // 账本文件本身被 clear_session 删掉；这里只在「目录已存在且账本还在」时
        // 恢复（进程内重建 StagingArea 的测试场景）。生产启动走 clear_session。
        let ledger = self.root.join("ledger.json");
        let Ok(text) = std::fs::read_to_string(verbose_path(&ledger)) else {
            return;
        };
        let Ok(records) = serde_json::from_str::<Vec<BackupRecord>>(&text) else {
            eprintln!("[buddyx][staging] ledger unreadable, starting empty");
            return;
        };
        *self.lock_state() = StagingState { backups: records };
    }

    fn save_ledger(&self, state: &StagingState) {
        let text = serde_json::to_string(&state.backups).unwrap_or_else(|error| {
            eprintln!("[buddyx][staging] serialize ledger failed: {error:?}");
            "[]".to_owned()
        });
        let ledger = self.root.join("ledger.json");
        if let Err(error) = std::fs::write(verbose_path(&ledger), text) {
            eprintln!("[buddyx][staging] write ledger failed: {error:?}");
        }
    }

    fn lock_state(&self) -> MutexGuard<'_, StagingState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// 目录大小递归求和；文件直接取元数据长度。
fn directory_size(path: &Path) -> std::io::Result<u64> {
    let meta = verbose_metadata(path)?;
    if !meta.is_dir() {
        return Ok(meta.len());
    }
    let mut total = 0u64;
    for entry in std::fs::read_dir(verbose_path(path))? {
        let entry = entry?;
        total = total.saturating_add(directory_size(&entry.path())?);
    }
    Ok(total)
}

/// 同盘 rename 原子移动，跨盘回退复制 + 删除。
fn move_entry_internal(source: &Path, destination: &Path) -> std::io::Result<()> {
    let meta = verbose_metadata(source)?;
    if let Some(parent) = destination.parent() {
        std::fs::create_dir_all(verbose_path(parent))?;
    }
    match std::fs::rename(verbose_path(source), verbose_path(destination)) {
        Ok(()) => Ok(()),
        Err(error) if is_cross_device(&error) => {
            if meta.is_dir() {
                copy_dir_internal(source, destination)?;
                std::fs::remove_dir_all(verbose_path(source))
            } else {
                std::fs::copy(verbose_path(source), verbose_path(destination))?;
                std::fs::remove_file(verbose_path(source))
            }
        }
        Err(error) => Err(error),
    }
}

fn copy_dir_internal(source: &Path, destination: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(verbose_path(destination))?;
    for entry in std::fs::read_dir(verbose_path(source))? {
        let entry = entry?;
        let child_destination = destination.join(entry.file_name());
        let meta = entry.metadata()?;
        if meta.is_dir() {
            copy_dir_internal(&entry.path(), &child_destination)?;
        } else {
            std::fs::copy(
                verbose_path(&entry.path()),
                verbose_path(&child_destination),
            )?;
        }
    }
    Ok(())
}

#[cfg(windows)]
fn is_cross_device(error: &std::io::Error) -> bool {
    error.raw_os_error() == Some(17)
}

#[cfg(not(windows))]
fn is_cross_device(_error: &std::io::Error) -> bool {
    false
}

fn unix_seconds(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .map(|since| since.as_secs() as i64)
        .unwrap_or_else(|before| -(before.duration().as_secs() as i64))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn area() -> (tempfile::TempDir, StagingArea) {
        let dir = tempfile::tempdir().expect("临时目录");
        let area = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
        (dir, area)
    }

    #[test]
    fn staged_file_is_moved_out_of_the_original_path() {
        let (dir, area) = area();
        let file = dir.path().join("旧文件.txt");
        std::fs::write(&file, b"old content").expect("写入夹具");

        let backup = area
            .stage("op-1#0", &file, "旧文件.txt", EntryKind::File)
            .expect("暂存成功");

        assert!(!file.exists(), "旧文件必须移出原位，才能安全覆盖");
        assert_eq!(backup.key, "op-1#0");
        assert_eq!(backup.bytes, 11);
        assert_eq!(area.usage().items, 1);
        assert!(backup.data_dir.join("payload").exists());
    }

    #[test]
    fn restore_moves_the_backup_back_and_clears_the_slot() {
        let (dir, area) = area();
        let file = dir.path().join("旧文件.txt");
        std::fs::write(&file, b"old").expect("写入夹具");
        area.stage("op-2#0", &file, "旧文件.txt", EntryKind::File)
            .expect("暂存成功");

        // 模拟新文件已覆盖原位。
        std::fs::write(&file, b"new").expect("新文件");
        let destination = dir.path().join("旧文件 (冲突恢复).txt");
        area.restore("op-2#0", &destination).expect("还原成功");

        assert_eq!(std::fs::read(&destination).unwrap(), b"old");
        assert_eq!(std::fs::read(&file).unwrap(), b"new", "新文件不得被覆盖");
        assert_eq!(area.usage().items, 0);
    }

    #[test]
    fn restoring_an_unknown_key_reports_not_in_staging() {
        let (_dir, area) = area();
        let destination = std::env::temp_dir().join("buddyx-never-written.txt");
        let failure = area
            .restore("missing", &destination)
            .expect_err("未知 key 必须失败");
        assert_eq!(
            failure.message_key, "ipc.error.operation.notInStaging",
            "失败分类必须是暂存区缺失"
        );
    }

    #[test]
    fn clear_session_removes_every_backup() {
        let (dir, area) = area();
        let file = dir.path().join("x.txt");
        std::fs::write(&file, b"x").expect("写入夹具");
        area.stage("op-3#0", &file, "x.txt", EntryKind::File)
            .expect("暂存成功");

        area.clear_session().expect("清空成功");

        assert_eq!(area.usage().items, 0);
        assert!(!dir.path().join("staging").join("op-3#0").exists());
    }

    #[test]
    fn usage_reports_the_agreed_limits() {
        let (_dir, area) = area();
        let usage = area.usage();
        assert_eq!(usage.max_items, STAGING_MAX_ITEMS);
        assert_eq!(usage.max_bytes, STAGING_MAX_BYTES);
    }
}
