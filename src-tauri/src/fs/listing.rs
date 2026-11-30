//! 目录枚举服务：真实文件系统扫描 + 后端排序 + 分页 + 最近目录缓存。
//!
//! 架构红线（ADR-0005）：10 万条目不进前端。本服务在内存里持有完整排序结果
//! （后端侧），每次只把请求的那一页跨 IPC 下发；前端永远只持可见窗口。
//!
//! 缓存以「根 + 片段 + 排序」为键、以目录修改时间为有效期：翻页与返回上级
//! 不必重复扫描 10 万条，外部改动（目录 mtime 变化）又会自动失效。

use std::collections::VecDeque;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::contract::{
    DirListingPage, DirListingRequest, DirTarget, EntryKind, EntrySummary, IpcError, PageRequest,
    SortSpec,
};
use crate::fs::{handles, order, roots};

/// 缓存保留的目录数。单窗口导航下 4 个足够覆盖「上级/返回」的来回切换，
/// 又不会让多个 10 万项目录的完整列表长期占住内存。
const CACHE_CAPACITY: usize = 4;

/// 目录枚举服务，由 Tauri 的托管状态持有。
pub struct ListingService {
    cache: Mutex<VecDeque<CachedListing>>,
    /// 枚举时登记句柄，供后续文件操作按 id 反解逻辑位置。
    handles: handles::SharedHandles,
}

impl ListingService {
    pub fn new() -> Self {
        Self::with_handles(Arc::new(handles::HandleRegistry::new()))
    }

    /// 用外部共享的注册表构造服务，让命令层与枚举层看到同一份句柄。
    pub fn with_handles(handles: handles::SharedHandles) -> Self {
        Self {
            cache: Mutex::new(VecDeque::with_capacity(CACHE_CAPACITY)),
            handles,
        }
    }

    /// 供命令层共享的句柄注册表。
    pub fn handles(&self) -> &handles::SharedHandles {
        &self.handles
    }

    /// 按请求枚举一页。
    ///
    /// # 错误
    /// 请求不合契约返回 `CONTRACT_VIOLATION`；目标不存在返回 `NOT_FOUND`；
    /// 无权限返回 `ACCESS_DENIED`；其余 IO 失败返回 `IO_ERROR`。
    /// 错误里不携带路径（coding-standards §6）。
    pub fn page(&self, request: &DirListingRequest) -> Result<DirListingPage, IpcError> {
        request.validate()?;

        let path = roots::resolve_target(&request.target)?;
        let metadata = std::fs::metadata(&path).map_err(map_io_error)?;
        if !metadata.is_dir() {
            return Err(IpcError::not_found("ipc.error.notDirectory"));
        }

        // 拿不到 mtime 时不走缓存，宁可每次重扫也不返回永久过期数据。
        let modified = metadata.modified().ok();
        let key = CacheKey::from_request(request);

        if let Some(entries) = modified.and_then(|modified| self.cached(&key, modified)) {
            return Ok(page_from(&entries, request.page));
        }

        let mut entries = scan_directory(&request.target, &path, &self.handles)?;
        order::sort_entries(&mut entries, request.sort);
        let entries = Arc::new(entries);

        if let Some(modified) = modified {
            self.store(key, modified, Arc::clone(&entries));
        }

        Ok(page_from(&entries, request.page))
    }

    fn cached(&self, key: &CacheKey, modified: SystemTime) -> Option<Arc<Vec<EntrySummary>>> {
        let mut cache = self.lock_cache();
        let position = cache
            .iter()
            .position(|entry| &entry.key == key && entry.modified == modified)?;
        let entry = cache.remove(position)?;
        let entries = Arc::clone(&entry.entries);
        cache.push_back(entry);
        Some(entries)
    }

    fn store(&self, key: CacheKey, modified: SystemTime, entries: Arc<Vec<EntrySummary>>) {
        let mut cache = self.lock_cache();
        if let Some(position) = cache.iter().position(|entry| entry.key == key) {
            cache.remove(position);
        }
        while cache.len() >= CACHE_CAPACITY {
            cache.pop_front();
        }
        cache.push_back(CachedListing {
            key,
            modified,
            entries,
        });
    }

    fn lock_cache(&self) -> MutexGuard<'_, VecDeque<CachedListing>> {
        // 缓存临界区只做容器操作、不会 panic；即使被毒化，继续用旧数据也比
        // 让整个浏览功能挂掉合理。
        self.cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Default for ListingService {
    fn default() -> Self {
        Self::new()
    }
}

struct CachedListing {
    key: CacheKey,
    modified: SystemTime,
    entries: Arc<Vec<EntrySummary>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CacheKey {
    root_id: String,
    segments: Vec<String>,
    sort: SortSpec,
}

impl CacheKey {
    fn from_request(request: &DirListingRequest) -> Self {
        Self {
            root_id: request.target.root_id.clone(),
            segments: request.target.segments.clone(),
            sort: request.sort,
        }
    }
}

fn scan_directory(
    target: &DirTarget,
    path: &Path,
    registry: &handles::HandleRegistry,
) -> Result<Vec<EntrySummary>, IpcError> {
    let reader = std::fs::read_dir(path).map_err(map_io_error)?;
    let mut entries = Vec::new();

    for item in reader {
        // 枚举与读取属性之间条目可能被外部进程删改：跳过这一条，不该让整页失败。
        let Ok(item) = item else {
            continue;
        };
        let Ok(metadata) = item.metadata() else {
            continue;
        };

        let name = item.file_name().to_string_lossy().into_owned();
        let kind = if metadata.is_dir() {
            EntryKind::Directory
        } else {
            EntryKind::File
        };

        let id = mint_entry_id(target, &name, kind);
        registry.register(&id, target, &name, kind);
        entries.push(EntrySummary {
            id,
            name,
            kind,
            size_bytes: (kind == EntryKind::File).then_some(metadata.len()),
            modified_at_ms: modified_ms(&metadata),
            is_placeholder: is_placeholder(&metadata),
        });
    }

    Ok(entries)
}

/// 目录内唯一的不透明条目 id。
///
/// M0 不需要反向解析；用稳定哈希而不是名称，避免前端把 id 当路径片段使用。
/// M1 引入跨目录操作时再升级为句柄注册表。
fn mint_entry_id(target: &DirTarget, name: &str, kind: EntryKind) -> String {
    let mut hasher = DefaultHasher::new();
    target.root_id.hash(&mut hasher);
    target.segments.hash(&mut hasher);
    name.hash(&mut hasher);
    (kind == EntryKind::Directory).hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

fn modified_ms(metadata: &std::fs::Metadata) -> Option<i64> {
    let modified = metadata.modified().ok()?;
    let since_epoch = modified.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(since_epoch.as_millis()).ok()
}

/// 云盘占位文件：内容仍在云端、本地只有元数据（GLOSSARY）。
#[cfg(windows)]
fn is_placeholder(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    /// `FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS`：OneDrive 等按需读取的占位文件。
    const RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
    metadata.file_attributes() & RECALL_ON_DATA_ACCESS != 0
}

#[cfg(not(windows))]
fn is_placeholder(_metadata: &std::fs::Metadata) -> bool {
    false
}

fn page_from(entries: &[EntrySummary], page: PageRequest) -> DirListingPage {
    let total = entries.len() as u64;
    let start = usize::try_from(page.offset)
        .unwrap_or(usize::MAX)
        .min(entries.len());
    let end = start
        .saturating_add(usize::from(page.limit))
        .min(entries.len());
    let next_offset = if end < entries.len() {
        u32::try_from(end).ok()
    } else {
        None
    };

    DirListingPage {
        entries: entries[start..end].to_vec(),
        total,
        next_offset,
    }
}

fn map_io_error(error: std::io::Error) -> IpcError {
    match error.kind() {
        std::io::ErrorKind::NotFound => IpcError::not_found("ipc.error.notFound"),
        std::io::ErrorKind::PermissionDenied => IpcError::access_denied("ipc.error.accessDenied"),
        _ => IpcError::io_error("ipc.error.ioError"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str) -> EntrySummary {
        EntrySummary {
            id: name.to_owned(),
            name: name.to_owned(),
            kind: EntryKind::File,
            size_bytes: Some(1),
            modified_at_ms: Some(0),
            is_placeholder: false,
        }
    }

    #[test]
    fn page_reports_next_offset_until_the_end() {
        let entries: Vec<_> = (0..5).map(|index| entry(&format!("e{index}"))).collect();

        let first = page_from(
            &entries,
            PageRequest {
                offset: 0,
                limit: 2,
            },
        );
        assert_eq!(first.total, 5);
        assert_eq!(first.next_offset, Some(2));
        assert_eq!(first.entries.len(), 2);

        let last = page_from(
            &entries,
            PageRequest {
                offset: 4,
                limit: 2,
            },
        );
        assert_eq!(last.next_offset, None);
        assert_eq!(last.entries.len(), 1);
    }

    #[test]
    fn offset_past_the_end_returns_empty_page_without_error() {
        let entries = vec![entry("only")];
        let page = page_from(
            &entries,
            PageRequest {
                offset: 10,
                limit: 2,
            },
        );

        assert_eq!(page.total, 1);
        assert!(page.entries.is_empty());
        assert_eq!(page.next_offset, None);
    }
}
