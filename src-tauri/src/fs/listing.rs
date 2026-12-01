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
use crate::fs::{order, roots};

/// 缓存保留的目录数。单窗口导航下 4 个足够覆盖「上级/返回」的来回切换，
/// 又不会让多个 10 万项目录的完整列表长期占住内存。
const CACHE_CAPACITY: usize = 4;

/// 目录枚举服务，由 Tauri 的托管状态持有。
pub struct ListingService {
    cache: Mutex<VecDeque<CachedListing>>,
}

impl ListingService {
    pub fn new() -> Self {
        Self {
            cache: Mutex::new(VecDeque::with_capacity(CACHE_CAPACITY)),
        }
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
        // 过滤词不参与缓存键：目录内容与排序结果按目录缓存，过滤只作用于
        // 下发前的这一页——否则每敲一个字符都会把 10 万条重扫一遍（票 #14）。
        let query = FilterQuery::parse(request.filter_query());

        if let Some(entries) = modified.and_then(|modified| self.cached(&key, modified)) {
            return Ok(page_from(&entries, request.page, &query));
        }

        let mut entries = scan_directory(&request.target, &path)?;
        order::sort_entries(&mut entries, request.sort);
        let entries = Arc::new(entries);

        if let Some(modified) = modified {
            self.store(key, modified, Arc::clone(&entries));
        }

        Ok(page_from(&entries, request.page, &query))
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

fn scan_directory(target: &DirTarget, path: &Path) -> Result<Vec<EntrySummary>, IpcError> {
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
/// id 是「根 + 片段 + 名称 + 种类」的稳定哈希：确定性意味着变更请求可以由
/// 后端按磁盘上的真实种类重算比对来验伪，不需要服务端会话状态（句柄注册表
/// 已于 2026-11-30 退役——10 万目录的全量扫描会把 FIFO 注册表冲到只剩尾部，
/// 前段条目的操作会永远失败）。用哈希而不是名称本身，避免前端把 id 当路径
/// 片段使用。
pub fn mint_entry_id(target: &DirTarget, name: &str, kind: EntryKind) -> String {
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

fn page_from(entries: &[EntrySummary], page: PageRequest, query: &FilterQuery) -> DirListingPage {
    let start = usize::try_from(page.offset).unwrap_or(usize::MAX);
    let limit = usize::from(page.limit);
    let mut total: u64 = 0;
    let mut selected: Vec<EntrySummary> = Vec::with_capacity(limit.min(entries.len()));

    // 单趟扫描：`total` 是命中总数（不受分页影响），但只克隆落进本页窗口的
    // 条目——10 万条目不进前端（ADR-0005）。
    for entry in entries {
        if !query.matches(&entry.name) {
            continue;
        }
        let index = usize::try_from(total).unwrap_or(usize::MAX);
        if index >= start && index < start.saturating_add(limit) {
            selected.push(entry.clone());
        }
        total += 1;
    }

    let end = start.saturating_add(limit);
    let next_offset = if total > u64::try_from(end).unwrap_or(u64::MAX) {
        u32::try_from(end).ok()
    } else {
        None
    };

    DirListingPage {
        entries: selected,
        total,
        next_offset,
    }
}

/// 归一化的过滤词：按空白切分的词元，全部小写（票 #14）。
///
/// 语义与 Explorer 的搜索框一致：多个词是「全部命中」而不是整串子串；
/// 大小写不敏感只做简单 `to_lowercase`，不引入 Unicode 全量大小写折叠依赖。
#[derive(Debug, Clone, Default)]
struct FilterQuery {
    tokens: Vec<String>,
}

impl FilterQuery {
    fn parse(query: Option<&str>) -> Self {
        let tokens = query
            .map(|text| {
                text.split_whitespace()
                    .map(str::to_lowercase)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        Self { tokens }
    }

    /// 空过滤词恒真；否则每个词元都必须是名称的子串。
    fn matches(&self, name: &str) -> bool {
        if self.tokens.is_empty() {
            return true;
        }
        let lowered = name.to_lowercase();
        self.tokens.iter().all(|token| lowered.contains(token))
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
        let no_filter = FilterQuery::default();

        let first = page_from(
            &entries,
            PageRequest {
                offset: 0,
                limit: 2,
            },
            &no_filter,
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
            &no_filter,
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
            &FilterQuery::default(),
        );

        assert_eq!(page.total, 1);
        assert!(page.entries.is_empty());
        assert_eq!(page.next_offset, None);
    }

    #[test]
    fn filter_counts_all_matches_but_only_slices_the_requested_page() {
        let entries: Vec<_> = (0..9)
            .map(|index| entry(&format!("报告-{index}.txt")))
            .collect();
        let query = FilterQuery::parse(Some("报告"));

        let page = page_from(
            &entries,
            PageRequest {
                offset: 4,
                limit: 2,
            },
            &query,
        );

        assert_eq!(page.total, 9, "total 是命中总数，不是本页条数");
        assert_eq!(page.next_offset, Some(6));
        assert_eq!(
            page.entries
                .iter()
                .map(|item| item.name.as_str())
                .collect::<Vec<_>>(),
            vec!["报告-4.txt", "报告-5.txt"]
        );
    }

    #[test]
    fn filter_is_case_insensitive_and_requires_every_token() {
        let entries = vec![
            entry("Report 2026-Q4.PDF"),
            entry("report draft.txt"),
            entry("notes.txt"),
        ];
        let query = FilterQuery::parse(Some("REPORT q4"));

        let page = page_from(
            &entries,
            PageRequest {
                offset: 0,
                limit: 10,
            },
            &query,
        );

        assert_eq!(page.total, 1);
        assert_eq!(page.entries[0].name, "Report 2026-Q4.PDF");
    }

    #[test]
    fn no_match_yields_zero_total_and_no_next_offset() {
        let entries = vec![entry("a.txt")];
        let page = page_from(
            &entries,
            PageRequest {
                offset: 0,
                limit: 10,
            },
            &FilterQuery::parse(Some("找不到")),
        );

        assert_eq!(page.total, 0);
        assert!(page.entries.is_empty());
        assert_eq!(page.next_offset, None);
    }
}
