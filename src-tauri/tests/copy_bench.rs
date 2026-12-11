//! 复制/移动基准（票 #161 第一步：先测再上，基准不显著就不上并行层）。
//!
//! `#[ignore]` 的真机基准——CI 不跑，且默认**不编译**（票 #282 的 `perf-bench`
//! 门控，一次约 14 GiB 写盘）。只在开发机手动收集数据：
//!
//! ```text
//! cargo test --release --features perf-bench --test copy_bench -- --ignored --nocapture
//! ```
//!
//! 场景与判读：
//! - 小文件海量复制（10_000 × 1 KiB，同卷）：生产路径 `operations::execute`
//!   串行基线 vs 裸 `std::fs::copy` 串行（分离管线开销）vs `std::thread::scope`
//!   并行原型（分离 IO 并行收益）。
//! - 大文件复制（8 × 256 MiB，同卷）：顺序大块传输是否吃得满带宽——
//!   并行预期收益有限，这是决定「并行层只对万级小文件生效」的证据。
//! - 跨卷（TEMP 盘 → 另一块固定盘）：介质切换是否改变结论。没有第二块
//!   固定盘时自动跳过。
//! - 同卷移动（10_000 次 rename）：预期毫秒级，证明移动不进并行层。
//!
//! 输出 `BENCH`（单次）/ `BENCH-SUMMARY`（多次取中位数 / p95）行，报告
//! `docs/reports/` 手工汇编。

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Instant;

use buddyx_lib::contract::{ConflictPolicy, EntryKind, OperationKind, StorageMedium};
use buddyx_lib::fs::media::medium_of;
use buddyx_lib::fs::operations::{self, OverwriteBackup, ResolvedEntry};
use buddyx_lib::fs::staging::StagingArea;
use tempfile::TempDir;

/// 小文件场景：条数与单文件字节数。
const SMALL_COUNT: usize = 10_000;
const SMALL_BYTES: usize = 1024;
/// 大文件场景：条数与单文件字节数（合计 2 GiB，预留 TEMP 盘余量）。
const LARGE_COUNT: usize = 8;
const LARGE_BYTES: usize = 256 * 1024 * 1024;
/// 小文件场景重复次数（取中位数 / p95）。
const SMALL_REPEATS: usize = 3;
/// 并行原型 worker 数：海量小文件用 8（对齐 ADR-0008 的 NVMe 档位），
/// 大文件用 4（顺序传输队列深度有限，更多线程只是调度噪声）。
const SMALL_WORKERS: usize = 8;
const LARGE_WORKERS: usize = 4;
/// 并行原型的工作分块：一次 fetch_add 领 64 个文件，减少原子竞争。
const COPY_CHUNK: usize = 64;

fn small_payload() -> Vec<u8> {
    (0..SMALL_BYTES).map(|i| (i % 251) as u8).collect()
}

fn write_small_fixtures(dir: &Path, payload: &[u8]) {
    for i in 0..SMALL_COUNT {
        std::fs::write(dir.join(format!("f{i:05}.bin")), payload).unwrap();
    }
}

fn write_large_fixtures(dir: &Path) {
    let chunk = vec![0u8; 4 * 1024 * 1024];
    for i in 0..LARGE_COUNT {
        let mut f = std::fs::File::create(dir.join(format!("big{i:02}.bin"))).unwrap();
        let mut remaining = LARGE_BYTES;
        while remaining > 0 {
            let n = remaining.min(chunk.len());
            f.write_all(&chunk[..n]).unwrap();
            remaining -= n;
        }
    }
}

fn sources_in(fixture: &Path, prefix: &str, count: usize) -> Vec<PathBuf> {
    (0..count)
        .map(|i| fixture.join(format!("{prefix}{i:05}.bin")))
        .collect()
}

fn make_entries(sources: &[PathBuf], dest: &Path) -> Vec<ResolvedEntry> {
    sources
        .iter()
        .enumerate()
        .map(|(i, src)| {
            let name = src.file_name().unwrap().to_string_lossy().into_owned();
            ResolvedEntry {
                id: format!("e{i}"),
                name: name.clone(),
                kind: EntryKind::File,
                source: src.clone(),
                destination: dest.join(name),
            }
        })
        .collect()
}

/// 生产路径基线：完整的串行执行器（冲突检查 + 进度边界 + 暂存区构造）。
fn execute_ms(
    op_id: &str,
    kind: OperationKind,
    entries: &[ResolvedEntry],
    staging_root: &Path,
) -> u128 {
    let staging = StagingArea::with_root(staging_root.to_path_buf()).unwrap();
    let cancel = AtomicBool::new(false);
    let start = Instant::now();
    let outcome = operations::execute(
        op_id,
        kind,
        entries,
        &cancel,
        OverwriteBackup::staged(&staging),
        &ConflictPolicy::default(),
        false,
        |_| {},
    );
    let elapsed = start.elapsed().as_millis();
    assert_eq!(
        outcome.progress.failed, 0,
        "{op_id}: {:?}",
        outcome.progress.failures
    );
    assert_eq!(outcome.progress.completed as usize, entries.len());
    elapsed
}

fn raw_serial_copy_ms(sources: &[PathBuf], dest: &Path) -> u128 {
    let start = Instant::now();
    for src in sources {
        let name = src.file_name().unwrap();
        std::fs::copy(src, dest.join(name)).unwrap();
    }
    start.elapsed().as_millis()
}

/// 并行原型：`std::thread::scope` + 原子光标分块领任务。不做冲突检查、
/// 不报进度——只测「并行 IO 本身」的上限，对应 #161 两阶段执行器的执行段。
fn raw_parallel_copy_ms(sources: &[PathBuf], dest: &Path, workers: usize) -> u128 {
    let cursor = AtomicUsize::new(0);
    let failed = AtomicUsize::new(0);
    let start = Instant::now();
    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                loop {
                    let begin = cursor.fetch_add(COPY_CHUNK, Ordering::Relaxed);
                    if begin >= sources.len() {
                        break;
                    }
                    let end = (begin + COPY_CHUNK).min(sources.len());
                    for src in &sources[begin..end] {
                        let name = src.file_name().unwrap();
                        if std::fs::copy(src, dest.join(name)).is_err() {
                            failed.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
            });
        }
    });
    assert_eq!(failed.load(Ordering::Relaxed), 0);
    start.elapsed().as_millis()
}

fn median(values: &mut [u128]) -> u128 {
    values.sort_unstable();
    values[values.len() / 2]
}

fn p95(values: &mut [u128]) -> u128 {
    values.sort_unstable();
    let idx = ((values.len() as f64 * 0.95).ceil() as usize).max(1) - 1;
    values[idx]
}

fn print_run(scenario: &str, mode: &str, run: usize, total: usize, elapsed_ms: u128, files: usize) {
    let per_s = files as f64 / (elapsed_ms as f64 / 1000.0);
    println!(
        "BENCH scenario={scenario} mode={mode} run={run}/{total} elapsed_ms={elapsed_ms} files_per_s={per_s:.0}"
    );
}

fn print_summary(scenario: &str, mode: &str, runs: &mut [u128], files: usize, bytes_per: usize) {
    let m = median(runs);
    let p = p95(runs);
    println!(
        "BENCH-SUMMARY scenario={scenario} mode={mode} runs={} median_ms={m} p95_ms={p} files={files} bytes_per_file={bytes_per}",
        runs.len()
    );
}

fn temp_drive_letter() -> char {
    std::env::temp_dir()
        .to_string_lossy()
        .chars()
        .next()
        .unwrap_or('C')
        .to_ascii_uppercase()
}

/// 所有与 `exclude` 不同的可写固定盘盘符（跨卷场景用）。同物理盘跨分区与
/// 异物理盘是两个不同的数据点（本机 C:/D: 同盘、E: 异盘），都跑。
fn fixed_volumes(exclude: char) -> Vec<char> {
    let mut found = Vec::new();
    for letter in b'C'..=b'Z' {
        let c = letter as char;
        if c == exclude {
            continue;
        }
        let root = PathBuf::from(format!("{c}:\\"));
        if medium_of(&root) != StorageMedium::Fixed {
            continue;
        }
        let probe = root.join("buddyx-bench-probe.tmp");
        if std::fs::write(&probe, b"x").is_ok() {
            let _ = std::fs::remove_file(&probe);
            found.push(c);
        }
    }
    found
}

fn fresh_dest(parent: &Path, tag: &str) -> PathBuf {
    let dest = parent.join(tag);
    std::fs::create_dir_all(&dest).unwrap();
    dest
}

#[test]
#[ignore = "真机基准（需 --features perf-bench），手动跑：cargo test --release --features perf-bench --test copy_bench -- --ignored --nocapture"]
fn bench_small_files_same_volume() {
    let scenario = "small-files-10k-same-volume";
    let tmp = TempDir::new().unwrap();
    let fixture = tmp.path().join("fixture");
    std::fs::create_dir_all(&fixture).unwrap();
    let payload = small_payload();
    let t0 = Instant::now();
    write_small_fixtures(&fixture, &payload);
    println!(
        "BENCH fixture small files generated in {} ms",
        t0.elapsed().as_millis()
    );
    let sources = sources_in(&fixture, "f", SMALL_COUNT);

    let mut execute_runs = Vec::new();
    for r in 1..=SMALL_REPEATS {
        let dest = fresh_dest(tmp.path(), &format!("dest-execute-r{r}"));
        let entries = make_entries(&sources, &dest);
        let ms = execute_ms(
            "bench-small-copy",
            OperationKind::Copy,
            &entries,
            tmp.path(),
        );
        print_run(
            scenario,
            "execute-serial",
            r,
            SMALL_REPEATS,
            ms,
            SMALL_COUNT,
        );
        execute_runs.push(ms);
    }

    let mut raw_runs = Vec::new();
    for r in 1..=SMALL_REPEATS {
        let dest = fresh_dest(tmp.path(), &format!("dest-raw-r{r}"));
        let ms = raw_serial_copy_ms(&sources, &dest);
        print_run(scenario, "raw-serial", r, SMALL_REPEATS, ms, SMALL_COUNT);
        raw_runs.push(ms);
    }

    let mut parallel_runs = Vec::new();
    for r in 1..=SMALL_REPEATS {
        let dest = fresh_dest(tmp.path(), &format!("dest-parallel-r{r}"));
        let ms = raw_parallel_copy_ms(&sources, &dest, SMALL_WORKERS);
        print_run(
            scenario,
            "raw-parallel-8",
            r,
            SMALL_REPEATS,
            ms,
            SMALL_COUNT,
        );
        parallel_runs.push(ms);
    }

    print_summary(
        scenario,
        "execute-serial",
        &mut execute_runs,
        SMALL_COUNT,
        SMALL_BYTES,
    );
    print_summary(
        scenario,
        "raw-serial",
        &mut raw_runs,
        SMALL_COUNT,
        SMALL_BYTES,
    );
    print_summary(
        scenario,
        "raw-parallel-8",
        &mut parallel_runs,
        SMALL_COUNT,
        SMALL_BYTES,
    );
}

#[test]
#[ignore = "真机基准（需 --features perf-bench），手动跑：cargo test --release --features perf-bench --test copy_bench -- --ignored --nocapture"]
fn bench_large_files_same_volume() {
    let scenario = "large-files-8x256m-same-volume";
    let tmp = TempDir::new().unwrap();
    let fixture = tmp.path().join("fixture");
    std::fs::create_dir_all(&fixture).unwrap();
    let t0 = Instant::now();
    write_large_fixtures(&fixture);
    println!(
        "BENCH fixture large files generated in {} ms",
        t0.elapsed().as_millis()
    );
    let sources: Vec<PathBuf> = (0..LARGE_COUNT)
        .map(|i| fixture.join(format!("big{i:02}.bin")))
        .collect();

    let dest = fresh_dest(tmp.path(), "dest-execute");
    let entries = make_entries(&sources, &dest);
    let ms = execute_ms(
        "bench-large-copy",
        OperationKind::Copy,
        &entries,
        tmp.path(),
    );
    print_run(scenario, "execute-serial", 1, 2, ms, LARGE_COUNT);

    let dest = fresh_dest(tmp.path(), "dest-raw");
    let ms = raw_serial_copy_ms(&sources, &dest);
    print_run(scenario, "raw-serial", 1, 2, ms, LARGE_COUNT);

    let dest = fresh_dest(tmp.path(), "dest-parallel");
    let ms = raw_parallel_copy_ms(&sources, &dest, LARGE_WORKERS);
    print_run(scenario, "raw-parallel-4", 1, 2, ms, LARGE_COUNT);

    // 第二轮：首轮夹具刚写完还热在文件缓存里，写回淤积会把后面几轮拖慢；
    // 顺序换过来再测一次，让缓存效应在两个方向上都有数据点。
    let dest = fresh_dest(tmp.path(), "dest-execute-2");
    let entries = make_entries(&sources, &dest);
    let ms = execute_ms(
        "bench-large-copy-2",
        OperationKind::Copy,
        &entries,
        tmp.path(),
    );
    print_run(scenario, "execute-serial", 2, 2, ms, LARGE_COUNT);

    let dest = fresh_dest(tmp.path(), "dest-raw-2");
    let ms = raw_serial_copy_ms(&sources, &dest);
    print_run(scenario, "raw-serial", 2, 2, ms, LARGE_COUNT);

    let dest = fresh_dest(tmp.path(), "dest-parallel-2");
    let ms = raw_parallel_copy_ms(&sources, &dest, LARGE_WORKERS);
    print_run(scenario, "raw-parallel-4", 2, 2, ms, LARGE_COUNT);
}

#[test]
#[ignore = "真机基准（需 --features perf-bench），手动跑：cargo test --release --features perf-bench --test copy_bench -- --ignored --nocapture"]
fn bench_small_files_cross_volume() {
    let exclude = temp_drive_letter();
    let volumes = fixed_volumes(exclude);
    if volumes.is_empty() {
        println!(
            "BENCH SKIP small-files-10k-cross-volume: no other fixed volume besides {exclude}:"
        );
        return;
    }
    let tmp = TempDir::new().unwrap();
    let fixture = tmp.path().join("fixture");
    std::fs::create_dir_all(&fixture).unwrap();
    let payload = small_payload();
    write_small_fixtures(&fixture, &payload);
    let sources = sources_in(&fixture, "f", SMALL_COUNT);

    for volume in volumes {
        let scenario = format!("small-files-10k-cross-volume-to-{volume}");
        let bench_root = PathBuf::from(format!("{volume}:\\buddyx-bench-{}", std::process::id()));
        std::fs::create_dir_all(&bench_root).unwrap();

        let dest = fresh_dest(&bench_root, "dest-execute");
        let entries = make_entries(&sources, &dest);
        let ms = execute_ms(
            "bench-cross-copy",
            OperationKind::Copy,
            &entries,
            tmp.path(),
        );
        print_run(&scenario, "execute-serial", 1, 1, ms, SMALL_COUNT);

        let dest = fresh_dest(&bench_root, "dest-raw");
        let ms = raw_serial_copy_ms(&sources, &dest);
        print_run(&scenario, "raw-serial", 1, 1, ms, SMALL_COUNT);

        let dest = fresh_dest(&bench_root, "dest-parallel");
        let ms = raw_parallel_copy_ms(&sources, &dest, SMALL_WORKERS);
        print_run(&scenario, "raw-parallel-8", 1, 1, ms, SMALL_COUNT);

        match std::fs::remove_dir_all(&bench_root) {
            Ok(()) => println!("BENCH cleaned {bench_root:?}"),
            Err(e) => println!("BENCH WARN cleanup {bench_root:?} failed: {e}"),
        }
    }
}

#[test]
#[ignore = "真机基准（需 --features perf-bench），手动跑：cargo test --release --features perf-bench --test copy_bench -- --ignored --nocapture"]
fn bench_move_same_volume() {
    let scenario = "move-10k-same-volume";
    let tmp = TempDir::new().unwrap();
    let fixture = tmp.path().join("fixture");
    std::fs::create_dir_all(&fixture).unwrap();
    let payload = small_payload();
    write_small_fixtures(&fixture, &payload);
    let sources = sources_in(&fixture, "f", SMALL_COUNT);

    let dest = fresh_dest(tmp.path(), "dest-move");
    let entries = make_entries(&sources, &dest);
    let ms = execute_ms("bench-move", OperationKind::Move, &entries, tmp.path());
    print_run(scenario, "execute-serial", 1, 1, ms, SMALL_COUNT);
    print_summary(
        scenario,
        "execute-serial",
        &mut [ms],
        SMALL_COUNT,
        SMALL_BYTES,
    );

    // 裸 rename 对照：分离「execute 管线开销」与「rename 本身的开销」。
    // execute Move 已把第一组夹具 rename 走，裸 rename 需要独立第二组。
    // 上一轮 move 与 copy 几乎同速（25.6s vs 27.3s），rename 理论上是元数据
    // 操作——如果裸 rename 也这么慢，说明是安全软件钩挂而不是 NTFS 语义。
    let fixture2 = tmp.path().join("fixture-rename");
    std::fs::create_dir_all(&fixture2).unwrap();
    write_small_fixtures(&fixture2, &payload);
    let sources2 = sources_in(&fixture2, "f", SMALL_COUNT);
    let rename_dest = fresh_dest(tmp.path(), "dest-rename");
    let start = Instant::now();
    for src in &sources2 {
        let name = src.file_name().unwrap();
        std::fs::rename(src, rename_dest.join(name)).unwrap();
    }
    let ms = start.elapsed().as_millis();
    print_run(scenario, "raw-serial-rename", 1, 1, ms, SMALL_COUNT);
}
