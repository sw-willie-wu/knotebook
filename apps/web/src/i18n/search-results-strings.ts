import i18n from "@/i18n";
import en from "./search-results.en.json";
import zhTW from "./search-results.zh-TW.json";

// Lazy bundle for the search results: import only from `lib/search-problem-text.ts`
// (scripts/check-bundle-size.mjs fails when its marker reaches the entry).
// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
