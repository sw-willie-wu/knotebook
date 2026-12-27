import i18n from "@/i18n";
import en from "./tags.en.json";
import zhTW from "./tags.zh-TW.json";

// Lazy bundle (an entry-bundle import fails scripts/check-bundle-size.mjs): the tag management page and the tag input, pill and colour names.
// Every file that reads one of these keys imports this module itself (pinned by lazy-packs-copy.test.ts); keys the entry renders, such as
// tags.manage.nav and tags.label, stay in the main JSON.
// addResourceBundle mutates the main JSON module objects (i18next doesn't clone resources), so tests read the main JSON via `?raw`.
// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const TAGS_STRINGS_READY = true;
