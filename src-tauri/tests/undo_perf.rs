//! 大规模删除与撤销的性能实测（票 #44；清理守卫见票 #97；默认门控见票 #282）。
//!
//! 用**真实临时目录 + 真实回收站**测三档耗时，不用合成 mock 冒充 IO
//! （coding-standards §3.5）。本文件默认**不编译、不运行**——一次要造十万级
//! 文件并全部推进回收站，只能由 owner 显式下令时手动跑：
//!
//! ```bash
//! BUDDYX_PERF_N=1000 cargo test --features perf-bench --manifest-path src-tauri/Cargo.toml \
//!   --test undo_perf large_delete_and_undo_measures_real_io -- --ignored --nocapture
//! ```
//!
//! 三档分别跑（1k / 10k / 100k），数据记录在
//! `docs/reports/大规模删除与撤销性能.md`。
//!
//! 两个 ignored 测试都由 [`CleanupGuard`]（`tests/common/mod.rs`）兜底：无论
//! 正常结束、断言失败还是中途 panic，退出时都会删掉夹具目录，并尽力清掉本次
//! 进回收站的条目（Shell 删除 + 直接删除兜底）。清理只针对本测试登记的路径，
//! 不碰回收站里的其他东西。装了「回收站保护」类安全软件的机器会拦截程序化
//! 删除，此时测试会打印剩余条数并提示手动清空；校准已固定 1000 条，不再随
//! `BUDDYX_PERF_N` 放大，遗留量有上限。
//!
//! 批大小校准固定 1000 条（`BUDDYX_PERF_CHUNK_N` 可单独放大），**不读**
//! `BUDDYX_PERF_N`：两个测试共用一把旋钮时，100k 档实测会顺带把校准放大成
//! 5 × 10 万条（票 #97 的回收站滞留事故）。
//!
//! 注意：生产路径下 100k 删除会因 `UNDO_STEP_MAX_ITEMS`（票 #44）降级为
//! 不可撤销；本测试直接构造撤销步调用 `undo::apply`，回答的是「若允许撤销，
//! 100k 要多久」这个性能问题，与内存保护决策是两件事。

#![cfg(windows)]

use std::env;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant, SystemTime};

use buddyx_lib::contract::EntryKind;
use buddyx_lib::fs::mutations;
use buddyx_lib::fs::operations;
use buddyx_lib::fs::staging::StagingArea;
use buddyx_lib::fs::trash as fs_trash;
use buddyx_lib::undo::{self, UndoStep};

mod common;

use common::CleanupGuard;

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

/// 批大小基准：同一批文件分别用不同 chunk 大小测 Shell 提交开销。
///
/// 每个 chunk 档位重新造夹具；档位之间互不干扰。校准只关心删除耗时，条目
/// 由 [`CleanupGuard`] 在退出时从回收站清掉（票 #97）。
#[test]
#[ignore = "批大小校准：本地手动跑（需 --features perf-bench）"]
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
#[ignore = "大规模性能实测：本地手动跑（需 --features perf-bench），BUDDYX_PERF_N 控制条目数"]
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
