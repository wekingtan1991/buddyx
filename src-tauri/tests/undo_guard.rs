//! 回收站清理守卫的安全回归（票 #97 / #282）。
//!
//! 「panic 后守卫仍能清掉夹具与回收站测试条目」是**默认测试**要守的性质，
//! 所以它留在这里、不进 `perf-bench` 门控；守卫实现与 `undo_perf.rs` 共用
//! `tests/common/mod.rs`。
//!
//! 只造 1 个条目：本机若装了「回收站保护」类安全软件（如火绒），程序化删除
//! 会被拦，最多留 1 条残留；无拦截环境则完全清干净。

#![cfg(windows)]

use std::env;
use std::path::PathBuf;
use std::time::SystemTime;

use buddyx_lib::fs::trash::{self as fs_trash, TrashIndex};

mod common;

use common::CleanupGuard;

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
    let root = std::env::temp_dir().join(format!("buddyx-guard-{:?}", std::process::id()));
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
