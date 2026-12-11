import { useCallback, useRef, useState } from "react";

import type { BrowserNotice } from "./controllerTypes";

/**
 * 变更 / 撤销 / 异常路径共用的提示条（ADR-0003：改名恢复与跳过项必须让用户看见）。
 *
 * 状态本体只有一条：后一条提示覆盖前一条。id 由 `noticeSeq` 递增，给 React key
 * 与关闭按钮定位用。
 */
export function useNotices() {
  const [notice, setNotice] = useState<BrowserNotice | null>(null);
  const noticeSeq = useRef(0);

  const showNotice = useCallback(
    (
      messageKey: string,
      renames: BrowserNotice["renames"],
      failures: BrowserNotice["failures"],
    ) => {
      noticeSeq.current += 1;
      setNotice({ id: noticeSeq.current, messageKey, renames, failures });
    },
    [],
  );

  const dismissNotice = useCallback(() => setNotice(null), []);

  return { notice, showNotice, dismissNotice };
}
