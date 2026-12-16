//! 拖拽路径句柄注册表（票 #206）：路径进后端即句柄化，前端零路径。
//!
//! 外部拖入（票 #201）的路径由 `WindowEvent::DragDrop` 在 Rust 侧接住，注册成
//! 不透明句柄后才以摘要事件交到前端；落盘（`drop_paths`）时由本模块反查回真实
//! 路径并做指纹复核。对外拖出（票 #205 的 `start_drag`）将来同样从句柄取路径
//! 造 `CF_HDROP`——三条链路共用这一个注册表。
//!
//! 句柄天然是能力令牌：不在表内的句柄一律拒绝，前端拿不到、也伪造不出任意
//! 路径，越权操作在 Rust 侧就不可能发生。注册表按窗口隔离、容量有上界（LRU
//! 淘汰）；每个句柄带注册时的种类 / 大小 / 修改时间指纹，反查时路径已被改名
//! / 替换 / 删除的旧句柄判过期，绝不把新文件当旧文件操作。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::SystemTime;

use crate::contract::{
    DRAG_REGISTRY_CAPACITY, DRAG_SUMMARY_NAME_LIMIT, DragDropPosition, DragEffect, DragInSummary,
    EntryKind, IpcError,
};
use crate::fs::operations::ResolvedEntry;
use crate::fs::{mutations, paths, roots};

/// 拖入批次注册结果：句柄清单 + Rust 侧生成的摘要要素。
pub struct DragInBatch {
    pub handles: Vec<RegisteredHandle>,
    pub contains_directory: bool,
    pub cross_volume: bool,
}

/// 单个已注册的拖入条目；对外只暴露句柄与展示要素，路径绝不外发。
pub struct RegisteredHandle {
    pub handle: String,
    pub name: String,
    pub kind: EntryKind,
}

/// 表内登记：真实路径 + 指纹。种类在指纹里（注册时两者同源），不重复存。
#[derive(Clone)]
struct RegisteredPath {
    handle: String,
    path: PathBuf,
    name: String,
    fingerprint: DragFingerprint,
}

/// 注册时取一次、反查时重取比对的磁盘指纹。
///
/// 目录没有有意义的长度，记 `None`；种类由 `entry_kind_on_disk` 跟随链接判定，
/// 链接指向被替换时种类会变，指纹随之失配。
#[derive(Debug, Clone, PartialEq, Eq)]
struct DragFingerprint {
    kind: EntryKind,
    size: Option<u64>,
    modified: Option<SystemTime>,
}

impl DragFingerprint {
    fn capture(path: &Path, kind: EntryKind) -> Option<Self> {
        let metadata = std::fs::metadata(paths::verbose_path(path)).ok()?;
        Some(Self {
            kind,
            size: if metadata.is_dir() {
                None
            } else {
                Some(metadata.len())
            },
            modified: metadata.modified().ok(),
        })
    }
}

/// 拖拽路径句柄注册表：按窗口隔离，容量有界（LRU）。
pub struct DragPathRegistry {
    /// 窗口标签 → 该窗口的句柄表；队头是最近使用（注册与反查都会移到队头）。
    windows: Mutex<HashMap<String, Vec<RegisteredPath>>>,
    next_seq: AtomicU64,
}

impl DragPathRegistry {
    pub fn new() -> Self {
        Self {
            windows: Mutex::new(HashMap::new()),
            next_seq: AtomicU64::new(0),
        }
    }

    /// 注册一批拖入路径，返回对外句柄与摘要要素。
    ///
    /// 路径在拖放事件与注册之间消失（竞态）或读不出元数据的条目直接跳过并
    /// 留诊断：注册不进去的路径反查时也必然不可操作，宁可摘要少一条，也不给
    /// 用户一个注定失败的句柄。没有展示名的路径（盘根等）同样跳过。
    pub fn register_batch(&self, window: &str, paths_iter: Vec<PathBuf>) -> DragInBatch {
        let mut handles = Vec::new();
        let mut volume_keys = Vec::new();
        {
            let mut slots = self.lock_windows();
            let entries = slots.entry(window.to_owned()).or_default();
            for path in paths_iter {
                if path.file_name().is_none() {
                    continue;
                }
                let Some(kind) = mutations::entry_kind_on_disk(&path) else {
                    buddyx_diag!(
                        "[buddyx][drag] 拖入条目注册时已消失，跳过：{}",
                        path.display()
                    );
                    continue;
                };
                let Some(fingerprint) = DragFingerprint::capture(&path, kind) else {
                    buddyx_diag!(
                        "[buddyx][drag] 拖入条目元数据不可读，跳过：{}",
                        path.display()
                    );
                    continue;
                };
                let handle = self.mint_handle();
                let name = path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default();
                entries.insert(
                    0,
                    RegisteredPath {
                        handle: handle.clone(),
                        path: path.clone(),
                        name: name.clone(),
                        fingerprint,
                    },
                );
                trim_to_capacity(entries);
                handles.push(RegisteredHandle { handle, name, kind });
                volume_keys.push(volume_key(&path));
            }
        }
        let contains_directory = handles
            .iter()
            .any(|handle| handle.kind == EntryKind::Directory);
        volume_keys.sort();
        volume_keys.dedup();
        let cross_volume = volume_keys.len() > 1;
        DragInBatch {
            handles,
            contains_directory,
            cross_volume,
        }
    }

    /// 反查句柄为真实路径（LRU 触碰）；窗口不匹配或已淘汰返回过期。
    pub fn resolve(&self, window: &str, handle: &str) -> Result<PathBuf, IpcError> {
        crate::contract::validate_drag_handle_shape(handle)?;
        Ok(self.touch(window, handle)?.path)
    }

    /// 把句柄清单反查回已解析条目；任一句柄非法 / 过期都整单拒绝。
    ///
    /// 反查时逐条做指纹复核：注册后路径被改名 / 替换 / 删除的旧句柄判过期
    /// （`ipc.error.dragHandleExpired`），绝不指向错误文件。落点必须是真实
    /// 存在的目录；落点落在任一拖入目录之内（junction 物理包含也算）整单拒绝
    /// （`ipc.error.operationDestinationInsideSource`），否则递归复制会读到
    /// 自己刚生成的副本直到栈溢出（同 `operations::is_destination_inside_source`
    /// 的风险模型）。
    pub fn resolve_for_drop(
        &self,
        window: &str,
        handles: &[String],
        destination: &Path,
    ) -> Result<Vec<ResolvedEntry>, IpcError> {
        if !paths::verbose_is_dir(destination) {
            return Err(IpcError::not_found("ipc.error.dropTargetInvalid"));
        }

        let mut resolved = Vec::with_capacity(handles.len());
        let mut source_dirs = Vec::new();
        for (index, handle) in handles.iter().enumerate() {
            crate::contract::validate_drag_handle_shape(handle)
                .map_err(|err| err.with_param("index", index.to_string()))?;
            let entry = self.touch(window, handle)?;

            // 指纹复核：种类 / 大小 / 修改时间任一变化都判过期。
            let Some(kind) = mutations::entry_kind_on_disk(&entry.path) else {
                return Err(expired(index));
            };
            if DragFingerprint::capture(&entry.path, kind) != Some(entry.fingerprint.clone()) {
                return Err(expired(index));
            }
            if kind == EntryKind::Directory {
                source_dirs.push(entry.path.clone());
            }
            resolved.push(ResolvedEntry {
                id: entry.handle,
                destination: destination.join(&entry.name),
                name: entry.name,
                kind,
                source: entry.path,
            });
        }
        reject_destination_inside_dirs(destination, &source_dirs)?;
        Ok(resolved)
    }

    /// 反查并把句柄移到队头（LRU 触碰）；返回表内登记的克隆。
    fn touch(&self, window: &str, handle: &str) -> Result<RegisteredPath, IpcError> {
        let mut slots = self.lock_windows();
        let entries = slots
            .get_mut(window)
            .ok_or_else(|| IpcError::not_found("ipc.error.dragHandleExpired"))?;
        let index = entries
            .iter()
            .position(|entry| entry.handle == handle)
            .ok_or_else(|| IpcError::not_found("ipc.error.dragHandleExpired"))?;
        let entry = entries.remove(index);
        entries.insert(0, entry.clone());
        Ok(entry)
    }

    /// 铸造句柄 `d<序号>:<8 位十六进制>`；序号进程内单调，标签由序号混淆而来。
    ///
    /// 句柄是表内令牌，不是密码学证明：真正的防线是「不在表内即拒绝」，标签
    /// 只是让肉眼拼接变得不可行。
    fn mint_handle(&self) -> String {
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let mut tag = seq.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        tag ^= tag >> 29;
        tag = tag.wrapping_mul(0xBF58_476D_1CE4_E5B9);
        format!("d{seq}:{:08x}", (tag >> 32) as u32)
    }

    fn lock_windows(&self) -> MutexGuard<'_, HashMap<String, Vec<RegisteredPath>>> {
        self.windows
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Default for DragPathRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// 超容量时从队尾（最久未用）淘汰，保持注册表有界。
fn trim_to_capacity(entries: &mut Vec<RegisteredPath>) {
    while entries.len() > DRAG_REGISTRY_CAPACITY {
        entries.pop();
    }
}

/// 由注册结果组装拖入摘要；名称 / 跨卷 / 含目录全部在 Rust 侧生成（票 #206）。
pub fn drag_in_summary(batch: &DragInBatch, position: DragDropPosition) -> DragInSummary {
    DragInSummary {
        handles: batch.handles.iter().map(|h| h.handle.clone()).collect(),
        count: u32::try_from(batch.handles.len()).unwrap_or(u32::MAX),
        names: batch
            .handles
            .iter()
            .take(DRAG_SUMMARY_NAME_LIMIT)
            .map(|h| h.name.clone())
            .collect(),
        contains_directory: batch.contains_directory,
        cross_volume: batch.cross_volume,
        position,
        suggested_effect: DragEffect::Copy,
    }
}

fn expired(index: usize) -> IpcError {
    IpcError::not_found("ipc.error.dragHandleExpired").with_param("index", index.to_string())
}

/// 物理子树防线：落点落在任一拖入目录之内（含相等）时整单拒绝。
///
/// 拖入与剪贴板粘贴（票 #336）的源都是任意外部路径、不在逻辑目标体系里，
/// 只能走物理包含检查；canonicalize 只出现在这道防线上（与 `operations`
/// 同口径），绝不扩散到路径拼装链路。
pub(crate) fn reject_destination_inside_dirs(
    destination: &Path,
    source_dirs: &[PathBuf],
) -> Result<(), IpcError> {
    if source_dirs.is_empty() {
        return Ok(());
    }
    let Ok(destination_physical) = std::fs::canonicalize(paths::verbose_path(destination)) else {
        // 目录存在性已在前校验；canonicalize 失败由后续执行报可见错误。
        return Ok(());
    };
    for source in source_dirs {
        let Ok(source_physical) = std::fs::canonicalize(paths::verbose_path(source)) else {
            continue;
        };
        if crate::fs::operations::path_starts_with(&destination_physical, &source_physical) {
            return Err(IpcError::contract_violation(
                "ipc.error.operationDestinationInsideSource",
            ));
        }
    }
    Ok(())
}

/// 卷键：盘符根 / UNC 共享的根标识（复用 roots 的归一化，绝不外发）。
///
/// 跨卷判定只给前端一个布尔；根标识本身不进摘要。
fn volume_key(path: &Path) -> String {
    roots::target_from_path(path)
        .map(|target| target.root_id)
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::IpcErrorCode;

    fn write_file(dir: &Path, name: &str, contents: &[u8]) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(paths::verbose_path(&path), contents).expect("写入测试文件");
        path
    }

    fn handle_of(batch: &DragInBatch, index: usize) -> String {
        batch.handles[index].handle.clone()
    }

    #[test]
    fn registers_and_resolves_round_trip() {
        let dir = tempfile::tempdir().expect("临时目录");
        let file = write_file(dir.path(), "报告.txt", b"drag");
        let registry = DragPathRegistry::new();

        let batch = registry.register_batch("main", vec![file.clone()]);
        assert_eq!(batch.handles.len(), 1);
        assert_eq!(batch.handles[0].name, "报告.txt");
        assert_eq!(batch.handles[0].kind, EntryKind::File);

        let resolved = registry
            .resolve_for_drop("main", &[handle_of(&batch, 0)], dir.path())
            .expect("刚注册的句柄必须能反查");
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].source, file);
        assert_eq!(resolved[0].destination, dir.path().join("报告.txt"));
        // 条目 id 就是句柄本身：前端失败汇总能对回摘要里的句柄。
        assert_eq!(resolved[0].id, handle_of(&batch, 0));
    }

    #[test]
    fn summary_names_are_file_names_only() {
        let dir = tempfile::tempdir().expect("临时目录");
        let nested = dir.path().join("子目录");
        std::fs::create_dir(&nested).expect("建子目录");
        let registry = DragPathRegistry::new();

        let batch =
            registry.register_batch("main", vec![write_file(dir.path(), "a.txt", b"a"), nested]);
        assert!(batch.contains_directory, "目录条目必须被识别");
        assert!(!batch.cross_volume, "同盘拖入不算跨卷");

        let summary = drag_in_summary(&batch, DragDropPosition { x: 1.0, y: 2.0 });
        assert_eq!(summary.count, 2);
        assert_eq!(summary.handles.len(), 2);
        assert_eq!(
            summary.suggested_effect,
            DragEffect::Copy,
            "拖入基线恒为复制"
        );
        for name in &summary.names {
            assert!(
                !name.contains('\\') && !name.contains('/') && !name.contains(':'),
                "摘要名必须是名称片段，不得泄露路径：{name}"
            );
        }
    }

    #[test]
    fn path_style_handles_are_rejected_and_unknown_tokens_expire() {
        let dir = tempfile::tempdir().expect("临时目录");
        let registry = DragPathRegistry::new();
        let batch = registry.register_batch("main", vec![write_file(dir.path(), "a.txt", b"a")]);
        let handle = handle_of(&batch, 0);
        assert!(!handle.is_empty(), "铸造的句柄不能为空");

        // 路径样式字符串：契约层形状校验直接拒绝。
        let error = registry
            .resolve("main", "C:\\Users\\示例.txt")
            .expect_err("路径样式句柄必须被拒");
        assert_eq!(error.code, IpcErrorCode::ContractViolation);

        // 形状合法但不在表内：判过期，而不是绕过校验。
        let error = registry
            .resolve_for_drop("main", &["d99:deadbeef".to_owned()], dir.path())
            .expect_err("未知句柄必须判过期");
        assert_eq!(error.code, IpcErrorCode::NotFound);
    }

    #[test]
    fn handles_are_window_isolated() {
        let dir = tempfile::tempdir().expect("临时目录");
        let registry = DragPathRegistry::new();
        let batch = registry.register_batch("main", vec![write_file(dir.path(), "a.txt", b"a")]);
        let handle = handle_of(&batch, 0);

        let error = registry
            .resolve_for_drop("other", &[handle], dir.path())
            .expect_err("句柄不得跨窗口使用");
        assert_eq!(error.code, IpcErrorCode::NotFound);
    }

    #[test]
    fn lru_touch_moves_entry_to_front() {
        let dir = tempfile::tempdir().expect("临时目录");
        let registry = DragPathRegistry::new();
        let batch = registry.register_batch(
            "main",
            vec![
                write_file(dir.path(), "a.txt", b"a"),
                write_file(dir.path(), "b.txt", b"b"),
            ],
        );
        {
            let slots = registry.lock_windows();
            let entries = slots.get("main").expect("窗口表必须存在");
            assert_eq!(entries[0].name, "b.txt", "后注册的在队头");
        }
        registry
            .resolve("main", &handle_of(&batch, 0))
            .expect("反查 a.txt");
        {
            let slots = registry.lock_windows();
            let entries = slots.get("main").expect("窗口表必须存在");
            assert_eq!(entries[0].name, "a.txt", "反查把条目移到队头（LRU 触碰）");
        }
    }

    #[test]
    fn capacity_trim_evicts_the_oldest_entry() {
        let mut entries: Vec<RegisteredPath> = (0..=DRAG_REGISTRY_CAPACITY)
            .map(|seq| RegisteredPath {
                handle: format!("d{seq}:1a2b3c4d"),
                path: PathBuf::from(format!("C:\\nonexistent\\{seq}")),
                name: format!("{seq}.txt"),
                fingerprint: DragFingerprint {
                    kind: EntryKind::File,
                    size: Some(1),
                    modified: None,
                },
            })
            .collect();
        trim_to_capacity(&mut entries);
        assert_eq!(entries.len(), DRAG_REGISTRY_CAPACITY, "注册表必须有界");
        assert_eq!(
            entries.last().expect("还有条目").handle,
            format!("d{}:1a2b3c4d", DRAG_REGISTRY_CAPACITY - 1),
            "队尾（最久未用）被淘汰，队头（最新）保留"
        );
    }

    #[test]
    fn changed_source_expires_instead_of_pointing_at_the_new_file() {
        let dir = tempfile::tempdir().expect("临时目录");
        let registry = DragPathRegistry::new();
        let file = write_file(dir.path(), "a.txt", b"original");
        let batch = registry.register_batch("main", vec![file.clone()]);
        let handle = handle_of(&batch, 0);

        // 同名替换：内容变长，修改时间 / 大小指纹失配。
        std::fs::write(paths::verbose_path(&file), b"replaced-with-longer-content")
            .expect("替换测试文件");
        let error = registry
            .resolve_for_drop("main", std::slice::from_ref(&handle), dir.path())
            .expect_err("替换后的旧句柄必须判过期");
        assert_eq!(error.code, IpcErrorCode::NotFound);

        // 删除同样判过期，绝不指向错误文件。
        std::fs::remove_file(paths::verbose_path(&file)).expect("删除测试文件");
        let error = registry
            .resolve_for_drop("main", &[handle], dir.path())
            .expect_err("已删除路径的旧句柄必须判过期");
        assert_eq!(error.code, IpcErrorCode::NotFound);
    }

    #[test]
    fn drop_rejects_missing_destination_directory() {
        let dir = tempfile::tempdir().expect("临时目录");
        let registry = DragPathRegistry::new();
        let batch = registry.register_batch("main", vec![write_file(dir.path(), "a.txt", b"a")]);

        let missing = dir.path().join("不存在");
        let error = registry
            .resolve_for_drop("main", &[handle_of(&batch, 0)], &missing)
            .expect_err("落点不是真实目录必须拒绝");
        assert_eq!(error.code, IpcErrorCode::NotFound);
    }

    #[test]
    fn drop_rejects_destination_inside_dropped_directory() {
        let dir = tempfile::tempdir().expect("临时目录");
        let outer = dir.path().join("外层目录");
        std::fs::create_dir(&outer).expect("建外层目录");
        let inner = outer.join("内层目录");
        std::fs::create_dir(&inner).expect("建内层目录");
        write_file(&outer, "a.txt", b"a");
        let registry = DragPathRegistry::new();
        // 拖入的是外层目录本身：子树防线只对目录条目生效，文件条目没有子树。
        let batch = registry.register_batch("main", vec![outer.clone()]);
        assert_eq!(batch.handles[0].kind, EntryKind::Directory);

        // 把「外层目录」落进它自己的子树：junction 也能让两条逻辑路径指向
        // 同一棵子树，必须物理包含检查兜住。
        let error = registry
            .resolve_for_drop("main", &[handle_of(&batch, 0)], &inner)
            .expect_err("落点落在拖入目录子树内必须整单拒绝");
        assert_eq!(error.code, IpcErrorCode::ContractViolation);
    }

    #[test]
    fn long_paths_round_trip_beyond_legacy_max_path() {
        let dir = tempfile::tempdir().expect("临时目录");
        // 夹具路径总长 > 260 UTF-16 单元（MAX_PATH 口径）；用 verbatim 前缀创建。
        let long_name = format!("{}.txt", "长".repeat(220));
        let file = dir.path().join(&long_name);
        assert!(
            file.to_string_lossy().encode_utf16().count() >= 260,
            "夹具必须超过 260 才算覆盖 AC"
        );
        std::fs::write(paths::verbose_path(&file), b"long").expect("写入长路径测试文件");

        let registry = DragPathRegistry::new();
        let batch = registry.register_batch("main", vec![file.clone()]);
        assert_eq!(batch.handles.len(), 1, "长路径必须能正常注册");
        let resolved = registry
            .resolve_for_drop("main", &[handle_of(&batch, 0)], dir.path())
            .expect("长路径必须能正常反查");
        assert_eq!(resolved[0].source, file);
    }

    #[test]
    fn volume_key_unifies_drive_case_and_unc_share() {
        let lower = volume_key(Path::new(r"c:\a\b.txt"));
        let upper = volume_key(Path::new(r"C:\x\y.txt"));
        assert_eq!(lower, upper, "盘符大小写必须归一到同一卷键");

        let share = volume_key(Path::new(r"\\srv\share1\a.txt"));
        let share_same = volume_key(Path::new(r"\\srv\share1\sub\b.txt"));
        let share_other = volume_key(Path::new(r"\\srv\share2\a.txt"));
        assert_eq!(share, share_same, "同一 UNC 共享是同一卷键");
        assert_ne!(share, share_other, "不同共享是不同卷键");
        assert_ne!(share, lower, "UNC 与盘符必须是不同卷键");
    }

    #[cfg(windows)]
    #[test]
    fn placeholder_attributes_do_not_block_round_trip() {
        use std::os::windows::ffi::OsStrExt;

        let dir = tempfile::tempdir().expect("临时目录");
        let file = write_file(dir.path(), "云占位.txt", b"placeholder");
        let wide: Vec<u16> = file
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // OFFLINE 是占位三属性里能被元数据 API 读回的一个（RECALL_ON_* 是
        // 隐藏属性，GetFileAttributes 读不回，无法做夹具）。
        let ok = unsafe {
            windows_sys::Win32::Storage::FileSystem::SetFileAttributesW(
                wide.as_ptr(),
                windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_OFFLINE,
            )
        };
        assert_ne!(ok, 0, "设置占位属性失败");
        assert!(paths::is_placeholder(&file), "夹具必须先判为占位文件");

        // 占位文件照常注册与反查：拖入不读内容，落盘交给既有复制管线。
        let registry = DragPathRegistry::new();
        let batch = registry.register_batch("main", vec![file.clone()]);
        assert_eq!(batch.handles.len(), 1);
        let resolved = registry
            .resolve_for_drop("main", &[handle_of(&batch, 0)], dir.path())
            .expect("占位文件照常注册与反查");
        assert_eq!(resolved[0].source, file);
    }
}
