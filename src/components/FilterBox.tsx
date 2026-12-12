import { Search, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

import type { BrowserController } from "../features/browser/useDirectoryBrowser";
import { IconButton } from "./ui/Button";
import { Input } from "./ui/Input";
import { preventWebViewReloadKeys } from "./ui/webViewKeys";

/**
 * 输入停顿多久才真正筛选。
 *
 * 后端在已排序结果上做单趟匹配，10 万条目也就几毫秒；120ms 只是为了不在
 * 一次连打里把列表重拉十几遍，肉眼仍是「输入即筛」（票 #14）。
 */
export const FILTER_DEBOUNCE_MS = 120;

/**
 * 当前目录的实时过滤框（票 #14）。
 *
 * 键盘一路到底：Ctrl+F 聚焦 → 打字即筛 → Enter/Esc 把焦点交还列表，
 * 之后继续用方向键、F2、Del。过滤只作用于当前目录，不建索引。
 */
export function FilterBox({ controller }: { controller: BrowserController }) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const { filter, setFilterDraft, commitFilter, clearFilter, focusList } = controller;
  const { draft, applied, focusNonce } = filter;

  // Ctrl+F 的聚焦请求：聚焦并全选，接着打字就是换词而不是追加。
  useEffect(() => {
    if (focusNonce === 0) {
      return;
    }
    const input = inputRef.current;
    if (!input) {
      return;
    }
    input.focus();
    input.select();
  }, [focusNonce]);

  // 草稿变化后去抖提交；已生效词相同则提交是空操作（reducer 保证）。
  useEffect(() => {
    if (draft === applied) {
      return;
    }
    const timer = window.setTimeout(() => {
      commitFilter();
    }, FILTER_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [draft, applied, commitFilter]);

  return (
    <div className="relative flex w-56 shrink-0 items-center">
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-2 grid place-items-center text-text-muted"
      >
        <Search size={14} strokeWidth={2} aria-hidden="true" />
      </span>
      <Input
        ref={inputRef}
        type="text"
        role="searchbox"
        aria-label={t("browser.filter.label")}
        className="w-full py-1 pr-7 pl-6"
        placeholder={t("browser.filter.placeholder")}
        value={draft}
        onChange={(event) => {
          setFilterDraft(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          // 过滤框里的按键不再冒泡给全局列表快捷键（F5/F6、Alt+方向键等）。
          event.stopPropagation();
          // 冒泡断了之后 WebView2 保留键必须在这里拦（票 #144）：
          // 否则 F5 / Ctrl+R 触发整页重载，Alt+←/→ 触发历史后退。
          if (preventWebViewReloadKeys(event)) {
            return;
          }
          if (event.ctrlKey && event.key.toLowerCase() === "f") {
            // 焦点已经在这里：Ctrl+F 的语义退化为「选中当前词」。
            event.preventDefault();
            event.currentTarget.select();
            return;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            if (draft === "" && applied === "") {
              event.currentTarget.blur();
              return;
            }
            // 先松手再清空：清空会触发重拉，列表在重拉期间卸载又挂载，
            // 焦点由 FileList 挂载后接走，输入框不能一直占着焦点。
            event.currentTarget.blur();
            clearFilter();
          } else if (event.key === "Enter") {
            event.preventDefault();
            // 先落定过滤词，再把焦点交给列表：不用再按 Tab 才能用方向键。
            commitFilter();
            event.currentTarget.blur();
            focusList();
          }
        }}
      />
      {draft !== "" || applied !== "" ? (
        <IconButton
          className="absolute top-1/2 right-0.5 -mt-3.5"
          label={t("browser.filter.clear")}
          onClick={() => {
            clearFilter();
            inputRef.current?.blur();
            focusList();
          }}
        >
          <X size={14} strokeWidth={2} aria-hidden="true" />
        </IconButton>
      ) : null}
    </div>
  );
}
