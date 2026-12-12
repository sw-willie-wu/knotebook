import i18n from "@/i18n";
import en from "./space-library.en.json";
import zhTW from "./space-library.zh-TW.json";

// Lazy bundle for the space library page (an entry-bundle import fails scripts/check-bundle-size.mjs). Only the two navigation labels stay in
// the main JSON. addResourceBundle mutates the main JSON module objects (i18next doesn't clone resources), so tests read the main JSON via
// `?raw`. `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const SPACE_LIBRARY_STRINGS_READY = true;
