//! Shell 图标提取、可见页登记与解码位图缓存（票 #14）。
//!
//! ADR-0002 边界 2：图标走 Shell API。这里用 `SHGetFileInfoW` 取 Explorer 同款
//! 小图标；`IShellItemImageFactory` 留给票 #15 的缩略图管线。COM 在专用线程
//! 初始化，Shell / GDI 调用都留在该线程，绝不占 IPC 或 UI 线程。
//!
//! 内存红线（ADR-0005 / #101）：
//! - 请求只带不透明条目 id；后端从「可见页登记表」反解路径，容量固定，
//!   不是 #101 退役的全量句柄表。
//! - 只缓存解码后的 RGBA 位图 LRU + 像素预算，不缓存 Shell 原始字节。
//! - 取图不进 listing 分页；离屏条目既不请求也不驻留。

use std::collections::{HashMap, VecDeque};
use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::oneshot;

use crate::contract::{
    DirTarget, EntryIcon, EntryIconRequest, EntrySummary, ICON_CACHE_MAX_PIXELS,
    ICON_REGISTRY_CAPACITY, IpcError,
};
use crate::fs::roots;

/// 一次取图任务；`reply` 为 `None` 表示 Shell 取图失败或无图标。
struct IconJob {
    entry_id: String,
    path: PathBuf,
    reply: oneshot::Sender<Option<EntryIcon>>,
}

/// 图标服务：可见页登记表 + 解码位图 LRU + 专用 Shell 线程。
///
/// 由 `AppState` 以 `Arc` 持有；命令层只经 `icon()` 访问，不直接碰缓存结构。
pub struct IconService {
    registry: Mutex<VisibleRegistry>,
    cache: Mutex<BitmapCache>,
    worker: Mutex<Option<Sender<IconJob>>>,
}

impl IconService {
    /// 新建服务；Shell 线程只在 Windows 上启动，其他平台一律走降级分支。
    pub fn new() -> Self {
        Self {
            registry: Mutex::new(VisibleRegistry::new()),
            cache: Mutex::new(BitmapCache::new()),
            worker: Mutex::new(spawn_icon_worker()),
        }
    }

    /// 登记刚下发给前端的可见条目；只有登记过的 id 后续能取到图。
    ///
    /// 目录解析失败只跳过登记（浏览命令本身已经成功），不把错误抛给前端。
    pub fn register_visible(&self, target: &DirTarget, entries: &[EntrySummary]) {
        let Ok(directory) = roots::resolve_target(target) else {
            return;
        };
        let mut registry = self.lock_registry();
        for entry in entries {
            registry.insert(entry.id.clone(), directory.join(&entry.name));
        }
    }

    /// 按条目 id 取图；任何失败都降级为 `is_fallback`，绝不空块、绝不回传路径。
    pub async fn icon(&self, request: &EntryIconRequest) -> Result<EntryIcon, IpcError> {
        request.validate()?;

        let cached = self.lock_cache().get(&request.entry_id);
        if let Some(icon) = cached {
            return Ok((*icon).clone());
        }

        let path = self.lock_registry().get(&request.entry_id);
        let Some(path) = path else {
            return Ok(fallback(&request.entry_id));
        };

        let sender = self
            .worker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let Some(sender) = sender else {
            return Ok(fallback(&request.entry_id));
        };

        let (reply, receiver) = oneshot::channel();
        let job = IconJob {
            entry_id: request.entry_id.clone(),
            path,
            reply,
        };
        if sender.send(job).is_err() {
            return Ok(fallback(&request.entry_id));
        }

        let extracted = receiver.await.unwrap_or(None);
        let Some(icon) = extracted else {
            return Ok(fallback(&request.entry_id));
        };
        if !icon.is_fallback {
            self.lock_cache().insert(Arc::new(icon.clone()));
        }
        Ok(icon)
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
}

impl Default for IconService {
    fn default() -> Self {
        Self::new()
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
fn spawn_icon_worker() -> Option<Sender<IconJob>> {
    use windows_sys::Win32::System::Com::{
        COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize,
    };

    let (sender, receiver) = mpsc::channel::<IconJob>();
    std::thread::Builder::new()
        .name("buddyx-shell-icon".to_owned())
        .spawn(move || {
            // COM 必须在该专用线程初始化；RPC_E_CHANGED_MODE（<0）时不重复反初始化。
            let initialized =
                unsafe { CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32) };
            while let Ok(job) = receiver.recv() {
                let icon = unsafe { extract_shell_icon(&job.path, &job.entry_id) };
                // 接收端已丢弃表示调用方已离屏，结果直接出队，不进缓存。
                let _ = job.reply.send(icon);
            }
            if initialized >= 0 {
                unsafe { CoUninitialize() };
            }
        })
        .ok()?;
    Some(sender)
}

#[cfg(not(windows))]
fn spawn_icon_worker() -> Option<Sender<IconJob>> {
    None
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
    use super::*;

    fn icon(id: &str, side: u32) -> Arc<EntryIcon> {
        Arc::new(EntryIcon {
            entry_id: id.to_owned(),
            width: side,
            height: side,
            rgba: vec![0; side as usize * side as usize * 4],
            is_fallback: false,
        })
    }

    #[test]
    fn missing_registry_entry_falls_back_without_a_block() {
        let request = EntryIconRequest {
            entry_id: "a1b2c3d4e5f60718".to_owned(),
        };
        let service = IconService::new();
        // 非 Windows 无 worker；Windows 上也没有登记路径，两条路径都该降级。
        let result = tauri::async_runtime::block_on(service.icon(&request)).expect("降级不报错");
        assert!(result.is_fallback);
        assert!(result.rgba.is_empty());
        assert_eq!(result.entry_id, request.entry_id);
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
            let icon = unsafe { extract_shell_icon(&path, "a1b2c3d4e5f60718") };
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
        let icon = unsafe { extract_shell_icon(&missing, "a1b2c3d4e5f60718") };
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
}
