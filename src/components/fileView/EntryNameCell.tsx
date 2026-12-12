import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { EntryKind, EntrySummary } from "../../ipc/contract";
import { Input } from "../ui/Input";
import { preventWebViewReloadKeys } from "../ui/webViewKeys";

/**
 * 图标 + 名称（含内联改名）——列表行与网格格共用（票 128 / #273）。
 * 只渲染行内内容，不含容器：容器间隙与徽标排布是两个视图各自的布局差异，
 * 由调用方自持（列表内联徽标、网格徽标独立成行）。
 */
export function EntryNameCell({
  entry,
  iconUrl,
  editing,
  onRenameCommit,
  onRenameCancel,
}: {
  entry: EntrySummary;
  /** Shell 图标 data URL；缺省 / 降级时渲染类型映射字形。 */
  iconUrl: string | undefined;
  /** 本条目是否处于内联改名态。 */
  editing: boolean;
  onRenameCommit: (name: string) => Promise<void>;
  onRenameCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      {iconUrl ? (
        <img
          data-shell-icon="true"
          src={iconUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="size-4 shrink-0 object-contain"
        />
      ) : (
        <EntryGlyph kind={entry.kind} />
      )}
      {editing ? (
        <RenameInput
          initial={entry.name}
          label={t("browser.rename.label")}
          hint={t("browser.rename.hint")}
          onCommit={onRenameCommit}
          onCancel={onRenameCancel}
        />
      ) : (
        // 本地化目录显示 desktop.ini 的展示名（#162）；改名输入框仍回真实名。
        <span className="truncate" title={entry.label ?? entry.name}>
          {entry.label ?? entry.name}
        </span>
      )}
    </>
  );
}

/**
 * 内联重命名输入。与列表、网格共用（票 128）。
 *
 * Enter 提交、Esc 取消、失焦提交（与 Explorer 一致）。`settled` 防止
 * 「Enter 提交后又触发 blur」把同一次改名提交两遍。
 */
export function RenameInput({
  initial,
  label,
  hint,
  onCommit,
  onCancel,
}: {
  initial: string;
  label: string;
  hint: string;
  onCommit: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const settled = useRef(false);

  const commit = (name: string) => {
    if (settled.current) {
      return;
    }
    settled.current = true;
    void onCommit(name);
  };

  return (
    <Input
      // F2 是键盘命令，焦点必须落到输入框才能继续输入；这是有意的自动聚焦。
      autoFocus
      value={value}
      aria-label={label}
      title={hint}
      onChange={(event) => setValue(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={(event) => {
        // 输入框里的按键不再冒泡给列表的全局快捷键。
        event.stopPropagation();
        // 冒泡断了之后 WebView2 保留键必须在这里拦（票 #144）：
        // 否则 F5 / Ctrl+R 触发整页重载，Alt+←/→ 触发历史后退。
        if (preventWebViewReloadKeys(event)) {
          return;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          commit(value);
        } else if (event.key === "Escape") {
          event.preventDefault();
          if (!settled.current) {
            settled.current = true;
            onCancel();
          }
        }
      }}
      onBlur={() => commit(value)}
      className="min-w-0 flex-1"
    />
  );
}

/** 类型映射字形；取图降级 / 未启用时的兜底，列表与网格共用（票 128）。 */
export function EntryGlyph({ kind, className }: { kind: EntryKind; className?: string }) {
  if (kind === "directory") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 20 16"
        className={className ?? "h-3.5 w-4 shrink-0 text-accent-strong"}
      >
        <path
          fill="currentColor"
          d="M1.5 3A1.5 1.5 0 0 1 3 1.5h4.1l1.6 2H17A1.5 1.5 0 0 1 18.5 5v8A1.5 1.5 0 0 1 17 14.5H3A1.5 1.5 0 0 1 1.5 13z"
        />
      </svg>
    );
  }

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 20"
      className={className ?? "h-4 w-3.5 shrink-0 text-text-muted"}
    >
      <path
        fill="currentColor"
        opacity="0.25"
        d="M2 2a1.5 1.5 0 0 1 1.5-1.5h6L14.5 5v13A1.5 1.5 0 0 1 13 19.5H3.5A1.5 1.5 0 0 1 2 18z"
      />
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        d="M3 2a1 1 0 0 1 1-1h5l4.5 4.5V17a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"
      />
    </svg>
  );
}
