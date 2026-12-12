//! 撤销：栈归属、反向动作与执行。
//!
//! 语义以 GLOSSARY「Undo Scope」与 ADR-0003（含补充决策）为准：
//! 每窗口一个栈、会话内有效、默认 20 步、一次 Operation 一步撤销。
//! 模块不依赖 Tauri，cargo 集成测试可以直接驱动真实临时目录。

pub mod apply;
pub mod stack;

pub use apply::{UndoReport, apply};
pub use stack::{
    DeletedItem, MoveBackItem, OverwrittenItem, RemoveCreatedItem, RenameBackItem, UNDO_CAPACITY,
    UndoAction, UndoService, UndoStack, UndoStep, compose_operation_undo_step,
};
