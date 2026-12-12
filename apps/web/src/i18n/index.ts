import i18n from "i18next";
import LanguageDetector from "i18next-browser-languagedetector";
import { initReactI18next } from "react-i18next";
import { LINK_TITLE_MAX, LINK_URL_MAX, MAX_NOTE_REFERENCES, MAX_SPACE_LINKS } from "@knotebook/shared";
import en from "./en.json";
import zhTW from "./zh-TW.json";

export const LANGUAGE_STORAGE_KEY = "knotebook:lang";

export const resources = {
  en: { translation: en },
  "zh-TW": { translation: zhTW },
} as const;

void i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources,
    fallbackLng: "en",
    supportedLngs: ["en", "zh-TW"],
    interpolation: {
      escapeValue: false,
      // Error codes are translated without arguments at many call sites, so limits that copy names come from here.
      defaultVariables: {
        maxNoteReferences: MAX_NOTE_REFERENCES.toLocaleString("en-US"),
        maxSpaceLinks: MAX_SPACE_LINKS.toLocaleString("en-US"),
        linkUrlMax: LINK_URL_MAX.toLocaleString("en-US"),
        linkTitleMax: LINK_TITLE_MAX.toLocaleString("en-US"),
      },
    },
    detection: {
      order: ["localStorage", "navigator"],
      caches: ["localStorage"],
      lookupLocalStorage: LANGUAGE_STORAGE_KEY,
    },
  });

export default i18n;
