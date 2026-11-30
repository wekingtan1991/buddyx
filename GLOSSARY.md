# BuddyX（Windows 文件管理器）

单窗口多标签、低内存流畅的 Windows 文件管理器的领域词汇表。由 `/grill-with-docs` 访谈与 `/domain-modeling` 惰性维护（阅读规则见 `docs/agents/domain.md`）。

## Language

### 撤销事务

**Operation**:
用户发起的一次文件操作意图（复制、移动、删除、重命名、新建），可包含多个条目。
_Avoid_: 任务、动作、action

**Transaction**:
一个 **Operation** 的执行单元，也是撤销的最小回滚粒度——一次撤销回到该 **Operation** 开始前的状态；条目级失败按既定策略跳过并汇总，不改变回滚粒度。
_Avoid_: 批处理、批次

**Undo Scope**:
撤销栈的可见范围：会话内有效（不跨应用重启）、每窗口独立、多步（默认 20 步）。
_Avoid_: 撤销历史、回滚范围

### 文件系统边界

**占位文件**:
云盘（OneDrive 等）同步目录中内容仍在云端、本地只有元数据占位的文件；交互时按需下载提示，不做全量解水合。
_Avoid_: 云文件、未下载文件
