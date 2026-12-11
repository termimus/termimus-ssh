import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "./locales/en";
import { id } from "./locales/id";
import { ru } from "./locales/ru";
import { zh } from "./locales/zh";

export const SUPPORTED_LANGUAGES = [
  { code: "en", label: "English", nativeName: "English" },
  { code: "id", label: "Indonesian", nativeName: "Bahasa Indonesia" },
  { code: "ru", label: "Russian", nativeName: "Русский" },
  { code: "zh", label: "Chinese (Simplified)", nativeName: "简体中文" },
] as const;

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number]["code"];

export const resources = {
  en: { translation: en },
  id: { translation: id },
  ru: { translation: ru },
  zh: { translation: zh },
} as const;

// Read persisted language from localStorage if available
function getInitialLanguage(): SupportedLanguage {
  try {
    const raw = localStorage.getItem("termimus_settings");
    if (raw) {
      const parsed = JSON.parse(raw);
      const language = SUPPORTED_LANGUAGES.find(({ code }) => code === parsed?.state?.language);
      if (language) return language.code;
    }
  } catch {
    // fallback
  }
  return "en";
}

i18n.on("languageChanged", (language) => {
  document.documentElement.lang = language;
});

void i18n.use(initReactI18next).init({
  resources,
  lng: getInitialLanguage(),
  fallbackLng: "en",
  interpolation: {
    escapeValue: false, // React already escapes values safely
  },
});

export default i18n;
