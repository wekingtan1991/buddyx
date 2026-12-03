//! 目录监听集成测试（票 #14）：真实临时目录 + 真实 notify 事件。
//!
//! 不 mock 文件系统事件：节流、改名/删除的可见性、路径不可访问时的降级，
//! 都是合成事件测不出来的行为（coding-standards §3.5）。

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use buddyx_lib::contract::{DirTarget, DirectoryChange, IpcErrorCode};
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
