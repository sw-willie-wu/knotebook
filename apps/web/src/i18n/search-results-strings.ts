import i18n from "@/i18n";
import en from "./search-results.en.json";
import zhTW from "./search-results.zh-TW.json";

// Lazy bundle for the attachment and reference rows of the body search: import only from `components/sidebar/BodySearchResults.tsx`
// (scripts/check-bundle-size.mjs fails when its marker reaches the entry).
// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
