import i18n from "@/i18n";
import en from "./trash.en.json";
import zhTW from "./trash.zh-TW.json";

// Lazy bundle (an entry-bundle import fails scripts/check-bundle-size.mjs): the trash panel, its dialogs and the trash preview. Every file that
// reads one of these keys imports this module itself (pinned by lazy-packs-copy.test.ts); the toasts and labels the entry shows stay in the main JSON.
// addResourceBundle mutates the main JSON module objects (i18next doesn't clone resources), so tests read the main JSON via `?raw`.
// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const TRASH_STRINGS_READY = true;
