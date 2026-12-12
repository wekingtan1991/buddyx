//! 覆盖撤销暂存区：磁盘备份目录，被覆盖的旧文件先移进来，撤销时再移回去。
//!
//! 生命周期（票 #12 定稿，票 #133 按进程隔离修订）：
//! - **会话内有效且按进程隔离**：默认根为 `<base>/<session-id>`，session-id 是
//!   `s-<pid>-<启动毫秒>`；启动时 [`StagingArea::clear_session`] 只清理**无活跃进程
//!   持有**且早于本次会话的其它残留会话目录，自己的根不动——多实例并存时第二实例
//!   启动不得销毁第一实例的撤销备份（与 ADR-0003 的 Undo Scope 一致）；
//! - **双上限**：100 项 / 512 MiB，先到为准，超出按 FIFO 淘汰最旧（与撤销栈 20 步
//!   溢出丢弃最旧同款语义）；
//! - **30 天兜底**：会话目录的账本里超过 30 天未被撤销的条目在下次检查时清理；
//!   其它会话目录超过 30 天也在下次启动清理时一并删除。
//!
//! 目录布局：`<base>/<session-id>/<sequence>/payload` +
//! `<base>/<session-id>/<sequence>/meta.json` + `<base>/<session-id>/ledger.json`。
//! 路径只在本模块用 `std::path` 拼装；IPC 层只见 `staging_key`（纯序号字符串）。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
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

/// 备份被移出账本时的通知回调（票 #69）：参数是被淘汰的 key。
///
/// 撤销栈持有这些 key 的引用；暂存区淘汰备份时必须反向通知它摘除或降级
/// 对应撤销步，否则 `can_undo` 会虚报，撤销时才报 `NOT_IN_STAGING`。
pub type EvictHook = Arc<dyn Fn(&[String]) + Send + Sync>;

/// 本进程的会话目录名，进程内只生成一次（票 #133）。
static SESSION_ID: OnceLock<String> = OnceLock::new();

/// 返回本进程的会话目录名：`s-<pid>-<启动毫秒十六进制>`。
///
/// pid 与时间戳同时在进程启动后固定，避免同机多实例共用同一个暂存根；
/// 即使 pid 被复用，启动时间戳也能区分前后两个进程。
pub fn current_session_id() -> &'static str {
    SESSION_ID.get_or_init(|| {
        format!(
            "s-{}-{:016x}",
            std::process::id(),
            unix_millis(SystemTime::now())
        )
    })
}

/// 在给定基目录下生成本进程的暂存根；供默认根与自定义基目录共用。
pub fn session_root_in(base_root: &Path) -> PathBuf {
    base_root.join(current_session_id())
}

/// 会话级暂存区。所有操作带进程内互斥，避免并发覆盖写坏元数据。
pub struct StagingArea {
    root: PathBuf,
    /// 会话目录名（默认根的最后一段），启动清理时用它跳过自己。
    session_id: String,
    /// 本会话的启动时刻（Unix 毫秒），从目录名解析或构造时采样。
    started_at_ms: u64,
    /// `false` = 暂存区不可用（目录创建失败）。此时 stage 直接报错、
    /// restore 报 `NOT_IN_STAGING`，应用照常启动（票 #69 第 7 项）。
    enabled: bool,
    state: Mutex<StagingState>,
    /// 淘汰通知；在锁外调用，避免和撤销栈的 evict 钩子形成反向锁序。
    on_evict: Mutex<Option<EvictHook>>,
}

impl std::fmt::Debug for StagingArea {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let items = self
            .state
            .try_lock()
            .map(|state| state.backups.len())
            .unwrap_or(0);
        formatter
            .debug_struct("StagingArea")
            .field("root", &self.root)
            .field("enabled", &self.enabled)
            .field("items", &items)
            .finish()
    }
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
    /// 用指定会话根目录构造暂存区；目录不存在时创建。
    ///
    /// 根目录的最后一段应当是 `s-<pid>-<启动毫秒>`（生产路径见
    /// [`default_root`](Self::default_root)）；其它名字只用于测试夹具，
    /// 启动时按构造时刻作为本会话时间。
    pub fn with_root(root: PathBuf) -> Result<Self, EntryFailure> {
        std::fs::create_dir_all(verbose_path(&root)).map_err(|error| classify(&error, &root))?;
        let session_id = root
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let started_at_ms =
            parse_session_start_ms(&session_id).unwrap_or_else(|| unix_millis(SystemTime::now()));
        let area = Self {
            root,
            session_id,
            started_at_ms,
            enabled: true,
            state: Mutex::new(StagingState::default()),
            on_evict: Mutex::new(None),
        };
        area.load_ledger();
        Ok(area)
    }

    /// 不可用暂存区：目录建不出来时的降级形态（票 #69 第 7 项）。
    ///
    /// 覆盖操作照常执行，但不再有备份——命令层会把它标成 `undoDegraded`。
    /// 宁可明示不可撤销，也不能让应用启动 panic。
    pub fn disabled() -> Self {
        Self {
            root: PathBuf::new(),
            session_id: String::new(),
            started_at_ms: unix_millis(SystemTime::now()),
            enabled: false,
            state: Mutex::new(StagingState::default()),
            on_evict: Mutex::new(None),
        }
    }

    /// 暂存区是否可用；不可用时执行器照常覆盖但整步降级为不可撤销。
    pub fn is_available(&self) -> bool {
        self.enabled
    }

    /// 注册淘汰回调；重复调用以最后一次为准。
    pub fn set_evict_hook(&self, hook: EvictHook) {
        *self.lock_evict_hook() = Some(hook);
    }

    /// 预估一个待暂存条目的字节数（文件取元数据长度，目录递归求和）。
    ///
    /// 执行器在 [`stage`](Self::stage) 之前用它做容量预算：单项超上限或
    /// 累计将超上限时不再暂存，整步降级（票 #69 第 1 项）。
    pub fn measure(path: &Path) -> Result<u64, EntryFailure> {
        directory_size(path).map_err(|error| classify(&error, path))
    }

    /// 默认根：`<base>/<session-id>`，base 为 `%LOCALAPPDATA%\buddyx\staging`
    /// （取不到环境变量时退回临时目录），session-id 包含 pid 与启动时间戳（票 #133）。
    pub fn default_root() -> PathBuf {
        session_root_in(&Self::default_base_root())
    }

    /// 所有会话目录的共同父目录；只在本模块与测试夹具里使用。
    fn default_base_root() -> PathBuf {
        #[cfg(windows)]
        {
            if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                return PathBuf::from(local).join("buddyx").join("staging");
            }
        }
        std::env::temp_dir().join("buddyx-staging")
    }

    /// 启动时清理其它进程留下的残留会话目录（票 #133）。
    ///
    /// 只删除满足全部条件的目录：名字是本模块的会话 id、持有者进程已退出、
    /// 且启动早于本次会话（或已超过 30 天兜底）。当前会话目录及其账本/备份
    /// 原样保留——多实例并存时别的实例不能清掉本进程仍可撤销的备份。
    pub fn clear_session(&self) -> Result<(), EntryFailure> {
        if !self.enabled {
            return Ok(());
        }
        let Some(base) = self.root.parent() else {
            return Ok(());
        };
        let entries =
            std::fs::read_dir(verbose_path(base)).map_err(|error| classify(&error, base))?;
        let now_ms = unix_millis(SystemTime::now());
        let stale_cutoff_ms =
            now_ms.saturating_sub(STAGING_MAX_AGE_DAYS.saturating_mul(86_400_000));
        let mut removed = 0usize;
        for entry in entries.flatten() {
            let path = entry.path();
            if path == self.root || !path.is_dir() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if name == self.session_id {
                continue;
            }
            let Some(session_ms) = parse_session_start_ms(name) else {
                // 非会话目录不属于暂存区，绝不碰。
                continue;
            };
            if session_owner_is_active(name) {
                continue;
            }
            let modified_ms = entry
                .metadata()
                .ok()
                .and_then(|meta| meta.modified().ok())
                .map(unix_millis);
            let stale =
                session_ms < stale_cutoff_ms || modified_ms.is_some_and(|ms| ms < stale_cutoff_ms);
            if session_ms >= self.started_at_ms && !stale {
                continue;
            }
            if let Err(error) = std::fs::remove_dir_all(verbose_path(&path)) {
                // 清理失败只留诊断：暂存区是增益设施，不能让应用启动失败。
                buddyx_diag!("[buddyx][staging] clear session dir failed: {error:?}");
            } else {
                removed += 1;
            }
        }
        if removed > 0 {
            buddyx_diag!("[buddyx][staging] discarded {removed} stale staging session(s)");
        }
        // 当前会话的账本不动；这里只跑本会话内的 30 天超期与容量检查。
        self.enforce_limits();
        Ok(())
    }

    /// 把一个即将被覆盖的旧条目移入暂存区，返回备份句柄。
    ///
    /// `key` 由调用方给（通常是 `operation_id#index`），重复 key 视为契约违规，
    /// 由调用方保证唯一。落盘失败时不修改账本，调用方应放弃本次覆盖。
    ///
    /// 失败语义是「什么都没发生」（票 #69 第 4 项）：`write_meta` 失败时
    /// 尽力把旧文件移回原位并清掉数据目录；移不回去则登记孤儿并输出诊断，
    /// 绝不让旧文件悬在暂存区却无人知晓。
    pub fn stage(
        &self,
        key: &str,
        path: &Path,
        name: &str,
        kind: EntryKind,
    ) -> Result<StagedBackup, EntryFailure> {
        if !self.enabled {
            return Err(staging_unavailable());
        }
        if !verbose_exists(path) {
            return Err(EntryFailure::source_missing());
        }

        let bytes = directory_size(path).map_err(|error| classify(&error, path))?;
        // 单条超过暂存上限：不移动旧文件，让调用方按「无备份」处理。
        // 必须挡在 move 之前——否则旧文件会被 enforce_limits 当作最旧项
        // 淘汰，而新文件还没开始写（票 #69 第 1 项）。
        if bytes > STAGING_MAX_BYTES {
            return Err(EntryFailure::new(
                crate::contract::FailureKind::IoError,
                "ipc.error.operation.ioError",
            ));
        }
        let data_dir = self.root.join(key);
        std::fs::create_dir_all(verbose_path(&data_dir))
            .map_err(|error| classify(&error, &data_dir))?;
        let payload = data_dir.join("payload");

        if let Err(error) = move_entry_internal(path, &payload) {
            // 旧文件没动，清掉刚建的空目录，保持「失败即无副作用」。
            let _ = std::fs::remove_dir_all(verbose_path(&data_dir));
            return Err(classify(&error, path));
        }

        let meta = BackupMeta {
            name: name.to_owned(),
            kind,
            original_path: path.to_path_buf(),
            staged_at_unix: unix_seconds(SystemTime::now()),
            bytes,
        };
        if let Err(error) = self.write_meta(&data_dir, &meta) {
            self.roll_back_stage(key, &payload, path, &data_dir, meta);
            return Err(error);
        }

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

    /// `write_meta` 失败后的补偿：把 payload 移回原位，清掉数据目录。
    ///
    /// 移不回去（原位被外部占用等）时把孤儿登记进账本并输出诊断——
    /// 下次启动 `clear_session` 删除之前会打印遗留数量，不做静默删除。
    fn roll_back_stage(
        &self,
        key: &str,
        payload: &Path,
        original: &Path,
        data_dir: &Path,
        meta: BackupMeta,
    ) {
        match move_entry_internal(payload, original) {
            Ok(()) => {
                let _ = std::fs::remove_dir_all(verbose_path(data_dir));
            }
            Err(error) => {
                buddyx_diag!(
                    "[buddyx][staging] meta write failed and rollback failed: \
                     key={key} error={error:?} original={}",
                    original.display()
                );
                let mut state = self.lock_state();
                state.backups.push(BackupRecord {
                    key: key.to_owned(),
                    meta,
                    data_dir: data_dir.to_path_buf(),
                });
                self.save_ledger(&state);
            }
        }
    }

    /// 撤销覆盖：把备份移回 `destination`（调用方已处理冲突改名）。
    ///
    /// 备份不存在（被上限挤出 / 换到别的会话根）时返回 [`EntryFailure::not_in_staging`]。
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
                buddyx_diag!("[buddyx][staging] discard failed: {error:?}");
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
    ///
    /// 淘汰分两步：先在锁内更新账本，再在锁外通知撤销栈并删磁盘。通知不能
    /// 持有暂存区锁——撤销栈的 evict 钩子会回头调 `discard`，锁序会反过来。
    fn enforce_limits(&self) {
        if !self.enabled {
            return;
        }
        let (evicted_keys, removed) = {
            let mut state = self.lock_state();
            let now = unix_seconds(SystemTime::now());
            let expiry_cutoff = now
                .saturating_sub(i64::try_from(STAGING_MAX_AGE_DAYS).unwrap_or(i64::MAX) * 86_400);

            let initial: Vec<BackupRecord> = state.backups.to_vec();
            let mut remove_keys = std::collections::HashSet::new();

            // 30 天兜底：长会话里早该清掉的备份，走与 FIFO 相同的通知路径。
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
            self.save_ledger(&state);
            let removed: Vec<BackupRecord> = initial
                .into_iter()
                .filter(|backup| remove_keys.contains(&backup.key))
                .collect();
            (remove_keys.into_iter().collect::<Vec<_>>(), removed)
        };

        // 先摘除/降级撤销栈里的引用，再删磁盘：任何时刻都不给前端
        // 「可撤销但备份已没」的中间状态。
        if let Some(hook) = self.lock_evict_hook().as_ref() {
            hook(&evicted_keys);
        }
        for backup in removed {
            if let Err(error) = std::fs::remove_dir_all(verbose_path(&backup.data_dir)) {
                buddyx_diag!("[buddyx][staging] evict failed: {error:?}");
            }
        }
    }

    fn write_meta(&self, data_dir: &Path, meta: &BackupMeta) -> Result<(), EntryFailure> {
        let text = serde_json::to_string(meta).map_err(|error| {
            buddyx_diag!("[buddyx][staging] serialize meta failed: {error:?}");
            EntryFailure::new(
                crate::contract::FailureKind::IoError,
                "ipc.error.operation.ioError",
            )
        })?;
        std::fs::write(verbose_path(&data_dir.join("meta.json")), text)
            .map_err(|error| classify(&error, data_dir))
    }

    fn load_ledger(&self) {
        if !self.enabled {
            return;
        }
        // 账本在自己的会话目录里，clear_session 不碰它；这里只在「目录已存在且
        // 账本还在」时恢复（进程内重建 StagingArea 的测试场景）。
        let ledger = self.root.join("ledger.json");
        let Ok(text) = std::fs::read_to_string(verbose_path(&ledger)) else {
            return;
        };
        let Ok(records) = serde_json::from_str::<Vec<BackupRecord>>(&text) else {
            buddyx_diag!("[buddyx][staging] ledger unreadable, starting empty");
            return;
        };
        *self.lock_state() = StagingState { backups: records };
    }

    fn save_ledger(&self, state: &StagingState) {
        let text = serde_json::to_string(&state.backups).unwrap_or_else(|error| {
            buddyx_diag!("[buddyx][staging] serialize ledger failed: {error:?}");
            "[]".to_owned()
        });
        let ledger = self.root.join("ledger.json");
        if let Err(error) = std::fs::write(verbose_path(&ledger), text) {
            buddyx_diag!("[buddyx][staging] write ledger failed: {error:?}");
        }
    }

    fn lock_state(&self) -> MutexGuard<'_, StagingState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_evict_hook(&self) -> MutexGuard<'_, Option<EvictHook>> {
        self.on_evict
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// 暂存区不可用时的统一错误：覆盖照常进行，但没有备份可撤销。
fn staging_unavailable() -> EntryFailure {
    EntryFailure::new(
        crate::contract::FailureKind::IoError,
        "ipc.error.operation.stagingUnavailable",
    )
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

/// 会话目录名里的启动时刻（Unix 毫秒）；不是本模块的会话 id 则返回 `None`。
fn parse_session_start_ms(session_id: &str) -> Option<u64> {
    let rest = session_id.strip_prefix("s-")?;
    let (_, stamp) = rest.rsplit_once('-')?;
    u64::from_str_radix(stamp, 16).ok()
}

/// 会话目录名里的 pid；用于判定持有者进程是否还在。
fn parse_session_pid(session_id: &str) -> Option<u32> {
    let rest = session_id.strip_prefix("s-")?;
    let (pid, _) = rest.split_once('-')?;
    pid.parse().ok()
}

/// 会话目录是否仍由活着的进程持有（票 #133 的多实例并存守卫）。
///
/// 只按 pid 判活会误中 pid 复用，因而再比对进程创建时间与目录名里的启动时刻。
#[cfg(windows)]
fn session_owner_is_active(session_id: &str) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let Some(pid) = parse_session_pid(session_id) else {
        return false;
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return false;
        }
        let zero = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
        let queried =
            GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0;
        let _ = CloseHandle(handle);
        if !queried {
            // 查不到创建时间时保守判作仍在运行：宁可少清，不误删可用备份。
            return true;
        }
        let Some(session_ms) = parse_session_start_ms(session_id) else {
            return true;
        };
        // 会话 id 的采样一定不早于进程创建；若创建时间明显晚于采样，
        // 说明 pid 已被别的进程复用，不能据此认定旧会话还活着。
        // 留 60 秒容差覆盖慢启动下采样与创建之间的间隔。
        filetime_to_unix_millis(&created) <= session_ms.saturating_add(60_000)
    }
}

#[cfg(not(windows))]
fn session_owner_is_active(_session_id: &str) -> bool {
    // 应用只支持 Windows；其它平台保守地不清理别的会话目录。
    true
}

#[cfg(windows)]
fn filetime_to_unix_millis(time: &windows_sys::Win32::Foundation::FILETIME) -> u64 {
    let ticks = ((time.dwHighDateTime as u64) << 32) | time.dwLowDateTime as u64;
    ticks
        .checked_div(10_000)
        .unwrap_or(0)
        .saturating_sub(11_644_473_600_000)
}

fn unix_millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(|since| since.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn area() -> (tempfile::TempDir, StagingArea) {
        let dir = tempfile::tempdir().expect("临时目录");
        let area = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
        (dir, area)
    }

    fn session_area(base: &Path, pid: u32, started_ms: u64) -> StagingArea {
        let id = format!("s-{pid}-{started_ms:016x}");
        StagingArea::with_root(base.join(id)).expect("会话暂存区")
    }

    fn live_session_ms() -> u64 {
        let stamp = current_session_id()
            .rsplit_once('-')
            .map(|(_, stamp)| stamp)
            .expect("会话 id 带时间戳");
        u64::from_str_radix(stamp, 16).expect("十六进制毫秒")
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
    fn clear_session_removes_older_inactive_session_dirs_but_keeps_the_current_one() {
        let dir = tempfile::tempdir().expect("临时目录");
        let now = unix_millis(SystemTime::now());
        let dead_pid = u32::MAX - 1;
        let older = session_area(dir.path(), dead_pid, now - 60_000);
        let newer = session_area(dir.path(), dead_pid, now + 60_000);
        let current = session_area(dir.path(), std::process::id(), now);

        let old_file = dir.path().join("old.txt");
        std::fs::write(&old_file, b"old").expect("夹具");
        older
            .stage("old#0", &old_file, "old.txt", EntryKind::File)
            .expect("暂存");
        let current_file = dir.path().join("current.txt");
        std::fs::write(&current_file, b"keep").expect("夹具");
        current
            .stage("keep#0", &current_file, "current.txt", EntryKind::File)
            .expect("暂存");

        current.clear_session().expect("清理成功");

        assert!(!older.root.exists(), "早于本次会话的残留目录必须清掉");
        assert!(newer.root.exists(), "晚于本次会话的目录不能清掉");
        assert_eq!(current.usage().items, 1, "本会话备份不能被清掉");
        assert!(current.root.join("keep#0").join("payload").exists());
    }

    #[test]
    fn clear_session_keeps_other_session_dirs_still_owned_by_a_live_process() {
        let dir = tempfile::tempdir().expect("临时目录");
        let live_pid = std::process::id();
        let started = live_session_ms();
        let other = session_area(dir.path(), live_pid, started);
        let current = session_area(dir.path(), live_pid, started + 1_000);

        current.clear_session().expect("清理成功");

        assert!(other.root.exists(), "别的实例还活着时不能删它的备份");
    }

    #[test]
    fn clear_session_removes_session_dirs_older_than_thirty_days() {
        let dir = tempfile::tempdir().expect("临时目录");
        let now = unix_millis(SystemTime::now());
        let month_ms = STAGING_MAX_AGE_DAYS.saturating_mul(86_400_000);
        // 当前会话更老，单靠「早于本次会话」判不出；必须走 30 天兜底。
        let current = session_area(dir.path(), u32::MAX - 2, now.saturating_sub(month_ms * 2));
        let stale = session_area(
            dir.path(),
            u32::MAX - 1,
            now.saturating_sub(month_ms + 60_000),
        );

        current.clear_session().expect("清理成功");

        assert!(!stale.root.exists(), "超 30 天的会话目录必须有兜底清理路径");
    }

    #[test]
    fn usage_reports_the_agreed_limits() {
        let (_dir, area) = area();
        let usage = area.usage();
        assert_eq!(usage.max_items, STAGING_MAX_ITEMS);
        assert_eq!(usage.max_bytes, STAGING_MAX_BYTES);
    }

    #[test]
    fn disabled_area_reports_errors_without_moving_the_file() {
        let area = StagingArea::disabled();
        assert!(!area.is_available());
        assert_eq!(area.usage().items, 0);

        let dir = tempfile::tempdir().expect("临时目录");
        let file = dir.path().join("x.txt");
        std::fs::write(&file, b"old").expect("夹具");

        let failure = area
            .stage("op#0", &file, "x.txt", EntryKind::File)
            .expect_err("不可用暂存区必须报错");
        assert_eq!(
            failure.message_key,
            "ipc.error.operation.stagingUnavailable"
        );
        assert!(file.exists(), "不可用暂存区不得移动文件");

        let restore = area
            .restore("op#0", &dir.path().join("target.txt"))
            .expect_err("不可用暂存区没有备份");
        assert_eq!(restore.message_key, "ipc.error.operation.notInStaging");
        area.clear_session().expect("清空应是无操作");
    }

    #[test]
    fn meta_write_failure_puts_the_old_file_back_in_place() {
        let dir = tempfile::tempdir().expect("临时目录");
        let staging_root = dir.path().join("staging");
        let area = StagingArea::with_root(staging_root.clone()).expect("暂存区");
        let file = dir.path().join("x.txt");
        std::fs::write(&file, b"old").expect("夹具");

        // 用同名目录占住 meta.json：rename 能成功，写账本必然失败。
        let data_dir = staging_root.join("op#0");
        std::fs::create_dir_all(data_dir.join("meta.json")).expect("占位目录");

        area.stage("op#0", &file, "x.txt", EntryKind::File)
            .expect_err("写账本必须失败");

        assert!(file.exists(), "旧文件必须回到原位");
        assert_eq!(std::fs::read(&file).unwrap(), b"old");
        assert_eq!(area.usage().items, 0, "失败不得进账本");
        assert!(!data_dir.exists(), "失败后不得留下数据目录");
    }

    #[test]
    fn evicting_a_backup_notifies_the_registered_hook() {
        let dir = tempfile::tempdir().expect("临时目录");
        let area = StagingArea::with_root(dir.path().join("staging")).expect("暂存区");
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&seen);
        area.set_evict_hook(Arc::new(move |keys| {
            sink.lock().expect("测试锁").extend(keys.iter().cloned());
        }));

        let file = dir.path().join("victim.txt");
        for index in 0..=STAGING_MAX_ITEMS {
            std::fs::write(&file, format!("v{index}")).expect("夹具");
            area.stage(&format!("op#{index}"), &file, "victim.txt", EntryKind::File)
                .expect("暂存成功");
        }

        let seen = seen.lock().expect("测试锁");
        assert_eq!(seen.len(), 1, "只淘汰最旧的一条");
        assert_eq!(seen[0], "op#0");
    }

    #[test]
    fn a_single_item_above_the_byte_limit_is_rejected_before_moving() {
        let (dir, area) = area();
        let file = dir.path().join("huge.bin");
        let handle = std::fs::File::create(&file).expect("创建稀疏文件");
        handle.set_len(STAGING_MAX_BYTES + 1).expect("设置逻辑大小");
        drop(handle);

        let failure = area
            .stage("op-big", &file, "huge.bin", EntryKind::File)
            .expect_err("单条超上限必须拒绝");

        assert_eq!(failure.message_key, "ipc.error.operation.ioError");
        assert!(file.exists(), "拒绝时不得移动旧文件");
        assert_eq!(area.usage().items, 0);
    }
}
