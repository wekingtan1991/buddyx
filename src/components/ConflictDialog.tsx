import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { ConflictEntry, ConflictResolution } from "../ipc/contract";

/**
 * 同名冲突对话框（票 #12）。
 *
 * 每个冲突项可单独选「跳过 / 覆盖 / 保留两者」，另有「应用到全部」把当前
 * 选择铺开到所有条目。全程键盘可完成：Tab 在控件间移动、方向键在单选组内
 * 切换、Enter 确认、Esc 取消。
 *
 * 网络目的地（`permanentOverwrite`）上的覆盖不可撤销（票 #55）：对话框列出
 * 告警，且只有显式勾选「我明白不可恢复」之后才允许确认——覆盖 = 旧文件直接
 * 消失，不进本机暂存区。
 */
export function ConflictDialog({
  conflicts,
  permanentOverwrite = false,
  onResolve,
  onCancel,
}: {
  conflicts: ConflictEntry[];
  /** 目的地是网络盘 / UNC：覆盖不可撤销，需要显式确认。 */
  permanentOverwrite?: boolean;
  onResolve: (
    policy: {
      default: ConflictResolution;
      overrides: Record<string, ConflictResolution>;
    },
    acknowledgedPermanentOverwrite: boolean,
  ) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const DEFAULT_RESOLUTION: ConflictResolution = "skip";
  const choices: ConflictResolution[] = ["skip", "overwrite", "keepBoth"];
  const [selected, setSelected] = useState<Record<string, ConflictResolution>>(() =>
    Object.fromEntries(conflicts.map((entry) => [entry.entryId, DEFAULT_RESOLUTION])),
  );
  const [acknowledged, setAcknowledged] = useState(false);
  const anyOverwrite = Object.values(selected).includes("overwrite");
  const requiresAck = permanentOverwrite && anyOverwrite;
  const [focused, setFocused] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = "conflict-dialog-title";
  const listId = "conflict-dialog-list";

  // 打开时聚焦对话框，让 Tab/Enter/Esc 立即生效。
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  const applyToAll = (resolution: ConflictResolution) => {
    setSelected(Object.fromEntries(conflicts.map((entry) => [entry.entryId, resolution])));
  };

  const submit = () => {
    if (requiresAck && !acknowledged) {
      return;
    }
    onResolve({ default: DEFAULT_RESOLUTION, overrides: selected }, requiresAck);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      submit();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setFocused((current) => (current + delta + conflicts.length) % conflicts.length);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        className="max-h-[80vh] w-[min(36rem,90vw)] overflow-auto rounded-lg border border-border bg-surface-raised p-4 text-sm text-text shadow-xl focus:outline-none"
      >
        <h2 id={titleId} className="mb-1 font-semibold">
          {t("browser.conflict.title")}
        </h2>
        <p className="mb-3 text-xs text-text-muted">{t("browser.conflict.hint")}</p>

        {permanentOverwrite ? (
          <div className="mb-3 rounded border border-danger/50 px-3 py-2">
            <p className="text-xs text-danger">{t("browser.conflict.permanentOverwrite")}</p>
            {anyOverwrite ? (
              <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={acknowledged}
                  onChange={(event) => setAcknowledged(event.currentTarget.checked)}
                />
                {t("browser.conflict.permanentOverwriteAck")}
              </label>
            ) : null}
          </div>
        ) : null}

        <ul id={listId} className="mb-3 flex flex-col gap-2">
          {conflicts.map((entry, index) => (
            <li
              key={entry.entryId}
              className={`rounded border px-3 py-2 ${index === focused ? "border-accent" : "border-border"}`}
              onFocus={() => setFocused(index)}
            >
              <div className="mb-1 truncate font-medium" title={entry.name}>
                {entry.name}
              </div>
              <div
                role="radiogroup"
                aria-label={t("browser.conflict.choiceLabel", { name: entry.name })}
                className="flex flex-wrap gap-3"
              >
                {choices.map((choice) => (
                  <label key={choice} className="flex cursor-pointer items-center gap-1 text-xs">
                    <input
                      type="radio"
                      name={`conflict-${entry.entryId}`}
                      checked={(selected[entry.entryId] ?? DEFAULT_RESOLUTION) === choice}
                      onChange={() => {
                        setSelected((current) => ({ ...current, [entry.entryId]: choice }));
                        setFocused(index);
                      }}
                    />
                    {t(`browser.conflict.options.${choice}`)}
                  </label>
                ))}
              </div>
            </li>
          ))}
        </ul>

        <div className="mb-3 flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <span className="text-xs text-text-muted">{t("browser.conflict.applyAll")}</span>
          {choices.map((choice) => (
            <button
              key={choice}
              type="button"
              onClick={() => applyToAll(choice)}
              className="rounded border border-border px-2 py-0.5 text-xs hover:bg-surface-hover"
            >
              {t(`browser.conflict.options.${choice}`)}
            </button>
          ))}
        </div>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded border border-border px-3 py-1 text-xs hover:bg-surface-hover"
          >
            {t("browser.conflict.cancel")}
          </button>
          <button
            type="button"
            disabled={requiresAck && !acknowledged}
            onClick={submit}
            className="rounded border border-accent bg-accent/10 px-3 py-1 text-xs hover:bg-accent/20 disabled:opacity-40"
          >
            {t("browser.conflict.confirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
