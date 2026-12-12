//! 用户侧诊断日志（票 #149）。
//!
//! release 是 `windows_subsystem = "windows"` 的 GUI 子系统，`eprintln!` 在用户
//! 机器上没有去处。本模块把后端诊断收敛到一处：写入本机
//! `%LOCALAPPDATA%\buddyx\logs\buddyx.log`，按 UTC 日滚动、单文件 5MB 上限、
//! 最多保留 3 个文件（当前 + 2 个历史）。零新依赖（ADR-0001）：只用 std，
//! 时间戳由 Unix 秒数自行换算。
//!
//! **路径口径（票面验收第 3 条）**：日志文件只在本机，允许包含绝对路径用于
//! 本地诊断（coding-standards §3.3）；这些字节不回传前端、不进遥测、不进 IPC
//! 错误文案（§6）。宏只在错误 / 降级等低频事件调用，不在枚举、滚动、缩略图等
//! 热路径上写盘，perf 口径不受影响。
//!
//! 初始化是惰性的：`run()` 开头的 cli 解析就可能写日志，早于 Tauri setup，
//! 因此不能依赖 `AppHandle`，第一次写时自行建目录。

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// 单个日志文件大小上限（5MB）。
const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
/// 历史文件保留数（加当前文件共 3 个，即票面的 5MB×3）。
const MAX_ROTATED: usize = 2;
/// 当前日志文件名；滚动历史文件固定为 `<name>.1` / `<name>.2` 两个槽位。
const LOG_NAME: &str = "buddyx.log";
/// 一天的秒数；跨 UTC 日触发滚动。
const SECS_PER_DAY: u64 = 86_400;

static LOGGER: OnceLock<Mutex<Logger>> = OnceLock::new();

/// 把一条诊断格式化后写入日志；dev 构建仍双写 stderr。
///
/// `line` 是已经渲染好的完整一行（含时间戳与换行）。日志设施的任何失败都
/// 静默降级——诊断不能反过来挡住应用运行。
pub fn log_line(args: std::fmt::Arguments<'_>) {
    #[cfg(debug_assertions)]
    eprintln!("{}", args);

    let line = format!("{} {}\n", utc_timestamp(), args);
    let logger = LOGGER.get_or_init(|| Mutex::new(Logger::new()));
    if let Ok(mut logger) = logger.lock() {
        logger.append(&line);
    }
}

/// 后端诊断的唯一出口。调用点保留原有 `[buddyx][xxx]` target 标签与格式串。
/// 由 crate 根 `#[macro_use] pub mod logging;` 对全 crate 可见。
macro_rules! buddyx_diag {
    ($($arg:tt)*) => {
        $crate::logging::log_line(format_args!($($arg)*))
    };
}

/// 全局日志状态。目录建不起来时进入静默降级，后续写入全部丢弃。
struct Logger {
    dir: PathBuf,
    day: u64,
    size: u64,
    unavailable: bool,
}

impl Logger {
    fn new() -> Self {
        Self::init_in(default_log_dir())
    }

    fn init_in(dir: PathBuf) -> Self {
        let mut logger = Self {
            dir,
            day: current_day(),
            size: 0,
            unavailable: false,
        };
        if let Err(error) = std::fs::create_dir_all(&logger.dir) {
            #[cfg(debug_assertions)]
            eprintln!("[buddyx][log] 日志目录不可用：{error}");
            logger.unavailable = true;
            return logger;
        }
        logger.size = std::fs::metadata(logger.current_path())
            .map(|metadata| metadata.len())
            .unwrap_or(0);
        logger
    }

    fn current_path(&self) -> PathBuf {
        self.dir.join(LOG_NAME)
    }

    /// 写一行；跨日或超限时先滚动。全程吞掉 IO 错误（低频诊断，失败即降级）。
    fn append(&mut self, line: &str) {
        if self.unavailable {
            return;
        }
        let today = current_day();
        if today != self.day || self.size >= MAX_FILE_BYTES {
            if self.rotate().is_err() {
                self.unavailable = true;
                return;
            }
            self.day = today;
        }
        if self.write_line(line).is_err() {
            self.unavailable = true;
        }
    }

    /// 追加一行并更新当前大小缓存（省去每次写入的 metadata 系统调用）。
    fn write_line(&mut self, line: &str) -> std::io::Result<()> {
        let mut file: File = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.current_path())?;
        file.write_all(line.as_bytes())?;
        self.size = self.size.saturating_add(line.len() as u64);
        Ok(())
    }

    /// 滚动：`.2` 丢弃 → `.1` 晋升 `.2` → 当前文件降为 `.1`。
    ///
    /// 固定槽位而非时间戳命名：文件数恒定 ≤3（当前 + 2 历史），同秒内连续
    /// 滚动也不会互相覆盖。`MAX_ROTATED` 决定槽位数，与票面 5MB×3 对齐。
    fn rotate(&self) -> std::io::Result<()> {
        let oldest = self.dir.join(format!("{LOG_NAME}.{MAX_ROTATED}"));
        if oldest.exists() {
            std::fs::remove_file(&oldest)?;
        }
        for slot in (1..=MAX_ROTATED).rev() {
            let from = if slot == 1 {
                self.current_path()
            } else {
                self.dir.join(format!("{LOG_NAME}.{}", slot - 1))
            };
            let to = self.dir.join(format!("{LOG_NAME}.{slot}"));
            if from.exists() {
                std::fs::rename(from, to)?;
            }
        }
        Ok(())
    }
}

/// 日志目录：`%LOCALAPPDATA%\buddyx\logs`，取不到环境变量时退回临时目录。
fn default_log_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            return PathBuf::from(local).join("buddyx").join("logs");
        }
    }
    std::env::temp_dir().join("buddyx-logs")
}

fn current_time_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn current_day() -> u64 {
    current_time_secs() / SECS_PER_DAY
}

/// 把 Unix 秒数渲染成 `YYYY-MM-DDTHH:MM:SSZ`（UTC，零依赖）。
fn utc_timestamp() -> String {
    let secs = current_time_secs();
    let (year, month, day) = civil_from_days((secs / SECS_PER_DAY) as i64);
    let remainder = secs % SECS_PER_DAY;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        remainder / 3600,
        (remainder % 3600) / 60,
        remainder % 60
    )
}

/// 天数 → UTC 公历日期（Howard Hinnant 的 civil_from_days，纯整数运算）。
fn civil_from_days(days_since_epoch: i64) -> (i64, u64, u64) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    (
        year + if month <= 2 { 1 } else { 0 },
        month as u64,
        day as u64,
    )
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn civil_from_days_matches_known_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_454), (2026, 1, 1));
        assert_eq!(civil_from_days(20_799), (2026, 12, 12));
        assert_eq!(civil_from_days(-1), (1969, 12, 31));
    }

    #[test]
    fn writes_line_to_log_file() {
        let root = tempfile::tempdir().expect("临时目录");
        let mut logger = Logger::init_in(root.path().join("logs"));
        logger.append("2026-01-01T00:00:00Z [buddyx][test] hello 中文\n");

        let content = fs::read_to_string(logger.current_path()).expect("日志可读");
        assert!(content.contains("[buddyx][test] hello 中文"));
    }

    #[test]
    fn writes_are_appended_not_overwritten() {
        let root = tempfile::tempdir().expect("临时目录");
        let mut logger = Logger::init_in(root.path().join("logs"));
        logger.append("first\n");
        logger.append("second\n");

        let content = fs::read_to_string(logger.current_path()).expect("日志可读");
        assert!(content.contains("first\nsecond\n"));
    }

    #[test]
    fn rotates_when_day_changes() {
        let root = tempfile::tempdir().expect("临时目录");
        let mut logger = Logger::init_in(root.path().join("logs"));
        logger.append("today\n");
        logger.day -= 1; // 模拟跨 UTC 日
        logger.append("tomorrow\n");

        let histories = fs::read_dir(&logger.dir)
            .expect("日志目录")
            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
            .filter(|path| path.is_file() && path != &logger.current_path())
            .count();
        assert_eq!(histories, 1, "跨日应产生一个历史文件");
        assert!(
            fs::read_to_string(logger.current_path())
                .expect("日志可读")
                .contains("tomorrow")
        );
    }

    #[test]
    fn rotates_when_file_exceeds_size_cap() {
        let root = tempfile::tempdir().expect("临时目录");
        let mut logger = Logger::init_in(root.path().join("logs"));
        logger.append("before-cap\n"); // 先建立当前文件
        logger.size = MAX_FILE_BYTES; // 模拟写满
        logger.append("after-cap\n");

        let histories = fs::read_dir(&logger.dir)
            .expect("日志目录")
            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
            .filter(|path| path.is_file() && path != &logger.current_path())
            .count();
        assert_eq!(histories, 1, "超 5MB 应产生一个历史文件");
    }

    #[test]
    fn keeps_at_most_three_files() {
        let root = tempfile::tempdir().expect("临时目录");
        let mut logger = Logger::init_in(root.path().join("logs"));
        for index in 0..5 {
            logger.append(&format!("line-{index}\n"));
            logger.size = MAX_FILE_BYTES; // 每行后强制滚动，造 5 个历史
            logger.day -= 1;
        }

        let files = fs::read_dir(&logger.dir)
            .expect("日志目录")
            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
            .filter(|path| path.is_file())
            .count();
        assert!(files <= 3, "最多保留当前文件 + 2 个历史，实得 {files}");
    }

    #[test]
    fn local_logs_may_contain_paths() {
        let root = tempfile::tempdir().expect("临时目录");
        let mut logger = Logger::init_in(root.path().join("logs"));
        let path = root.path().join("报告.txt");
        logger.append(&format!("path={}\n", path.display()));

        let content = fs::read_to_string(logger.current_path()).expect("日志可读");
        assert!(
            content.contains(&path.to_string_lossy().into_owned()),
            "本机日志可含绝对路径用于诊断（§3.3），但绝不回传前端（§6）"
        );
    }

    #[test]
    fn unwritable_dir_degrades_silently() {
        let root = tempfile::tempdir().expect("临时目录");
        let blocker = root.path().join("logs");
        fs::write(&blocker, "not a directory").expect("占位文件");

        let mut logger = Logger::init_in(blocker);
        logger.append("must not panic\n");
        assert!(logger.unavailable, "目录建不起来应静默降级");
    }
}
