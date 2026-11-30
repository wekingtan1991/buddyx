import i18n from "i18next";
import { initReactI18next } from "react-i18next";

import enUS from "./locales/en-US.json";
import zhCN from "./locales/zh-CN.json";

/** 支持的语言，顺序即切换器里的顺序。 */
export const SUPPORTED_LANGUAGES = ["zh-CN", "en-US"] as const;

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

/** 产品默认语言：简体中文（规格 §i18n）。 */
export const DEFAULT_LANGUAGE: SupportedLanguage = "zh-CN";

/** 切换语言后同步 `<html lang>`，让系统字体与读屏跟随。 */
function applyDocumentLanguage(language: string): void {
  document.documentElement.lang = language;
}

void i18n.use(initReactI18next).init({
  resources: {
    "zh-CN": { translation: zhCN },
    "en-US": { translation: enUS },
  },
  lng: DEFAULT_LANGUAGE,
  fallbackLng: DEFAULT_LANGUAGE,
  supportedLngs: [...SUPPORTED_LANGUAGES],
  interpolation: {
    // React 自身会转义文本，i18next 再转一次会把中文标点变成实体。
    escapeValue: false,
  },
});

i18n.on("languageChanged", applyDocumentLanguage);
applyDocumentLanguage(i18n.language);

export default i18n;
