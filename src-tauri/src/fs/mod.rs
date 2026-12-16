//! 文件系统访问层：根解析、目录枚举、排序、文件操作与撤销支撑。
//!
//! 路径拼装只允许出现在本模块（coding-standards §7）；命令层与前端都只谈
//! 「根标识 + 相对片段」。

pub mod clipboard;
pub mod drag;
pub mod failures;
pub mod icons;
pub mod image_support;
pub mod listing;
pub mod media;
pub mod mutations;
pub mod names;
pub mod netprobe;
pub mod ole_drag;
pub mod operations;
pub mod order;
pub mod paths;
pub mod roots;
pub mod shell_open;
pub mod shell_props;
pub mod staging;
pub mod thumbnails;
pub mod trash;
pub mod volume;
pub mod watch;
