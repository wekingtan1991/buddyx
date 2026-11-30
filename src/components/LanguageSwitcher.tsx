import { useTranslation } from "react-i18next";

import { DEFAULT_LANGUAGE, SUPPORTED_LANGUAGES, type SupportedLanguage } from "../i18n";

const LANGUAGE_LABEL_KEYS: Record<SupportedLanguage, string> = {
  "zh-CN": "language.zhCN",
  "en-US": "language.enUS",
};

/** 语言切换器：选项文案同样走 i18n key，不自带硬编码语言名。 */
export function LanguageSwitcher() {
  const { t, i18n } = useTranslation();
  const current = (i18n.resolvedLanguage ?? DEFAULT_LANGUAGE) as SupportedLanguage;

  return (
    <label className="flex shrink-0 items-center gap-1.5 text-xs text-text-muted">
      <span className="sr-only">{t("language.label")}</span>
      <select
        value={current}
        onChange={(event) => {
          void i18n.changeLanguage(event.currentTarget.value);
        }}
        className="rounded-md border border-border bg-surface px-2 py-1 text-xs text-text"
      >
        {SUPPORTED_LANGUAGES.map((language) => (
          <option key={language} value={language}>
            {t(LANGUAGE_LABEL_KEYS[language])}
          </option>
        ))}
      </select>
    </label>
  );
}
