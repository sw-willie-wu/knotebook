import i18n from "@/i18n";
import en from "./file-text.en.json";
import zhTW from "./file-text.zh-TW.json";

// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
