//! 真实 UNC 浏览集成测试（票 #55）。
//!
//! 夹具是 `\\localhost\c$` 管理共享——它要求本进程有管理员权限，CI 上没有，
//! 所以真实 IO 的两个用例 `#[ignore]`，本地手动跑：
//!
//! ```bash
//! cargo test --manifest-path src-tauri/Cargo.toml --test unc_browse \
//!   -- --ignored --nocapture
//! ```
//!
//! 共享名可用 `BUDDYX_UNC_SHARE` 覆盖（例如指向一台局域网 NAS）：
//! `BUDDYX_UNC_SHARE='\\nas\share' cargo test ... -- --ignored`
//!
//! 覆盖的是解析、列目录与长路径这三件只有真实 IO 才测得出来的事；解析规则
//! 本身在 `src-tauri/src/fs/roots.rs` 的单测里（不需要网络）。第三条用例
//! 只验 `\\?\UNC\` 变换，任何环境都能跑。

#![cfg(windows)]

use std::env;
use std::fs;
use std::path::PathBuf;
use std::thread::sleep;
use std::time::Duration;

use buddyx_lib::contract::{
    DEFAULT_PAGE_SIZE, DirListingPage, DirListingRequest, DirTarget, PageRequest, SortDirection,
    SortKey, SortSpec,
};
use buddyx_lib::fs::listing::ListingService;
use buddyx_lib::fs::paths;
use buddyx_lib::fs::roots;

/// 夹具共享：默认 `\\localhost\c$`（管理员共享，需管理员权限）。
fn share() -> String {
    env::var("BUDDYX_UNC_SHARE").unwrap_or_else(|_| r"\\localhost\c$".to_owned())
}

/// 共享上的临时目录：无论断言是否失败都会尽力清掉，不留一地 `buddyx-unc-*`。
struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(paths::verbose_path(&self.0));
    }
}

/// 建临时目录；共享不可用（无权限 / 未连上）时返回 `None` 让用例跳过。
///
/// `label` 必须每个用例不同：cargo test 默认多线程并行跑，共用同一目录名时
/// 先结束的那个用例会在 Drop 里把另一个用例的夹具一起删掉。
fn make_scratch(share: &str, label: &str) -> Option<Scratch> {
    let dir = PathBuf::from(share).join(format!("buddyx-unc-{}-{label}", std::process::id()));
    match fs::create_dir_all(&dir) {
        Ok(()) => Some(Scratch(dir)),
        Err(error) => {
            eprintln!("[unc_browse] 跳过：共享 {share} 不可用（{error}）");
            None
        }
    }
}

fn request(target: DirTarget) -> DirListingRequest {
    DirListingRequest {
        target,
        page: PageRequest {
            offset: 0,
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

/// 列一次目录，直到出现 `name`（最多约 1 秒）。
///
/// 回环管理共享走 SMB 重定向器，目录索引有短暂的缓存窗口：刚创建的目录可能
/// 立刻 `stat` 报 NOT_FOUND，或 `read_dir` 拿到空清单。产品代码不需要为这个
/// 抖动特殊处理（用户手速没这么快，且监听与刷新会兜住），但测试必须等一个
/// 稳定的观察点。
fn page_until(
    service: &ListingService,
    target: &DirTarget,
    name: &str,
) -> Result<DirListingPage, buddyx_lib::contract::IpcError> {
    let mut last = service.page(&request(target.clone()));
    for _ in 0..10 {
        if let Ok(page) = &last
            && page.entries.iter().any(|entry| entry.name == name)
        {
            return last;
        }
        sleep(Duration::from_millis(100));
        last = service.page(&request(target.clone()));
    }
    last
}

#[test]
#[ignore = "真实 UNC 夹具：需要管理员共享，本地手动跑"]
fn lists_and_navigates_a_real_unc_share() {
    let share = share();
    let Some(scratch) = make_scratch(&share, "nav") else {
        return;
    };
    let dir = scratch.0.clone();
    fs::write(dir.join("报告.txt"), b"x").expect("写入测试文件");

    // 解析：绝对路径 → 根标识 + 片段 → 再拼回同一路径。
    let target = roots::target_from_path(&dir).expect("UNC 路径必须能解析成逻辑目标");
    assert!(target.root_id.starts_with("unc-"), "UNC 必须有自己的根标识");
    assert_eq!(
        roots::resolve_target(&target).expect("根标识可还原"),
        dir,
        "解析与拼装必须往返一致"
    );

    let view = roots::resolve_input(&dir.to_string_lossy()).expect("地址栏必须能直达 UNC 目录");
    assert_eq!(view.target, target);
    assert_eq!(view.root.kind, buddyx_lib::contract::RootKind::Unc);
    assert_eq!(view.root.label, share, "根文案就是完整 UNC 地址");

    // 列目录：走与本地目录同一条分页枚举路径。
    let service = ListingService::new();
    let page = page_until(&service, &target, "报告.txt").expect("目录必须可枚举");
    assert!(
        page.entries.iter().any(|entry| entry.name == "报告.txt"),
        "刚写入的文件必须在列表里：total={} names={:?}",
        page.total,
        page.entries.iter().map(|e| &e.name).collect::<Vec<_>>()
    );
}

#[test]
#[ignore = "真实 UNC 夹具：需要管理员共享，本地手动跑"]
fn lists_a_unc_directory_beyond_the_legacy_path_limit() {
    let share = share();
    let Some(scratch) = make_scratch(&share, "long") else {
        return;
    };

    // 四段 72 字符的子目录：路径超过 260 个 UTF-16 单元。
    let mut deep = scratch.0.clone();
    for index in 0..4 {
        deep.push(format!("seg{index}-{}", "x".repeat(72)));
    }
    assert!(
        paths::path_units(&deep) >= paths::LEGACY_MAX_PATH,
        "夹具必须真的超过 MAX_PATH，否则测不到 verbatim 前缀"
    );
    fs::create_dir_all(paths::verbose_path(&deep)).expect("创建长路径目录");
    fs::write(paths::verbose_path(&deep.join("深层.txt")), b"x").expect("写入长路径文件");

    let target = roots::target_from_path(&deep).expect("长 UNC 路径必须能解析");
    let service = ListingService::new();
    let page = page_until(&service, &target, "深层.txt").expect(">260 字符的 UNC 目录必须可枚举");
    assert!(
        page.entries.iter().any(|entry| entry.name == "深层.txt"),
        ">260 字符的 UNC 目录必须列出内容：total={} names={:?} verbose={}",
        page.total,
        page.entries.iter().map(|e| &e.name).collect::<Vec<_>>(),
        paths::verbose_path(&deep).to_string_lossy()
    );
}

#[test]
fn verbatim_unc_prefix_is_built_for_long_paths() {
    // 不需要网络：只验证 `\\?\UNC\` 变换本身（#39 P3-7 的 260 边界也在其中）。
    let long = PathBuf::from(format!(r"\\nas\share\{}", "a".repeat(300)));
    let text = paths::verbose_path(&long).to_string_lossy().into_owned();
    assert!(
        text.starts_with(r"\\?\UNC\nas\share\"),
        "UNC 长路径必须用 \\\\?\\UNC\\ 形态，实际：{text}"
    );

    // 短 UNC 路径保持原样：verbatim 前缀会关掉点段规范化。
    assert_eq!(
        paths::verbose_path(&PathBuf::from(r"\\nas\share\a")),
        PathBuf::from(r"\\nas\share\a")
    );

    // 恰好 260 个单元也要加前缀（260 含结尾 NUL，实际可用只有 259）。
    let exact = PathBuf::from(format!(r"C:\{}", "b".repeat(257)));
    assert_eq!(paths::path_units(&exact), 260);
    assert!(
        paths::verbose_path(&exact)
            .to_string_lossy()
            .starts_with(r"\\?\C:\")
    );
}
