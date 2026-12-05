//! Shell 图标提取、可见页登记与解码位图缓存（票 #14 / 安全护栏 #156）。
//!
//! ADR-0002 边界 2：图标走 Shell API。这里用 `SHGetFileInfoW` 取 Explorer 同款
//! 小图标；`IShellItemImageFactory` 留给票 #15 的缩略图管线。COM 在专用线程
//! 初始化，Shell / GDI 调用都留在该线程，绝不占 IPC 或 UI 线程。
//!
//! #156 安全护栏：
//! - 每次取图分「排队等待 / 执行」两段计时；排队久不等于处理器挂死。
//! - 连续执行超时（或连续排队超时）达阈值即熔断整批，后续请求直接降级，
//!   不再向可能已挂死的 STA 线程无限排队。
//! - 云盘占位文件（GLOSSARY）永不发起内容读取型取图：登记时跳过，入队前与
//!   Shell 调用前各核验一次属性。
//!
//! 内存红线（ADR-0005 / #101）：
//! - 请求只带不透明条目 id；后端从「可见页登记表」反解路径，容量固定，
//!   不是 #101 退役的全量句柄表。
//! - 只缓存解码后的 RGBA 位图 LRU + 像素预算，不缓存 Shell 原始字节。
//! - 取图不进 listing 分页；离屏条目既不请求也不驻留。

use std::collections::{HashMap, VecDeque};
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::sync::oneshot;
use tokio::time::timeout;

use crate::contract::{
    DirTarget, EntryIcon, EntryIconRequest, EntrySummary, ICON_CACHE_MAX_PIXELS,
    ICON_REGISTRY_CAPACITY, IpcError,
};
use crate::fs::{paths, roots};

/// 取图安全阈值（票 #156）。数值按本机实测校准，见 PR 说明。
struct IconSafetyLimits {
    /// 排队等待上限：超过即降级，不计入执行超时。
    queue_wait: Duration,
    /// 单次 Shell 执行上限：超过计一次执行超时。
    execution: Duration,
    /// 连续超时达该值即熔断整批。
    consecutive_timeouts: usize,
}

impl Default for IconSafetyLimits {
    fn default() -> Self {
        Self {
            queue_wait: Duration::from_secs(10),
            execution: Duration::from_secs(2),
            consecutive_timeouts: 3,
        }
    }
}

/// 熔断状态：执行超时与排队超时分开计数，互不冒充。
#[derive(Default)]
struct CircuitBreaker {
    consecutive_execution_timeouts: usize,
    consecutive_queue_timeouts: usize,
    open: bool,
}

impl CircuitBreaker {
    fn is_open(&self) -> bool {
        self.open
    }

    /// 任务已出队：排队是健康的，清掉排队超时累计。
    fn note_dequeued(&mut self) {
        self.consecutive_queue_timeouts = 0;
    }

    /// 一次完整取图结束：两类连续超时都归零。
    fn note_success(&mut self) {
        self.consecutive_execution_timeouts = 0;
        self.consecutive_queue_timeouts = 0;
    }

    fn note_execution_timeout(&mut self, threshold: usize) {
        self.consecutive_execution_timeouts = self.consecutive_execution_timeouts.saturating_add(1);
        self.open |= self.consecutive_execution_timeouts >= threshold;
    }

    fn note_queue_timeout(&mut self, threshold: usize) {
        self.consecutive_queue_timeouts = self.consecutive_queue_timeouts.saturating_add(1);
        // 单线程 worker 连续排队超时说明前序调用已占死该线程；即便无法归因
        // 为执行超时，也必须停批，否则后续请求会无限排队。
        self.open |= self.consecutive_queue_timeouts >= threshold;
    }
}

/// 一次取图任务；`reply` 为 `None` 表示占位、取图失败或无图标。
struct IconJob {
    entry_id: String,
    path: PathBuf,
    /// worker 真正开始处理时回报，用来把排队与执行两段计时分开。
    started: oneshot::Sender<()>,
    reply: oneshot::Sender<Option<EntryIcon>>,
}

/// Shell 取图实现；测试可注入慢/挂死 handler 验证超时与熔断（票 #156）。
trait IconExtractor: Send + Sync + 'static {
    fn extract(&self, path: &Path, entry_id: &str) -> Option<EntryIcon>;
}

struct ShellIconExtractor;

impl IconExtractor for ShellIconExtractor {
    fn extract(&self, path: &Path, entry_id: &str) -> Option<EntryIcon> {
        #[cfg(windows)]
        unsafe {
            extract_shell_icon(path, entry_id)
        }
        #[cfg(not(windows))]
        {
            let _ = (path, entry_id);
            None
        }
    }
}

/// 图标服务：可见页登记表 + 解码位图 LRU + 专用 Shell 线程 + 取图熔断。
///
/// 由 `AppState` 以 `Arc` 持有；命令层只经 `icon()` 访问，不直接碰缓存结构。
pub struct IconService {
    registry: Mutex<VisibleRegistry>,
    cache: Mutex<BitmapCache>,
    worker: Mutex<Option<Sender<IconJob>>>,
    breaker: Mutex<CircuitBreaker>,
    limits: IconSafetyLimits,
}

impl IconService {
    /// 新建服务；Shell 线程在专用 COM 单元运行，非 Windows 降级为无图标。
    pub fn new() -> Self {
        Self::with_parts(Arc::new(ShellIconExtractor), IconSafetyLimits::default())
    }

    fn with_parts(extractor: Arc<dyn IconExtractor>, limits: IconSafetyLimits) -> Self {
        Self {
            registry: Mutex::new(VisibleRegistry::new()),
            cache: Mutex::new(BitmapCache::new()),
            worker: Mutex::new(spawn_icon_worker(extractor)),
            breaker: Mutex::new(CircuitBreaker::default()),
            limits,
        }
    }

    /// 登记刚下发给前端的可见条目；只有登记过的非占位 id 后续能取到图。
    ///
    /// listing 已判为占位的条目直接跳过；目录解析失败也只跳过登记，
    /// 不把错误抛给前端。
    pub fn register_visible(&self, target: &DirTarget, entries: &[EntrySummary]) {
        let Ok(directory) = roots::resolve_target(target) else {
            return;
        };
        let mut registry = self.lock_registry();
        register_entries(&mut registry, &directory, entries);
    }

    /// 按条目 id 取图；超时 / 熔断 / 失败都降级为 `is_fallback`，
    /// 绝不空块、绝不回传路径。
    pub async fn icon(&self, request: &EntryIconRequest) -> Result<EntryIcon, IpcError> {
        request.validate()?;

        if let Some(icon) = self.lock_cache().get(&request.entry_id) {
            return Ok((*icon).clone());
        }

        let path = self.lock_registry().get(&request.entry_id);
        let Some(path) = path else {
            return Ok(fallback(&request.entry_id));
        };

        // 取图前二次属性核验（#156）：只读元数据，占位立即降级并移出登记。
        if paths::is_placeholder(&path) {
            self.lock_registry().remove(&request.entry_id);
            return Ok(fallback(&request.entry_id));
        }

        // 熔断中的批次直接降级，不再向可能已挂死的 STA 线程排队。
        if self.lock_breaker().is_open() {
            return Ok(fallback(&request.entry_id));
        }

        let sender = self
            .worker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let Some(sender) = sender else {
            return Ok(fallback(&request.entry_id));
        };

        let (started_tx, started_rx) = oneshot::channel();
        let (reply_tx, reply_rx) = oneshot::channel();
        let job = IconJob {
            entry_id: request.entry_id.clone(),
            path,
            started: started_tx,
            reply: reply_tx,
        };
        if sender.send(job).is_err() {
            return Ok(fallback(&request.entry_id));
        }

        // 分段计时 1/2：排队等待。超时只降级，不冒充执行超时。
        if !matches!(
            timeout(self.limits.queue_wait, started_rx).await,
            Ok(Ok(()))
        ) {
            self.lock_breaker()
                .note_queue_timeout(self.limits.consecutive_timeouts);
            return Ok(fallback(&request.entry_id));
        }
        self.lock_breaker().note_dequeued();

        // 分段计时 2/2：Shell 执行。超时计入连续执行超时，达阈值熔断整批。
        match timeout(self.limits.execution, reply_rx).await {
            Ok(Ok(Some(icon))) => {
                self.lock_breaker().note_success();
                if !icon.is_fallback {
                    self.lock_cache().insert(Arc::new(icon.clone()));
                }
                Ok(icon)
            }
            Ok(Ok(None)) => {
                self.lock_breaker().note_success();
                Ok(fallback(&request.entry_id))
            }
            // worker 在回报前消失：按失败降级，但不算超时。
            Ok(Err(_)) => Ok(fallback(&request.entry_id)),
            Err(_) => {
                self.lock_breaker()
                    .note_execution_timeout(self.limits.consecutive_timeouts);
                Ok(fallback(&request.entry_id))
            }
        }
    }

    fn lock_registry(&self) -> MutexGuard<'_, VisibleRegistry> {
        self.registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_cache(&self) -> MutexGuard<'_, BitmapCache> {
        self.cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_breaker(&self) -> MutexGuard<'_, CircuitBreaker> {
        self.breaker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Default for IconService {
    fn default() -> Self {
        Self::new()
    }
}

/// 只登记非占位条目；占位文件连登记表都不进，从源头杜绝内容读取型取图。
fn register_entries(registry: &mut VisibleRegistry, directory: &Path, entries: &[EntrySummary]) {
    for entry in entries {
        if entry.is_placeholder {
            continue;
        }
        registry.insert(entry.id.clone(), directory.join(&entry.name));
    }
}

/// 无图标 / 取图失败时的降级结果：前端继续渲染类型映射字形（不空块）。
fn fallback(entry_id: &str) -> EntryIcon {
    EntryIcon {
        entry_id: entry_id.to_owned(),
        width: 0,
        height: 0,
        rgba: Vec::new(),
        is_fallback: true,
    }
}

/// 可见页登记表：只记后端下发过的条目，FIFO 淘汰最旧的一批。
///
/// #101 退役的全量句柄表容量是 2 万且会被 10 万次扫描冲掉；这里只登记每页
/// 200 条、总容量 2048，覆盖前端的 8 页缓存窗口，内存量级只有几十 KiB。
struct VisibleRegistry {
    paths: HashMap<String, PathBuf>,
    order: VecDeque<String>,
}

impl VisibleRegistry {
    fn new() -> Self {
        Self {
            paths: HashMap::with_capacity(ICON_REGISTRY_CAPACITY),
            order: VecDeque::with_capacity(ICON_REGISTRY_CAPACITY),
        }
    }

    fn insert(&mut self, id: String, path: PathBuf) {
        if self.paths.contains_key(&id) {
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

    fn get(&self, id: &str) -> Option<PathBuf> {
        self.paths.get(id).cloned()
    }

    fn remove(&mut self, id: &str) {
        if self.paths.remove(id).is_some()
            && let Some(position) = self.order.iter().position(|key| key == id)
        {
            self.order.remove(position);
        }
    }
}

/// 解码位图 LRU：按像素而非条目数设预算，避免一张大图吃满内存。
struct BitmapCache {
    icons: HashMap<String, Arc<EntryIcon>>,
    order: VecDeque<String>,
    pixels: usize,
}

impl BitmapCache {
    fn new() -> Self {
        Self {
            icons: HashMap::new(),
            order: VecDeque::new(),
            pixels: 0,
        }
    }

    fn get(&mut self, id: &str) -> Option<Arc<EntryIcon>> {
        let icon = self.icons.get(id).cloned()?;
        if let Some(position) = self.order.iter().position(|key| key == id)
            && let Some(key) = self.order.remove(position)
        {
            self.order.push_back(key);
        }
        Some(icon)
    }

    fn insert(&mut self, icon: Arc<EntryIcon>) {
        let pixels = icon.width as usize * icon.height as usize;
        if pixels == 0 || pixels > ICON_CACHE_MAX_PIXELS {
            return;
        }
        if let Some(previous) = self.icons.remove(&icon.entry_id) {
            self.pixels -= previous.width as usize * previous.height as usize;
            if let Some(position) = self.order.iter().position(|key| key == &icon.entry_id) {
                self.order.remove(position);
            }
        }
        self.pixels += pixels;
        self.order.push_back(icon.entry_id.clone());
        self.icons.insert(icon.entry_id.clone(), icon);

        while self.pixels > ICON_CACHE_MAX_PIXELS {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(evicted) = self.icons.remove(&oldest) {
                self.pixels -= evicted.width as usize * evicted.height as usize;
            }
        }
    }
}

#[cfg(windows)]
struct ComApartment(bool);

#[cfg(windows)]
impl ComApartment {
    fn enter() -> Self {
        use windows_sys::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};

        let result = unsafe { CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32) };
        // RPC_E_CHANGED_MODE（<0）时本线程已处于其他单元，不重复反初始化。
        Self(result >= 0)
    }
}

#[cfg(windows)]
impl Drop for ComApartment {
    fn drop(&mut self) {
        if self.0 {
            unsafe { windows_sys::Win32::System::Com::CoUninitialize() };
        }
    }
}

/// 专用 Shell/STA 线程：所有 COM、Shell、GDI 调用都留在这里。
fn spawn_icon_worker(extractor: Arc<dyn IconExtractor>) -> Option<Sender<IconJob>> {
    let (sender, receiver) = mpsc::channel::<IconJob>();
    std::thread::Builder::new()
        .name("buddyx-shell-icon".to_owned())
        .spawn(move || {
            #[cfg(windows)]
            let _com = ComApartment::enter();
            while let Ok(job) = receiver.recv() {
                handle_icon_job(job, extractor.as_ref());
            }
        })
        .ok()?;
    Some(sender)
}

/// 处理一次取图任务；占位文件在 Shell 调用前最后一道核验处直接降级。
fn handle_icon_job(job: IconJob, extractor: &dyn IconExtractor) {
    if paths::is_placeholder(&job.path) {
        let _ = job.started.send(());
        let _ = job.reply.send(None);
        return;
    }
    let _ = job.started.send(());
    let icon = extractor.extract(&job.path, &job.entry_id);
    let _ = job.reply.send(icon);
}

/// 调 Shell 取 Explorer 同款小图标，Handle 转 RGBA8888。
///
/// 只在 COM 专用线程调用；所有句柄都在本函数内释放，错误一律返回 `None`
/// 由上层降级。
#[cfg(windows)]
unsafe fn extract_shell_icon(path: &std::path::Path, entry_id: &str) -> Option<EntryIcon> {
    use windows_sys::Win32::UI::WindowsAndMessaging::DestroyIcon;

    unsafe {
        // 先按真实文件取（exe 要用自身内嵌图标）；某些无桌面会话的环境里
        // Shell 会拒绝查磁盘，再退到按扩展名 / 目录属性取，仍拿不到才降级。
        let icon = query_shell_icon(path, false).or_else(|| query_shell_icon(path, true))?;
        let rgba = draw_icon_rgba(icon);
        DestroyIcon(icon);
        let rgba = rgba?;
        let pixels = u32::try_from(rgba.len() / 4).ok()?;
        let side = (pixels as f64).sqrt() as u32;
        if side == 0 || side.saturating_mul(side) != pixels {
            return None;
        }

        Some(EntryIcon {
            entry_id: entry_id.to_owned(),
            width: side,
            height: side,
            rgba,
            is_fallback: false,
        })
    }
}

/// 查一次 Shell 图标；`by_attributes` 为真时按扩展名 / 目录属性而非文件内容取。
///
/// 返回 `None` 表示 Shell 没给图标，句柄已在本函数内释放或根本没创建。
#[cfg(windows)]
unsafe fn query_shell_icon(path: &std::path::Path, by_attributes: bool) -> Option<*mut c_void> {
    use std::os::windows::ffi::OsStrExt;

    use windows_sys::Win32::UI::Shell::{
        SHFILEINFOW, SHGFI_ICON, SHGFI_SMALLICON, SHGFI_USEFILEATTRIBUTES, SHGetFileInfoW,
    };

    unsafe {
        if by_attributes && !path.exists() {
            return None;
        }
        let wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // FILE_ATTRIBUTE_DIRECTORY = 0x10，FILE_ATTRIBUTE_NORMAL = 0x80。
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
        const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;
        let attributes = if !by_attributes {
            0
        } else if path.is_dir() {
            FILE_ATTRIBUTE_DIRECTORY
        } else {
            FILE_ATTRIBUTE_NORMAL
        };
        let flags = SHGFI_ICON
            | SHGFI_SMALLICON
            | if by_attributes {
                SHGFI_USEFILEATTRIBUTES
            } else {
                0
            };
        let mut info: SHFILEINFOW = std::mem::zeroed();
        let result = SHGetFileInfoW(
            wide.as_ptr(),
            attributes,
            &mut info,
            std::mem::size_of::<SHFILEINFOW>() as u32,
            flags,
        );
        (result != 0 && !info.hIcon.is_null()).then_some(info.hIcon)
    }
}

/// 把 `HICON` 画到 32 位 top-down DIB，读出 BGRA 后翻成 RGBA。
///
/// 尺寸取契约里的 `ICON_SIZE_PX`（Explorer 列表视图同档），`DrawIconEx` 负责
/// 缩放到该尺寸；不从 HICON 读 BITMAP——Shell 图标句柄不支持 `GetObjectW`。
#[cfg(windows)]
unsafe fn draw_icon_rgba(icon: *mut c_void) -> Option<Vec<u8>> {
    use windows_sys::Win32::Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS,
        DeleteDC, DeleteObject, SelectObject,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{DI_NORMAL, DrawIconEx};

    unsafe {
        let width = crate::contract::ICON_SIZE_PX;
        let height = width;
        let dc = CreateCompatibleDC(std::ptr::null_mut());
        if dc.is_null() {
            return None;
        }
        let mut info: BITMAPINFO = std::mem::zeroed();
        info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = width as i32;
        // 负高度 = top-down：前端 ImageData 也是自上而下，省一次翻转。
        info.bmiHeader.biHeight = -(height as i32);
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;

        let mut bits: *mut c_void = std::ptr::null_mut();
        let dib = CreateDIBSection(
            dc,
            &info,
            DIB_RGB_COLORS,
            &mut bits,
            std::ptr::null_mut(),
            0,
        );
        if dib.is_null() || bits.is_null() {
            DeleteDC(dc);
            return None;
        }
        let previous = SelectObject(dc, dib);
        DrawIconEx(
            dc,
            0,
            0,
            icon,
            width as i32,
            height as i32,
            0,
            std::ptr::null_mut(),
            DI_NORMAL,
        );
        SelectObject(dc, previous);
        DeleteDC(dc);

        let byte_count = width as usize * height as usize * 4;
        let bgra = std::slice::from_raw_parts(bits as *const u8, byte_count);
        let mut rgba = Vec::with_capacity(byte_count);
        for pixel in bgra.as_chunks::<4>().0 {
            rgba.extend_from_slice(&[pixel[2], pixel[1], pixel[0], pixel[3]]);
        }
        DeleteObject(dib);
        Some(rgba)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::contract::EntryKind;

    const ID: &str = "a1b2c3d4e5f60718";

    fn icon(id: &str, side: u32) -> Arc<EntryIcon> {
        Arc::new(EntryIcon {
            entry_id: id.to_owned(),
            width: side,
            height: side,
            rgba: vec![0; side as usize * side as usize * 4],
            is_fallback: false,
        })
    }

    fn entry(id: &str, name: &str, is_placeholder: bool) -> EntrySummary {
        EntrySummary {
            id: id.to_owned(),
            name: name.to_owned(),
            kind: EntryKind::File,
            size_bytes: Some(1),
            modified_at_ms: None,
            is_placeholder,
            is_symlink: false,
        }
    }

    fn request(id: &str) -> EntryIconRequest {
        EntryIconRequest {
            entry_id: id.to_owned(),
        }
    }

    fn insert_path(service: &IconService, id: &str, path: PathBuf) {
        service.lock_registry().insert(id.to_owned(), path);
    }

    fn sample_file() -> (tempfile::TempDir, PathBuf) {
        let directory = tempfile::tempdir().expect("临时目录");
        let file = directory.path().join("sample.txt");
        std::fs::write(&file, b"x").expect("写入夹具");
        (directory, file)
    }

    struct CountingExtractor {
        calls: Arc<AtomicUsize>,
        delay: Option<Duration>,
    }

    impl IconExtractor for CountingExtractor {
        fn extract(&self, _path: &Path, _entry_id: &str) -> Option<EntryIcon> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if let Some(delay) = self.delay {
                std::thread::sleep(delay);
            }
            None
        }
    }

    struct HungExtractor {
        calls: Arc<AtomicUsize>,
    }

    impl IconExtractor for HungExtractor {
        fn extract(&self, _path: &Path, _entry_id: &str) -> Option<EntryIcon> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            loop {
                std::thread::sleep(Duration::from_secs(60));
            }
        }
    }

    #[test]
    fn missing_registry_entry_falls_back_without_a_block() {
        let service = IconService::new();
        // 非 Windows 无 Shell 取图；Windows 上也没有登记路径，两条路径都该降级。
        let result =
            tauri::async_runtime::block_on(service.icon(&request(ID))).expect("降级不报错");
        assert!(result.is_fallback);
        assert!(result.rgba.is_empty());
        assert_eq!(result.entry_id, ID);
    }

    #[test]
    fn register_visible_skips_placeholder_entries() {
        let directory = tempfile::tempdir().expect("临时目录");
        let mut registry = VisibleRegistry::new();
        register_entries(
            &mut registry,
            directory.path(),
            &[
                entry(ID, "cloud.txt", true),
                entry("b1b2c3d4e5f60718", "local.txt", false),
            ],
        );
        assert!(registry.get(ID).is_none(), "占位条目不得进入取图登记表");
        assert_eq!(
            registry.get("b1b2c3d4e5f60718"),
            Some(directory.path().join("local.txt"))
        );
    }

    /// 用本地构造的真实文件属性夹具验证：判定为占位后根本没有发起内容读取型取图。
    #[cfg(windows)]
    #[test]
    fn placeholder_entry_never_reaches_the_shell_extractor() {
        use std::os::windows::ffi::OsStrExt;

        let (_directory, file) = sample_file();
        const FILE_ATTRIBUTE_OFFLINE: u32 = 0x0000_1000;
        let wide: Vec<u16> = file
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let result = unsafe {
            windows_sys::Win32::Storage::FileSystem::SetFileAttributesW(
                wide.as_ptr(),
                FILE_ATTRIBUTE_OFFLINE,
            )
        };
        assert_ne!(result, 0, "设置离线属性失败");
        assert!(paths::is_placeholder(&file), "夹具必须命中真实属性判定");

        let calls = Arc::new(AtomicUsize::new(0));
        let service = IconService::with_parts(
            Arc::new(CountingExtractor {
                calls: calls.clone(),
                delay: None,
            }),
            IconSafetyLimits::default(),
        );
        insert_path(&service, ID, file);

        let icon = tauri::async_runtime::block_on(service.icon(&request(ID))).expect("降级不报错");
        assert!(icon.is_fallback);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "占位条目未发起内容读取型取图"
        );
    }

    #[test]
    fn consecutive_execution_timeouts_trip_the_breaker_without_more_jobs() {
        let calls = Arc::new(AtomicUsize::new(0));
        let service = IconService::with_parts(
            Arc::new(CountingExtractor {
                calls: calls.clone(),
                delay: Some(Duration::from_millis(200)),
            }),
            IconSafetyLimits {
                queue_wait: Duration::from_secs(2),
                execution: Duration::from_millis(30),
                consecutive_timeouts: 3,
            },
        );
        let (_directory, file) = sample_file();
        insert_path(&service, ID, file);

        for _ in 0..3 {
            let icon =
                tauri::async_runtime::block_on(service.icon(&request(ID))).expect("超时降级不报错");
            assert!(icon.is_fallback);
            assert!(icon.rgba.is_empty(), "超时不留空块");
        }
        assert!(service.lock_breaker().is_open());

        let dispatched = calls.load(Ordering::SeqCst);
        assert!(dispatched >= 3, "前三次调用确实进入了执行段");
        let icon = tauri::async_runtime::block_on(service.icon(&request(ID))).expect("降级不报错");
        assert!(icon.is_fallback);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            dispatched,
            "熔断后不再发起取图"
        );
    }

    #[test]
    fn hung_handler_stops_queueing_after_repeated_queue_timeouts() {
        let calls = Arc::new(AtomicUsize::new(0));
        let service = IconService::with_parts(
            Arc::new(HungExtractor {
                calls: calls.clone(),
            }),
            IconSafetyLimits {
                queue_wait: Duration::from_millis(30),
                execution: Duration::from_millis(50),
                consecutive_timeouts: 2,
            },
        );
        let (_directory, file) = sample_file();
        insert_path(&service, ID, file);

        // 首次调用进入执行段并超时；后续任务卡在挂死 handler 后面，只能排队超时。
        for _ in 0..3 {
            let icon =
                tauri::async_runtime::block_on(service.icon(&request(ID))).expect("超时降级不报错");
            assert!(icon.is_fallback);
        }
        assert!(service.lock_breaker().is_open());
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "只有首个任务真正调用了挂死 handler"
        );
        let icon = tauri::async_runtime::block_on(service.icon(&request(ID))).expect("降级不报错");
        assert!(icon.is_fallback);
        assert_eq!(calls.load(Ordering::SeqCst), 1, "熔断后不再排队");
    }

    /// 真机 Shell API 冒烟：exe / 目录 / 普通文件都要能取出 Explorer 同源图标。
    ///
    /// 无桌面会话时 Shell 可能拒绝按文件内容取，函数会退到按扩展名 / 目录属性
    /// 取；这条用例守的是「HICON → RGBA → 有界位图」整条管线确实通了。
    #[cfg(windows)]
    #[test]
    fn extracts_real_shell_icons_for_exe_and_directory() {
        use windows_sys::Win32::System::Com::{
            COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize,
        };

        let initialized =
            unsafe { CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32) };
        let directory = tempfile::tempdir().expect("临时目录");
        std::fs::write(directory.path().join("report.txt"), b"x").expect("写入夹具");

        for path in [
            PathBuf::from(r"C:\Windows\System32\notepad.exe"),
            directory.path().to_path_buf(),
            directory.path().join("report.txt"),
        ] {
            let icon = unsafe { extract_shell_icon(&path, ID) };
            let icon = icon.unwrap_or_else(|| panic!("Shell 取图失败：{}", path.display()));
            assert!(icon.width >= 16, "图标过小：{}", path.display());
            assert_eq!(icon.width, icon.height);
            assert_eq!(icon.rgba.len(), (icon.width * icon.height * 4) as usize);
            assert!(
                icon.rgba
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .any(|pixel| pixel[3] > 0),
                "图标必须有不透明像素，否则在新 CSP 下显示为空白"
            );
            assert!(!icon.is_fallback);
        }

        if initialized >= 0 {
            unsafe { CoUninitialize() };
        }
    }

    /// 取不到图标时走降级，不返回空块也不抛错。
    #[cfg(windows)]
    #[test]
    fn missing_path_falls_back_instead_of_returning_an_empty_block() {
        use windows_sys::Win32::System::Com::{
            COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize,
        };

        let initialized =
            unsafe { CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32) };
        let missing = std::env::temp_dir().join("buddyx-definitely-missing-icon-target.exe");
        let icon = unsafe { extract_shell_icon(&missing, ID) };
        if initialized >= 0 {
            unsafe { CoUninitialize() };
        }
        assert!(icon.is_none(), "不存在的路径不该产出位图");
    }

    #[test]
    fn bitmap_cache_evicts_by_pixel_budget() {
        let mut cache = BitmapCache::new();
        let small = 16;
        let budget = ICON_CACHE_MAX_PIXELS / (small as usize * small as usize);

        for index in 0..budget + 2 {
            cache.insert(icon(&format!("{index:016x}"), small));
        }

        assert!(cache.pixels <= ICON_CACHE_MAX_PIXELS);
        assert_eq!(cache.icons.len(), budget);
        assert!(
            cache.get("0000000000000000").is_none(),
            "最旧的位图必须被驱逐"
        );
        assert!(
            cache.get(&format!("{:016x}", budget + 1)).is_some(),
            "最新的位图必须留下"
        );
    }

    #[test]
    fn bitmap_cache_refresh_moves_an_entry_to_the_most_recent_end() {
        let mut cache = BitmapCache::new();
        let small = 16;
        let budget = ICON_CACHE_MAX_PIXELS / (small as usize * small as usize);
        for index in 0..budget {
            cache.insert(icon(&format!("{index:016x}"), small));
        }
        assert!(cache.get("0000000000000000").is_some());

        cache.insert(icon(&format!("{:016x}", budget + 1), small));
        assert!(
            cache.get("0000000000000000").is_some(),
            "刚访问过的旧条目不该先被驱逐"
        );
        assert!(cache.get("0000000000000001").is_none());
    }

    #[test]
    fn visible_registry_is_bounded() {
        let mut registry = VisibleRegistry::new();
        for index in 0..ICON_REGISTRY_CAPACITY + 5 {
            registry.insert(format!("{index:016x}"), PathBuf::from("placeholder"));
        }
        assert_eq!(registry.paths.len(), ICON_REGISTRY_CAPACITY);
        assert!(registry.get("0000000000000000").is_none());
        assert!(
            registry
                .get(&format!("{:016x}", ICON_REGISTRY_CAPACITY + 4))
                .is_some()
        );
    }

    /// 本机实测校准用：记录真实 Shell 取图延迟分布，不进常规门禁。
    /// 跑法：`cargo test --manifest-path src-tauri/Cargo.toml -- --ignored --nocapture`
    #[cfg(windows)]
    #[test]
    #[ignore = "仅用于本机超时阈值校准"]
    fn measure_shell_icon_latency_for_timeout_calibration() {
        use windows_sys::Win32::System::Com::{
            COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize,
        };

        let initialized =
            unsafe { CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32) };
        let (_directory, file) = sample_file();
        let subjects = [
            PathBuf::from(r"C:\Windows\System32\notepad.exe"),
            _directory.path().to_path_buf(),
            file,
        ];
        let mut samples = Vec::new();
        for _ in 0..60 {
            for path in &subjects {
                let started = std::time::Instant::now();
                let _ = unsafe { extract_shell_icon(path, ID) };
                samples.push(started.elapsed().as_millis());
            }
        }
        samples.sort_unstable();
        let p50 = samples[samples.len() / 2];
        let p95 = samples[(samples.len() * 95) / 100];
        let max = samples[samples.len() - 1];
        eprintln!(
            "Shell 图标取图实测（{} 次）：p50={p50}ms p95={p95}ms max={max}ms",
            samples.len()
        );
        if initialized >= 0 {
            unsafe { CoUninitialize() };
        }
    }
}
