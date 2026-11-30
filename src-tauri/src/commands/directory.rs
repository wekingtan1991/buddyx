//! 目录枚举相关命令。

use crate::contract::{DirListingPage, DirListingRequest, IpcError};

/// 按页枚举目录条目。
///
/// # 参数
/// `request` 只描述意图：根标识 + 相对片段 + 分页 + 排序。真实路径由后端拼装，
/// 前端不传、也不该传路径字符串（coding-standards §7）。
///
/// # 错误
/// 契约校验失败返回 `CONTRACT_VIOLATION`；真实枚举尚未落地，先返回
/// `NOT_IMPLEMENTED`，让前端与测试在实现之前就钉死形状。
#[tauri::command]
pub fn list_directory_page(request: DirListingRequest) -> Result<DirListingPage, IpcError> {
    request.validate()?;

    // TODO(#6): 接入后端分页枚举——排序在后端做，前端只持可见窗口。
    Err(IpcError::not_implemented("ipc.error.notImplemented"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{
        DEFAULT_PAGE_SIZE, DirTarget, IpcErrorCode, PageRequest, SortDirection, SortKey, SortSpec,
    };

    fn valid_request() -> DirListingRequest {
        DirListingRequest {
            target: DirTarget {
                root_id: "drive-local".to_owned(),
                segments: vec!["Users".to_owned(), "示例 用户".to_owned()],
            },
            page: PageRequest {
                offset: 0,
                limit: DEFAULT_PAGE_SIZE,
            },
            sort: SortSpec {
                key: SortKey::Name,
                direction: SortDirection::Asc,
            },
        }
    }

    #[test]
    fn valid_intent_reaches_unimplemented_seam() {
        let err = list_directory_page(valid_request()).expect_err("票 #6 前枚举尚未实现");
        assert_eq!(err.code, IpcErrorCode::NotImplemented);
    }

    #[test]
    fn smuggled_path_is_rejected_before_enumeration() {
        let mut request = valid_request();
        request.target.segments = vec!["Users/Public".to_owned()];

        let err = list_directory_page(request).expect_err("夹带分隔符的请求必须被拒");
        assert_eq!(err.code, IpcErrorCode::ContractViolation);
    }
}
