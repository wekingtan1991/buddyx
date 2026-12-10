//! 取图服务的共享护栏与有界结构（票 #14 / #156 / #59）。
//!
//! 图标与缩略图是两条独立的取图管线，但「可见页登记 → 解码位图 LRU → 专用
//! Shell 线程」三段结构，以及 #156 的超时 / 熔断护栏必须完全同构。把这几段
//! 收在本模块，避免缩略图另写一套更弱的护栏（票 #59 的硬约束）。
//!
//! 内存红线（ADR-0005 / #101）：登记表容量固定，位图按像素设预算，离屏条目
//! 既不请求也不驻留；Shell 原始字节不跨 IPC、不缓存。

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use crate::contract::{
    EntryIcon, EntryThumbnail, ICON_CACHE_MAX_PIXELS, ICON_REGISTRY_CAPACITY,
    THUMBNAIL_CACHE_MAX_PIXELS,
};

/// 取图安全阈值（票 #156）。数值按真实 Shell 取图延迟分布校准，两条管线共用。
#[derive(Debug, Clone, Copy)]
pub(crate) struct SafetyLimits {
    /// 排队等待上限：超过即降级，不计入执行超时。
    pub(crate) queue_wait: Duration,
    /// 单次 Shell 执行上限：超过计一次执行超时。
    pub(crate) execution: Duration,
    /// 连续超时达该值即熔断整批。
    pub(crate) consecutive_timeouts: usize,
}

impl Default for SafetyLimits {
    fn default() -> Self {
        Self {
            queue_wait: Duration::from_secs(10),
            execution: Duration::from_secs(2),
            consecutive_timeouts: 3,
        }
    }
}

/// 熔断状态：执行超时与排队超时分开计数，互不冒充（票 #156）。
#[derive(Default)]
pub(crate) struct CircuitBreaker {
    consecutive_execution_timeouts: usize,
    consecutive_queue_timeouts: usize,
    open: bool,
}

impl CircuitBreaker {
    pub(crate) fn is_open(&self) -> bool {
        self.open
    }

    /// 任务已出队：排队是健康的，清掉排队超时累计。
    pub(crate) fn note_dequeued(&mut self) {
        self.consecutive_queue_timeouts = 0;
    }

    /// 一次完整取图结束：两类连续超时都归零。
    pub(crate) fn note_success(&mut self) {
        self.consecutive_execution_timeouts = 0;
        self.consecutive_queue_timeouts = 0;
    }

    pub(crate) fn note_execution_timeout(&mut self, threshold: usize) {
        self.consecutive_execution_timeouts = self.consecutive_execution_timeouts.saturating_add(1);
        self.open |= self.consecutive_execution_timeouts >= threshold;
    }

    pub(crate) fn note_queue_timeout(&mut self, threshold: usize) {
        self.consecutive_queue_timeouts = self.consecutive_queue_timeouts.saturating_add(1);
        // 单线程 worker 连续排队超时说明前序调用已占死该线程；即便无法归因
        // 为执行超时，也必须停批，否则后续请求会无限排队。
        self.open |= self.consecutive_queue_timeouts >= threshold;
    }
}

/// 可见页登记表：只记后端下发过的条目，FIFO 淘汰最旧的一批。
///
/// #101 退役的全量句柄表容量是 2 万且会被 10 万次扫描冲掉；这里只登记每页
/// 200 条、总容量 2048，覆盖前端的 8 页缓存窗口，内存量级只有几十 KiB。
pub(crate) struct VisibleRegistry {
    paths: HashMap<String, PathBuf>,
    order: VecDeque<String>,
}

impl VisibleRegistry {
    pub(crate) fn new() -> Self {
        Self {
            paths: HashMap::with_capacity(ICON_REGISTRY_CAPACITY),
            order: VecDeque::with_capacity(ICON_REGISTRY_CAPACITY),
        }
    }

    /// 登记或重登记（票 #142 改 LRU）：同一 id 再次下发时刷新到最新端并更新
    /// 路径。旧实现「已存在即 return」是纯 FIFO——来回滚动时当前页反复登记却
    /// 不刷新，滚过 2048 个 id 后登记表把仍在看的行淘汰，前端却以为请求过，
    /// 永久停在字形。
    pub(crate) fn insert(&mut self, id: String, path: PathBuf) {
        if let Some(existing) = self.paths.get_mut(&id) {
            *existing = path;
            if let Some(position) = self.order.iter().position(|key| key == &id)
                && let Some(key) = self.order.remove(position)
            {
                self.order.push_back(key);
            }
            return;
        }
        while self.order.len() >= ICON_REGISTRY_CAPACITY {
            if let Some(oldest) = self.order.pop_front() {
                self.paths.remove(&oldest);
            }
        }
        self.order.push_back(id.clone());
        self.paths.insert(id, path);
    }

    pub(crate) fn get(&self, id: &str) -> Option<PathBuf> {
        self.paths.get(id).cloned()
    }

    pub(crate) fn remove(&mut self, id: &str) {
        if self.paths.remove(id).is_some()
            && let Some(position) = self.order.iter().position(|key| key == id)
        {
            self.order.remove(position);
        }
    }

    #[cfg(test)]
    pub(crate) fn path_count(&self) -> usize {
        self.paths.len()
    }
}

/// 跨两条取图管线共用的位图形状：条目 id、像素数与各自的像素预算。
pub(crate) trait BitmapImage: Clone + Send + Sync + 'static {
    fn entry_id(&self) -> &str;
    fn pixels(&self) -> usize;
    fn cache_max_pixels() -> usize;
}

impl BitmapImage for EntryIcon {
    fn entry_id(&self) -> &str {
        &self.entry_id
    }

    fn pixels(&self) -> usize {
        self.width as usize * self.height as usize
    }

    fn cache_max_pixels() -> usize {
        ICON_CACHE_MAX_PIXELS
    }
}

impl BitmapImage for EntryThumbnail {
    fn entry_id(&self) -> &str {
        &self.entry_id
    }

    fn pixels(&self) -> usize {
        self.width as usize * self.height as usize
    }

    fn cache_max_pixels() -> usize {
        THUMBNAIL_CACHE_MAX_PIXELS
    }
}

/// 解码位图 LRU：按像素而非条目数设预算，避免一张大图吃满内存。
pub(crate) struct BitmapCache<T: BitmapImage> {
    images: HashMap<String, Arc<T>>,
    order: VecDeque<String>,
    pixels: usize,
}

impl<T: BitmapImage> BitmapCache<T> {
    pub(crate) fn new() -> Self {
        Self {
            images: HashMap::new(),
            order: VecDeque::new(),
            pixels: 0,
        }
    }

    pub(crate) fn get(&mut self, id: &str) -> Option<Arc<T>> {
        let image = self.images.get(id).cloned()?;
        if let Some(position) = self.order.iter().position(|key| key == id)
            && let Some(key) = self.order.remove(position)
        {
            self.order.push_back(key);
        }
        Some(image)
    }

    pub(crate) fn insert(&mut self, image: Arc<T>) {
        let pixels = image.pixels();
        if pixels == 0 || pixels > T::cache_max_pixels() {
            return;
        }
        let id = image.entry_id().to_owned();
        if let Some(previous) = self.images.remove(&id) {
            self.pixels -= previous.pixels();
            if let Some(position) = self.order.iter().position(|key| key == &id) {
                self.order.remove(position);
            }
        }
        self.pixels += pixels;
        self.order.push_back(id.clone());
        self.images.insert(id, image);

        while self.pixels > T::cache_max_pixels() {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(evicted) = self.images.remove(&oldest) {
                self.pixels -= evicted.pixels();
            }
        }
    }

    /// 只丢像素，不动调用方持有的负结果标记（票 #59 空闲清空策略）。
    pub(crate) fn clear(&mut self) {
        self.images.clear();
        self.order.clear();
        self.pixels = 0;
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.images.len()
    }

    #[cfg(test)]
    pub(crate) fn image_count(&self) -> usize {
        self.images.len()
    }

    #[cfg(test)]
    pub(crate) fn total_pixels(&self) -> usize {
        self.pixels
    }
}
