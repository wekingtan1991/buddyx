//! 大规模删除与撤销的性能实测（票 #44；清理守卫见票 #97）。
//!
//! 用**真实临时目录 + 真实回收站**测三档耗时，不用合成 mock 冒充 IO
//! （coding-standards §3.5）。测试默认 ignored，本地手动跑：
//!
//! ```bash
//! BUDDYX_PERF_N=1000 cargo test --manifest-path src-tauri/Cargo.toml \
//!   --test undo_perf large_delete_and_undo_measures_real_io -- --ignored --nocapture
//! ```
//!
//! 三档分别跑（1k / 10k / 100k），数据记录在
//! `docs/reports/大规模删除与撤销性能.md`。
//!
//! 两个 ignored 测试都由 [`CleanupGuard`] 兜底：无论正常结束、断言失败还是
//! 中途 panic，退出时都会删掉夹具目录，并尽力清掉本次进回收站的条目（Shell
//! 删除 + 直接删除兜底）。清理只针对本测试登记的路径，不碰回收站里的其他
//! 东西。装了「回收站保护」类安全软件的机器会拦截程序化删除，此时测试会打印
//! 剩余条数并提示手动清空；校准已固定 1000 条，不再随 `BUDDYX_PERF_N` 放大，
//! 遗留量有上限。
//!
//! 批大小校准固定 1000 条（`BUDDYX_PERF_CHUNK_N` 可单独放大），**不读**
//! `BUDDYX_PERF_N`：两个测试共用一把旋钮时，100k 档实测会顺带把校准放大成
//! 5 × 10 万条（票 #97 的回收站滞留事故）。
//!
//! 注意：生产路径下 100k 删除会因 `UNDO_STEP_MAX_ITEMS`（票 #44）降级为
//! 不可撤销；本测试直接构造撤销步调用 `undo::apply`，回答的是「若允许撤销，
//! 100k 要多久」这个性能问题，与内存保护决策是两件事。

#![cfg(windows)]

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::env;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use buddyx_lib::contract::EntryKind;
use buddyx_lib::fs::mutations;
use buddyx_lib::fs::operations;
use buddyx_lib::fs::staging::StagingArea;
use buddyx_lib::fs::trash::{self as fs_trash, TrashIndex};
use buddyx_lib::undo::{self, UndoStep};

fn perf_count() -> usize {
    env::var("BUDDYX_PERF_N")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(1_000)
}

/// 校准条目数：固定小样本，只认 `BUDDYX_PERF_CHUNK_N`（票 #97）。
///
/// 刻意不读 `BUDDYX_PERF_N`（大规模实测的条目数），避免参数级联把校准也
/// 放大到 10 万级；确需放大校准样本时用独立变量。
fn chunk_calibration_count() -> usize {
    env::var("BUDDYX_PERF_CHUNK_N")
        .ok()
        .and_then(|value| value.parse().ok())
        .filter(|count: &usize| *count > 0)
        .unwrap_or(1_000)
}

fn fmt_duration(elapsed: Duration) -> String {
    let ms = elapsed.as_millis();
    if ms < 1_000 {
        format!("{ms}ms")
    } else {
        format!("{:.2}s", ms as f64 / 1_000.0)
    }
}

/// 与回收站 `$I` 同口径的 Unix 秒，用于筛掉更早的同名删除。
fn unix_seconds(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .map(|since| since.as_secs() as i64)
        .unwrap_or_else(|before| -(before.duration().as_secs() as i64))
}

/// 一条登记过的删除：原路径 + 发起删除前的时刻。
struct TrashedPath {
    original: PathBuf,
    deleted_at: SystemTime,
}

/// 测试夹具清理守卫：Drop 时删夹具目录、尽力清掉本次进回收站的条目（票 #97）。
///
/// 断言 panic 或中途失败也会触发 Drop，所以正常环境不再需要「跑完手动清空
/// 回收站」。回收站条目用与撤销同一条 [`TrashIndex`] 按原路径找回，只碰本次
/// 登记过的路径；找不到的（删除失败、已还原）自然跳过。
struct CleanupGuard {
    root: PathBuf,
    staging: Option<PathBuf>,
    trashed: RefCell<Vec<TrashedPath>>,
    cleaned: Cell<bool>,
}

impl CleanupGuard {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            staging: None,
            trashed: RefCell::new(Vec::new()),
            cleaned: Cell::new(false),
        }
    }

    /// 登记撤销用的暂存目录；存在就一并删掉。
    fn with_staging(mut self, staging: PathBuf) -> Self {
        self.staging = Some(staging);
        self
    }

    /// 在发起删除**之前**登记路径：删除可能中途失败或 panic，先登记才能保证
    /// 已经进回收站的那部分也被清掉。
    fn track(&self, paths: impl IntoIterator<Item = PathBuf>, deleted_at: SystemTime) {
        self.trashed
            .borrow_mut()
            .extend(paths.into_iter().map(|original| TrashedPath {
                original,
                deleted_at,
            }));
    }

    /// 清回收站测试条目 + 夹具目录 + 暂存目录；可重复调用。
    fn cleanup(&self) {
        if self.cleaned.replace(true) {
            return;
        }

        let tracked = self.trashed.borrow();
        if !tracked.is_empty() {
            self.purge_tracked(&tracked);
        }
        drop(tracked);

        // 还原后的夹具可能还在 root 里；删目录同时兜住「删除失败仍在原位」的条目。
        if let Err(error) = std::fs::remove_dir_all(&self.root)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            eprintln!("[buddyx][perf] 夹具目录清理失败：{error:?}");
        }
        if let Some(staging) = &self.staging
            && let Err(error) = std::fs::remove_dir_all(staging)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            eprintln!("[buddyx][perf] 暂存目录清理失败：{error:?}");
        }
    }

    /// 按原路径把本次进回收站的条目清掉；Shell 与直接删除各试一次。
    ///
    /// 先用 [`trash::os_limited::purge_all`]（Explorer 清空回收站走的同一条
    /// `IFileOperation` 路径）；Windows 11 对 `$Recycle.Bin` 下的直接 `DeleteFile`
    /// 会回 `ACCESS_DENIED`，所以直接删只作兜底。装了安全软件（如火绒「回收站
    /// 保护」）的机器会连 Shell 路径一起拦掉，此时只剩手动清空——打印剩余条数
    /// 提醒，不在 Drop 里 panic。
    fn purge_tracked(&self, tracked: &[TrashedPath]) {
        let wanted: HashSet<String> = tracked
            .iter()
            .map(|record| record.original.to_string_lossy().to_lowercase())
            .collect();
        let earliest = tracked
            .iter()
            .map(|record| unix_seconds(record.deleted_at))
            .min()
            .unwrap_or(0)
            .saturating_sub(5);

        let selected: Vec<_> = match trash::os_limited::list() {
            Ok(items) => items
                .into_iter()
                .filter(|item| item.time_deleted >= earliest)
                .filter(|item| {
                    wanted.contains(&item.original_path().to_string_lossy().to_lowercase())
                })
                .collect(),
            Err(error) => {
                // 枚举失败也继续走直接删除兜底，别把条目默默留在回收站。
                eprintln!("[buddyx][perf] 回收站枚举失败：{error:?}");
                Vec::new()
            }
        };
        let selected_count = selected.len();
        if let Err(error) = trash::os_limited::purge_all(&selected) {
            eprintln!("[buddyx][perf] 回收站清理失败：{error:?}");
        }

        // Shell 的 PerformOperations 可能报成功却跳过条目；直接删兜底后再复核。
        let mut index = TrashIndex::new();
        for record in tracked {
            if let Some(location) = index.find(&record.original, record.deleted_at) {
                let _ = std::fs::remove_file(&location.data_path);
                let _ = std::fs::remove_file(&location.info_path);
            }
        }

        // 索引是快照，复核必须重建。
        let mut index = TrashIndex::new();
        let remaining = tracked
            .iter()
            .filter(|record| index.find(&record.original, record.deleted_at).is_some())
            .count();
        println!(
            "回收站清理        : {}/{} 条（Shell 命中 {selected_count}）",
            tracked.len() - remaining,
            tracked.len()
        );
        if remaining > 0 {
            eprintln!(
                "[buddyx][perf] 回收站仍有 {remaining} 条测试条目未清掉：\
                 疑似安全软件保护回收站（如火绒），请在资源管理器里手动清空"
            );
        }
    }
}

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        self.cleanup();
    }
}

/// 批大小基准：同一批文件分别用不同 chunk 大小测 Shell 提交开销。
///
/// 每个 chunk 档位重新造夹具；档位之间互不干扰。校准只关心删除耗时，条目
/// 由 [`CleanupGuard`] 在退出时从回收站清掉（票 #97）。
#[test]
#[ignore = "批大小校准：本地手动跑"]
fn delete_chunk_size_calibration() {
    let count = chunk_calibration_count();
    if env::var_os("BUDDYX_PERF_DRY_RUN").is_some() {
        // 只回答「参数解析成多少条」，不碰磁盘也不进回收站（票 #97 验收用）。
        println!("=== 批大小校准（dry-run）=== 条目数={count}");
        return;
    }
    let root = env::temp_dir().join(format!("buddyx-chunk-cal-{:?}", std::process::id()));
    let guard = CleanupGuard::new(root.clone());
    std::fs::create_dir_all(&root).expect("创建校准夹具目录");
    let payload = vec![b'y'; 512];

    println!("=== 批大小校准（票 #44）=== 条目数={count}");
    for chunk in [8usize, 32, 128, 512, usize::MAX] {
        // 每档重新造夹具：还原后路径已存在，不能复用上一档。
        let paths: Vec<PathBuf> = (0..count)
            .map(|index| {
                let path = root.join(format!("chunk-{chunk}-{index:06}.txt"));
                std::fs::write(&path, &payload).expect("写入校准夹具");
                path
            })
            .collect();

        // 先登记再删除：删除中途失败或 panic 时，已进回收站的部分仍会被清掉。
        guard.track(paths.iter().cloned(), SystemTime::now());
        let start = Instant::now();
        let batches = paths.chunks(chunk).count();
        for batch in paths.chunks(chunk) {
            let results = fs_trash::delete_to_trash(batch);
            assert!(
                results.iter().all(|result| result.is_ok()),
                "校准批 {chunk} 有删除失败：{:?}",
                results.iter().find(|result| result.is_err())
            );
        }
        let elapsed = start.elapsed();
        println!(
            "chunk={chunk:>6} 批数={batches:>5} 删除={} ({:.2} ms/条)",
            fmt_duration(elapsed),
            elapsed.as_secs_f64() * 1000.0 / count as f64
        );
    }
}

#[test]
#[ignore = "大规模性能实测：本地手动跑，BUDDYX_PERF_N 控制条目数"]
fn large_delete_and_undo_measures_real_io() {
    let count = perf_count();
    if env::var_os("BUDDYX_PERF_DRY_RUN").is_some() {
        // 只回答「参数解析成多少条」，不碰磁盘也不进回收站（票 #97 验收用）。
        println!("=== 大规模实测（dry-run）=== 条目数={count}");
        return;
    }
    let root = env::temp_dir().join(format!("buddyx-perf-{}-{:?}", count, std::process::id()));
    let staging_root =
        env::temp_dir().join(format!("buddyx-perf-staging-{:?}", std::process::id()));
    let guard = CleanupGuard::new(root.clone()).with_staging(staging_root.clone());
    std::fs::create_dir_all(&root).expect("创建性能夹具目录");

    // 1. 造夹具：每个文件写满一个分配单元，避免 0 字节文件的特殊优化路径。
    let payload = vec![b'x'; 512];
    let build_start = Instant::now();
    let entries: Vec<mutations::MutationEntry> = (0..count)
        .map(|index| {
            let name = format!("perf-{index:06}.txt");
            let path = root.join(&name);
            std::fs::write(&path, &payload).expect("写入性能夹具");
            mutations::MutationEntry {
                id: format!("perf-{index:06}"),
                name,
                kind: EntryKind::File,
                path,
            }
        })
        .collect();
    let build_time = build_start.elapsed();

    // 2. 分批删除：与生产 delete_entries 同一执行器。
    guard.track(
        entries.iter().map(|entry| entry.path.clone()),
        SystemTime::now(),
    );
    let delete_start = Instant::now();
    let outcome = operations::execute_delete(
        "perf-delete",
        &entries,
        false,
        &AtomicBool::new(false),
        |_| {},
    );
    let delete_time = delete_start.elapsed();
    let deleted = outcome.progress.completed as usize;
    let delete_failed = outcome.progress.failed as usize;

    // 3. 构造撤销步并记录它的估算内存（生产路径会按上限拒绝超大步）。
    //    失败项不在 deleted 里，撤销步只覆盖真正进回收站的条目。
    let step = UndoStep::restore_deleted(outcome.deleted_at, outcome.deleted);
    let undo_bytes = step.estimated_bytes();
    let items = step.item_count();
    let exceeds = step.exceeds_limit();

    // 4. 撤销还原：整批共用一个回收站索引，逐条 rename 回原路径。
    let staging = StagingArea::with_root(staging_root).expect("测试暂存区");
    let undo_start = Instant::now();
    let report = undo::apply(step, &staging);
    let undo_time = undo_start.elapsed();
    let restored = report.completed as usize;

    // 5. 先打印再清理/断言：大批量实测跑一次很贵，失败时也要留下完整数据。
    println!("=== 大规模删除与撤销性能（票 #44）===");
    println!("条目数              : {count}");
    println!("分批大小            : {}", operations::DELETE_CHUNK_SIZE);
    println!("夹具创建            : {}", fmt_duration(build_time));
    println!("删除（回收站）      : {}", fmt_duration(delete_time));
    println!("  成功 / 失败       : {deleted} / {delete_failed}");
    println!("撤销还原            : {}", fmt_duration(undo_time));
    println!("  成功 / 总数       : {restored} / {items}");
    println!("撤销步条目数        : {items}");
    println!(
        "撤销步估算内存      : {:.2} MiB",
        undo_bytes as f64 / 1024.0 / 1024.0
    );
    println!("是否超出生产上限    : {exceeds}");

    // 清理走 Drop 同一套逻辑：先清回收站里没还原的条目，再删夹具与暂存目录。
    // 放在断言之前，断言失败也不会把条目留在用户回收站（票 #97）。
    guard.cleanup();

    // Windows 回收站在海量同名条目下偶发 0x80070050（FILE_EXISTS）：
    // 生产执行器会把这些项记为 failed 并汇总，本测试容忍 ≤0.1% 的失败率，
    // 但要求删除结果覆盖全部夹具、且撤销步只覆盖成功进回收站的条目。
    assert_eq!(deleted + delete_failed, count, "删除结果必须覆盖所有夹具");
    assert!(
        delete_failed <= count / 1_000,
        "删除失败率超过 0.1%：{delete_failed}/{count}"
    );
    assert_eq!(restored, deleted, "所有成功进回收站的条目都必须还原");
}

/// 断言 panic 时清理守卫仍然生效：夹具目录与回收站测试条目都被清理。
///
/// 用一个真实的小批次走完整路径（写盘 → 进回收站 → 故意 panic → Drop），
/// 验证的不只是 Drop 被调用，还包括回收站条目能按原路径找回并清理。
///
/// 装了「回收站保护」类安全软件（本机火绒）的机器会拦截所有程序化删除，
/// 此时夹具目录仍必须被清理，回收站条目打印提示后跳过断言——那是环境限制，
/// 不是守卫漏清理（守卫已在 Drop 里试过 Shell 与直接删除两条路径）；CI 没有
/// 这类拦截，同样的残留会直接判失败。
#[test]
fn cleanup_guard_survives_panic() {
    let root = env::temp_dir().join(format!("buddyx-guard-{:?}", std::process::id()));
    std::fs::create_dir_all(&root).expect("创建守卫夹具目录");
    // 只造 1 条：被安全软件拦截的机器上，这次运行会留下 1 条回收站条目，
    // 不足以形成规模；无拦截环境则完全清干净。
    let paths: Vec<PathBuf> = (0..1)
        .map(|index| {
            let path = root.join(format!("guard-{index:02}.txt"));
            std::fs::write(&path, b"guard").expect("写入守卫夹具");
            path
        })
        .collect();
    let deleted_at = SystemTime::now();

    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let guard = CleanupGuard::new(root.clone());
        // 先登记再删除：模拟真实测试里「删除成功后才断言失败」的时序。
        guard.track(paths.iter().cloned(), deleted_at);
        let results = fs_trash::delete_to_trash(&paths);
        assert!(
            results.iter().all(|result| result.is_ok()),
            "守卫夹具必须全部进回收站：{results:?}"
        );
        panic!("故意失败：验证 Drop 清理（票 #97）");
    }));

    assert!(outcome.is_err(), "必须走到 panic 分支");
    assert!(!root.exists(), "panic 后夹具目录必须被清理");

    let mut index = TrashIndex::new();
    let leftovers: Vec<_> = paths
        .iter()
        .filter_map(|path| {
            index
                .find(path, deleted_at)
                .map(|location| (path, location))
        })
        .collect();
    if leftovers.is_empty() {
        return;
    }

    // 守卫已经试过 Shell 与直接删除；这里还能删掉说明守卫漏了，必须失败。
    let mut removable = false;
    for (path, location) in &leftovers {
        eprintln!("[buddyx][perf] panic 后回收站条目仍在：{}", path.display());
        let data = std::fs::remove_file(&location.data_path);
        let info = std::fs::remove_file(&location.info_path);
        if data.is_ok() || info.is_ok() {
            removable = true;
        }
    }
    assert!(
        !removable,
        "守卫没有清理回收站测试条目，但系统允许删除——Drop 清理逻辑有 bug"
    );
    // 本地开发机可能装了「回收站保护」类安全软件，程序化删除一律被拦；
    // CI 没有这类拦截，清理失败就是守卫真的没生效，必须红。
    assert!(
        env::var_os("CI").is_none(),
        "CI 环境回收站清理失败（剩余 {} 条测试条目），Drop 清理逻辑未生效",
        leftovers.len()
    );
    eprintln!(
        "[buddyx][perf] 系统拦截回收站删除（疑似安全软件保护），跳过回收站断言；条目数={}",
        leftovers.len()
    );
}
