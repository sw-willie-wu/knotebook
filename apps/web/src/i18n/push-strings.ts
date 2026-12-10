import i18n from "@/i18n";
import en from "./push.en.json";
import zhTW from "./push.zh-TW.json";

// Lazy bundle for the push prompt and settings: import only from the push-runtime chunk and the modules it loads
// (scripts/check-bundle-size.mjs fails when its marker reaches the entry). `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const PUSH_STRINGS_READY = true;
