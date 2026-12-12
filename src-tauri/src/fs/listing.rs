//! 目录枚举服务：真实文件系统扫描 + 后端排序 + 分页 + 最近目录缓存。
//!
//! 架构红线（ADR-0005）：10 万条目不进前端。本服务在内存里只持有排序后的
//! 精简索引（名称 + 种类），展示元数据按可见页即时读取；每次只把请求的那一页
//! 跨 IPC 下发，前端永远只持可见窗口（#101）。
//!
//! 缓存以「根 + 片段 + 排序」为键、以目录修改时间为有效期：翻页与返回上级
//! 不必重复扫描 10 万条，外部改动（目录 mtime 变化）又会自动失效。

use std::collections::HashMap;
use std::collections::VecDeque;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::contract::{
    DirListingPage, DirListingRequest, DirTarget, EntryKind, EntrySummary, IpcError,
    OperationEntry, PageRequest, SortKey, SortSpec, ViewRange,
};
use crate::fs::{order, paths, roots};

/// 缓存保留的目录数。单窗口导航下 4 个足够覆盖「上级/返回」的来回切换，
/// 又不会让多个 10 万项目录的完整列表长期占住内存。
const CACHE_CAPACITY: usize = 4;

/// 名字级补丁一次最多接受的变化名字数（票 #158）。
///
/// 超过阈值说明这不是「少量增删」而是批量导入：逐个 stat 加逐次重排的代价
/// 逼近一次全量重扫，不如直接让缓存失效、下一次 `page()` 扫一遍。64 约为
/// 一页（200 条）的三分之一，本地盘上 64 次 stat 远低于 10 万项重扫的毫秒级
/// 开销；阈值本身只决定回退时机，不改变正确性。
pub const MAX_PATCH_NAMES: usize = 64;

/// 目录枚举服务，由 Tauri 的托管状态持有。
pub struct ListingService {
    cache: Mutex<VecDeque<CachedListing>>,
    /// 全量扫描次数，供性能回归测试判定「补丁路径没偷偷重扫」（票 #158）。
    scans: AtomicUsize,
}

impl ListingService {
    pub fn new() -> Self {
        Self {
            cache: Mutex::new(VecDeque::with_capacity(CACHE_CAPACITY)),
            scans: AtomicUsize::new(0),
        }
    }

    /// 截至目前的完整目录扫描次数（诊断 / 回归测试用，票 #158）。
    pub fn scan_count(&self) -> usize {
        self.scans.load(AtomicOrdering::Relaxed)
    }

    /// 按请求枚举一页。
    ///
    /// # 错误
    /// 请求不合契约返回 `CONTRACT_VIOLATION`；目标不存在返回 `NOT_FOUND`；
    /// 无权限返回 `ACCESS_DENIED`；其余 IO 失败返回 `IO_ERROR`。
    /// 错误里不携带路径（coding-standards §6）。
    pub fn page(&self, request: &DirListingRequest) -> Result<DirListingPage, IpcError> {
        request.validate()?;

        let snapshot = self.listing(&request.target, request.sort, request.show_hidden)?;
        // 过滤词不参与缓存键：目录内容与排序结果按目录缓存，过滤只作用于
        // 下发前的这一页——否则每敲一个字符都会把 10 万条重扫一遍（票 #14）。
        let query = FilterQuery::parse(request.filter_query());
        let path = snapshot.path.clone();
        let target = request.target.clone();
        Ok(page_from(
            &snapshot.entries,
            &snapshot.labels,
            &snapshot.revision,
            request.page,
            &query,
            |entry| summarize_visible(entry, &path, &target, &snapshot.labels),
        ))
    }

    /// 把「视图行号区间」解析成具体条目（票 #33）。
    ///
    /// Ctrl+A 与跨页 Shift 选区覆盖的行绝大多数没被前端加载，逐条回传会静默
    /// 丢掉它们；这里用与 `page()` **同一份**排序规则还原行号，整目录清单
    /// 因此不必过 IPC（ADR-0005 红线）。
    ///
    /// 提交时**强制重扫**，用新快照的指纹与 `expected_revision` 比对（票 #70）：
    /// 光比条目数挡不住「删一个、建一个」——数量不变、行号整体错位，按过期
    /// 行号动手会静默删掉错误的文件。指纹只在内容真的变了才变，缓存被淘汰
    /// 而目录没变时不会误判过期。
    ///
    /// # 错误
    /// 区间形状非法返回 `CONTRACT_VIOLATION`；指纹或视图总数与选区不符返回
    /// `NOT_FOUND` / `ipc.error.selectionExpired`——目录在选区之后变过，行号
    /// 已经对不上用户看到的条目，宁可整单拒绝让前端刷新重选，也绝不按过期
    /// 行号动手。
    pub fn resolve_range(
        &self,
        target: &DirTarget,
        range: &ViewRange,
    ) -> Result<Vec<OperationEntry>, IpcError> {
        range.validate()?;

        let snapshot = self.rescan(target, range.sort, range.show_hidden)?;
        if snapshot.revision != range.expected_revision {
            return Err(IpcError::not_found("ipc.error.selectionExpired"));
        }

        let query = FilterQuery::parse(range.filter_query());
        let start = u64::from(range.start);
        let end = u64::from(range.end);
        let mut total: u64 = 0;
        let mut selected: Vec<OperationEntry> = Vec::new();

        // 与 `page_from` 同构的单趟扫描：`total` 是命中总数，行号只在命中集
        // 上计数，否则「过滤后的第 N 行」和「全量排序的第 N 行」会错位。
        // 过滤词命中本地化名的行也要计入（#162）：否则过滤视图下选区提交
        // 的 total 与 page 看到的总数对不上，选区会被整单拒绝。
        for entry in snapshot.entries.iter() {
            let label = snapshot
                .labels
                .get(entry.name.as_str())
                .map(|label| &**label);
            if !query.matches(&entry.name) && !label.is_some_and(|label| query.matches(label)) {
                continue;
            }
            if total >= start && total <= end {
                selected.push(OperationEntry {
                    id: mint_entry_id(target, &entry.name, entry.kind),
                    name: entry.name.clone(),
                });
            }
            total += 1;
        }

        // 指纹已保证内容一致；这条保留为形状校验与既有语义，不因 #70 移除。
        if total != range.expected_total {
            return Err(IpcError::not_found("ipc.error.selectionExpired"));
        }

        Ok(selected)
    }

    /// 取目标的完整排序快照：缓存命中直接复用，否则扫描 + 排序 + 算指纹 + 写回缓存。
    ///
    /// 过滤词刻意不在参数里——它不参与缓存键（票 #14），切片由调用方在
    /// 这份完整结果上做，这样翻页与区间解析共享同一份权威清单。
    /// `show_hidden` 则必须进缓存键（票 #232）：扫描期就把被隐藏的条目剔掉，
    /// 同一目录的「默认视图」与「显示隐藏文件」是两份不同的快照与指纹。
    fn listing(
        &self,
        target: &DirTarget,
        sort: SortSpec,
        show_hidden: bool,
    ) -> Result<Arc<ListingSnapshot>, IpcError> {
        let (path, modified) = inspect_target(target)?;
        let key = CacheKey::new(target, sort, show_hidden);

        if let Some(snapshot) = modified.and_then(|modified| self.cached(&key, modified)) {
            return Ok(snapshot);
        }

        self.scan_into_cache(target, &path, key, modified)
    }

    /// 用 watch 拿到的变化名字给已有快照打补丁（票 #158）。
    ///
    /// 事件只在 fs 层出现：调用方传入的是**名字**，路径在这里拼、属性在这里
    /// 读，IPC 依旧只回逻辑目标。补丁只 stat 变化项，删旧插新后重算指纹并把
    /// 缓存 mtime 同步到当前目录——下一次 `page()` 直接命中，不再重扫 10 万项。
    ///
    /// 两种情形主动放弃补丁、让下一次 `page()` 走全量重扫：
    /// - 名字数超过 [`MAX_PATCH_NAMES`]（批量导入，逐个 stat 不再划算）；
    /// - 缓存按大小 / 时间排序——中间键在 #191 里刻意没有进缓存，无法只 stat
    ///   变化项就确定插入位置。
    ///
    /// 写时复制：并发的 `page()` 可能还拿着旧 `Arc` 在切片，这里造一份新
    /// 快照替换缓存项，读者继续看旧视图，写者拿到新视图，互不干扰。
    pub fn patch_changed_names(&self, target: &DirTarget, names: &[String]) {
        if names.is_empty() || names.len() > MAX_PATCH_NAMES {
            self.invalidate(target);
            return;
        }
        let Some((path, modified)) = inspect_target(target).ok() else {
            self.invalidate(target);
            return;
        };
        let mut changes = Vec::with_capacity(names.len());
        for name in names {
            let name = name.as_str();
            // 名字来自 notify 事件的直接子项；出现分隔符 / 相对片段说明事件
            // 形状不对，宁可整目录重扫也不能把补丁写到目标目录之外。
            if name.contains('/') || name.contains('\\') || name == "." || name == ".." {
                self.invalidate(target);
                return;
            }
            let attributes = paths::path_attributes(&path.join(name));
            // 新条目也可能带 desktop.ini（#162）：补丁路径与全量扫描同一套
            // 判定，否则补丁后的列表漏掉本地化名。可见性不在这里判——不同
            // 缓存快照的 `show_hidden` 口径不同（票 #232），要按快照逐份判。
            let label = attributes
                .as_ref()
                .filter(|attributes| attributes.is_localization_candidate())
                .and_then(|_| localized_label(&path.join(name)));
            changes.push((name.to_owned(), attributes, label));
        }

        let mut cache = self.lock_cache();
        let previous = std::mem::take(&mut *cache);
        for mut entry in previous {
            if entry.key.root_id != target.root_id || entry.key.segments != target.segments {
                cache.push_back(entry);
                continue;
            }
            if !matches!(entry.key.sort.key, SortKey::Name | SortKey::Kind) {
                continue;
            }
            // 不原地改 Arc：并发的 page() 可能还在旧快照上切片。造一份新快照
            // 替换缓存项，读者手里的旧 Arc 自然保持旧视图（写时复制）。
            let previous_snapshot = Arc::clone(&entry.snapshot);
            let mut entries = previous_snapshot.entries.clone();
            let mut labels = previous_snapshot.labels.clone();
            let path = previous_snapshot.path.clone();
            for (name, attributes, label) in &changes {
                entries.retain(|current| current.name.as_str() != name.as_str());
                labels.remove(name.as_str());
                // 可见性按这份快照自己的口径判定（票 #232）：默认视图的缓存
                // 不会因为来了一个 hidden / system 条目就长出这一行；属性被
                // 改成隐藏的已有条目也会在这里被摘掉。
                let Some(attributes) = attributes
                    .as_ref()
                    .filter(|attributes| attributes.is_visible_in_listing(entry.key.show_hidden))
                else {
                    continue;
                };
                if let Some(label) = label {
                    labels.insert(name.as_str().into(), label.as_str().into());
                }
                entries.push(IndexedEntry {
                    name: name.clone(),
                    kind: attributes.kind(),
                });
            }
            order::sort_entries(&mut entries, entry.key.sort);
            let revision = revision_of(target, &entries);
            entry.snapshot = Arc::new(ListingSnapshot {
                entries,
                labels,
                revision,
                path,
            });
            if let Some(modified) = modified {
                entry.modified = modified;
            }
            cache.push_back(entry);
        }
    }

    /// 主动丢弃某目标的全部缓存快照，让下一次 `page()` 全量重扫（票 #158）。
    pub fn invalidate(&self, target: &DirTarget) {
        let mut cache = self.lock_cache();
        cache.retain(|entry| {
            entry.key.root_id != target.root_id || entry.key.segments != target.segments
        });
    }

    /// 跳过缓存、强制重扫一次（票 #70）。
    ///
    /// 区间提交只在选区跨未加载页时发生，一次 Operation 多一次目录扫描
    /// （10 万项 ≤150ms）远小于操作本身；顺带让这条路径不再受「缓存只看
    /// 目录 mtime」影响（#39 P2-3）。结果照常写回缓存，后续翻页仍可复用。
    fn rescan(
        &self,
        target: &DirTarget,
        sort: SortSpec,
        show_hidden: bool,
    ) -> Result<Arc<ListingSnapshot>, IpcError> {
        let (path, modified) = inspect_target(target)?;
        self.scan_into_cache(
            target,
            &path,
            CacheKey::new(target, sort, show_hidden),
            modified,
        )
    }

    fn scan_into_cache(
        &self,
        target: &DirTarget,
        path: &Path,
        key: CacheKey,
        modified: Option<SystemTime>,
    ) -> Result<Arc<ListingSnapshot>, IpcError> {
        self.scans.fetch_add(1, AtomicOrdering::Relaxed);
        let mut entries = scan_directory(path, key.sort, key.show_hidden)?;
        order::sort_entries(&mut entries, key.sort);
        // 指纹在排序后的中间行上算；随后只保留索引需要的名称与种类。
        // 中间行不带 id 与展示字段：10 万条时它们只该存在于「可见页」这一层
        // （#101 / #191）。
        let revision = revision_of(target, &entries);
        // 本地化名在指纹之后收进独立小表（#162）：指纹跟 id 一样只看真实名，
        // 本地化名变化不重铸条目身份。
        let labels = entries
            .iter()
            .filter_map(|entry| {
                entry
                    .label
                    .as_ref()
                    .map(|label| (entry.name.as_str().into(), label.as_str().into()))
            })
            .collect::<HashMap<_, _>>();
        let indexed = entries
            .into_iter()
            .map(|entry| IndexedEntry {
                name: entry.name,
                kind: entry.kind,
            })
            .collect();
        let snapshot = Arc::new(ListingSnapshot {
            revision,
            labels,
            entries: indexed,
            path: path.to_path_buf(),
        });

        if let Some(modified) = modified {
            self.store(key, modified, Arc::clone(&snapshot));
        }

        Ok(snapshot)
    }

    fn cached(&self, key: &CacheKey, modified: SystemTime) -> Option<Arc<ListingSnapshot>> {
        let mut cache = self.lock_cache();
        let position = cache
            .iter()
            .position(|entry| &entry.key == key && entry.modified == modified)?;
        let entry = cache.remove(position)?;
        let snapshot = Arc::clone(&entry.snapshot);
        cache.push_back(entry);
        Some(snapshot)
    }

    fn store(&self, key: CacheKey, modified: SystemTime, snapshot: Arc<ListingSnapshot>) {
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
            snapshot,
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
    snapshot: Arc<ListingSnapshot>,
}

/// 一份完整排序快照：条目清单 + 内容指纹（票 #70）。
///
/// 指纹随快照一起缓存，每次扫描只算一次：同一次扫描产出的所有页、以及基于
/// 它的区间解析，拿到的都是同一个 `revision`。
struct ListingSnapshot {
    /// 只留名称与种类：排序用完整摘要在扫描期完成，分页展示字段按需读盘。
    entries: Vec<IndexedEntry>,
    /// 名称 → 本地化展示名（票 #162）。绝大多数目录是空表（HashMap 空表
    /// 不分配）；IndexedEntry 本身不加字段，10 万条缓存行的内存纪律（#191）
    /// 不因少数本地化目录回潮。
    labels: HashMap<Box<str>, Box<str>>,
    revision: String,
    /// 条目的真实目录，仅后端持有；可见页用它读取即时展示元数据。
    path: PathBuf,
}

/// 缓存中的最小索引行：名称供排序 / 过滤 / 展示，种类供分组与 id 铸造。
///
/// 不缓存 id 字符串与展示元数据——10 万条时它们是大头，而每页只下发 200 条。
#[derive(Debug, Clone)]
struct IndexedEntry {
    name: String,
    kind: EntryKind,
}

impl order::SortEntry for IndexedEntry {
    fn kind(&self) -> EntryKind {
        self.kind
    }

    fn name(&self) -> &str {
        &self.name
    }

    // 大小 / 时间没进缓存（#191）；名字级补丁只在 Name / Kind 排序下使用这份
    // 比较结果，因此这两项留空不会改变可见页顺序。
    fn size_bytes(&self) -> Option<u64> {
        None
    }

    fn modified_at_ms(&self) -> Option<i64> {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CacheKey {
    root_id: String,
    segments: Vec<String>,
    sort: SortSpec,
    /// 可见性口径（票 #232）：同一目录的默认视图与「显示隐藏文件」是两份快照。
    show_hidden: bool,
}

impl CacheKey {
    fn new(target: &DirTarget, sort: SortSpec, show_hidden: bool) -> Self {
        Self {
            root_id: target.root_id.clone(),
            segments: target.segments.clone(),
            sort,
            show_hidden,
        }
    }
}

/// 解析逻辑目标并读取目录元数据。
///
/// 浏览层也必须走 verbatim 前缀：>260 字符的目录用裸路径取元数据会直接失败，
/// 长路径用户在第一屏就列不出条目（#39 P2-1）。拿不到 mtime 时返回 `None`，
/// 调用方据此不走缓存——宁可每次重扫也不返回永久过期数据。
fn inspect_target(target: &DirTarget) -> Result<(PathBuf, Option<SystemTime>), IpcError> {
    let path = roots::resolve_target(target)?;
    let metadata = std::fs::metadata(paths::verbose_path(&path)).map_err(map_io_error)?;
    if !metadata.is_dir() {
        return Err(IpcError::not_found("ipc.error.notDirectory"));
    }
    Ok((path, metadata.modified().ok()))
}

/// 扫描中间行（#191）。
///
/// 只为排序保留主键：名称、种类，以及当前排序键需要的大小 / 修改时间。
/// 旧实现让每条目录项都构造完整 `EntrySummary`（id 字符串 + 展示字段），
/// 10 万条时中间向量峰值近 20MB；映射成索引后这些堆页仍以「已释放但未归还」
/// 的形式留在提交内存里，正好吃掉 150MB 硬上限的余量。
struct ScanEntry {
    name: String,
    /// 本地化展示名（票 #162）：只有只读 / 系统属性目录读了 desktop.ini 才有。
    label: Option<String>,
    kind: EntryKind,
    size_bytes: Option<u64>,
    modified_at_ms: Option<i64>,
}

impl order::SortEntry for ScanEntry {
    fn kind(&self) -> EntryKind {
        self.kind
    }

    fn name(&self) -> &str {
        &self.name
    }

    fn label(&self) -> Option<&str> {
        self.label.as_deref()
    }

    fn size_bytes(&self) -> Option<u64> {
        self.size_bytes
    }

    fn modified_at_ms(&self) -> Option<i64> {
        self.modified_at_ms
    }
}

fn scan_directory(
    path: &Path,
    sort: SortSpec,
    show_hidden: bool,
) -> Result<Vec<ScanEntry>, IpcError> {
    // verbatim 前缀只解析一次：`DirEntry::path` 继承 `read_dir` 拿到的目录形式，
    // 逐条再走一遍等于每条都扫一遍字符串（#192）。
    let reader = std::fs::read_dir(paths::verbose_path(path)).map_err(map_io_error)?;
    let mut entries = Vec::new();
    // 只有按大小 / 时间排序才需要为 10 万条保留这些键；名称与类型排序时
    // 不保留，扫描期的属性读取语义不变（仍会读展示属性，避免行为分叉）。
    let needs_size = matches!(sort.key, SortKey::Size);
    let needs_modified = matches!(sort.key, SortKey::Modified);

    for item in reader {
        // 枚举与读取属性之间条目可能被外部进程删改：跳过这一条，不该让整页失败。
        let Ok(item) = item else {
            continue;
        };
        // 属性一次拿全：枚举自带链接自身属性，普通条目由它直接给出种类与
        // 展示字段，只有 junction / 符号链接才多读一次目标（票 #132 / #192）。
        let Some(attributes) = paths::entry_attributes(&item) else {
            continue;
        };
        // 可见性在排序前判定（票 #232）：被隐藏的条目根本不进快照，指纹、
        // 总数与行号都只描述用户看得到的这一份清单。
        if !attributes.is_visible_in_listing(show_hidden) {
            continue;
        }
        // 展示字段跟随目标；悬空链接退回链接自身的属性，这样它仍出现在列表里
        // 可供删除（票 #132）。
        let display = attributes.display_or_own();
        let kind = attributes.kind();
        let name = entry_name(&item);

        // 只对带只读 / 系统属性的目录解析 desktop.ini（Shell 同款判据，#162）：
        // 普通条目零额外读取，扫描成本不变。
        let label = if attributes.is_localization_candidate() {
            localized_label(&item.path())
        } else {
            None
        };

        entries.push(ScanEntry {
            name,
            label,
            kind,
            size_bytes: if needs_size && kind == EntryKind::File {
                Some(display.len())
            } else {
                None
            },
            modified_at_ms: if needs_modified {
                modified_ms(display)
            } else {
                None
            },
        });
    }

    Ok(entries)
}

/// 读取目录的 desktop.ini 本地化资源名（票 #162 P3）。
///
/// Windows Shell 只对带只读 / 系统属性的目录解析 desktop.ini——调用方已用
/// [`paths::EntryAttributes::is_localization_candidate`] 预筛过。任何失败
/// （文件不存在、编码不合、没有键、间接串展开不了）都返回 `None`：本地化名
/// 是展示增强，绝不让这一条拖垮扫描。
fn localized_label(directory: &Path) -> Option<String> {
    let ini = directory.join("desktop.ini");
    let bytes = std::fs::read(paths::verbose_path(&ini)).ok()?;
    let text = decode_desktop_ini(&bytes)?;
    let value = shell_class_info_value(&text, "LocalizedResourceName")?;
    match value {
        value if value.is_empty() => None,
        // `@shell32.dll,-21781` 这类间接串指向系统 DLL 的字符串资源表，
        // zh-CN 系统目录的真实形态；展开成当前 UI 语言的文本。
        value if value.starts_with('@') => load_indirect_string(&value[1..]),
        value => Some(value),
    }
}

/// desktop.ini 的编码：Shell 写入的是带 BOM 的 UTF-16LE（系统目录全部如此），
/// 也有工具写 UTF-8。按 BOM 分派；无 BOM 按 UTF-8 解（孤立字节替换掉，不让
/// 手工文件挂掉整个扫描）。
fn decode_desktop_ini(bytes: &[u8]) -> Option<String> {
    let utf16 = |rest: &[u8], little_endian: bool| -> String {
        let units = rest
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| {
                if little_endian {
                    u16::from_le_bytes(*pair)
                } else {
                    u16::from_be_bytes(*pair)
                }
            })
            .collect::<Vec<_>>();
        String::from_utf16_lossy(&units)
    };
    match bytes {
        [0xFF, 0xFE, rest @ ..] => Some(utf16(rest, true)),
        [0xFE, 0xFF, rest @ ..] => Some(utf16(rest, false)),
        [0xEF, 0xBB, 0xBF, rest @ ..] => Some(String::from_utf8_lossy(rest).into_owned()),
        [] => None,
        _ => Some(String::from_utf8_lossy(bytes).into_owned()),
    }
    .map(|text| text.strip_prefix('\u{FEFF}').unwrap_or(&text).to_owned())
}

/// 在 INI 文本里取 `[.ShellClassInfo]` 段的指定键值（段名与键名大小写不敏感）。
///
/// 只实现本票需要的单段单键；desktop.ini 其余键（ConfirmFileOp 等）与本地化
/// 名无关。缺段或缺键返回 `None`。
fn shell_class_info_value(text: &str, key: &str) -> Option<String> {
    let mut in_section = false;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') && line.ends_with(']') {
            in_section = line.eq_ignore_ascii_case("[.ShellClassInfo]");
            continue;
        }
        if !in_section {
            continue;
        }
        if let Some((name, value)) = line.split_once('=')
            && name.trim().eq_ignore_ascii_case(key)
        {
            return Some(value.trim().to_owned());
        }
    }
    None
}

/// 用 Shell 解析 `@dll,-resourceID` 形式的间接串（shlwapi 的既有能力）。
///
/// 资源 id 指向系统 DLL 的字符串表；展开失败（DLL 不存在 / id 无值）返回
/// `None`，该条目退回真实目录名。
#[cfg(windows)]
fn load_indirect_string(source: &str) -> Option<String> {
    use windows_sys::Win32::UI::Shell::SHLoadIndirectString;

    let mut source: Vec<u16> = source.encode_utf16().collect();
    source.push(0);
    let mut buffer = [0u16; 512];
    let status = unsafe {
        SHLoadIndirectString(
            source.as_ptr(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            std::ptr::null_mut(),
        )
    };
    if status != 0 {
        return None;
    }
    let end = buffer.iter().position(|&unit| unit == 0)?;
    String::from_utf16(&buffer[..end])
        .ok()
        .filter(|label| !label.is_empty())
}

#[cfg(not(windows))]
fn load_indirect_string(_source: &str) -> Option<String> {
    None
}

/// 条目名称转 `String`：合法 UTF-8 的常见情况直接接管原缓冲区，不再多一次
/// 分配与拷贝；孤立代理项才回落到 lossy（替换字符行为与旧实现一致）。
fn entry_name(item: &std::fs::DirEntry) -> String {
    match item.file_name().into_string() {
        Ok(name) => name,
        Err(name) => name.to_string_lossy().into_owned(),
    }
}

/// 条目的稳定 64 位哈希（根 + 片段 + 名称 + 种类）。
///
/// `mint_entry_id` 与扫描期指纹共用它：id 的十六进制字符串只是这个数的展示
/// 形式，算指纹时不必先把它格式化成 `String` 再哈希（#191）。
fn entry_hash(target: &DirTarget, name: &str, kind: EntryKind) -> u64 {
    let mut hasher = DefaultHasher::new();
    target.root_id.hash(&mut hasher);
    target.segments.hash(&mut hasher);
    name.hash(&mut hasher);
    (kind == EntryKind::Directory).hash(&mut hasher);
    hasher.finish()
}

/// 目录内唯一的不透明条目 id。
///
/// id 是「根 + 片段 + 名称 + 种类」的稳定哈希：确定性意味着变更请求可以由
/// 后端按磁盘上的真实种类重算比对来验伪，不需要服务端会话状态（句柄注册表
/// 已于 2026-11-30 退役——10 万目录的全量扫描会把 FIFO 注册表冲到只剩尾部，
/// 前段条目的操作会永远失败）。用哈希而不是名称本身，避免前端把 id 当路径
/// 片段使用。
pub fn mint_entry_id(target: &DirTarget, name: &str, kind: EntryKind) -> String {
    format!("{:016x}", entry_hash(target, name, kind))
}

/// 排序快照的内容指纹（票 #70）：按序的「条目哈希 + 种类」的 64 位哈希。
///
/// 条目哈希本身是「根 + 片段 + 名称 + 种类」的稳定哈希，所以指纹对同一目录的
/// 内容变化敏感、对缓存淘汰不敏感——这正是只比条目数缺的那一维。用十六进制
/// 字符串下发：u64 过 JS number 会丢精度，原样回传就比不上了。
fn revision_of<T: order::SortEntry>(target: &DirTarget, entries: &[T]) -> String {
    let mut hasher = DefaultHasher::new();
    for entry in entries {
        entry_hash(target, entry.name(), entry.kind()).hash(&mut hasher);
        (entry.kind() == EntryKind::Directory).hash(&mut hasher);
    }
    format!("{:016x}", hasher.finish())
}

fn modified_ms(metadata: &std::fs::Metadata) -> Option<i64> {
    let modified = metadata.modified().ok()?;
    let since_epoch = modified.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(since_epoch.as_millis()).ok()
}

fn page_from<F>(
    entries: &[IndexedEntry],
    labels: &HashMap<Box<str>, Box<str>>,
    revision: &str,
    page: PageRequest,
    query: &FilterQuery,
    materialize: F,
) -> DirListingPage
where
    F: Fn(&IndexedEntry) -> EntrySummary,
{
    let start = usize::try_from(page.offset).unwrap_or(usize::MAX);
    let limit = usize::from(page.limit);
    let mut total: u64 = 0;
    let mut selected: Vec<EntrySummary> = Vec::with_capacity(limit.min(entries.len()));

    // 单趟扫描：`total` 是命中总数（不受分页影响），但只为落进本页窗口的条目
    // 构造完整摘要——10 万条目不进前端，也不在后端缓存里长期驻留（ADR-0005）。
    // 过滤词命中本地化名的行同样计入（#162）：用户看到的名字就该搜得到。
    for entry in entries {
        let label = labels.get(entry.name.as_str()).map(|label| &**label);
        if !query.matches(&entry.name) && !label.is_some_and(|label| query.matches(label)) {
            continue;
        }
        let index = usize::try_from(total).unwrap_or(usize::MAX);
        if index >= start && index < start.saturating_add(limit) {
            selected.push(materialize(entry));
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
        revision: revision.to_owned(),
    }
}

/// 为可见行补上扫描期被收窄掉的展示字段。
///
/// 元数据读失败（条目刚被外部删改）不抛错也不挪行：快照已经定过这份视图，
/// 这里只把该行降级成「无大小 / 无时间」，让前端仍能按同一行号渲染。
fn summarize_visible(
    entry: &IndexedEntry,
    path: &Path,
    target: &DirTarget,
    labels: &HashMap<Box<str>, Box<str>>,
) -> EntrySummary {
    let child = path.join(&entry.name);
    // 与扫描期同一套合并探测：普通行一次 lstat 拿到全部展示字段，只有链接
    // 才多读一次跟随属性（#192）。≤200 行，不把标记塞进 10 万条缓存索引。
    let attributes = paths::path_attributes(&child);
    let display = attributes
        .as_ref()
        .and_then(paths::EntryAttributes::display);
    EntrySummary {
        id: mint_entry_id(target, &entry.name, entry.kind),
        name: entry.name.clone(),
        label: labels
            .get(entry.name.as_str())
            .map(|label| label.to_string()),
        kind: entry.kind,
        size_bytes: if entry.kind == EntryKind::Directory {
            None
        } else {
            display.map(std::fs::Metadata::len)
        },
        modified_at_ms: display.and_then(modified_ms),
        is_placeholder: display.is_some_and(paths::is_placeholder_metadata),
        is_symlink: attributes.is_some_and(|attributes| attributes.is_symlink()),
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
    // Win32 ERROR_NOT_READY (21)：空读卡器 / 未插盘。与通用 IO 分开，前端可
    // 给出「请插入介质」而不是笼统的「磁盘操作失败」（票 #159）。
    if error.raw_os_error() == Some(21) {
        return IpcError::not_ready("ipc.error.notReady");
    }
    match error.kind() {
        std::io::ErrorKind::NotFound => IpcError::not_found("ipc.error.notFound"),
        std::io::ErrorKind::PermissionDenied => IpcError::access_denied("ipc.error.accessDenied"),
        _ => IpcError::io_error("ipc.error.ioError"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{IpcErrorCode, SortDirection, SortKey};
    use std::path::PathBuf;

    #[test]
    fn error_not_ready_is_mapped_to_its_own_code() {
        // ERROR_NOT_READY (21)：空读卡器不能退化成通用 IO。
        let error = map_io_error(std::io::Error::from_raw_os_error(21));
        assert_eq!(error.code, IpcErrorCode::NotReady);
        assert_eq!(error.message_key, "ipc.error.notReady");
    }

    #[test]
    fn generic_os_error_stays_io_error() {
        let error = map_io_error(std::io::Error::other("boom"));
        assert_eq!(error.code, IpcErrorCode::IoError);
    }

    fn indexed(name: &str) -> IndexedEntry {
        IndexedEntry {
            name: name.to_owned(),
            kind: EntryKind::File,
        }
    }

    /// 单测不读盘：用固定元数据把索引行还原成 IPC 摘要。
    fn materialize(entry: &IndexedEntry) -> EntrySummary {
        EntrySummary {
            id: entry.name.clone(),
            name: entry.name.clone(),
            label: None,
            kind: entry.kind,
            size_bytes: Some(1),
            modified_at_ms: Some(0),
            is_placeholder: false,
            is_symlink: false,
        }
    }

    /// 造一条真实存在的 >260 字符目录（每段仍短于 Win32 组件上限）。
    fn deep_directory(base: &Path) -> PathBuf {
        let mut path = base.to_path_buf();
        for index in 0..4 {
            path.push(format!("seg{index}-{}", "x".repeat(72)));
        }
        path
    }

    /// `page_from` 只透传指纹，不参与计算——单测给固定值即可。
    const TEST_REVISION: &str = "9f2c1a7b4e6d8035";

    fn view_range(start: u32, end: u32, expected_total: u64, expected_revision: &str) -> ViewRange {
        ViewRange {
            start,
            end,
            expected_total,
            expected_revision: expected_revision.to_owned(),
            sort: SortSpec {
                key: SortKey::Name,
                direction: SortDirection::Asc,
            },
            filter: None,
            show_hidden: false,
        }
    }

    /// 取某目录当前快照的指纹——等价于前端刷完第一页后记住的那个值。
    fn current_revision(service: &ListingService, target: &DirTarget) -> String {
        service
            .page(&DirListingRequest {
                target: target.clone(),
                page: PageRequest {
                    offset: 0,
                    limit: 10,
                },
                sort: SortSpec {
                    key: SortKey::Name,
                    direction: SortDirection::Asc,
                },
                filter: None,
                show_hidden: false,
            })
            .expect("读取快照")
            .revision
    }

    fn names_of(entries: &[OperationEntry]) -> Vec<&str> {
        entries.iter().map(|entry| entry.name.as_str()).collect()
    }

    #[test]
    fn indexed_entry_stays_smaller_than_a_full_summary() {
        // #101 的内存收窄依赖这条结构性质：缓存里 10 万行若退回完整摘要，
        // 工作集会重新贴着 150MB 硬上限。
        assert!(std::mem::size_of::<IndexedEntry>() < std::mem::size_of::<EntrySummary>());
    }

    #[test]
    fn page_reports_next_offset_until_the_end() {
        let entries: Vec<_> = (0..5).map(|index| indexed(&format!("e{index}"))).collect();
        let no_filter = FilterQuery::default();

        let first = page_from(
            &entries,
            &HashMap::new(),
            TEST_REVISION,
            PageRequest {
                offset: 0,
                limit: 2,
            },
            &no_filter,
            materialize,
        );
        assert_eq!(first.total, 5);
        assert_eq!(first.next_offset, Some(2));
        assert_eq!(first.entries.len(), 2);

        let last = page_from(
            &entries,
            &HashMap::new(),
            TEST_REVISION,
            PageRequest {
                offset: 4,
                limit: 2,
            },
            &no_filter,
            materialize,
        );
        assert_eq!(last.next_offset, None);
        assert_eq!(last.entries.len(), 1);
    }

    #[test]
    fn offset_past_the_end_returns_empty_page_without_error() {
        let entries = vec![indexed("only")];
        let page = page_from(
            &entries,
            &HashMap::new(),
            TEST_REVISION,
            PageRequest {
                offset: 10,
                limit: 2,
            },
            &FilterQuery::default(),
            materialize,
        );

        assert_eq!(page.total, 1);
        assert!(page.entries.is_empty());
        assert_eq!(page.next_offset, None);
    }

    #[test]
    fn filter_counts_all_matches_but_only_slices_the_requested_page() {
        let entries: Vec<_> = (0..9)
            .map(|index| indexed(&format!("报告-{index}.txt")))
            .collect();
        let query = FilterQuery::parse(Some("报告"));

        let page = page_from(
            &entries,
            &HashMap::new(),
            TEST_REVISION,
            PageRequest {
                offset: 4,
                limit: 2,
            },
            &query,
            materialize,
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
            indexed("Report 2026-Q4.PDF"),
            indexed("report draft.txt"),
            indexed("notes.txt"),
        ];
        let query = FilterQuery::parse(Some("REPORT q4"));

        let page = page_from(
            &entries,
            &HashMap::new(),
            TEST_REVISION,
            PageRequest {
                offset: 0,
                limit: 10,
            },
            &query,
            materialize,
        );

        assert_eq!(page.total, 1);
        assert_eq!(page.entries[0].name, "Report 2026-Q4.PDF");
    }

    #[test]
    fn no_match_yields_zero_total_and_no_next_offset() {
        let entries = vec![indexed("a.txt")];
        let page = page_from(
            &entries,
            &HashMap::new(),
            TEST_REVISION,
            PageRequest {
                offset: 0,
                limit: 10,
            },
            &FilterQuery::parse(Some("找不到")),
            materialize,
        );

        assert_eq!(page.total, 0);
        assert!(page.entries.is_empty());
        assert_eq!(page.next_offset, None);
    }

    #[test]
    fn name_sort_keeps_only_sort_keys_in_scan_rows() {
        // #191：默认按名称排序时，扫描中间行不能为 10 万条保留大小 / 时间，
        // 否则超大目录的中间峰值会重新吃掉 150MB 硬上限的余量。
        let dir = tempfile::tempdir().expect("临时目录");
        std::fs::write(paths::verbose_path(&dir.path().join("a.txt")), b"x").expect("写入夹具");
        std::fs::write(paths::verbose_path(&dir.path().join("b.txt")), b"yyy").expect("写入夹具");

        let rows = scan_directory(
            dir.path(),
            SortSpec {
                key: SortKey::Name,
                direction: SortDirection::Asc,
            },
            true,
        )
        .expect("扫描临时目录");
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|row| row.size_bytes.is_none()));
        assert!(rows.iter().all(|row| row.modified_at_ms.is_none()));

        let by_size = scan_directory(
            dir.path(),
            SortSpec {
                key: SortKey::Size,
                direction: SortDirection::Asc,
            },
            true,
        )
        .expect("按大小扫描临时目录");
        assert!(by_size.iter().all(|row| row.size_bytes.is_some()));
        assert!(by_size.iter().all(|row| row.modified_at_ms.is_none()));
    }

    #[cfg(windows)]
    #[test]
    fn page_keeps_link_and_placeholder_flags_after_the_merged_probe() {
        // #192：扫描期属性探测由 4 次合并成 1 次，链接 / 占位 / 大小语义不得变。
        let dir = tempfile::tempdir().expect("临时目录");
        let target_dir = dir.path().join("目标");
        std::fs::create_dir(&target_dir).expect("junction 目标");
        std::fs::write(dir.path().join("a.txt"), b"abc").expect("普通文件夹具");
        std::fs::write(dir.path().join("占位.txt"), b"x").expect("占位文件夹具");
        let link = dir.path().join("链接");
        let junction = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&target_dir)
            .output()
            .expect("mklink /J 必须可用");
        assert!(junction.status.success(), "junction 夹具创建失败");
        let offline = std::process::Command::new("attrib")
            .arg("+O")
            .arg(dir.path().join("占位.txt"))
            .output()
            .expect("attrib 必须可用");
        assert!(offline.status.success(), "占位属性设置失败");

        let target = roots::target_from_path(dir.path()).expect("临时目录必须能解析为逻辑目标");
        let page = ListingService::new()
            .page(&DirListingRequest {
                target,
                page: PageRequest {
                    offset: 0,
                    limit: 20,
                },
                sort: SortSpec {
                    key: SortKey::Name,
                    direction: SortDirection::Asc,
                },
                filter: None,
                show_hidden: false,
            })
            .expect("枚举含链接与占位文件的目录");
        let row = |name: &str| {
            page.entries
                .iter()
                .find(|entry| entry.name == name)
                .unwrap_or_else(|| panic!("{name} 必须出现在列表里"))
        };

        assert_eq!(row("链接").kind, EntryKind::Directory);
        assert!(row("链接").is_symlink, "junction 必须带链接标记");
        assert!(row("占位.txt").is_placeholder, "OFFLINE 文件必须判为占位");
        assert!(!row("占位.txt").is_symlink);
        assert!(!row("a.txt").is_placeholder);
        assert_eq!(row("a.txt").size_bytes, Some(3));
    }

    /// 写一份 Shell 同款形态的 desktop.ini：UTF-16LE BOM + `.ShellClassInfo` 段。
    #[cfg(windows)]
    fn write_utf16_ini(path: &Path, value: &str) {
        let mut bytes: Vec<u8> = vec![0xFF, 0xFE];
        for unit in format!("[.ShellClassInfo]\r\nLocalizedResourceName={value}\r\n").encode_utf16()
        {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        std::fs::write(paths::verbose_path(path), bytes).expect("写 desktop.ini");
    }

    #[cfg(windows)]
    fn set_readonly(path: &Path, enabled: bool) {
        let flag = if enabled { "+R" } else { "-R" };
        let output = std::process::Command::new("attrib")
            .arg(flag)
            .arg(path)
            .output()
            .expect("attrib 必须可用");
        assert!(output.status.success(), "attrib {flag} 失败: {path:?}");
    }

    #[test]
    fn desktop_ini_parsing_covers_the_shell_written_shapes() {
        // UTF-16LE BOM（系统目录的真实形态）；键名大小写不敏感。
        let mut utf16le: Vec<u8> = vec![0xFF, 0xFE];
        for unit in
            "[.ShellClassInfo]\r\nLocalizedResourceName=@shell32.dll,-21781\r\n".encode_utf16()
        {
            utf16le.extend_from_slice(&unit.to_le_bytes());
        }
        let text = decode_desktop_ini(&utf16le).expect("UTF-16LE 可解");
        assert_eq!(
            shell_class_info_value(&text, "localizedresourcename").as_deref(),
            Some("@shell32.dll,-21781")
        );

        // UTF-8 直读；其它段里的同名键不误取；键名比较大小写不敏感。
        let utf8 =
            b"[Other]\r\nLocalizedResourceName=wrong\r\n[.ShellClassInfo]\r\nlocalizedName=doc";
        let text = decode_desktop_ini(utf8).expect("UTF-8 可解");
        assert_eq!(
            shell_class_info_value(&text, "localizedresourcename"),
            None,
            "其它段里的同名键不误取"
        );
        assert_eq!(
            shell_class_info_value(&text, "localizedName").as_deref(),
            Some("doc"),
            "键名大小写不敏感"
        );
        assert_eq!(decode_desktop_ini(b""), None, "空文件不给空标签");
    }

    #[cfg(windows)]
    #[test]
    fn indirect_string_that_cannot_expand_falls_back_to_none() {
        // 不存在的 DLL：SHLoadIndirectString 失败 → 该条目退回真实目录名。
        assert_eq!(load_indirect_string("@no-such-dll-buddyx.dll,-1"), None);
    }

    /// 票 #162 P3 集成：只读目录的 desktop.ini 本地化名出现在列表里；普通
    /// 目录即便有 desktop.ini 也不读（Shell 同款判据）；名称排序与过滤跟随
    /// 本地化名，路径操作仍用真实名（id / 改名输入框用 name）。
    #[cfg(windows)]
    #[test]
    fn localized_labels_surface_for_readonly_directories_and_drive_sort_and_filter() {
        let dir = tempfile::tempdir().expect("临时目录");
        let make = |name: &str, value: &str| {
            let path = dir.path().join(name);
            std::fs::create_dir(paths::verbose_path(&path)).expect("目录夹具");
            write_utf16_ini(&path.join("desktop.ini"), value);
            path
        };
        // 真实名序（aa < zz）与本地化名序（白菜 < 苹果）刻意相反。
        let white = make("zz目录", "a白菜");
        let apple = make("aa目录", "z苹果");
        make("普通目录", "不该生效的名字");
        set_readonly(&white, true);
        set_readonly(&apple, true);

        let target = roots::target_from_path(dir.path()).expect("临时目录必须能解析为逻辑目标");
        let service = ListingService::new();
        let sort = SortSpec {
            key: SortKey::Name,
            direction: SortDirection::Asc,
        };
        let page = service
            .page(&DirListingRequest {
                target: target.clone(),
                page: PageRequest {
                    offset: 0,
                    limit: 20,
                },
                sort,
                filter: None,
                show_hidden: false,
            })
            .expect("枚举含本地化目录");
        let row = |name: &str| {
            page.entries
                .iter()
                .find(|entry| entry.name == name)
                .unwrap_or_else(|| panic!("{name} 必须出现在列表里"))
        };

        assert_eq!(
            row("zz目录").label.as_deref(),
            Some("a白菜"),
            "只读目录的本地化名必须随页下发"
        );
        assert_eq!(row("aa目录").label.as_deref(), Some("z苹果"));
        assert_eq!(row("普通目录").label, None, "无只读属性不读 desktop.ini");
        assert_eq!(
            row("zz目录").name,
            "zz目录",
            "真实名保持不动（路径操作用它）"
        );

        let order = page
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect::<Vec<_>>();
        let white_at = order
            .iter()
            .position(|name| *name == "zz目录")
            .expect("zz目录");
        let apple_at = order
            .iter()
            .position(|name| *name == "aa目录")
            .expect("aa目录");
        assert!(white_at < apple_at, "排序必须跟随本地化名: {order:?}");

        // 过滤词命中本地化名（真实名里没有「白菜」二字）。
        let filtered = service
            .page(&DirListingRequest {
                target,
                page: PageRequest {
                    offset: 0,
                    limit: 20,
                },
                sort,
                filter: Some("白菜".to_owned()),
                show_hidden: false,
            })
            .expect("按本地化名过滤");
        assert_eq!(filtered.total, 1, "过滤词命中本地化名");
        assert_eq!(filtered.entries[0].name, "zz目录");
        assert_eq!(filtered.entries[0].label.as_deref(), Some("a白菜"));
    }

    #[test]
    fn page_lists_a_directory_beyond_the_legacy_path_limit() {
        let dir = tempfile::tempdir().expect("临时目录");
        let deep = deep_directory(dir.path());
        assert!(paths::path_units(&deep) > paths::LEGACY_MAX_PATH);
        std::fs::create_dir_all(paths::verbose_path(&deep)).expect("创建长路径夹具");
        std::fs::write(paths::verbose_path(&deep.join("深层.txt")), b"x").expect("写入夹具");
        let target = roots::target_from_path(&deep).expect("长路径必须可解析为逻辑目标");
        let service = ListingService::new();

        let page = service
            .page(&DirListingRequest {
                target,
                page: PageRequest {
                    offset: 0,
                    limit: 10,
                },
                sort: SortSpec {
                    key: SortKey::Name,
                    direction: SortDirection::Asc,
                },
                filter: None,
                show_hidden: false,
            })
            .expect("超过 MAX_PATH 的目录必须可浏览");

        assert_eq!(page.total, 1);
        assert_eq!(page.entries[0].name, "深层.txt");
        std::fs::remove_dir_all(paths::verbose_path(&deep)).expect("清理长路径夹具");
    }

    #[test]
    fn resolve_range_slices_the_same_sorted_view_the_page_shows() {
        let dir = tempfile::tempdir().expect("临时目录");
        for name in ["b.txt", "a.txt", "c.txt"] {
            std::fs::write(dir.path().join(name), b"x").expect("写入夹具");
        }
        let target = roots::target_from_path(dir.path()).expect("临时目录必须能解析为逻辑目标");
        let service = ListingService::new();
        let revision = current_revision(&service, &target);

        let entries = service
            .resolve_range(&target, &view_range(1, 2, 3, &revision))
            .expect("区间必须解析成功");

        assert_eq!(names_of(&entries), vec!["b.txt", "c.txt"]);
        // id 必须是后端自己铸造的那一个：下游 `resolve_entries` 会按盘上真实
        // 种类重算比对，对不上整批判 entryMismatch。
        assert_eq!(
            entries[0].id,
            mint_entry_id(&target, "b.txt", EntryKind::File)
        );
    }

    #[test]
    fn resolve_range_counts_rows_in_the_filtered_view() {
        let dir = tempfile::tempdir().expect("临时目录");
        for name in ["报告-1.txt", "notes.txt", "报告-2.txt"] {
            std::fs::write(dir.path().join(name), b"x").expect("写入夹具");
        }
        let target = roots::target_from_path(dir.path()).expect("临时目录必须能解析为逻辑目标");
        let service = ListingService::new();
        let revision = current_revision(&service, &target);

        let mut range = view_range(0, 0, 2, &revision);
        range.filter = Some("报告".to_owned());
        let entries = service
            .resolve_range(&target, &range)
            .expect("区间必须解析成功");

        assert_eq!(
            names_of(&entries),
            vec!["报告-1.txt"],
            "行号只在命中集上计数，不是全量排序的位置"
        );
    }

    #[test]
    fn resolve_range_rejects_a_stale_expected_total() {
        let dir = tempfile::tempdir().expect("临时目录");
        std::fs::write(dir.path().join("a.txt"), b"x").expect("写入夹具");
        let target = roots::target_from_path(dir.path()).expect("临时目录必须能解析为逻辑目标");
        let service = ListingService::new();
        let revision = current_revision(&service, &target);

        let error = service
            .resolve_range(&target, &view_range(0, 0, 99, &revision))
            .expect_err("视图总数不符必须整单拒绝");

        assert_eq!(error.code, IpcErrorCode::NotFound);
        assert_eq!(error.message_key, "ipc.error.selectionExpired");
    }

    #[test]
    fn resolve_range_rejects_a_stale_revision_even_when_the_count_matches() {
        // 票 #70 的核心回归：删一个、建一个，条目数不变但行号已经错位。
        let dir = tempfile::tempdir().expect("临时目录");
        for name in ["a.txt", "b.txt", "c.txt"] {
            std::fs::write(dir.path().join(name), b"x").expect("写入夹具");
        }
        let target = roots::target_from_path(dir.path()).expect("临时目录必须能解析为逻辑目标");
        let service = ListingService::new();
        let stale_revision = current_revision(&service, &target);

        std::fs::remove_file(dir.path().join("a.txt")).expect("删掉靠前的条目");
        std::fs::write(dir.path().join("x.txt"), b"x").expect("新建一个条目");

        let error = service
            .resolve_range(&target, &view_range(0, 2, 3, &stale_revision))
            .expect_err("等量增删后过期指纹必须整单拒绝");

        assert_eq!(error.code, IpcErrorCode::NotFound);
        assert_eq!(error.message_key, "ipc.error.selectionExpired");
    }

    #[test]
    fn resolve_range_accepts_a_known_revision_after_the_cache_was_evicted() {
        // 指纹不是单调代次：缓存淘汰后重扫，内容没变就必须仍然接受。
        let root = tempfile::tempdir().expect("临时根目录");
        let dir = root.path().join("目标");
        std::fs::create_dir(&dir).expect("创建目标目录");
        let target = roots::target_from_path(&dir).expect("临时目录必须能解析为逻辑目标");
        for name in ["a.txt", "b.txt"] {
            std::fs::write(dir.join(name), b"x").expect("写入夹具");
        }
        let service = ListingService::new();
        let revision = current_revision(&service, &target);

        // 浏览 5 个同级目录（不在目标目录里建，否则改的是目标自己的内容），
        // 把容量 4 的排序缓存挤干净。
        for index in 0..5 {
            let other = root.path().join(format!("other-{index}"));
            std::fs::create_dir(&other).expect("创建旁路目录");
            std::fs::write(other.join("filler.txt"), b"x").expect("写入旁路条目");
            let other_target =
                roots::target_from_path(&other).expect("旁路目录必须能解析为逻辑目标");
            current_revision(&service, &other_target);
        }

        let entries = service
            .resolve_range(&target, &view_range(0, 1, 2, &revision))
            .expect("目录没变，同一指纹必须仍被接受");
        assert_eq!(names_of(&entries), vec!["a.txt", "b.txt"]);
    }

    #[test]
    fn revision_is_identical_from_cache_hit_and_forced_rescan() {
        let dir = tempfile::tempdir().expect("临时目录");
        let target = roots::target_from_path(dir.path()).expect("临时目录必须能解析为逻辑目标");
        for name in ["a.txt", "b.txt", "c.txt"] {
            std::fs::write(dir.path().join(name), b"x").expect("写入夹具");
        }
        let service = ListingService::new();
        let sort = SortSpec {
            key: SortKey::Name,
            direction: SortDirection::Asc,
        };

        let cached = service.listing(&target, sort, false).expect("首次扫描");
        let hit = service.listing(&target, sort, false).expect("缓存命中");
        let rescanned = service.rescan(&target, sort, false).expect("强制重扫");

        assert_eq!(cached.revision, hit.revision, "缓存命中必须复用同一指纹");
        assert_eq!(
            cached.revision, rescanned.revision,
            "内容相同时，重扫必须得到同一指纹"
        );
    }

    /// 名字级补丁也要遵守可见性口径（票 #232）：默认视图不会因为来了一个
    /// hidden 条目就长出这一行，显示隐藏文件的缓存才会补进去。
    #[cfg(windows)]
    #[test]
    fn name_patch_respects_the_visibility_switch() {
        fn set_attributes(path: &Path, flag: &str) {
            let output = std::process::Command::new("attrib")
                .arg(flag)
                .arg(path)
                .output()
                .expect("attrib 必须可用");
            assert!(output.status.success(), "attrib {flag} 失败: {path:?}");
        }

        let dir = tempfile::tempdir().expect("临时目录");
        std::fs::write(dir.path().join("可见.txt"), b"x").expect("写入夹具");
        let target = roots::target_from_path(dir.path()).expect("临时目录必须能解析为逻辑目标");
        let service = ListingService::new();
        let sort = SortSpec {
            key: SortKey::Name,
            direction: SortDirection::Asc,
        };
        let request = |show_hidden: bool| DirListingRequest {
            target: target.clone(),
            page: PageRequest {
                offset: 0,
                limit: 20,
            },
            sort,
            filter: None,
            show_hidden,
        };

        // 先把两个口径的快照都建好，再让隐藏文件出现并走补丁路径。
        service.page(&request(false)).expect("默认视图");
        service.page(&request(true)).expect("显示隐藏文件视图");

        let hidden = dir.path().join("隐藏.txt");
        std::fs::write(&hidden, b"x").expect("写入隐藏夹具");
        set_attributes(&hidden, "+H");
        service.patch_changed_names(&target, &["隐藏.txt".to_owned()]);

        let default_view = service.page(&request(false)).expect("补丁后的默认视图");
        assert_eq!(
            default_view
                .entries
                .iter()
                .map(|e| e.name.as_str())
                .collect::<Vec<_>>(),
            vec!["可见.txt"],
            "默认视图不得补进 hidden 条目"
        );
        let with_hidden = service.page(&request(true)).expect("补丁后的隐藏视图");
        assert_eq!(
            with_hidden
                .entries
                .iter()
                .map(|e| e.name.as_str())
                .collect::<Vec<_>>(),
            vec!["可见.txt", "隐藏.txt"],
            "显示隐藏文件的口径必须补进 hidden 条目"
        );
    }
}
