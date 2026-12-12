//! 目录监听集成测试（票 #14）：真实临时目录 + 真实 notify 事件。
//!
//! 不 mock 文件系统事件：节流、改名/删除的可见性、路径不可访问时的降级，
//! 都是合成事件测不出来的行为（coding-standards §3.5）。

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use buddyx_lib::contract::{
    DirListingRequest, DirTarget, DirectoryChange, IpcErrorCode, PageRequest, SortDirection,
    SortKey, SortSpec,
};
use buddyx_lib::fs::listing::{ListingService, MAX_PATCH_NAMES};
use buddyx_lib::fs::paths;
use buddyx_lib::fs::roots::target_from_path;
use buddyx_lib::fs::watch::{MAX_WATCH_TARGETS, WatchService};
use tempfile::TempDir;

/// 测试用去抖窗口比生产值宽：CI 机器上事件到达更散，宽窗口才测得稳。
const TEST_DEBOUNCE: Duration = Duration::from_millis(400);

/// 等一条事件的上限：慢盘 + 杀毒扫描也不该超过它。
const EVENT_TIMEOUT: Duration = Duration::from_secs(10);

fn temp_dir() -> TempDir {
    tempfile::Builder::new()
        .prefix("buddyx-watch-")
        .tempdir()
        .expect("创建临时目录")
}

fn target_of(path: &Path) -> DirTarget {
    target_from_path(path).expect("临时目录必须能映射成根标识 + 相对片段")
}

fn spawn_service() -> (Arc<WatchService>, Receiver<DirectoryChange>) {
    let (sender, receiver) = mpsc::channel();
    let sink = Arc::new(move |change: DirectoryChange| {
        // 接收端已丢弃（测试结束）时发送失败是正常收尾。
        let _ = sender.send(change);
    });
    (
        Arc::new(WatchService::with_debounce(sink, TEST_DEBOUNCE)),
        receiver,
    )
}

/// 与生产装配同构：监听线程拿得到枚举缓存，能在 emit 前打补丁。
fn spawn_service_with_listings(
    listings: Arc<ListingService>,
) -> (Arc<WatchService>, Receiver<DirectoryChange>) {
    let (sender, receiver) = mpsc::channel();
    let sink = Arc::new(move |change: DirectoryChange| {
        let _ = sender.send(change);
    });
    (
        Arc::new(WatchService::spawn_with_listings(listings, sink)),
        receiver,
    )
}

fn listing_request(target: &DirTarget) -> DirListingRequest {
    DirListingRequest {
        target: target.clone(),
        page: PageRequest {
            offset: 0,
            limit: 200,
        },
        sort: SortSpec {
            key: SortKey::Name,
            direction: SortDirection::Asc,
        },
        filter: None,
        show_hidden: false,
    }
}

fn write_file(dir: &Path, name: &str) {
    fs::write(dir.join(name), b"x").expect("写入测试文件");
}

#[test]
fn throttles_a_burst_of_changes_into_a_single_refresh() {
    let dir = temp_dir();
    let (service, events) = spawn_service();
    service
        .set_targets(vec![target_of(dir.path())])
        .expect("订阅临时目录");

    // 12 次写入会打出远多于 12 个底层事件；去抖后应只剩极少数刷新。
    for index in 0..12 {
        write_file(dir.path(), &format!("突发-{index}.txt"));
    }

    let first = events.recv_timeout(EVENT_TIMEOUT).expect("应收到目录变化");
    assert!(
        first.changed.contains(&target_of(dir.path())),
        "变化事件必须指回被订阅的逻辑目标"
    );
    assert!(first.degraded.is_empty(), "正常目录不该降级");

    let deadline = Instant::now() + Duration::from_millis(1500);
    let mut refreshes = 1;
    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        match events.recv_timeout(remaining) {
            Ok(_) => refreshes += 1,
            Err(_) => break,
        }
    }

    assert!(
        refreshes <= 3,
        "去抖应把一次突发合并成 1~2 次刷新，实际 {refreshes} 次"
    );
}

#[test]
fn defers_changes_within_the_min_interval_into_one_notification() {
    // 票 #74：持续写入不能每秒打四次全量重扫。这里用短间隔把生产 1000ms
    // 的语义压缩进几秒，断言的是「按目录节流」而不是具体毫秒数。
    let dir = temp_dir();
    let target = target_of(dir.path());
    let (sender, receiver) = mpsc::channel();
    let sink = Arc::new(move |change: DirectoryChange| {
        let _ = sender.send((Instant::now(), change));
    });
    let service =
        WatchService::with_timing(sink, Duration::from_millis(80), Duration::from_millis(500));
    service
        .set_targets(vec![target.clone()])
        .expect("订阅临时目录");

    let started = Instant::now();
    write_file(dir.path(), "first.txt");
    let (first_at, first) = receiver
        .recv_timeout(EVENT_TIMEOUT)
        .expect("首次变化应触发刷新");
    assert!(first.changed.contains(&target));
    assert!(
        first_at.duration_since(started) < Duration::from_millis(500),
        "首次变化只等去抖窗口，不该被最小间隔推迟"
    );

    let mut received = vec![first_at];
    let mut index = 0;
    while Instant::now() < first_at + Duration::from_millis(1_200) {
        write_file(dir.path(), &format!("持续-{index}.txt"));
        index += 1;
        if let Ok((at, _)) = receiver.recv_timeout(Duration::from_millis(60)) {
            received.push(at);
        }
    }
    while let Ok((at, _)) = receiver.recv_timeout(Duration::from_millis(120)) {
        received.push(at);
    }

    assert!(
        received.len() <= 3,
        "500ms 最小间隔下 1.2s 持续写入最多 3 次通知，实际 {} 次",
        received.len()
    );
    for pair in received.windows(2) {
        assert!(
            pair[1].duration_since(pair[0]) >= Duration::from_millis(400),
            "同目录两次通知的间隔不得短于最小间隔（留 100ms 抖动余量）"
        );
    }
}

#[test]
fn reports_rename_and_delete_as_directory_changes() {
    let dir = temp_dir();
    let file = dir.path().join("before.txt");
    fs::write(&file, b"x").expect("写入测试文件");

    let (service, events) = spawn_service();
    service
        .set_targets(vec![target_of(dir.path())])
        .expect("订阅临时目录");

    fs::rename(&file, dir.path().join("after.txt")).expect("改名");
    let renamed = events.recv_timeout(EVENT_TIMEOUT).expect("改名应触发刷新");
    assert!(renamed.changed.contains(&target_of(dir.path())));

    fs::remove_file(dir.path().join("after.txt")).expect("删除");
    let removed = events.recv_timeout(EVENT_TIMEOUT).expect("删除应触发刷新");
    assert!(removed.changed.contains(&target_of(dir.path())));
}

#[test]
fn degrades_instead_of_failing_when_a_directory_cannot_be_watched() {
    let dir = temp_dir();
    let mut missing = target_of(dir.path());
    missing.segments.push("并不存在的子目录".to_owned());

    let (service, events) = spawn_service();
    // 订阅请求本身合法：路径是否存在是运行期事实，由降级通道回报。
    service
        .set_targets(vec![missing.clone()])
        .expect("订阅请求不应报错");

    let change = events.recv_timeout(EVENT_TIMEOUT).expect("应收到降级通知");
    assert_eq!(change.degraded, vec![missing]);
    assert!(change.changed.is_empty());
}

#[test]
fn one_unresolvable_target_does_not_stop_the_other_pane() {
    // 票 #55：分屏里一栏的根标识失效（UNC 共享断连时前端手里的旧标识），
    // 另一栏的本地目录仍必须保有自动刷新——整批拒绝会让好的一栏白白失去刷新。
    let dir = temp_dir();
    let good = target_of(dir.path());
    let stale = DirTarget {
        root_id: "unc-0000".to_owned(),
        segments: Vec::new(),
    };

    let (service, events) = spawn_service();
    service
        .set_targets(vec![stale.clone(), good.clone()])
        .expect("单个目标解析失败不应整批拒绝");

    let degraded = events.recv_timeout(EVENT_TIMEOUT).expect("应收到降级通知");
    assert_eq!(degraded.degraded, vec![stale], "坏目标必须被告知降级");
    assert!(degraded.changed.is_empty(), "此时还没有变化");

    write_file(dir.path(), "另一栏.txt");
    let change = events
        .recv_timeout(EVENT_TIMEOUT)
        .expect("好的一栏仍应收到变化");
    assert!(
        change.changed.contains(&good),
        "本地目录必须仍在自动刷新清单里"
    );
}

#[test]
fn rejects_more_targets_than_the_pane_limit() {
    let (service, _events) = spawn_service();
    let targets: Vec<DirTarget> = (0..=MAX_WATCH_TARGETS)
        .map(|index| DirTarget {
            root_id: "drive-local".to_owned(),
            segments: vec![format!("目录-{index}")],
        })
        .collect();

    let error = service.set_targets(targets).expect_err("超过上限必须被拒");
    assert_eq!(error.code, IpcErrorCode::ContractViolation);
    assert_eq!(error.message_key, "ipc.error.watchTargetLimit");
}

#[test]
fn clearing_targets_stops_reporting_changes() {
    let dir = temp_dir();
    let (service, events) = spawn_service();
    let target = target_of(dir.path());
    service.set_targets(vec![target.clone()]).expect("订阅");
    service.set_targets(Vec::new()).expect("清空订阅");

    // 清空后不应再有该目录的刷新事件；排空可能的收尾事件后观察一个窗口。
    let quiet_until = Instant::now() + TEST_DEBOUNCE * 2;
    while let Some(remaining) = quiet_until.checked_duration_since(Instant::now()) {
        if events.recv_timeout(remaining).is_err() {
            break;
        }
    }

    write_file(dir.path(), "清空后写入.txt");
    let observed = events.recv_timeout(TEST_DEBOUNCE * 3);
    assert!(
        observed.is_err(),
        "已清空的订阅不应再推送变化：{observed:?}"
    );
}

#[test]
fn re_sending_targets_retries_a_degraded_subscription_and_reports_recovery() {
    // 票 #134：Ctrl+R 只重发同一份清单（前端 bump nonce）。降级状态曾与待发
    // 通知共用一个集合，flush 后重试门恒 false，订阅永远不会再试。
    let base = temp_dir();
    let missing = base.path().join("待恢复");
    let target = target_of(&missing);
    let (sender, events) = mpsc::channel();
    let sink = Arc::new(move |change: DirectoryChange| {
        let _ = sender.send(change);
    });
    let service =
        WatchService::with_timing(sink, Duration::from_millis(80), Duration::from_millis(100));

    service
        .set_targets(vec![target.clone()])
        .expect("首次订阅请求应成功");
    let degraded = events.recv_timeout(EVENT_TIMEOUT).expect("首次应收到降级");
    assert_eq!(
        degraded.degraded,
        vec![target.clone()],
        "打不开的路径必须降级"
    );

    // 目录还没恢复时按 Ctrl+R：必须再次报降级，提示不能因重发清单而消失。
    service.set_targets(vec![target.clone()]).expect("重发清单");
    let still_degraded = events
        .recv_timeout(EVENT_TIMEOUT)
        .expect("失败后应继续报降级");
    assert_eq!(still_degraded.degraded, vec![target.clone()]);

    fs::create_dir_all(&missing).expect("恢复目录");
    service
        .set_targets(vec![target.clone()])
        .expect("再次重发清单");
    let recovered = events
        .recv_timeout(EVENT_TIMEOUT)
        .expect("恢复订阅后应收到变化通知");
    assert!(
        recovered.changed.contains(&target),
        "恢复订阅要回一次变化，前端据此清掉「自动刷新已暂停」"
    );
    assert!(recovered.degraded.is_empty(), "恢复后不该继续降级");

    write_file(&missing, "恢复后.txt");
    let changed = events
        .recv_timeout(EVENT_TIMEOUT)
        .expect("恢复后写入应触发自动刷新");
    assert!(changed.changed.contains(&target));
    assert!(changed.degraded.is_empty());
}

#[test]
fn runtime_deletion_degrades_within_health_interval_and_recovers_after_retry() {
    // 票 #134：notify Windows 完成例程对运行期错误只日志 + 自行 unwatch，
    // 不投递 Err。这里用短健康校验间隔压缩生产 30s 的语义，并让 mark_error
    // 经由真实目录删除走一条可达路径。
    let dir = temp_dir();
    let target = target_of(dir.path());
    let (sender, events) = mpsc::channel();
    let sink = Arc::new(move |change: DirectoryChange| {
        let _ = sender.send((Instant::now(), change));
    });
    let service = WatchService::with_health_check(
        sink,
        Duration::from_millis(80),
        Duration::from_millis(100),
        Duration::from_millis(150),
    );
    service.set_targets(vec![target.clone()]).expect("订阅目录");
    write_file(dir.path(), "订阅前.txt");
    let first = events
        .recv_timeout(EVENT_TIMEOUT)
        .expect("订阅后写入应刷新");
    assert!(first.1.changed.contains(&target));

    fs::remove_dir_all(dir.path()).expect("运行期删除被订阅目录");
    let deadline = Instant::now() + Duration::from_secs(4);
    let mut saw_degraded = false;
    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        match events.recv_timeout(remaining) {
            Ok((_, change)) if change.degraded.contains(&target) => {
                saw_degraded = true;
                break;
            }
            // 删除本身可能产生变化事件；降级结论由巡检补上。
            Ok(_) => {}
            Err(_) => break,
        }
    }
    assert!(saw_degraded, "目录被删后应在健康校验周期内降级");

    fs::create_dir_all(dir.path()).expect("重建目录");
    service
        .set_targets(vec![target.clone()])
        .expect("Ctrl+R 重试");
    let deadline = Instant::now() + Duration::from_secs(4);
    let mut recovered = false;
    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        match events.recv_timeout(remaining) {
            Ok((_, change)) if change.changed.contains(&target) && change.degraded.is_empty() => {
                recovered = true;
                break;
            }
            Ok(_) => {}
            Err(_) => break,
        }
    }
    assert!(recovered, "重试成功后应恢复自动刷新并清掉降级");

    write_file(dir.path(), "恢复后.txt");
    let changed = events
        .recv_timeout(EVENT_TIMEOUT)
        .expect("恢复后写入应继续触发刷新");
    assert!(changed.1.changed.contains(&target));
}

#[test]
#[ignore = "需要本机开启长路径支持（LongPathsEnabled=1）；CI 无真实长路径夹具"]
fn watches_a_directory_beyond_the_legacy_path_limit() {
    let base = std::env::temp_dir().join(format!("buddyx-watch-long-{}", std::process::id()));
    let mut deep = base.clone();
    for index in 0..4 {
        deep.push(format!("seg{index}-{}", "x".repeat(72)));
    }
    assert!(paths::path_units(&deep) > paths::LEGACY_MAX_PATH);
    std::fs::create_dir_all(paths::verbose_path(&deep)).expect("创建长路径夹具");
    let target = target_of(&deep);

    let (service, events) = spawn_service();
    service
        .set_targets(vec![target.clone()])
        .expect("长路径目录应能订阅");
    fs::write(paths::verbose_path(&deep.join("长路径.txt")), b"x").expect("写入长路径文件");

    let change = events
        .recv_timeout(EVENT_TIMEOUT)
        .expect("长路径目录的变化应触发刷新");
    assert_eq!(change.changed, vec![target]);
    assert!(change.degraded.is_empty(), "长路径目录不该恒降级");

    std::fs::remove_dir_all(paths::verbose_path(&base)).expect("清理长路径夹具");
}

#[test]
fn one_name_change_patches_the_cache_before_the_refresh_notice() {
    // 票 #158 的核心回归：同目录少量变化只 stat 变化的两个名字，
    // 通知到达前端时缓存已是新快照，page() 不该再扫一遍全表。
    let dir = temp_dir();
    let target = target_of(dir.path());
    // 200 项远高于 MAX_PATCH_NAMES 阈值，补丁路径与全量重扫的差别不受规模影响；
    // 原先 1500 项对判定力没有增量，只是每次多写 1300 个文件（票 #282）。
    for index in 0..200 {
        write_file(dir.path(), &format!("file-{index:05}.txt"));
    }
    let listings = Arc::new(ListingService::new());
    let request = listing_request(&target);
    let first = listings.page(&request).expect("预热快照");
    assert_eq!(first.total, 200);
    let scans_after_warmup = listings.scan_count();

    let (service, events) = spawn_service_with_listings(Arc::clone(&listings));
    service.set_targets(vec![target.clone()]).expect("订阅目录");

    write_file(dir.path(), "aaa-new.txt");
    fs::remove_file(dir.path().join("file-00001.txt")).expect("删除一个条目");
    let change = events.recv_timeout(EVENT_TIMEOUT).expect("应收到刷新通知");
    assert!(change.changed.contains(&target));
    assert_eq!(change.degraded.len(), 0);

    let refreshed = listings.page(&request).expect("刷新后应直接命中补丁缓存");
    assert_eq!(refreshed.total, 200, "一增一删后总数不变");
    assert_eq!(
        listings.scan_count(),
        scans_after_warmup,
        "两个名字的变化不该触发全表重扫"
    );
    assert_ne!(refreshed.revision, first.revision, "补丁后必须重算指纹");
    let names: Vec<&str> = refreshed
        .entries
        .iter()
        .map(|entry| entry.name.as_str())
        .collect();
    assert!(names.contains(&"aaa-new.txt"), "新增项应出现在补丁里");
    assert!(
        !names.contains(&"file-00001.txt"),
        "删除项不该继续留在补丁缓存里"
    );
    // 缓存 mtime 同步：连取两页仍然不重扫。
    let _ = listings.page(&request).expect("缓存命中");
    assert_eq!(listings.scan_count(), scans_after_warmup);

    // 补丁重算了指纹：选区带着旧指纹提交仍必须整单拒绝（票 #70）。
    let stale = buddyx_lib::contract::ViewRange {
        start: 0,
        end: 0,
        expected_total: 200,
        expected_revision: first.revision,
        sort: SortSpec {
            key: SortKey::Name,
            direction: SortDirection::Asc,
        },
        filter: None,
        show_hidden: false,
    };
    let error = listings
        .resolve_range(&target, &stale)
        .expect_err("补丁后的旧指纹不该还能提交选区");
    assert_eq!(error.message_key, "ipc.error.selectionExpired");
}

#[test]
fn a_burst_beyond_the_patch_threshold_falls_back_to_a_full_rescan() {
    let dir = temp_dir();
    let target = target_of(dir.path());
    for index in 0..12 {
        write_file(dir.path(), &format!("base-{index}.txt"));
    }
    let listings = ListingService::new();
    let request = listing_request(&target);
    let _ = listings.page(&request).expect("预热快照");
    let scans = listings.scan_count();

    let burst: Vec<String> = (0..=MAX_PATCH_NAMES)
        .map(|index| format!("batch-{index}.txt"))
        .collect();
    listings.patch_changed_names(&target, &burst);
    listings.page(&request).expect("回退后应重新扫描");
    assert_eq!(
        listings.scan_count(),
        scans + 1,
        "超过阈值的突发必须退回全量重扫"
    );
}
