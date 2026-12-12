#![cfg(windows)]
//! 文件夹切换（后端枚举）p95 实测（票 #72）。
//!
//! ADR-0005 的「文件夹切换 p95 <150ms」落在 `ListingService::page()`：
//! **冷** = 全新服务第一次进该目录（扫描 + 排序 + 指纹），**热** = 同一目录
//! 的后续翻页（缓存命中，只做 mtime 校验与切片）。默认 ignored，且默认
//! **不编译**（票 #282 的 `perf-bench` 门控），本地手动跑：
//!
//! ```bash
//! BUDDYX_PERF_LARGE_DIR=D:\perf-fixture-100k cargo test --release \
//!   --manifest-path src-tauri/Cargo.toml --features perf-bench \
//!   --test listing_perf -- --ignored --nocapture
//! ```
//!
//! **必须带 `--release`**：预算按发布形态定义，debug 构建实测慢 6 倍以上
//! （同一夹具 cold p95 624ms vs 92ms），拿 debug 数字判预算只会得出假红灯。
//!
//! 阈值默认取 ADR-0005 的 150ms，可用 `BUDDYX_PERF_SWITCH_BUDGET_MS` 覆盖——
//! 只用于排查时放宽读数据，不改预算结论。

use std::env;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use buddyx_lib::contract::{
    DEFAULT_PAGE_SIZE, DirListingRequest, DirTarget, PageRequest, SortDirection, SortKey, SortSpec,
};
use buddyx_lib::fs::listing::ListingService;
use buddyx_lib::fs::roots;

/// 每组采样次数：p95 在 20 个样本上是第 19 个（升序第 19 位），足够抓长尾。
const SAMPLES: usize = 20;

/// 夹具规模下限：低于这个数量就不算「10 万项目录」，数字没有参考价值。
const MIN_ENTRIES: u64 = 50_000;

fn fixture_dir() -> PathBuf {
    match env::var_os("BUDDYX_PERF_LARGE_DIR") {
        Some(value) => PathBuf::from(value),
        None => panic!(
            "缺少 10 万项夹具：设置 BUDDYX_PERF_LARGE_DIR=<目录>；\
             造夹具用 tools/perf/new-fixture.ps1 -Profile large"
        ),
    }
}

fn budget_ms() -> f64 {
    env::var("BUDDYX_PERF_SWITCH_BUDGET_MS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(150.0)
}

fn request(target: &DirTarget, offset: u32) -> DirListingRequest {
    DirListingRequest {
        target: target.clone(),
        page: PageRequest {
            offset,
            limit: DEFAULT_PAGE_SIZE,
        },
        sort: SortSpec {
            key: SortKey::Name,
            direction: SortDirection::Asc,
        },
        filter: None,
        show_hidden: false,
    }
}

fn p95(samples: &[Duration]) -> Duration {
    let mut sorted = samples.to_vec();
    sorted.sort();
    let index = ((sorted.len() as f64 * 0.95).ceil() as usize)
        .saturating_sub(1)
        .min(sorted.len() - 1);
    sorted[index]
}

fn min(samples: &[Duration]) -> Duration {
    samples.iter().copied().min().unwrap_or_default()
}

fn max(samples: &[Duration]) -> Duration {
    samples.iter().copied().max().unwrap_or_default()
}

fn ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

#[test]
#[ignore = "性能实测（需 --features perf-bench）：本地手动跑，需 BUDDYX_PERF_LARGE_DIR 指向 10 万项夹具"]
fn folder_switch_p95_measures_cold_and_warm_listing() {
    // debug 构建的枚举/排序比发布形态慢一个数量级：在这里直接拒绝运行，
    // 免得有人拿着 debug 数字去改预算或者开「性能回归」票。
    if cfg!(debug_assertions) {
        panic!("p95 预算按发布形态定义：请用 cargo test --release 运行（debug 实测量级不可比）");
    }

    let dir = fixture_dir();
    assert!(
        dir.is_dir(),
        "夹具目录不存在：{}。先用 tools/perf/new-fixture.ps1 -Profile large 造",
        dir.display()
    );
    let target =
        roots::target_from_path(&dir).expect("夹具必须是可解析的盘符路径（UNC 在 M2 之前不支持）");
    let budget = budget_ms();

    // 冷：每次全新服务 = 第一次切进这个目录，走完整扫描 + 排序 + 指纹。
    let mut cold = Vec::with_capacity(SAMPLES);
    for _ in 0..SAMPLES {
        let service = ListingService::new();
        let start = Instant::now();
        let page = service
            .page(&request(&target, 0))
            .expect("冷路径枚举必须成功");
        cold.push(start.elapsed());
        assert!(
            page.total >= MIN_ENTRIES,
            "夹具只有 {} 项，不足以代表 10 万项目录（下限 {MIN_ENTRIES}）",
            page.total
        );
    }

    // 热：同一服务反复翻页，命中缓存（mtime 校验 + 切片），不重扫目录。
    let service = ListingService::new();
    let total = service
        .page(&request(&target, 0))
        .expect("预热枚举必须成功")
        .total;
    assert!(total >= MIN_ENTRIES, "夹具条目数不足以代表 10 万项");

    let mut warm = Vec::with_capacity(SAMPLES);
    for index in 0..SAMPLES {
        let offset = ((index as u64 * u64::from(DEFAULT_PAGE_SIZE)) % total) as u32;
        let start = Instant::now();
        let page = service
            .page(&request(&target, offset))
            .expect("热路径枚举必须成功");
        warm.push(start.elapsed());
        assert_eq!(page.total, total, "缓存命中不该改变命中总数");
    }

    let cold_p95 = p95(&cold);
    let warm_p95 = p95(&warm);

    // 先打印再断言：大目录实测很贵，失败时也要留下完整数据。
    println!("=== 文件夹切换 p95（票 #72）===");
    println!("夹具          : {}", dir.display());
    println!("条目数        : {total}");
    println!("采样          : {SAMPLES} 次 / 组（cold = 新服务首扫，warm = 缓存命中）");
    println!(
        "cold          : p95 {:.1} ms（min {:.1} / max {:.1}）",
        ms(cold_p95),
        ms(min(&cold)),
        ms(max(&cold))
    );
    println!(
        "warm          : p95 {:.1} ms（min {:.1} / max {:.1}）",
        ms(warm_p95),
        ms(min(&warm)),
        ms(max(&warm))
    );
    println!("预算          : p95 ≤ {budget:.0} ms（ADR-0005）");

    assert!(
        ms(cold_p95) <= budget,
        "冷路径 p95 {:.1} ms 超过预算 {budget:.0} ms",
        ms(cold_p95)
    );
    assert!(
        ms(warm_p95) <= budget,
        "热路径 p95 {:.1} ms 超过预算 {budget:.0} ms",
        ms(warm_p95)
    );
}

/// 10 万项夹具上的名字级补丁回归（票 #158）：变更 1 项后 `page()` 不得重扫。
///
/// 与上面的 p95 测试一样默认 ignored：造 / 持有 10 万项夹具只适合本地实测。
#[test]
#[ignore = "需要 BUDDYX_PERF_LARGE_DIR 指向 10 万项夹具；手动本地跑（需 --features perf-bench）"]
fn one_name_change_does_not_rescan_a_large_directory() {
    let dir = fixture_dir();
    assert!(dir.is_dir(), "夹具目录不存在：{}", dir.display());
    let target =
        roots::target_from_path(&dir).expect("夹具必须是可解析的盘符路径（UNC 在 M2 之前不支持）");
    let service = ListingService::new();
    let req = request(&target, 0);
    let first = service.page(&req).expect("冷枚举必须成功");
    assert!(first.total >= MIN_ENTRIES, "夹具条目数不足以代表 10 万项");
    let scans = service.scan_count();

    let name = format!("__buddyx_patch_probe-{}.txt", std::process::id());
    let probe = dir.join(&name);
    std::fs::write(&probe, b"x").expect("写入探针文件");
    service.patch_changed_names(&target, std::slice::from_ref(&name));

    let patched = service.page(&req).expect("补丁后枚举必须成功");
    assert_eq!(
        service.scan_count(),
        scans,
        "1 个名字的变化不该重扫 10 万项"
    );
    assert_eq!(patched.total, first.total + 1);
    assert_ne!(patched.revision, first.revision, "补丁后指纹必须重算");

    std::fs::remove_file(&probe).expect("清理探针文件");
    service.patch_changed_names(&target, std::slice::from_ref(&name));
}
