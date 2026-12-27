import i18n from "@/i18n";
import en from "./share.en.json";
import zhTW from "./share.zh-TW.json";

// Lazy bundle (an entry-bundle import fails scripts/check-bundle-size.mjs): the share dialog and the move/copy dialogs. Every file that reads one
// of these keys imports this module itself (pinned by lazy-packs-copy.test.ts); `share.move.cancel` stays in the main JSON for the dialogs that don't.
// addResourceBundle mutates the main JSON module objects (i18next doesn't clone resources), so tests read the main JSON via `?raw`.
// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const SHARE_STRINGS_READY = true;
