import i18n from "@/i18n";
import en from "./auth-pages.en.json";
import zhTW from "./auth-pages.zh-TW.json";

// Lazy bundle for the register, reset-password and link-account pages. Import only from the lazy pages that render these keys; scripts/check-bundle-size.mjs fails when a key reaches the entry chunk.
// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const AUTH_PAGES_STRINGS_READY = true;
