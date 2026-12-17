//! Shell 图标提取、可见页登记与解码位图缓存（票 #14 / 安全护栏 #156）。
//!
//! ADR-0002 边界 2：图标走 Shell API。这里用 `SHGetFileInfoW` 取 Explorer 同款
//! 小图标（缩略图管线已随票 #362 移除）。COM 在专用线程初始化，Shell / GDI
//! 调用都留在该线程，绝不占 IPC 或 UI 线程。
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

use std::collections::HashMap;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::{oneshot, watch};
use tokio::time::timeout;

use crate::contract::{DirTarget, EntryIcon, EntryIconRequest, EntrySummary, IpcError};
use crate::fs::image_support::{
    BitmapCache, CircuitBreaker, SafetyLimits as IconSafetyLimits, VisibleRegistry,
};
use crate::fs::{paths, roots};

/// 一次取图任务；`reply` 为 `None` 表示占位、取图失败或无图标。
struct IconJob {
    entry_id: String,
    path: PathBuf,
    /// worker 真正开始处理时回报，用来把排队与执行两段计时分开。
    started: oneshot::Sender<()>,
    reply: oneshot::Sender<Option<EntryIcon>>,
}

/// 同一 id 的并发取图请求共享一份结果信号（票 #142）。
///
/// 首个请求建 `watch` 并占住 `inflight` 槽位、发一次 Shell job；后来的请求
/// 从 watch 读同一个结果，而不是各自再入队一份重复的 Shell 调用。用
/// `watch` 而非 `Notify`：晚到者调用 `subscribe` 时也能立刻读到已完成的值，
/// 不会漏掉已经发出的通知。
struct InflightIcon {
    result: watch::Sender<SharedIcon>,
}

/// `done` 与结果分开：成功和降级都要立刻唤醒 follower，不能拿「结果非空」
/// 当完成信号——否则降级时 follower 会等满整个超时窗口（票 #142）。
#[derive(Clone, Default)]
struct SharedIcon {
    done: bool,
    icon: Option<Arc<EntryIcon>>,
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
    cache: Mutex<BitmapCache<EntryIcon>>,
    worker: Mutex<Option<Sender<IconJob>>>,
    breaker: Mutex<CircuitBreaker>,
    /// 在途 id → 共享结果信号；让同一 id 的并发请求只发一次 Shell job（票 #142）。
    inflight: Mutex<HashMap<String, InflightIcon>>,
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
            inflight: Mutex::new(HashMap::new()),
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

    /// 反解可见页登记的条目 id → 真实路径（票 #338 Quick Look）。
    ///
    /// 与取图共用同一份登记表：只服务刚下发过的可见条目，离屏 / 过期 id
    /// 返回 `None`。路径只在本层出现，命令层与前端都不接触。
    pub fn resolve_path(&self, entry_id: &str) -> Option<PathBuf> {
        self.lock_registry().get(entry_id)
    }

    /// 按条目 id 取图；超时 / 熔断 / 失败都降级为 `is_fallback`，
    /// 绝不空块、绝不回传路径。
    ///
    /// 同一 id 的并发请求合并为一次 Shell  job（票 #142）：第一个请求成为
    /// leader 入队，其余从共享 `watch` 读同一个结果——快速滚动时不再让重复
    /// 任务堵住单线程 worker 的队尾。
    pub async fn icon(&self, request: &EntryIconRequest) -> Result<EntryIcon, IpcError> {
        request.validate()?;

        if let Some(icon) = self.lock_cache().get(&request.entry_id) {
            return Ok((*icon).clone());
        }

        let (is_leader, mut shared) = {
            let mut inflight = self.lock_inflight();
            if let Some(existing) = inflight.get(&request.entry_id) {
                (false, existing.result.subscribe())
            } else {
                let (tx, rx) = watch::channel(SharedIcon::default());
                inflight.insert(request.entry_id.clone(), InflightIcon { result: tx });
                (true, rx)
            }
        };

        if !is_leader {
            // follower 只等 leader 的完成标志；不重复入队，也不碰熔断计数。
            // `wait_for` 用谓词避免 leader 在 subscribe 前就发完的竞态；
            // 再套一层超时，防止 leader future 意外消失时永久挂住（票 #142）。
            let wait = self.limits.queue_wait + self.limits.execution;
            let _ = timeout(wait, shared.wait_for(|shared| shared.done)).await;
            return Ok(shared
                .borrow()
                .icon
                .clone()
                .map(|icon| (*icon).clone())
                .unwrap_or_else(|| fallback(&request.entry_id)));
        }

        let icon = self.fetch_icon(request).await;
        let shared_icon = (!icon.is_fallback).then(|| Arc::new(icon.clone()));

        // 先广播结果再移除槽位：后到的订阅者仍能读到已完成的值。
        let mut inflight = self.lock_inflight();
        if let Some(leader) = inflight.get(&request.entry_id) {
            let _ = leader.result.send(SharedIcon {
                done: true,
                icon: shared_icon,
            });
        }
        inflight.remove(&request.entry_id);
        drop(inflight);

        Ok(icon)
    }

    /// 真正的取图链路：路径反解 → 占位核验 → 熔断 → 排队 / 执行分段计时。
    /// 任何失败都就地降级，不返回 Err——保证 leader 一定会广播并清理槽位。
    async fn fetch_icon(&self, request: &EntryIconRequest) -> EntryIcon {
        let path = self.lock_registry().get(&request.entry_id);
        let Some(path) = path else {
            return fallback(&request.entry_id);
        };

        // 取图前二次属性核验（#156）：只读元数据，占位立即降级并移出登记。
        if paths::is_placeholder(&path) {
            self.lock_registry().remove(&request.entry_id);
            return fallback(&request.entry_id);
        }

        // 熔断中的批次直接降级，不再向可能已挂死的 STA 线程排队。
        if self.lock_breaker().is_open() {
            return fallback(&request.entry_id);
        }

        let sender = self
            .worker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let Some(sender) = sender else {
            return fallback(&request.entry_id);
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
            return fallback(&request.entry_id);
        }

        // 分段计时 1/2：排队等待。超时只降级，不冒充执行超时。
        if !matches!(
            timeout(self.limits.queue_wait, started_rx).await,
            Ok(Ok(()))
        ) {
            self.lock_breaker()
                .note_queue_timeout(self.limits.consecutive_timeouts);
            return fallback(&request.entry_id);
        }
        self.lock_breaker().note_dequeued();

        // 分段计时 2/2：Shell 执行。超时计入连续执行超时，达阈值熔断整批。
        match timeout(self.limits.execution, reply_rx).await {
            Ok(Ok(Some(icon))) => {
                self.lock_breaker().note_success();
                if !icon.is_fallback {
                    self.lock_cache().insert(Arc::new(icon.clone()));
                }
                icon
            }
            Ok(Ok(None)) => {
                self.lock_breaker().note_success();
                fallback(&request.entry_id)
            }
            // worker 在回报前消失：按失败降级，但不算超时。
            Ok(Err(_)) => fallback(&request.entry_id),
            Err(_) => {
                self.lock_breaker()
                    .note_execution_timeout(self.limits.consecutive_timeouts);
                fallback(&request.entry_id)
            }
        }
    }

    fn lock_inflight(&self) -> MutexGuard<'_, HashMap<String, InflightIcon>> {
        self.inflight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_registry(&self) -> MutexGuard<'_, VisibleRegistry> {
        self.registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_cache(&self) -> MutexGuard<'_, BitmapCache<EntryIcon>> {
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

/// 解码位图 LRU 与可见页登记表已抽到 `fs::image_support` 共享有界结构；
/// 这里只保留图标自己的 Shell 取图与降级逻辑，以及专用 STA 单元的 COM
/// 初始化守卫（缩略图管线已随票 #362 移除）。
#[cfg(windows)]
pub(crate) struct ComApartment(bool);

#[cfg(windows)]
impl ComApartment {
    pub(crate) fn enter() -> Self {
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
    // 陈旧任务：调用方已超时 / 熔断而丢弃 reply，再跑 Shell 是纯浪费（票 #142）。
    // 快速滚动时这类任务会把新可见条目的 job 堵在单线程 worker 队尾。
    if job.reply.is_closed() {
        return;
    }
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
        // 长路径经 verbatim 前缀（票 #142）：≥260 UTF-16 单元的目录若用裸路径，
        // SHGetFileInfoW 一律拒绝、整页回退字形。verbose_path 对短路径是恒等变换。
        let verbose = paths::verbose_path(path);
        let path = verbose.as_path();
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
    use std::time::Duration;

    use super::*;
    use crate::contract::{EntryKind, ICON_CACHE_MAX_PIXELS, ICON_REGISTRY_CAPACITY};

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
            label: None,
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

    /// 返回真实位图的注入 handler，用于覆盖「登记 → 取图 → 缓存命中」成功路径。
    struct SuccessExtractor {
        calls: Arc<AtomicUsize>,
        delay: Duration,
    }

    impl IconExtractor for SuccessExtractor {
        fn extract(&self, _path: &Path, entry_id: &str) -> Option<EntryIcon> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if !self.delay.is_zero() {
                std::thread::sleep(self.delay);
            }
            Some(EntryIcon {
                entry_id: entry_id.to_owned(),
                width: 2,
                height: 2,
                rgba: vec![255; 16],
                is_fallback: false,
            })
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

    /// 成功路径（票 #142）：登记 → 取图 → 缓存命中。此前只覆盖降级与 Shell 冒烟。
    #[test]
    fn registered_icon_is_fetched_then_served_from_cache() {
        let calls = Arc::new(AtomicUsize::new(0));
        let service = IconService::with_parts(
            Arc::new(SuccessExtractor {
                calls: calls.clone(),
                delay: Duration::ZERO,
            }),
            IconSafetyLimits::default(),
        );
        let (_directory, file) = sample_file();
        insert_path(&service, ID, file);

        let first = tauri::async_runtime::block_on(service.icon(&request(ID))).expect("首次取图");
        assert!(!first.is_fallback, "登记过的条目应取到真实图标");
        assert_eq!(first.rgba.len(), 16);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let second = tauri::async_runtime::block_on(service.icon(&request(ID))).expect("缓存命中");
        assert_eq!(second.rgba, first.rgba);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "缓存命中不得再进 Shell 取图"
        );
    }

    /// 在途去重（票 #142）：同一 id 的并发请求共用一次取图。
    #[test]
    fn concurrent_requests_for_one_id_share_a_single_extraction() {
        let calls = Arc::new(AtomicUsize::new(0));
        let service = IconService::with_parts(
            Arc::new(SuccessExtractor {
                calls: calls.clone(),
                delay: Duration::from_millis(80),
            }),
            IconSafetyLimits::default(),
        );
        let (_directory, file) = sample_file();
        insert_path(&service, ID, file);

        let req = request(ID);
        let first = service.icon(&req);
        let second = service.icon(&req);
        let results = tauri::async_runtime::block_on(async { tokio::join!(first, second) });
        assert!(!results.0.expect("请求 1").is_fallback);
        assert!(!results.1.expect("请求 2").is_fallback);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "并发同 id 请求只应发一次 Shell job"
        );
    }

    /// 降级也要立刻唤醒 follower（票 #142）：完成标志与结果分离，
    /// 不能拿「结果非空」当信号，否则降级时 follower 白等整个超时窗口。
    #[test]
    fn degraded_leader_wakes_follower_promptly() {
        let calls = Arc::new(AtomicUsize::new(0));
        let service = IconService::with_parts(
            Arc::new(CountingExtractor {
                calls: calls.clone(),
                delay: None,
            }),
            IconSafetyLimits::default(),
        );
        let (_directory, file) = sample_file();
        insert_path(&service, ID, file);

        let req = request(ID);
        let leader = service.icon(&req);
        let follower = service.icon(&req);
        let started = std::time::Instant::now();
        let results = tauri::async_runtime::block_on(async { tokio::join!(leader, follower) });
        assert!(results.0.expect("leader").is_fallback);
        assert!(results.1.expect("follower").is_fallback);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "降级结果必须立即广播，不得等满 queue_wait + execution"
        );
    }

    /// 陈旧任务跳过（票 #142）：接收端丢弃后，worker 不再执行 Shell 调用。
    #[test]
    fn worker_skips_a_job_whose_receiver_was_dropped() {
        let calls = Arc::new(AtomicUsize::new(0));
        let (started_tx, _started_rx) = oneshot::channel();
        let (reply_tx, reply_rx) = oneshot::channel::<Option<EntryIcon>>();
        drop(reply_rx);

        let (_directory, file) = sample_file();
        handle_icon_job(
            IconJob {
                entry_id: ID.to_owned(),
                path: file,
                started: started_tx,
                reply: reply_tx,
            },
            &CountingExtractor {
                calls: calls.clone(),
                delay: None,
            },
        );
        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "reply 已关闭时不得调用 Shell 取图"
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

        assert!(cache.total_pixels() <= ICON_CACHE_MAX_PIXELS);
        assert_eq!(cache.image_count(), budget);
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
        assert_eq!(registry.path_count(), ICON_REGISTRY_CAPACITY);
        assert!(registry.get("0000000000000000").is_none());
        assert!(
            registry
                .get(&format!("{:016x}", ICON_REGISTRY_CAPACITY + 4))
                .is_some()
        );
    }

    /// LRU 重登记刷新（票 #142）：滚过的行被反复登记时必须升到最新端，
    /// 否则 2048 容量 FIFO 会把仍在看的行淘汰，前端拿到 fallback 永久字形。
    #[test]
    fn visible_registry_reinsert_refreshes_recency() {
        let mut registry = VisibleRegistry::new();
        let oldest = "0000000000000000";
        registry.insert(oldest.to_owned(), PathBuf::from("first"));

        // 填满到容量，把 oldest 挤到队首。
        for index in 1..ICON_REGISTRY_CAPACITY {
            registry.insert(format!("{index:016x}"), PathBuf::from("placeholder"));
        }
        // 再塞一个，纯 FIFO 会把 oldest 淘汰。
        registry.insert(
            format!("{:016x}", ICON_REGISTRY_CAPACITY),
            PathBuf::from("new"),
        );
        assert!(registry.get(oldest).is_none());

        // 重登记同一 id 后它升到最新端，后续淘汰不再命中它。
        registry.insert(oldest.to_owned(), PathBuf::from("refreshed"));
        registry.insert(
            format!("{:016x}", ICON_REGISTRY_CAPACITY + 1),
            PathBuf::from("newer"),
        );
        assert_eq!(
            registry.get(oldest),
            Some(PathBuf::from("refreshed")),
            "重登记必须刷新位置并更新路径"
        );
        assert!(registry.get("0000000000000001").is_none());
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
