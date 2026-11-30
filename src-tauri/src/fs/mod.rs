//! 文件系统访问层：根解析、目录枚举、排序与文件操作执行。
//!
//! 路径拼装只允许出现在本模块（coding-standards §7）；命令层与前端都只谈
//! 「根标识 + 相对片段」。

pub mod handles;
pub mod listing;
pub mod operations;
pub mod order;
pub mod roots;
