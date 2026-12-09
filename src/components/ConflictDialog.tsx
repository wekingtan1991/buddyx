import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import type { ConflictEntry, ConflictResolution } from "../ipc/contract";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";

/**
 * 同名冲突对话框（票 #12）。
 *
 * 每个冲突项可单独选「跳过 / 覆盖 / 保留两者」，另有「应用到全部」把当前
 * 选择铺开到所有条目。全程键盘可完成：Tab 在控件间移动、方向键在冲突行间
 * 移动真实焦点（同列单选，票 #230）、Enter 确认、Esc 取消。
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
  /** 各冲突行 DOM 引用：方向键换行时把真实焦点带过去（票 #230）。 */
  const rowRefs = useRef<(HTMLLIElement | null)[]>([]);

  const applyToAll = (resolution: ConflictResolution) => {
    setSelected(Object.fromEntries(conflicts.map((entry) => [entry.entryId, resolution])));
  };

  const submit = () => {
    if (requiresAck && !acknowledged) {
      return;
    }
    onResolve({ default: DEFAULT_RESOLUTION, overrides: selected }, requiresAck);
  };

  /**
   * 焦点在单选（或面板本体）上时：Enter 提交、方向键把真实焦点移到相邻行同列
   * 单选（票 #230——Radix 打开即聚焦面板内首个 radio，旧的「焦点必须落在面板
   * 本体」判定让这两个分支在真实浏览器中永不可达）。焦点在按钮 / 非单选输入上
   * 时交还原生行为：Enter 点按钮（取消 / 确认 / 应用到全部）、确认勾选框不劫持
   * ——「取消按钮上的 Enter 不得提交覆盖」（2026-12-02 评审收口）由此保留。
   */
  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest("button, a, input:not([type=radio])")) {
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      submit();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = (focused + delta + conflicts.length) % conflicts.length;
      setFocused(next);
      const nextRow = rowRefs.current[next];
      const nextRadios = nextRow?.querySelectorAll<HTMLInputElement>("input[type=radio]");
      if (!nextRadios || nextRadios.length === 0) {
        return;
      }
      // 同列优先：当前焦点是某个单选时，目标行落同一列；否则落第一个单选。
      const fromRadio =
        target instanceof HTMLInputElement && target.type === "radio" ? target : null;
      const column = fromRadio
        ? Array.from(
            fromRadio.closest("li")?.querySelectorAll<HTMLInputElement>("input[type=radio]") ?? [],
          ).indexOf(fromRadio)
        : 0;
      nextRadios[Math.min(Math.max(column, 0), nextRadios.length - 1)]?.focus();
    }
  };

  return (
    <Dialog
      open
      onClose={onCancel}
      title={t("browser.conflict.title")}
      description={t("browser.conflict.hint")}
      onPanelKeyDown={handlePanelKeyDown}
      className="max-h-[80vh] overflow-auto"
      footer={
        <>
          <Button variant="secondary" onClick={onCancel}>
            {t("browser.conflict.cancel")}
          </Button>
          <Button variant="primary" disabled={requiresAck && !acknowledged} onClick={submit}>
            {t("browser.conflict.confirm")}
          </Button>
        </>
      }
    >
      {permanentOverwrite ? (
        <div className="mb-3 rounded border border-danger bg-danger-soft px-3 py-2">
          <p className="text-meta text-danger">{t("browser.conflict.permanentOverwrite")}</p>
          {anyOverwrite ? (
            <label className="mt-2 flex cursor-pointer items-center gap-2 text-meta">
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

      <ul className="mb-3 flex flex-col gap-2">
        {conflicts.map((entry, index) => (
          <li
            key={entry.entryId}
            ref={(node) => {
              rowRefs.current[index] = node;
            }}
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
                <label key={choice} className="flex cursor-pointer items-center gap-1 text-meta">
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
        <span className="text-meta text-text-muted">{t("browser.conflict.applyAll")}</span>
        {choices.map((choice) => (
          <Button
            key={choice}
            variant="secondary"
            onClick={() => applyToAll(choice)}
            className="px-2 py-0.5"
          >
            {t(`browser.conflict.options.${choice}`)}
          </Button>
        ))}
      </div>
    </Dialog>
  );
}
