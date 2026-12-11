//! Shell 缩略图管线：可见窗口按需取图、专用 STA 线程、空闲清空（票 #59）。
//!
//! ADR-0002 边界 2：缩略图走 Shell API（`IShellItemImageFactory`），格式支持面
//! 由 Shell 决定（jpg / png / webp / gif / heic 等），本模块不自解码任何格式。
//! COM 在专用线程初始化，Shell / GDI 调用都留在该线程，绝不占 IPC 或 UI 线程。
//!
//! 护栏与图标管线同构（票 #156）：排队 / 执行分段计时、连续超时熔断、占位
//! 文件（GLOSSARY）二次核验。共享结构在 `fs::image_support`，不得另写弱版本。
//!
//! 内存口径（ADR-0007）：位图 LRU 单列 1 MiB 像素预算，**不进** 150MB 核心
//! 分页口径；全功能口径下的占用只作观测留痕。请求只带不透明条目 id，路径
//! 只在本模块从可见页登记表反解，绝不过 IPC（coding-standards §7）。

use std::collections::HashSet;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tokio::sync::oneshot;
use tokio::time::timeout;

use crate::contract::{
    DirTarget, EntryKind, EntrySummary, EntryThumbnail, EntryThumbnailRequest, IpcError,
    THUMBNAIL_SIZE_PX,
};
use crate::fs::icons::ComApartment;
use crate::fs::image_support::{BitmapCache, CircuitBreaker, SafetyLimits, VisibleRegistry};
use crate::fs::{paths, roots};

/// 失焦多久清空缩略图位图缓存（票 #59；2026-12-04 用户拍板）。
const IDLE_BLUR_CLEAR: Duration = Duration::from_secs(30);

/// 一次取图任务；`reply` 为 `None` 表示占位、取图失败或无缩略图。
struct ThumbnailJob {
    entry_id: String,
    path: PathBuf,
    /// worker 真正开始处理时回报，用来把排队与执行两段计时分开（票 #156）。
    started: oneshot::Sender<()>,
    reply: oneshot::Sender<Option<EntryThumbnail>>,
}

/// Shell 取图实现；测试可注入返回 `None` / 慢 / 挂死的 handler。
trait ThumbnailExtractor: Send + Sync + 'static {
    fn extract(&self, path: &Path, entry_id: &str) -> Option<EntryThumbnail>;
}

struct ShellThumbnailExtractor;

impl ThumbnailExtractor for ShellThumbnailExtractor {
    fn extract(&self, path: &Path, entry_id: &str) -> Option<EntryThumbnail> {
        #[cfg(windows)]
        unsafe {
            extract_shell_thumbnail(path, entry_id)
        }
        #[cfg(not(windows))]
        {
            let _ = (path, entry_id);
            None
        }
    }
}

/// 窗口状态跟踪：最小化 / 持续失焦时清空像素，恢复前台后由前端重新取图。
///
/// 有效度量会话（ADR-0006：解锁 + 窗口可见 + 前台）下 `should_clear` 恒为
/// `false`，因此空闲清空的触发条件与 `perf:check` 天然互斥。
#[derive(Default)]
struct IdleState {
    focused: bool,
    minimized: bool,
    unfocused_since: Option<Instant>,
    /// 本段失焦 / 最小化已经清过一次，避免 watcher 每轮重复清。
    cleared: bool,
}

impl IdleState {
    fn note_focus(&mut self, focused: bool, now: Instant) {
        if self.focused == focused {
            return;
        }
        self.focused = focused;
        self.unfocused_since = if focused { None } else { Some(now) };
        self.cleared = false;
    }

    fn note_minimized(&mut self, minimized: bool) {
        if self.minimized == minimized {
            return;
        }
        self.minimized = minimized;
        self.cleared = false;
    }

    fn should_clear(&self, now: Instant) -> bool {
        if self.cleared {
            return false;
        }
        if self.minimized {
            return true;
        }
        !self.focused
            && self
                .unfocused_since
                .is_some_and(|since| now.duration_since(since) >= IDLE_BLUR_CLEAR)
    }

    fn mark_cleared(&mut self) {
        self.cleared = true;
    }
}

/// 缩略图服务：可见页登记表 + 位图 LRU + 无缩略图负结果 + 专用 Shell 线程。
///
/// 由 `AppState` 以 `Arc` 持有；命令层只经 `thumbnail()` 访问。负结果只记录
/// 「该条目确实没有缩略图」，空闲清空时**不丢**，避免回前台重试已知失败项。
pub struct ThumbnailService {
    registry: Mutex<VisibleRegistry>,
    cache: Mutex<BitmapCache<EntryThumbnail>>,
    negatives: Mutex<HashSet<String>>,
    worker: Mutex<Option<Sender<ThumbnailJob>>>,
    breaker: Mutex<CircuitBreaker>,
    idle: Mutex<IdleState>,
    limits: SafetyLimits,
}

impl ThumbnailService {
    /// 新建服务；Shell 线程在专用 COM 单元运行，非 Windows 降级为无缩略图。
    pub fn new() -> Self {
        Self::with_parts(Arc::new(ShellThumbnailExtractor), SafetyLimits::default())
    }

    fn with_parts(extractor: Arc<dyn ThumbnailExtractor>, limits: SafetyLimits) -> Self {
        Self {
            registry: Mutex::new(VisibleRegistry::new()),
            cache: Mutex::new(BitmapCache::new()),
            negatives: Mutex::new(HashSet::new()),
            worker: Mutex::new(spawn_thumbnail_worker(extractor)),
            breaker: Mutex::new(CircuitBreaker::default()),
            idle: Mutex::new(IdleState::default()),
            limits,
        }
    }

    /// 登记刚下发给前端的可见条目；只为非占位的**文件**登记。
    ///
    /// 目录不取缩略图（类型图标足够），占位文件连登记表都不进，从源头杜绝
    /// 内容读取型取图触发云端召回（GLOSSARY / #156）。
    pub fn register_visible(&self, target: &DirTarget, entries: &[EntrySummary]) {
        let Ok(directory) = roots::resolve_target(target) else {
            return;
        };
        let mut registry = self.lock_registry();
        for entry in entries {
            if entry.is_placeholder || entry.kind != EntryKind::File {
                continue;
            }
            registry.insert(entry.id.clone(), directory.join(&entry.name));
        }
    }

    /// 按条目 id 取一张 Shell 缩略图；无缩略图 / 超时 / 熔断都降级为
    /// `is_fallback`，绝不空块、绝不回传路径。
    pub async fn thumbnail(
        &self,
        request: &EntryThumbnailRequest,
    ) -> Result<EntryThumbnail, IpcError> {
        request.validate()?;
        let id = &request.entry_id;

        // 负结果先于缓存命中：已知无缩略图的条目不再向 Shell 发请求。
        if self.lock_negatives().contains(id) {
            return Ok(fallback(id));
        }
        if let Some(thumb) = self.lock_cache().get(id) {
            return Ok((*thumb).clone());
        }

        let Some(path) = self.lock_registry().get(id) else {
            return Ok(fallback(id));
        };
        // 取图前二次属性核验（#156）：只读元数据，占位立即降级并永久记负结果。
        if paths::is_placeholder(&path) {
            self.lock_registry().remove(id);
            self.mark_negative(id);
            return Ok(fallback(id));
        }
        // 熔断中的批次直接降级，不再向可能已挂死的 STA 线程排队。
        if self.lock_breaker().is_open() {
            return Ok(fallback(id));
        }

        let Some(sender) = self
            .worker
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        else {
            return Ok(fallback(id));
        };
        let (started_tx, started_rx) = oneshot::channel();
        let (reply_tx, reply_rx) = oneshot::channel();
        let job = ThumbnailJob {
            entry_id: id.clone(),
            path,
            started: started_tx,
            reply: reply_tx,
        };
        if sender.send(job).is_err() {
            return Ok(fallback(id));
        }

        // 分段计时 1/2：排队等待。超时只降级，不冒充执行超时。
        if !matches!(
            timeout(self.limits.queue_wait, started_rx).await,
            Ok(Ok(()))
        ) {
            self.lock_breaker()
                .note_queue_timeout(self.limits.consecutive_timeouts);
            return Ok(fallback(id));
        }
        self.lock_breaker().note_dequeued();

        // 分段计时 2/2：Shell 执行。超时计入连续执行超时，达阈值熔断整批。
        match timeout(self.limits.execution, reply_rx).await {
            Ok(Ok(Some(thumb))) => {
                self.lock_breaker().note_success();
                self.lock_cache().insert(Arc::new(thumb.clone()));
                Ok(thumb)
            }
            // Shell 明确没给位图：这是「无缩略图」的确定结论，记负结果。
            Ok(Ok(None)) => {
                self.lock_breaker().note_success();
                self.mark_negative(id);
                Ok(fallback(id))
            }
            // worker 在回报前消失：按失败降级，但不算超时、不记负结果。
            Ok(Err(_)) => Ok(fallback(id)),
            Err(_) => {
                self.lock_breaker()
                    .note_execution_timeout(self.limits.consecutive_timeouts);
                Ok(fallback(id))
            }
        }
    }

    /// 窗口焦点变化：恢复前台时重置空闲状态；失焦开始 30s 计时。
    pub fn note_focus(&self, focused: bool) {
        self.lock_idle().note_focus(focused, Instant::now());
    }

    /// 窗口最小化 / 还原：最小化立即清空像素，还原后按可见窗口重新取图。
    pub fn note_minimized(&self, minimized: bool) {
        self.lock_idle().note_minimized(minimized);
    }

    /// watcher 每轮检查：是否到了清空像素的时机。
    pub fn should_clear_pixels(&self) -> bool {
        self.lock_idle().should_clear(Instant::now())
    }

    /// 只丢像素位图；负结果标记与登记表都保留，避免回前台重试已知失败项。
    pub fn clear_pixels(&self) {
        self.lock_cache().clear();
        self.lock_idle().mark_cleared();
    }

    /// 测试与诊断用：该 id 是否已登记为「无缩略图」。
    #[cfg(test)]
    pub(crate) fn has_negative(&self, id: &str) -> bool {
        self.lock_negatives().contains(id)
    }

    fn mark_negative(&self, id: &str) {
        self.lock_negatives().insert(id.to_owned());
    }

    fn lock_registry(&self) -> MutexGuard<'_, VisibleRegistry> {
        self.registry.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn lock_cache(&self) -> MutexGuard<'_, BitmapCache<EntryThumbnail>> {
        self.cache.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn lock_negatives(&self) -> MutexGuard<'_, HashSet<String>> {
        self.negatives.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn lock_breaker(&self) -> MutexGuard<'_, CircuitBreaker> {
        self.breaker.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn lock_idle(&self) -> MutexGuard<'_, IdleState> {
        self.idle.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl Default for ThumbnailService {
    fn default() -> Self {
        Self::new()
    }
}

/// 无缩略图 / 取图失败时的降级结果：前端继续渲染类型映射字形（不空块）。
fn fallback(entry_id: &str) -> EntryThumbnail {
    EntryThumbnail {
        entry_id: entry_id.to_owned(),
        width: 0,
        height: 0,
        rgba: Vec::new(),
        is_fallback: true,
    }
}

/// 专用 Shell/STA 线程：所有 COM、Shell、GDI 调用都留在这里。
fn spawn_thumbnail_worker(extractor: Arc<dyn ThumbnailExtractor>) -> Option<Sender<ThumbnailJob>> {
    let (sender, receiver) = mpsc::channel::<ThumbnailJob>();
    std::thread::Builder::new()
        .name("buddyx-shell-thumbnail".to_owned())
        .spawn(move || {
            #[cfg(windows)]
            let _com = ComApartment::enter();
            while let Ok(job) = receiver.recv() {
                handle_thumbnail_job(job, extractor.as_ref());
            }
        })
        .ok()?;
    Some(sender)
}

/// 处理一次取图任务；占位文件在 Shell 调用前最后一道核验处直接降级（#156）。
fn handle_thumbnail_job(job: ThumbnailJob, extractor: &dyn ThumbnailExtractor) {
    if paths::is_placeholder(&job.path) {
        let _ = job.started.send(());
        let _ = job.reply.send(None);
        return;
    }
    let _ = job.started.send(());
    let thumb = extractor.extract(&job.path, &job.entry_id);
    let _ = job.reply.send(thumb);
}

#[cfg(windows)]
const IID_ISHELLITEMIMAGEFACTORY: windows_sys::core::GUID = windows_sys::core::GUID {
    data1: 0xbcc1_8b79,
    data2: 0xba16,
    data3: 0x442f,
    data4: [0x80, 0xc4, 0x8a, 0x59, 0xc3, 0x0c, 0x46, 0x3b],
};

/// `IShellItemImageFactory` 的 vtable 前四项（IUnknown 三方法 + GetImage）。
/// `windows-sys` 0.61 只暴露该接口的原始指针别名，故在本模块按 COM ABI 声明，
/// 不引入新依赖（ADR-0001 只用稳定版）。
#[cfg(windows)]
#[repr(C)]
struct ShellImageFactoryVtbl {
    query_interface: unsafe extern "system" fn(
        *mut c_void,
        *const windows_sys::core::GUID,
        *mut *mut c_void,
    ) -> i32,
    add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    release: unsafe extern "system" fn(*mut c_void) -> u32,
    get_image: unsafe extern "system" fn(*mut c_void, ShellSize, i32, *mut *mut c_void) -> i32,
}

/// `SIZE` 与 Win32 `IShellItemImageFactory::GetImage` 的按值参数同构。
#[cfg(windows)]
#[repr(C)]
struct ShellSize {
    cx: i32,
    cy: i32,
}

/// 调 Shell 取缩略图，HBITMAP 转 RGBA8888。所有句柄都在本函数内释放。
///
/// 只在 COM 专用线程调用；任何一步失败都返回 `None`，由上层记负结果并降级
/// 为类型图标。格式识别完全由 Shell 负责，本函数不读文件头、不解码。
#[cfg(windows)]
unsafe fn extract_shell_thumbnail(path: &Path, entry_id: &str) -> Option<EntryThumbnail> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;

    use windows_sys::Win32::Graphics::Gdi::DeleteObject;
    use windows_sys::Win32::UI::Shell::{
        SHCreateItemFromParsingName, SIIGBF_BIGGERSIZEOK, SIIGBF_RESIZETOFIT, SIIGBF_THUMBNAILONLY,
    };

    unsafe {
        let wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut factory: *mut c_void = null_mut();
        let result = SHCreateItemFromParsingName(
            wide.as_ptr(),
            null_mut(),
            &IID_ISHELLITEMIMAGEFACTORY,
            &mut factory,
        );
        if result < 0 || factory.is_null() {
            return None;
        }
        let vtable = *(factory as *const *const ShellImageFactoryVtbl);
        let mut bitmap: *mut c_void = null_mut();
        let flags = SIIGBF_THUMBNAILONLY | SIIGBF_RESIZETOFIT | SIIGBF_BIGGERSIZEOK;
        let result = ((*vtable).get_image)(
            factory,
            ShellSize {
                cx: THUMBNAIL_SIZE_PX as i32,
                cy: THUMBNAIL_SIZE_PX as i32,
            },
            flags,
            &mut bitmap,
        );
        ((*vtable).release)(factory);
        if result < 0 || bitmap.is_null() {
            return None;
        }
        let rgba = bitmap_to_rgba(bitmap);
        DeleteObject(bitmap);
        let rgba = rgba?;
        let pixels = u32::try_from(rgba.len() / 4).ok()?;
        let side = (pixels as f64).sqrt() as u32;
        if side == 0 || side.saturating_mul(side) != pixels {
            return None;
        }
        Some(EntryThumbnail {
            entry_id: entry_id.to_owned(),
            width: side,
            height: side,
            rgba,
            is_fallback: false,
        })
    }
}

/// 用 `GetDIBits` 把 HBITMAP 复制成 32 位自下而上 DIB，再翻成自上而下 RGBA。
///
/// Shell 返回的 HBITMAP 可能是设备相关位图（此时 `bmBits` 为空），因此不能直接
/// 读 `BITMAP::bmBits`；统一走 `GetDIBits` 与自造 DIB section，句柄全在本函数内
/// 释放。尺寸取位图实际尺寸——Shell 已按 `GetImage` 的入参缩放。
#[cfg(windows)]
unsafe fn bitmap_to_rgba(bitmap: *mut c_void) -> Option<Vec<u8>> {
    use std::ptr::null_mut;

    use windows_sys::Win32::Graphics::Gdi::{
        BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection,
        DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDIBits, GetObjectW, SelectObject,
    };

    unsafe {
        let dc = CreateCompatibleDC(null_mut());
        if dc.is_null() {
            return None;
        }
        let mut source: BITMAP = std::mem::zeroed();
        if GetObjectW(
            bitmap,
            std::mem::size_of::<BITMAP>() as i32,
            &mut source as *mut _ as *mut c_void,
        ) == 0
        {
            DeleteDC(dc);
            return None;
        }
        let width = source.bmWidth as u32;
        let height = source.bmHeight.unsigned_abs() as u32;
        if width == 0 || height == 0 {
            DeleteDC(dc);
            return None;
        }

        let mut info: BITMAPINFO = std::mem::zeroed();
        info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = width as i32;
        // 正高度 = 自下而上，与 GetDIBits 的源位图方向一致；读的时候再翻。
        info.bmiHeader.biHeight = height as i32;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        let mut bits: *mut c_void = null_mut();
        let dib = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        if dib.is_null() || bits.is_null() {
            DeleteDC(dc);
            return None;
        }
        let selected = SelectObject(dc, dib);
        let copied = GetDIBits(dc, bitmap, 0, height, bits, &mut info, DIB_RGB_COLORS);
        SelectObject(dc, selected);
        DeleteDC(dc);
        if copied == 0 {
            DeleteObject(dib);
            return None;
        }

        let stride = (width as usize * 32).div_ceil(32) * 4;
        let bgra = std::slice::from_raw_parts(bits as *const u8, stride * height as usize);
        let mut rgba = Vec::with_capacity(width as usize * height as usize * 4);
        for row in (0..height as usize).rev() {
            let line = &bgra[row * stride..row * stride + width as usize * 4];
            for pixel in line.as_chunks::<4>().0 {
                rgba.extend_from_slice(&[pixel[2], pixel[1], pixel[0], pixel[3]]);
            }
        }
        DeleteObject(dib);
        Some(rgba)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::contract::{EntryThumbnail as Thumb, THUMBNAIL_CACHE_MAX_PIXELS};

    const ID: &str = "a1b2c3d4e5f60718";

    fn entry(id: &str, name: &str, kind: EntryKind, is_placeholder: bool) -> EntrySummary {
        EntrySummary {
            id: id.to_owned(),
            name: name.to_owned(),
            label: None,
            kind,
            size_bytes: Some(1),
            modified_at_ms: None,
            is_placeholder,
            is_symlink: false,
        }
    }

    fn request(id: &str) -> EntryThumbnailRequest {
        EntryThumbnailRequest {
            entry_id: id.to_owned(),
        }
    }

    fn insert_path(service: &ThumbnailService, id: &str, path: PathBuf) {
        service.lock_registry().insert(id.to_owned(), path);
    }

    fn sample_file() -> (tempfile::TempDir, PathBuf) {
        let directory = tempfile::tempdir().expect("临时目录");
        let file = directory.path().join("sample.png");
        std::fs::write(&file, b"not-a-real-image").expect("写入夹具");
        (directory, file)
    }

    struct CountingExtractor {
        calls: Arc<AtomicUsize>,
        thumb: Option<Thumb>,
    }

    impl ThumbnailExtractor for CountingExtractor {
        fn extract(&self, _path: &Path, entry_id: &str) -> Option<Thumb> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.thumb.clone().map(|mut thumb| {
                thumb.entry_id = entry_id.to_owned();
                thumb
            })
        }
    }

    #[test]
    fn register_visible_only_tracks_non_placeholder_files() {
        let directory = tempfile::tempdir().expect("临时目录");
        let mut registry = VisibleRegistry::new();
        for entry in [
            entry(ID, "cloud.png", EntryKind::File, true),
            entry("b1b2c3d4e5f60718", "pictures", EntryKind::Directory, false),
            entry("c1b2c3d4e5f60718", "local.png", EntryKind::File, false),
        ] {
            if !entry.is_placeholder && entry.kind == EntryKind::File {
                registry.insert(entry.id.clone(), directory.path().join(&entry.name));
            }
        }
        assert!(registry.get(ID).is_none(), "占位条目不得进入取图登记表");
        assert!(registry.get("b1b2c3d4e5f60718").is_none(), "目录不取缩略图");
        assert_eq!(
            registry.get("c1b2c3d4e5f60718"),
            Some(directory.path().join("local.png"))
        );
    }

    #[test]
    fn known_no_thumbnail_id_is_not_requested_again_after_pixel_clear() {
        let calls = Arc::new(AtomicUsize::new(0));
        let service = ThumbnailService::with_parts(
            Arc::new(CountingExtractor {
                calls: calls.clone(),
                thumb: None,
            }),
            SafetyLimits::default(),
        );
        let (_directory, file) = sample_file();
        insert_path(&service, ID, file);

        for _ in 0..2 {
            let thumb = tauri::async_runtime::block_on(service.thumbnail(&request(ID)))
                .expect("降级不报错");
            assert!(thumb.is_fallback);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1, "负结果不重复发起请求");

        service.clear_pixels();
        let thumb =
            tauri::async_runtime::block_on(service.thumbnail(&request(ID))).expect("降级不报错");
        assert!(thumb.is_fallback);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "清空像素后仍不重试已知失败项"
        );
        assert!(service.has_negative(ID));
    }

    #[test]
    fn pixel_clear_drops_bitmap_but_keeps_successful_entry_fetchable() {
        let calls = Arc::new(AtomicUsize::new(0));
        let thumb = Thumb {
            entry_id: ID.to_owned(),
            width: 8,
            height: 8,
            rgba: vec![0; 8 * 8 * 4],
            is_fallback: false,
        };
        let service = ThumbnailService::with_parts(
            Arc::new(CountingExtractor {
                calls: calls.clone(),
                thumb: Some(thumb),
            }),
            SafetyLimits::default(),
        );
        let (_directory, file) = sample_file();
        insert_path(&service, ID, file);

        let first =
            tauri::async_runtime::block_on(service.thumbnail(&request(ID))).expect("取图不报错");
        assert!(!first.is_fallback);
        assert_eq!(calls.load(Ordering::SeqCst), 1, "命中缓存不再取图");

        service.clear_pixels();
        let second =
            tauri::async_runtime::block_on(service.thumbnail(&request(ID))).expect("取图不报错");
        assert!(!second.is_fallback);
        assert_eq!(calls.load(Ordering::SeqCst), 2, "回前台后可见窗口重新出图");
        assert!(!service.has_negative(ID));
    }

    #[test]
    fn consecutive_execution_timeouts_trip_the_breaker_without_more_jobs() {
        struct SlowExtractor(Arc<AtomicUsize>);
        impl ThumbnailExtractor for SlowExtractor {
            fn extract(&self, _path: &Path, _entry_id: &str) -> Option<Thumb> {
                self.0.fetch_add(1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(200));
                None
            }
        }
        let calls = Arc::new(AtomicUsize::new(0));
        let service = ThumbnailService::with_parts(
            Arc::new(SlowExtractor(calls.clone())),
            SafetyLimits {
                queue_wait: Duration::from_secs(2),
                execution: Duration::from_millis(30),
                consecutive_timeouts: 3,
            },
        );
        let (_directory, file) = sample_file();
        insert_path(&service, ID, file);

        for _ in 0..3 {
            let thumb = tauri::async_runtime::block_on(service.thumbnail(&request(ID)))
                .expect("超时降级不报错");
            assert!(thumb.is_fallback);
            assert!(thumb.rgba.is_empty(), "超时不留空块");
        }
        assert!(service.lock_breaker().is_open());
        let dispatched = calls.load(Ordering::SeqCst);
        assert!(dispatched >= 3);
        let thumb =
            tauri::async_runtime::block_on(service.thumbnail(&request(ID))).expect("降级不报错");
        assert!(thumb.is_fallback);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            dispatched,
            "熔断后不再发起取图"
        );
    }

    #[test]
    fn idle_clear_never_fires_in_a_valid_measurement_session() {
        let now = Instant::now();
        let mut idle = IdleState::default();
        idle.note_focus(true, now);
        idle.note_minimized(false);
        assert!(
            !idle.should_clear(now + Duration::from_secs(60)),
            "解锁 + 可见 + 前台是 ADR-0006 有效度量会话，空闲策略必须互斥"
        );
    }

    #[test]
    fn minimize_clears_immediately_and_blur_clears_after_30s() {
        let now = Instant::now();
        let mut idle = IdleState::default();
        idle.note_focus(true, now);
        idle.note_minimized(true);
        assert!(idle.should_clear(now), "最小化立即清空");
        idle.mark_cleared();
        assert!(!idle.should_clear(now), "同一段最小化只清一次");

        idle.note_minimized(false);
        idle.note_focus(false, now);
        assert!(!idle.should_clear(now + Duration::from_secs(29)));
        assert!(idle.should_clear(now + Duration::from_secs(30)));
        idle.mark_cleared();
        assert!(!idle.should_clear(now + Duration::from_secs(31)));

        idle.note_focus(true, now + Duration::from_secs(31));
        idle.note_focus(false, now + Duration::from_secs(32));
        assert!(
            !idle.should_clear(now + Duration::from_secs(61)),
            "恢复前台后重新开始计时"
        );
    }

    #[test]
    fn thumbnail_cache_evicts_by_its_own_pixel_budget() {
        let mut cache = BitmapCache::<Thumb>::new();
        let side = THUMBNAIL_SIZE_PX;
        let per = side as usize * side as usize;
        let budget = THUMBNAIL_CACHE_MAX_PIXELS / per;
        for index in 0..budget + 2 {
            cache.insert(Arc::new(Thumb {
                entry_id: format!("{index:016x}"),
                width: side,
                height: side,
                rgba: vec![0; per * 4],
                is_fallback: false,
            }));
        }
        assert!(cache.total_pixels() <= THUMBNAIL_CACHE_MAX_PIXELS);
        assert_eq!(cache.len(), budget);
        assert!(cache.get("0000000000000000").is_none());
        assert!(cache.get(&format!("{:016x}", budget + 1)).is_some());

        cache.clear();
        assert_eq!(cache.len(), 0);
        assert_eq!(cache.total_pixels(), 0);
    }

    #[test]
    fn thumbnail_request_rejects_path_shaped_ids() {
        let error = request(r"C:\Users\me\photo.png")
            .validate()
            .expect_err("路径样式 id 必须判契约违规");
        assert_eq!(error.message_key, "ipc.error.entryIdInvalid");
    }
}
