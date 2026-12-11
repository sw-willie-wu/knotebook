import i18n from "@/i18n";
import en from "./authorize.en.json";
import zhTW from "./authorize.zh-TW.json";

// Lazy bundle for the OAuth consent page and the MCP connect guide. Import only from the lazy pages that render these keys; scripts/check-bundle-size.mjs fails when a key reaches the entry chunk.
// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const AUTHORIZE_STRINGS_READY = true;
