import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import type {
  AppLanguage,
  AppPreferences,
  DensityPreference,
  ExternalToolView,
  PickProgramOutcome,
  ViewModePreference,
} from "../ipc/contract";
import { MAX_EXTERNAL_TOOLS } from "../ipc/contract";
import {
  SORT_OPTIONS,
  parseSortOption,
  sortOptionValue,
  withPreference,
} from "../features/settings/preferences";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";

const DENSITIES: readonly DensityPreference[] = ["compact", "comfortable", "spacious"];
const LANGUAGES: readonly AppLanguage[] = ["zh-CN", "en-US"];
const VIEWS: readonly ViewModePreference[] = ["list", "grid", "columns"];

const SELECT_CLASS =
  "min-h-8 rounded-md border border-border bg-surface px-2 text-body text-text transition-[border-color,background-color] duration-[var(--motion-fast)] hover:border-border-strong motion-reduce:transition-none focus-visible:border-accent-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-strong";

/**
 * 最小设置面板：七项应用级偏好（主题已随单一暗色删除，票 #244），
 * 控件变化即刻交给调用方写盘。Esc / Tab 焦点循环由 `Dialog` 统一处理，全程无需鼠标。
 */
export function SettingsDialog({
  open,
  preferences,
  onChange,
  onClose,
  onCheckUpdate,
  externalTools,
  onExternalToolsChange,
  onPickProgram,
}: {
  open: boolean;
  preferences: AppPreferences;
  onChange: (next: AppPreferences) => void;
  onClose: () => void;
  /** 票 #198：设置页的键盘可达更新入口；点击后由上层打开更新对话框。 */
  onCheckUpdate: () => void;
  /** 票 #120：外部工具清单（只有视图，无路径）。 */
  externalTools: ExternalToolView[];
  onExternalToolsChange: (next: ExternalToolView[]) => void;
  /** 票 #120：Rust 侧选程序；取消回 null 表示不改动清单。 */
  onPickProgram: () => Promise<PickProgramOutcome | null>;
}) {
  const { t } = useTranslation();
  const id = useId();
  const fieldId = (name: string) => `${id}-${name}`;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t("settings.title")}
      description={t("settings.description")}
      footer={
        <Button variant="secondary" onClick={onClose}>
          {t("settings.close")}
        </Button>
      }
    >
      <div className="grid gap-3">
        <Field label={t("settings.density.label")} htmlFor={fieldId("density")}>
          <select
            id={fieldId("density")}
            className={SELECT_CLASS}
            value={preferences.density}
            onChange={(event) =>
              onChange(
                withPreference(
                  preferences,
                  "density",
                  event.currentTarget.value as DensityPreference,
                ),
              )
            }
          >
            {DENSITIES.map((density) => (
              <option key={density} value={density}>
                {t(`settings.density.${density}`)}
              </option>
            ))}
          </select>
        </Field>

        <Field label={t("settings.defaultSort.label")} htmlFor={fieldId("sort")}>
          <select
            id={fieldId("sort")}
            className={SELECT_CLASS}
            value={sortOptionValue(preferences.defaultSort)}
            onChange={(event) => {
              const sort = parseSortOption(event.currentTarget.value);
              if (sort) {
                onChange(withPreference(preferences, "defaultSort", sort));
              }
            }}
          >
            {SORT_OPTIONS.map((option) => (
              <option key={sortOptionValue(option.sort)} value={sortOptionValue(option.sort)}>
                {t(option.labelKey)}
              </option>
            ))}
          </select>
        </Field>

        <Field label={t("settings.language.label")} htmlFor={fieldId("language")}>
          <select
            id={fieldId("language")}
            className={SELECT_CLASS}
            value={preferences.language}
            onChange={(event) =>
              onChange(
                withPreference(preferences, "language", event.currentTarget.value as AppLanguage),
              )
            }
          >
            {LANGUAGES.map((language) => (
              <option key={language} value={language}>
                {t(`language.${language === "zh-CN" ? "zhCN" : "enUS"}`)}
              </option>
            ))}
          </select>
        </Field>

        <label className="flex min-h-8 items-center gap-2 text-body">
          <input
            type="checkbox"
            className="h-4 w-4 accent-[var(--color-accent-strong)]"
            checked={preferences.sidebarVisible}
            onChange={(event) =>
              onChange(withPreference(preferences, "sidebarVisible", event.currentTarget.checked))
            }
          />
          {t("settings.sidebarVisible.label")}
        </label>

        <label className="flex min-h-8 items-center gap-2 text-body">
          <input
            type="checkbox"
            className="h-4 w-4 accent-[var(--color-accent-strong)]"
            checked={preferences.parallelCopy}
            onChange={(event) =>
              onChange(withPreference(preferences, "parallelCopy", event.currentTarget.checked))
            }
          />
          {t("settings.parallelCopy.label")}
        </label>

        <div className="grid gap-1">
          <label className="flex min-h-8 items-center gap-2 text-body">
            <input
              type="checkbox"
              className="h-4 w-4 accent-[var(--color-accent-strong)]"
              checked={preferences.showHidden}
              onChange={(event) =>
                onChange(withPreference(preferences, "showHidden", event.currentTarget.checked))
              }
            />
            {t("settings.showHidden.label")}
          </label>
          <span className="text-meta text-text-muted">{t("settings.showHidden.hint")}</span>
        </div>

        <Field label={t("settings.defaultView.label")} htmlFor={fieldId("view")}>
          <select
            id={fieldId("view")}
            className={SELECT_CLASS}
            value={preferences.defaultView}
            onChange={(event) =>
              onChange(
                withPreference(
                  preferences,
                  "defaultView",
                  event.currentTarget.value as ViewModePreference,
                ),
              )
            }
          >
            {VIEWS.map((view) => (
              <option key={view} value={view}>
                {t(`settings.defaultView.${view}`)}
              </option>
            ))}
          </select>
        </Field>

        <div className="grid gap-2 border-t border-border pt-3">
          <span className="text-meta font-medium text-text-muted">
            {t("settings.externalTools.label")}
          </span>
          <span className="text-meta text-text-muted">{t("settings.externalTools.hint")}</span>
          {externalTools.map((tool, index) => (
            <div key={tool.programRef} className="grid gap-1 rounded-md border border-border p-2">
              <div className="flex items-center gap-2">
                <input
                  aria-label={t("settings.externalTools.nameLabel")}
                  className={SELECT_CLASS}
                  value={tool.displayName}
                  onChange={(event) =>
                    onExternalToolsChange(
                      externalTools.map((item, position) =>
                        position === index
                          ? { ...item, displayName: event.currentTarget.value }
                          : item,
                      ),
                    )
                  }
                />
                <Button
                  variant="secondary"
                  onClick={() =>
                    onExternalToolsChange(externalTools.filter((_, position) => position !== index))
                  }
                >
                  {t("settings.externalTools.remove")}
                </Button>
              </div>
              <input
                aria-label={t("settings.externalTools.templateLabel")}
                className={SELECT_CLASS}
                placeholder={t("settings.externalTools.templatePlaceholder")}
                value={tool.argTemplate}
                onChange={(event) =>
                  onExternalToolsChange(
                    externalTools.map((item, position) =>
                      position === index
                        ? { ...item, argTemplate: event.currentTarget.value }
                        : item,
                    ),
                  )
                }
              />
              <span className="text-meta text-text-muted">{tool.displayName}</span>
            </div>
          ))}
          <Button
            variant="secondary"
            disabled={externalTools.length >= MAX_EXTERNAL_TOOLS}
            onClick={() => {
              void onPickProgram().then((picked) => {
                if (picked) {
                  onExternalToolsChange([
                    ...externalTools,
                    {
                      programRef: picked.programRef,
                      displayName: picked.displayName,
                      argTemplate: "",
                    },
                  ]);
                }
              });
            }}
          >
            {t("settings.externalTools.add")}（{externalTools.length}/{MAX_EXTERNAL_TOOLS}）
          </Button>
        </div>

        <div className="grid gap-1 border-t border-border pt-3">
          <span className="text-meta font-medium text-text-muted">
            {t("settings.update.label")}
          </span>
          <Button variant="secondary" onClick={onCheckUpdate}>
            {t("settings.update.check")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor: string;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-1">
      <label htmlFor={htmlFor} className="text-meta font-medium text-text-muted">
        {label}
      </label>
      {children}
    </div>
  );
}
