import i18n from "@/i18n";
import en from "./split.en.json";
import zhTW from "./split.zh-TW.json";

// Kept out of the entry bundle: strings for UI that only the note views and the second note's chunk render. The first note's
// region label is read by the entry shell, so it stays in the main JSON.
// addResourceBundle mutates the main JSON module objects (i18next doesn't clone resources), so tests read the main JSON via `?raw`.
// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const SPLIT_STRINGS_READY = true;
