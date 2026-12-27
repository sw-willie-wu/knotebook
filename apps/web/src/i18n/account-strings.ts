import i18n from "@/i18n";
import en from "./account.en.json";
import zhTW from "./account.zh-TW.json";

// Lazy bundle (an entry-bundle import fails scripts/check-bundle-size.mjs): password forms and storage quota copy, read by the sign-in flow pages,
// settings and upload errors. Every file that reads one of these keys imports this module itself (pinned by lazy-packs-copy.test.ts).
// addResourceBundle mutates the main JSON module objects (i18next doesn't clone resources), so tests read the main JSON via `?raw`.
// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const ACCOUNT_STRINGS_READY = true;
