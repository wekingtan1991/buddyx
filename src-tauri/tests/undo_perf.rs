//! 大规模删除与撤销的性能实测（票 #44 待办 4）。
//!
//! 用**真实临时目录 + 真实回收站**测三档耗时，不用合成 mock 冒充 IO
//! （coding-standards §3.5）。测试默认 ignored，本地手动跑：
//!
//! ```bash
//! BUDDYX_PERF_N=1000 cargo test --manifest-path src-tauri/Cargo.toml \
//!   --test undo_perf -- --ignored --nocapture
//! ```
//!
//! 三档分别跑（1k / 10k / 100k），数据记录在
//! `docs/reports/大规模删除与撤销性能.md`。100k 档在回收站里产生上万个条目，
//! 跑完请清空测试目录对应的回收站条目（测试自身会尽力还原）。
//!
//! 注意：生产路径下 100k 删除会因 `UNDO_STEP_MAX_ITEMS`（票 #44）降级为
//! 不可撤销；本测试直接构造撤销步调用 `undo::apply`，回答的是「若允许撤销，
//! 100k 要多久」这个性能问题，与内存保护决策是两件事。

#![cfg(windows)]

use std::env;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use buddyx_lib::contract::EntryKind;
use buddyx_lib::fs::mutations;
use buddyx_lib::fs::operations;
use buddyx_lib::fs::staging::StagingArea;
use buddyx_lib::fs::trash;
use buddyx_lib::undo::{self, UndoStep};

fn perf_count() -> usize {
    env::var("BUDDYX_PERF_N")
        .ok()
        .and_then(|value| value.parse().ok())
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
/// 撤销还原会把文件放回原位，因此每个 chunk 档位重新造夹具；档位之间互不干扰。
#[test]
#[ignore = "批大小校准：本地手动跑"]
fn delete_chunk_size_calibration() {
    let count: usize = env::var("BUDDYX_PERF_N")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(1_000);
    let root = env::temp_dir().join(format!("buddyx-chunk-cal-{:?}", std::process::id()));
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

        let start = Instant::now();
        let batches = paths.chunks(chunk).count();
        for batch in paths.chunks(chunk) {
            let results = trash::delete_to_trash(batch);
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

        // 文件名带 chunk 前缀，各档互不冲突；不还原（校准只关心删除耗时）。
    }
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
#[ignore = "大规模性能实测：本地手动跑，BUDDYX_PERF_N 控制条目数"]
fn large_delete_and_undo_measures_real_io() {
    let count = perf_count();
    let root = env::temp_dir().join(format!("buddyx-perf-{}-{:?}", count, std::process::id()));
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
    let staging_root =
        env::temp_dir().join(format!("buddyx-perf-staging-{:?}", std::process::id()));
    let staging = StagingArea::with_root(staging_root.clone()).expect("测试暂存区");
    let undo_start = Instant::now();
    let report = undo::apply(step, &staging);
    let undo_time = undo_start.elapsed();
    let restored = report.completed as usize;

    // 5. 先打印再断言：大批量实测跑一次很贵，失败时也要留下完整数据。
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

    // 清理：还原后目录应只剩夹具文件；删掉它们结束测试。
    for entry in &entries {
        let _ = std::fs::remove_file(&entry.path);
    }
    let _ = std::fs::remove_dir(&root);
    let _ = std::fs::remove_dir_all(&staging_root);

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
