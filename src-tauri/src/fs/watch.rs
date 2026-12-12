//! 目录监听：notify 后台线程 + 去抖合并 + 断连降级（票 #14）。
//!
//! 三条硬约束决定了这里的形状：
//! - **不能冻结 UI**：网络盘断开时订阅/读事件可能阻塞数秒，因此监听跑在
//!   独立线程，命令层只投递目标清单；失败降级成「手动刷新」，不重试风暴。
//! - **一次突发合成一次刷新**：复制 100 个文件会打出成百上千个事件，去抖
//!   窗口内按目录合并，前端只收到「哪个目录可能变了」。
//! - **同一目录有最小通知间隔**：持续写入（如下载进当前目录）不能每秒触发
//!   四次全量重扫；不足间隔的变化压到间隔满时合并发一次（票 #74）。
//! - **只监听可见目录且非递归**：与「不建索引」的红线一致；进入子目录时
//!   前端会重新下发目标清单，深层变化不需要常驻订阅。

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};

use crate::contract::{DirTarget, DirectoryChange, IpcError, validate_target};
use crate::fs::listing::ListingService;
use crate::fs::paths;
use crate::fs::roots;

/// 一次突发里的多次文件系统事件合并成同一个刷新窗口。
pub const DEBOUNCE: Duration = Duration::from_millis(250);

/// 同一目录两次通知之间的最小间隔（票 #74）。
///
/// 首次变化仍只等去抖窗口；之后不足这个间隔的变化压到间隔满时合并发一次。
pub const MIN_NOTIFY_INTERVAL: Duration = Duration::from_millis(1000);

/// 同时监听的目录上限：分屏栏数的防御性上限，异常请求直接拒绝。
pub const MAX_WATCH_TARGETS: usize = 8;

/// 等待监听线程确认「订阅已尝试」的上限。
///
/// 超时不算失败：订阅可能已经生效，只是确认迟到了；调用方也不等它。
const ACK_TIMEOUT: Duration = Duration::from_secs(3);

/// 工作线程的定期醒来间隔：没有待发事件时用它兜底，醒来顺便校验 watched
/// 路径是否还在（notify 8.2.2 Windows 完成例程对错误只日志 + 自行 unwatch，
/// 不向事件回调投递 `Err`，票 #134）。
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);

/// 事件出口：生产环境是发往前端的 Tauri emit，测试里是 channel。
pub type DirectoryChangeSink = Arc<dyn Fn(DirectoryChange) + Send + Sync>;

/// 目录监听服务：前端声明「现在关心哪些目录」，后端负责订阅与合并刷新。
pub struct WatchService {
    commands: Sender<WorkerMessage>,
}

impl WatchService {
    /// 按默认去抖窗口启动监听线程（无枚举缓存可补丁）。
    pub fn spawn(sink: DirectoryChangeSink) -> Self {
        Self::with_debounce(sink, DEBOUNCE)
    }

    /// 生产装配：把枚举缓存交给监听线程，变化通知前先打名字级补丁（票 #158）。
    ///
    /// 仍是声明式订阅：前端只传逻辑目标，补丁用的名字来自 notify 事件，
    /// 路径在 fs 层内拼完即弃，`DirectoryChange` 里依旧只有 `DirTarget`。
    pub fn spawn_with_listings(listings: Arc<ListingService>, sink: DirectoryChangeSink) -> Self {
        Self::with_listings(
            Some(listings),
            sink,
            DEBOUNCE,
            MIN_NOTIFY_INTERVAL,
            IDLE_TIMEOUT,
        )
    }

    /// 指定去抖窗口启动监听线程；测试用它把窗口拉长，避免时序抖动。
    ///
    /// 同目录最小通知间隔取生产值 [`MIN_NOTIFY_INTERVAL`]。
    ///
    /// # 错误
    /// 线程启动失败只记录本地日志：没有自动刷新不等于浏览不可用，
    /// 不能让启动期故障升级成整个应用不可开。
    pub fn with_debounce(sink: DirectoryChangeSink, debounce: Duration) -> Self {
        Self::with_timing(sink, debounce, MIN_NOTIFY_INTERVAL)
    }

    /// 同时指定去抖窗口与同目录最小通知间隔（测试用短间隔验证节流）。
    ///
    /// # 错误
    /// 线程启动失败只记录本地日志，不升级成启动期故障。
    pub fn with_timing(
        sink: DirectoryChangeSink,
        debounce: Duration,
        min_interval: Duration,
    ) -> Self {
        Self::with_health_check(sink, debounce, min_interval, IDLE_TIMEOUT)
    }

    /// 同时指定运行期健康校验间隔（测试用短间隔锁定失效检测，生产取
    /// [`IDLE_TIMEOUT`]）。
    ///
    /// # 错误
    /// 线程启动失败只记录本地日志，不升级成启动期故障。
    pub fn with_health_check(
        sink: DirectoryChangeSink,
        debounce: Duration,
        min_interval: Duration,
        health_interval: Duration,
    ) -> Self {
        Self::with_listings(None, sink, debounce, min_interval, health_interval)
    }

    /// 完整装配入口；测试走 `with_health_check`（不接缓存），生产走
    /// [`Self::spawn_with_listings`]。
    fn with_listings(
        listings: Option<Arc<ListingService>>,
        sink: DirectoryChangeSink,
        debounce: Duration,
        min_interval: Duration,
        health_interval: Duration,
    ) -> Self {
        let (commands, receiver) = mpsc::channel();
        let events = commands.clone();
        let spawned = std::thread::Builder::new()
            .name("buddyx-directory-watch".to_owned())
            .spawn(move || {
                run_worker(
                    receiver,
                    events,
                    sink,
                    listings,
                    debounce,
                    min_interval,
                    health_interval,
                )
            });
        if let Err(error) = spawned {
            buddyx_diag!("[buddyx][watch] 监听线程启动失败：{error}");
        }
        Self { commands }
    }

    /// 用给定目录清单替换当前订阅（声明式：不在清单里的订阅会被摘除）。
    ///
    /// 只传逻辑目标；拼路径与校验都在后端（coding-standards §7）。
    ///
    /// # 错误
    /// 目标超过 [`MAX_WATCH_TARGETS`] 或不合契约返回 `CONTRACT_VIOLATION`；
    /// 监听线程不可用返回 `IO_ERROR`。单个目录订阅失败不报错，走
    /// `DirectoryChange.degraded` 降级通知。
    ///
    /// 解析不出路径的目标（UNC 共享断连）同样只降级它自己（票 #55）：整批
    /// 拒绝会让分屏里另一栏的本地目录也失去自动刷新，而那一栏根本没问题。
    pub fn set_targets(&self, targets: Vec<DirTarget>) -> Result<(), IpcError> {
        if targets.len() > MAX_WATCH_TARGETS {
            return Err(IpcError::contract_violation("ipc.error.watchTargetLimit")
                .with_param("max", MAX_WATCH_TARGETS.to_string()));
        }

        let mut resolved = Vec::with_capacity(targets.len());
        for target in targets {
            // 契约违规整批拒绝：那是前端构造错了，不是运行期事实。
            validate_target(&target)?;
            // 解析失败（UNC 根断连后就是 NOT_FOUND）只影响这一个目标：把它
            // 一并送进 worker 按降级处理，其余目标照常订阅。
            let path = roots::resolve_target(&target).ok();
            resolved.push(WatchedTarget { target, path });
        }

        let (done, acknowledged) = mpsc::channel();
        if self
            .commands
            .send(WorkerMessage::Targets {
                targets: resolved,
                done,
            })
            .is_err()
        {
            return Err(IpcError::io_error("ipc.error.watchUnavailable"));
        }

        // 只等「订阅已尝试」：拿到确认后测试与命令层都能确定下一次文件改动
        // 会被看到；超时也不影响正确性，事件会迟到或降级。
        let _ = acknowledged.recv_timeout(ACK_TIMEOUT);
        Ok(())
    }
}

impl std::fmt::Debug for WatchService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WatchService").finish_non_exhaustive()
    }
}

/// 一个逻辑目标 + 它的真实路径（路径不跨 IPC）。
///
/// `path` 为 `None` 表示这一刻解析不出来（UNC 根断连后 `resolve_target` 就会
/// 失败）。这种目标仍要送进 worker：它是「订阅已降级」的事实来源，直接丢掉
/// 等于让前端永远收不到降级通知（票 #55）。
struct WatchedTarget {
    target: DirTarget,
    path: Option<PathBuf>,
}

enum WorkerMessage {
    Targets {
        targets: Vec<WatchedTarget>,
        done: Sender<()>,
    },
    Fs(notify::Result<Event>),
}

fn run_worker(
    receiver: Receiver<WorkerMessage>,
    events: Sender<WorkerMessage>,
    sink: DirectoryChangeSink,
    listings: Option<Arc<ListingService>>,
    debounce: Duration,
    min_interval: Duration,
    health_interval: Duration,
) {
    let watcher = notify::recommended_watcher(move |result: notify::Result<Event>| {
        // 线程收尾后发送失败是正常现象，不产生日志噪音。
        let _ = events.send(WorkerMessage::Fs(result));
    });
    if let Err(error) = &watcher {
        buddyx_diag!("[buddyx][watch] 初始化文件监听失败：{error}");
    }

    let mut worker = Worker {
        watcher: watcher.ok(),
        watched: BTreeMap::new(),
        dirty: BTreeSet::new(),
        pending_names: BTreeMap::new(),
        listings,
        degraded_pending: BTreeSet::new(),
        // 持久降级状态：只由「订阅成功」或「目标被摘除」清除。通知发送不能
        // 动它，否则 Ctrl+R 重发清单时重试门会恒 false（票 #134）。
        degraded_state: BTreeSet::new(),
        deadline: None,
        debounce_deadline: None,
        next_health_check: Instant::now() + health_interval,
        health_interval,
        last_sent: BTreeMap::new(),
        debounce,
        min_interval,
        sink,
    };
    worker.run(receiver);
}

struct WatchedEntry {
    target: DirTarget,
    path: Option<PathBuf>,
}

struct Worker {
    /// 创建失败时保持 `None`：所有目标都按降级处理，浏览功能不受影响。
    watcher: Option<RecommendedWatcher>,
    watched: BTreeMap<String, WatchedEntry>,
    /// 待发的目录变化；flush 后清空。
    dirty: BTreeSet<String>,
    /// 每个待发目录的变化名字；`None` = 名字未知，必须全量重扫。
    ///
    /// 节流延期时名字跟着留在表里；只有真正发出的那批才取走（票 #158）。
    pending_names: BTreeMap<String, Option<BTreeSet<String>>>,
    /// 名字级快照补丁的目标；缺省时通知行为与 #74 完全一致。
    listings: Option<Arc<ListingService>>,
    /// 待发的降级通知；flush 后清空，不影响 `degraded_state`。
    degraded_pending: BTreeSet<String>,
    /// 当前确实处于降级状态的目录；重发清单时据此重试订阅。
    degraded_state: BTreeSet<String>,
    /// 下一次该醒来的时刻（去抖窗口与节流释放取较早者）。
    deadline: Option<Instant>,
    /// 当前这批 pending 的去抖窗口到期时刻；flush 后清空。
    debounce_deadline: Option<Instant>,
    /// 下一次校验 watched 路径是否还存在的时刻。
    next_health_check: Instant,
    /// 运行期健康校验间隔（生产为 30s，测试缩短）。
    health_interval: Duration,
    /// 每个目录上次发出通知的时刻；节流按目录独立计算。
    last_sent: BTreeMap<String, Instant>,
    debounce: Duration,
    min_interval: Duration,
    sink: DirectoryChangeSink,
}

impl Worker {
    fn run(&mut self, receiver: Receiver<WorkerMessage>) {
        loop {
            match receiver.recv_timeout(self.next_timeout()) {
                Ok(WorkerMessage::Targets { targets, done }) => {
                    self.apply_targets(targets);
                    // 确认在订阅尝试之后发出：测试据此消除竞态。
                    let _ = done.send(());
                }
                Ok(WorkerMessage::Fs(Ok(event))) => self.mark_event(&event),
                Ok(WorkerMessage::Fs(Err(error))) => self.mark_error(&error),
                Err(RecvTimeoutError::Timeout) => {
                    if Instant::now() >= self.next_health_check {
                        self.check_watched_paths();
                        self.next_health_check = Instant::now() + self.health_interval;
                    }
                    self.flush();
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
            self.schedule();
        }
    }

    fn next_timeout(&self) -> Duration {
        let now = Instant::now();
        let work = self.deadline.map_or(self.health_interval, |deadline| {
            deadline.saturating_duration_since(now)
        });
        work.min(self.next_health_check.saturating_duration_since(now))
    }

    /// 计算下一次唤醒时刻：去抖窗口与「按目录节流」的释放时刻取较早者（票 #74）。
    ///
    /// 持久的 `degraded_state` 不参与调度：它只决定重试门，不该让工作线程空转。
    fn schedule(&mut self) {
        let now = Instant::now();
        if self.dirty.is_empty() && self.degraded_pending.is_empty() {
            self.deadline = None;
            return;
        }
        let mut earliest = self.debounce_deadline;
        for key in self.dirty.iter().chain(self.degraded_pending.iter()) {
            if let Some(last) = self.last_sent.get(key) {
                let release = *last + self.min_interval;
                if release > now {
                    earliest = Some(earliest.map_or(release, |current| current.min(release)));
                }
            }
        }
        self.deadline = Some(earliest.unwrap_or(now));
    }

    /// 记一条待发变化：去抖窗口只在「本批第一条」时点燃，先到先发。
    fn mark_pending(&mut self, key: String, degraded: bool) {
        if self.debounce_deadline.is_none() {
            self.debounce_deadline = Some(Instant::now() + self.debounce);
        }
        if degraded {
            self.degraded_state.insert(key.clone());
            self.degraded_pending.insert(key);
        } else {
            self.dirty.insert(key);
        }
    }

    fn due(&self, key: &str, now: Instant) -> bool {
        match self.last_sent.get(key) {
            Some(last) => now.duration_since(*last) >= self.min_interval,
            None => true,
        }
    }

    /// 把到期的变化合并成一次通知；未到最小间隔的目录留到间隔满再发。
    fn flush(&mut self) {
        let now = Instant::now();
        if self
            .debounce_deadline
            .is_some_and(|deadline| deadline > now)
        {
            return;
        }
        if self.dirty.is_empty() && self.degraded_pending.is_empty() {
            self.debounce_deadline = None;
            return;
        }

        let mut ready_dirty = BTreeSet::new();
        let mut deferred_dirty = BTreeSet::new();
        for key in std::mem::take(&mut self.dirty) {
            if self.due(&key, now) {
                ready_dirty.insert(key);
            } else {
                deferred_dirty.insert(key);
            }
        }
        let mut ready_degraded = BTreeSet::new();
        let mut deferred_degraded = BTreeSet::new();
        for key in std::mem::take(&mut self.degraded_pending) {
            if self.due(&key, now) {
                ready_degraded.insert(key);
            } else {
                deferred_degraded.insert(key);
            }
        }
        self.debounce_deadline = None;
        self.dirty = deferred_dirty;
        // 只清空待发通知；`degraded_state` 必须留到订阅成功才移除。
        self.degraded_pending = deferred_degraded;

        if ready_dirty.is_empty() && ready_degraded.is_empty() {
            return;
        }
        // 补丁必须先于 emit：前端收到通知就立刻取新页，缓存这时候已经是
        // 补丁后的快照，page() 才会命中而不重扫 10 万项（票 #158）。
        for key in &ready_dirty {
            let names = self.pending_names.remove(key);
            let Some(listings) = &self.listings else {
                continue;
            };
            let Some(target) = self.watched.get(key).map(|entry| entry.target.clone()) else {
                continue;
            };
            match names {
                Some(Some(names)) if !names.is_empty() => {
                    let names: Vec<String> = names.into_iter().collect();
                    listings.patch_changed_names(&target, &names);
                }
                // 未知名字（目录自身变化 / 事件没带路径）无法只 stat 少数项，
                // 主动失效让下一次 page() 全量重扫。
                _ => listings.invalidate(&target),
            }
        }
        let change = DirectoryChange {
            changed: self.targets_of(&ready_dirty),
            degraded: self.targets_of(&ready_degraded),
        };
        for key in ready_dirty.iter().chain(ready_degraded.iter()) {
            self.last_sent.insert(key.clone(), now);
        }
        if !change.changed.is_empty() || !change.degraded.is_empty() {
            (self.sink)(change);
        }
    }

    fn targets_of(&self, keys: &BTreeSet<String>) -> Vec<DirTarget> {
        keys.iter()
            .filter_map(|key| self.watched.get(key))
            .map(|entry| entry.target.clone())
            .collect()
    }

    fn apply_targets(&mut self, targets: Vec<WatchedTarget>) {
        let wanted: BTreeMap<String, WatchedTarget> = targets
            .into_iter()
            .map(|entry| (target_key(&entry.target), entry))
            .collect();

        // 先摘掉不再关心的订阅，再为新增/降级目标重试订阅。
        let stale: Vec<String> = self
            .watched
            .keys()
            .filter(|key| !wanted.contains_key(*key))
            .cloned()
            .collect();
        for key in stale {
            if let Some(entry) = self.watched.remove(&key)
                && let Some(path) = entry.path
            {
                let still_used = self
                    .watched
                    .values()
                    .any(|other| other.path.as_ref() == Some(&path));
                if !still_used {
                    self.unwatch(&path);
                }
            }
            self.degraded_state.remove(&key);
            self.degraded_pending.remove(&key);
            self.dirty.remove(&key);
            self.pending_names.remove(&key);
            self.last_sent.remove(&key);
        }

        for (key, entry) in wanted {
            // 已在监听且路径没变的目标不重复订阅；降级中的目标由 Ctrl+R / 重新
            // 进入目录触发重试（契约承诺），这是 `degraded_state` 的唯一读点。
            let retry = match self.watched.get(&key) {
                Some(existing) => self.degraded_state.contains(&key) || existing.path != entry.path,
                None => true,
            };
            if !retry {
                continue;
            }

            // notify 8.2.2 的 add_watch 对同一路径直接覆盖 watches 表项，旧句柄
            // 不会释放；重试前必须先把旧路径 unwatch（票 #134）。
            if let Some(old_path) = self.watched.get(&key).and_then(|entry| entry.path.clone()) {
                let still_used = self.watched.iter().any(|(other_key, other)| {
                    other_key != &key && other.path.as_ref() == Some(&old_path)
                });
                if !still_used {
                    self.unwatch(&old_path);
                }
            }

            let was_degraded = self.degraded_state.contains(&key);
            // 解析不出路径的目标没有句柄可订阅，直接记降级；其余目标不受影响。
            let subscribed = match entry.path.as_deref() {
                Some(path) => self.subscribe(path),
                None => {
                    buddyx_diag!("[buddyx][watch] 目标当前不可解析，降级为手动刷新");
                    false
                }
            };
            if subscribed {
                self.degraded_state.remove(&key);
                self.degraded_pending.remove(&key);
                // 恢复订阅也是一次刷新：前端据此清掉「自动刷新已暂停」，并补拉
                // 降级期间错过的内容。只针对从降级恢复的目标，首次订阅不打扰。
                if was_degraded {
                    self.mark_pending(key.clone(), false);
                }
            } else {
                self.mark_pending(key.clone(), true);
            }
            self.watched.insert(
                key,
                WatchedEntry {
                    target: entry.target,
                    path: entry.path,
                },
            );
        }
    }

    fn subscribe(&mut self, path: &Path) -> bool {
        let Some(watcher) = self.watcher.as_mut() else {
            return false;
        };
        // 未开 longPathAware 的清单下，裸路径超过 MAX_PATH 会被 CreateFileW
        // 拒绝；统一走 `\\?\`（长路径/UNC 由 paths 模块处理，票 #134）。
        let verbose = paths::verbose_path(path);
        match watcher.watch(&verbose, RecursiveMode::NonRecursive) {
            Ok(()) => true,
            Err(error) => {
                // 路径打不开（网络盘断连最常见）就降级，不在这里重试：
                // 重试风暴比「暂时没有自动刷新」更糟。
                buddyx_diag!("[buddyx][watch] 订阅失败：{error}");
                false
            }
        }
    }

    fn unwatch(&mut self, path: &Path) {
        if let Some(watcher) = self.watcher.as_mut() {
            // 必须与 `subscribe` 用同一形态的路径，否则 notify 的 watches
            // 表项按裸路径存在、unwatch 用 verbatim 路径就摘不掉。
            let _ = watcher.unwatch(&paths::verbose_path(path));
        }
    }

    fn mark_event(&mut self, event: &Event) {
        // 变化名字从 notify 事件里就地取，不出 fs 层、不进 IPC；名字未知时
        // 记 `None`，flush 阶段改用全量重扫（票 #158）。
        let affected: Vec<(String, Option<String>)> = if event.paths.is_empty() {
            self.watched.keys().map(|key| (key.clone(), None)).collect()
        } else {
            let mut found = Vec::new();
            for path in &event.paths {
                // 订阅用 verbatim 路径时事件路径也带前缀，比较前统一形态。
                let path = paths::verbose_path(path);
                for (key, entry) in &self.watched {
                    let Some(watched) = entry.path.as_ref() else {
                        continue;
                    };
                    let watched = paths::verbose_path(watched);
                    let Some(name) = changed_name_under(&path, &watched) else {
                        continue;
                    };
                    found.push((key.clone(), name));
                }
            }
            found
        };
        for (key, name) in affected {
            // 降级中的目标没有有效订阅；迟到的事件不能冒充「已恢复」把前端提示
            // 抹掉，真正的恢复只由订阅成功回的变化通知确认（票 #134）。
            if self.degraded_state.contains(&key) {
                continue;
            }
            self.mark_pending_with_name(key, name);
        }
    }

    /// 同一待发目录累积变化名字；任一条名字未知就把整批降级为全量重扫。
    fn mark_pending_with_name(&mut self, key: String, name: Option<String>) {
        self.mark_pending(key.clone(), false);
        let slot = self
            .pending_names
            .entry(key)
            .or_insert_with(|| Some(BTreeSet::new()));
        match (slot, name) {
            (names, None) => *names = None,
            (Some(names), Some(name)) => {
                names.insert(name);
            }
            (None, Some(_)) => {}
        }
    }

    /// 摘掉坏订阅并转降级。
    ///
    /// Windows 上 notify 8.2.2 的运行期错误不会进事件回调，这里除了处理真正
    /// 投递过来的 `Err`，还被 `check_watched_paths` 的定期巡检显式调用（票 #134）。
    fn mark_error(&mut self, error: &notify::Error) {
        buddyx_diag!("[buddyx][watch] 监听错误，降级为手动刷新：{error}");

        let affected: Vec<String> = if error.paths.is_empty() {
            self.watched.keys().cloned().collect()
        } else {
            self.watched
                .iter()
                .filter(|(_, entry)| {
                    let Some(watched) = entry.path.as_ref() else {
                        return true;
                    };
                    let watched = paths::verbose_path(watched);
                    error.paths.iter().any(|path| {
                        let path = paths::verbose_path(path);
                        path == watched || path.starts_with(&watched)
                    })
                })
                .map(|(key, _)| key.clone())
                .collect()
        };

        for key in affected {
            // 摘掉坏订阅，避免对已失效的句柄反复操作拖慢工作线程。
            if let Some(path) = self.watched.get(&key).and_then(|entry| entry.path.clone()) {
                self.unwatch(&path);
            }
            // 每 30s 的巡检会对同一个失效路径重复报错；已经降级过就不再发通知。
            // Ctrl+R 的重试失败由 `apply_targets` 单独发，保证提示持续显示。
            if self.degraded_state.contains(&key) {
                continue;
            }
            self.mark_pending(key, true);
        }
    }

    /// 定期校验 watched 路径是否还在：目录被删/断连时 notify Windows 侧只记
    /// 日志并自行 unwatch，前端收不到任何 `Err`，必须在这里兜住（票 #134）。
    fn check_watched_paths(&mut self) {
        let stale: Vec<PathBuf> = self
            .watched
            .values()
            .filter_map(|entry| {
                entry
                    .path
                    .as_ref()
                    .filter(|path| !paths::verbose_exists(path))
                    .cloned()
            })
            .collect();
        for path in stale {
            let error = notify::Error::path_not_found().add_path(path);
            self.mark_error(&error);
        }
    }
}

/// 从一条 notify 事件路径里取「被监听目录的直接子项名字」。
///
/// `None` = 这条路经不属于该目录；`Some(None)` = 事件指向目录自身或更深的
/// 后代，名字不足以为快照打补丁，必须全量重扫；`Some(Some(name))` 可补丁。
fn changed_name_under(path: &Path, watched: &Path) -> Option<Option<String>> {
    if path == watched {
        return Some(None);
    }
    let relative = path.strip_prefix(watched).ok()?;
    let mut parts = relative.components();
    let first = parts.next()?;
    if parts.next().is_some() {
        return Some(None);
    }
    Some(Some(first.as_os_str().to_string_lossy().into_owned()))
}

fn target_key(target: &DirTarget) -> String {
    let mut key = target.root_id.clone();
    for segment in &target.segments {
        key.push('\u{0}');
        key.push_str(segment);
    }
    key
}
