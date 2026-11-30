//! 文件系统访问层：根解析、目录枚举与排序。
//!
//! 路径拼装只允许出现在本模块（coding-standards §7）；命令层与前端都只谈
//! 「根标识 + 相对片段」。

pub mod listing;
pub mod order;
pub mod roots;
